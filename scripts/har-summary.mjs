// Summarize a HAR file (the network log browsers, Charles, Proxyman and mitmproxy export)
// for triage-failure, masking secrets before Claude reads any of it (#89).
//
// Usage: node scripts/har-summary.mjs <file.har> [--entry N] [--limit N] [--all]
//   default    one header line and a table of requests: failed ones (status >= 400, or no
//              response) always, then the latest others up to --limit (default 60).
//              Images, fonts, stylesheets and scripts are counted, not listed, unless --all.
//   --entry N  one request in detail (row number from the table): redacted headers and
//              bodies, each body cut to 2000 characters, binary bodies skipped.
// Only .har files up to 50 MB are read. Masking covers sensitive header, query, form, JSON
// and XML names, name=value and name: value pairs in other text, plus common value patterns
// (bearer tokens, JWTs, emails, card-like numbers); it is a first pass, not a guarantee.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 50 * 1024 ** 2;
export const BODY_CHARS = 2000;
const URL_CHARS = 140;
const MASK = '[REDACTED]';

// Header, query, form and JSON key names whose values are masked
const SENSITIVE_KEY = /pass(word|wd)?|pwd|(^|[-_.])key$|secret|token|api[-_]?key|auth|session|cookie|csrf|xsrf|otp|nonce|signature|credential|private|cvv|cvc|card[-_]?number|iban|ssn/i;
// Also masked in URL query strings and fragments: an OAuth authorization code. Not in
// SENSITIVE_KEY, because a JSON "code" is usually an error code triage needs to see.
const SENSITIVE_PARAM = /^code$/i;

export const isSensitiveKey = (name) => SENSITIVE_KEY.test(String(name));
const isSensitiveParam = (name) => isSensitiveKey(name) || SENSITIVE_PARAM.test(name);

// Login details in a link: //user:password@host, //token@host. Browsers read a backslash as
// a slash and accept a single one after the scheme. The host starts after the last @, so a
// password can hold an @ itself.
const maskUserInfo = (text) => text
  .replace(/([/\\]{2})[^\s/\\?#"<>]{1,512}@/g, `$1${MASK}@`)
  .replace(/([/\\])[^\s/\\@:?#"'<>]{1,256}:[^\s/\\?#"<>]{0,256}@/g, `$1${MASK}@`);

// Values that are secrets or personal data whatever key they sit under. Every repeat that
// a later part of its pattern must follow is bounded, so a long hostile body cannot make a
// pattern backtrack for minutes (the unbounded email pattern took 19 s on 200k characters).
export function maskText(text) {
  return maskUserInfo(String(text))
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`)
    .replace(/\beyJ[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]*/g, MASK)
    .replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/g, MASK)
    .replace(/\b\d(?:[ -]?\d){12,18}\b/g, (digits) => (luhn(digits.replace(/\D/g, '')) ? MASK : digits))
    // Query or fragment parameters of a link inside the text, such as /callback?code=...
    .replace(/([?&#;])([\w.%[\]-]{1,64})=([^\s&#"'<>]+)/g, (pair, before, name) => (
      isSensitiveParam(decode(name)) ? `${before}${name}=${MASK}` : pair
    ));
}

// Card numbers pass the Luhn check; most timestamps and ids of the same length do not
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

const decode = (text) => {
  try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch { return text; }
};
// A percent-encoded part is checked decoded (alice%40example.com is an email) and replaced
// whole when anything in it is masked, so no re-encoding can bring a secret back.
const maskEncoded = (part) => (maskText(decode(part)) === decode(part) ? part : MASK);

function maskParams(query) {
  return query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 0) return maskEncoded(pair);
    const name = decode(pair.slice(0, eq));
    return `${maskEncoded(pair.slice(0, eq))}=${isSensitiveParam(name) ? MASK : maskEncoded(pair.slice(eq + 1))}`;
  }).join('&');
}

// URL with user info and sensitive query or fragment values masked
export function maskUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return maskText(raw);
  }
  const user = url.username || url.password ? `${MASK}@` : '';
  const query = url.search ? `?${maskParams(url.search.slice(1))}` : '';
  const hash = url.hash ? `#${maskParams(url.hash.slice(1))}` : '';
  const path = url.pathname.split('/').map(maskEncoded).join('/');
  return `${url.protocol}//${user}${url.host}${path}${query}${hash}`;
}

// Everything nested under a sensitive key is masked too ({"token": {"value": "..."}})
function maskJson(value, sensitive = false) {
  if (Array.isArray(value)) return value.map((inner) => maskJson(inner, sensitive));
  if (value && typeof value === 'object') {
    // {"name": "password", "value": "..."}: the name says what the value is
    const field = [value.name, value.key].some((label) => typeof label === 'string' && isSensitiveKey(label));
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => (
      [key, maskJson(inner, sensitive || isSensitiveKey(key) || (field && /^(?:value|content)$/i.test(key)))]
    )));
  }
  if (sensitive && value !== null) return MASK;
  if (typeof value !== 'string') return value;
  // A JSON or XML document carried as a string
  return /^\s*[[{<]/.test(value) ? maskDocument(value) : maskText(value);
}

// name=value, name: value and "name": "value" pairs in text that is no known format (or is
// broken JSON). Only a sensitive name consumes its value, so a pair inside another pair's
// value is still found.
function maskPairs(text) {
  const names = /([\w.-]{1,64})(?:\\*["'])?\s{0,8}[=:]\s{0,8}/g;
  let out = '';
  let from = 0;
  for (let m = names.exec(text); m; m = names.exec(text)) {
    if (!isSensitiveKey(m[1])) continue;
    // An unquoted value ends at a space, a tag or the next &name=.
    // Cookies and authorization values have several parts: mask the rest of the line
    const value = /cookie|authorization/i.test(m[1])
      ? /[^\r\n<]*/y
      : /"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|(?:[^\s&<]|&(?![\w.%[\]-]{1,64}=)|<(?![A-Za-z/!]))*/y;
    value.lastIndex = names.lastIndex;
    const found = value.exec(text)?.[0] ?? '';
    if (!found) continue;
    const quote = /^["']/.test(found) ? found[0] : '';
    out += `${text.slice(from, names.lastIndex)}${quote}${MASK}${quote}`;
    from = names.lastIndex + found.length;
    names.lastIndex = from;
  }
  return maskText(out + text.slice(from));
}

// HTML elements without a closing tag
const VOID = /^(?:input|meta|br|hr|img|link|source|embed|area|base|col|track|wbr)$/i;

// Where the tag whose attributes start at `from` ends: its ">", ignoring one inside quotes.
// A tag cut short by the next "<" or the end of the text ends there.
function tagEnd(text, from) {
  let quote = '';
  let first = -1;
  let i = from;
  for (; i < text.length && text[i] !== '<'; i++) {
    const c = text[i];
    if (c === '>' && !quote) return { end: i + 1, whole: true };
    if (c === '>' && first < 0) first = i;
    if (c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
  }
  return first < 0 ? { end: i, whole: false } : { end: first + 1, whole: true };
}

// True for a tag that names a secret field in an attribute: <param name="password">
function namesSecretField(tag) {
  const attributes = tag.matchAll(/\s(name|key|id|type|property)\s{0,8}=\s{0,8}(?:"([^"]*)"?|'([^']*)'?|([^\s"'>]+))/gi);
  for (const [, attribute, double, single, bare] of attributes) {
    const value = double ?? single ?? bare;
    if (/^type$/i.test(attribute) ? /^password$/i.test(value) : isSensitiveKey(value)) return true;
  }
  return false;
}

// XML and HTML: everything inside an element that is named, or names a field, as sensitive
// is masked up to its closing tag or, if that is missing, the end of the text. So is the
// element after <name>password</name> or <key>password</key>.
function maskXml(text) {
  const tags = /<(?:(!--|!\[CDATA\[)|(\/?)([A-Za-z_][\w:.-]{0,200}))/g;
  // In XML, <input> or <meta> can be an ordinary element with content and a closing tag
  const closed = new Set(Array.from(text.matchAll(/<\/([A-Za-z]{2,6})(?![\w:.-])/g), (m) => m[1]));
  let out = '';
  let from = 0;
  let open = null;
  let label = null;
  let labelled = false;
  for (let m = tags.exec(text); m; m = tags.exec(text)) {
    const [, block, close, name] = m;
    if (block) {
      // Inside a masked element, a tag in a comment or CDATA section does not count. Elsewhere
      // it does, so a secret element in there is still masked.
      if (!open) continue;
      const stop = text.indexOf(block === '!--' ? '-->' : ']]>', tags.lastIndex);
      if (stop < 0) break;
      tags.lastIndex = stop + 3;
      continue;
    }
    const local = name.replace(/^.*:/, '');
    if (open && name !== open.name) continue;
    const { end, whole } = tagEnd(text, tags.lastIndex);
    const tag = text.slice(m.index, end);
    const empty = whole && (tag.endsWith('/>') || (VOID.test(name) && !closed.has(name)));
    tags.lastIndex = end;
    if (close && label?.name === name) {
      labelled = isSensitiveKey(text.slice(label.end, m.index).trim());
      label = null;
    }
    if (open) {
      if (empty) continue;
      open.depth += close ? -1 : 1;
      if (open.depth) continue;
      out += `${MASK}</${name}>`; // without attributes: a malformed closing tag can hold a secret
      from = end;
      open = null;
      continue;
    }
    if (close) continue;
    if (/^(?:name|key)$/i.test(local) && !empty) label = { name, end };
    const field = labelled || namesSecretField(tag);
    labelled = false;
    if (!field && !isSensitiveKey(local)) continue;
    const shown = field
      ? tag.replace(/(\s(?:value|content)\s{0,8}=\s{0,8})(?:"[^"]*"?|'[^']*'?|[^\s"'>]+)/gi, `$1"${MASK}"`)
      : tag;
    out += maskPairs(text.slice(from, m.index)) + maskPairs(shown);
    from = end;
    if (!empty) open = { name, depth: 1 };
    else if (!tag.endsWith('/>')) {
      // No closing tag: the text right after it can still be the value
      const run = /(?:[^<]|<!\[CDATA\[(?:[^\]]|\](?!\]>))*(?:\]\]>)?)*/y;
      run.lastIndex = end;
      const after = run.exec(text)[0];
      if (after.trim()) {
        out += MASK;
        from = end + after.length;
        tags.lastIndex = from;
      }
    }
  }
  return out + (open ? MASK : maskPairs(text.slice(from)));
}

// multipart/form-data: a part whose name is sensitive has its content masked
function maskMultipart(text) {
  const boundary = text.split(/\r?\n/, 1)[0];
  return text.split(boundary).map((part) => {
    const gap = /\r?\n\r?\n/.exec(part);
    if (!gap) return maskPairs(part);
    const headers = part.slice(0, gap.index);
    const content = part.slice(gap.index + gap[0].length);
    const name = /;\s{0,8}name=(?:"([^"]*)"|([^\s;"]+))/i.exec(headers);
    const sensitive = name && isSensitiveKey(name[1] ?? name[2]);
    return `${maskText(headers)}${gap[0]}${sensitive ? `${MASK}\n` : maskDocument(content)}`;
  }).join(boundary);
}

// Text masked by its format, whole: JSON, form, multipart, XML or HTML, anything else
function maskDocument(text, mimeType = '') {
  const start = text.trimStart();
  if (/json/i.test(mimeType) || /^[[{]/.test(start)) {
    try {
      return JSON.stringify(maskJson(JSON.parse(text)));
    } catch { /* not JSON after all */ }
  }
  if (/x-www-form-urlencoded/i.test(mimeType)) return maskParams(text);
  if (/^multipart\//i.test(mimeType) && start.startsWith('--')) return maskMultipart(start);
  return maskXml(text);
}

// A request or response body, masked and cut to `limit` characters
export function maskBody(text, mimeType = '', limit = BODY_CHARS) {
  if (!text) return '';
  const masked = maskDocument(text.trim(), mimeType);
  return masked.length > limit ? `${masked.slice(0, limit)}… [cut, ${masked.length} characters]` : masked;
}

// Header values that are URLs (Location, Referer) get the same masking as the request URL.
// A relative one keeps its path as written: ../cb and /cb can be different places.
const URL_HEADER = /^(?:(?:content-)?location|referer)$/i;
// The header is one link, so everything up to the last @ before the next slash is login
// details, spaces and quotes included: //user:pass word@host, https:user:password@host
function maskLogin(path) {
  const [lead] = /^(?:[a-z][a-z0-9+.-]{0,31}:)?[\s/\\]*/i.exec(path);
  if (!/^https?:/i.test(lead) && lead.replace(/[^/\\]/g, '').length < 2) return path;
  const rest = path.slice(lead.length);
  const at = rest.split(/[/\\]/, 1)[0].lastIndexOf('@');
  return at < 0 ? path : `${lead}${MASK}${rest.slice(at)}`;
}
function maskRelative(text) {
  const [, path, query, hash] = /^([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/.exec(text);
  return maskUserInfo(maskLogin(path)).split('/').map(maskEncoded).join('/')
    + (query ? `?${maskParams(query.slice(1))}` : '')
    + (hash ? `#${maskParams(hash.slice(1))}` : '');
}
const maskHeaderValue = (name, value) => {
  const text = String(value).trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return maskUrl(text);
  return URL_HEADER.test(name) ? maskRelative(text) : maskText(value);
};
export const maskHeader = ({ name, value }) => `${name}: ${isSensitiveKey(name) ? MASK : maskHeaderValue(name, value)}`;

const STATIC = /^(image|font)\/|css|javascript/i;
const mimeOf = (entry) => entry.response?.content?.mimeType ?? '';
export const isFailed = (entry) => !entry.response || !(entry.response.status > 0) || entry.response.status >= 400 || Boolean(entry.response._error);
export const isStatic = (entry) => !isFailed(entry) && STATIC.test(mimeOf(entry));

export function parseHar(text) {
  let har;
  try {
    har = JSON.parse(text);
  } catch {
    // No parser message: newer ones quote the text around the error, which can be a secret
    throw new Error('not valid JSON');
  }
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) throw new Error('no log.entries list: not a HAR file');
  return entries;
}

// Row indexes to show: every failure (never capped), then the latest others up to limit,
// in log order
export function selectRows(entries, { limit = 60, all = false } = {}) {
  const listed = entries.map((entry, i) => i).filter((i) => all || !isStatic(entries[i]));
  const failed = listed.filter((i) => isFailed(entries[i]));
  const room = Math.max(0, limit - failed.length);
  const others = room ? listed.filter((i) => !isFailed(entries[i])).slice(-room) : [];
  return [...failed, ...others].sort((a, b) => a - b);
}

const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const ms = (value) => (typeof value === 'number' && value >= 0 ? `${Math.round(value)}` : '-');
const statusOf = (entry) => (entry.response?.status > 0 ? String(entry.response.status) : 'none');

export function summary(entries, options = {}) {
  const rows = selectRows(entries, options);
  const failed = entries.filter(isFailed).length;
  const staticCount = options.all ? 0 : entries.filter(isStatic).length;
  const start = Date.parse(entries[0]?.startedDateTime);
  const lines = [`${entries.length} requests, ${failed} failed (status 400 or more, or no response).`];
  if (!Number.isNaN(start)) lines[0] += ` First at ${entries[0].startedDateTime}.`;
  if (staticCount) lines.push(`${staticCount} image, font, style and script requests not listed (--all lists them).`);
  const hidden = entries.length - staticCount - rows.length;
  if (hidden > 0) lines.push(`${hidden} older successful requests not listed (--limit raises the cap).`);
  lines.push('', '| # | +s | Method | Status | ms | Type | URL |', '| --- | --- | --- | --- | --- | --- | --- |');
  for (const i of rows) {
    const entry = entries[i];
    const offset = Date.parse(entry.startedDateTime) - start;
    const type = mimeOf(entry).split(';')[0] || '-';
    const status = statusOf(entry) + (isFailed(entry) ? ' ✗' : '');
    const url = cut(maskUrl(entry.request?.url ?? ''), URL_CHARS).replace(/\|/g, '%7C');
    lines.push(`| ${i + 1} | ${Number.isNaN(offset) ? '-' : (offset / 1000).toFixed(1)} | ${entry.request?.method ?? '-'} | ${status} | ${ms(entry.time)} | ${type} | ${url} |`);
  }
  if (!rows.length) lines.push('| - | - | - | - | - | - | (no requests) |');
  return lines.join('\n');
}

function bodySection(title, text, mimeType, encoding, params) {
  if (!text && Array.isArray(params) && params.length) {
    // Form fields given as postData.params instead of text, masked like a form body
    // and cut to BODY_CHARS in all
    const field = (p) => maskParams(`${encodeURIComponent(p.name ?? '')}=${encodeURIComponent(p.value ?? '')}`);
    const fields = params.map((p) => `  ${field(p)}${p.fileName ? ' (file)' : ''}`).join('\n');
    const shown = fields.length > BODY_CHARS ? `${fields.slice(0, BODY_CHARS)}… [cut, ${fields.length} characters]` : fields;
    return [`${title} (${mimeType || 'form'} fields):`, shown];
  }
  if (!text) return [`${title}: (none)`];
  if (encoding === 'base64' && !/text|json|xml|x-www-form-urlencoded/i.test(mimeType)) {
    return [`${title}: binary ${mimeType || 'content'}, not shown`];
  }
  let body = text;
  if (encoding === 'base64') body = Buffer.from(text, 'base64').toString('utf8');
  return [`${title} (${mimeType || 'unknown type'}):`, maskBody(body, mimeType)];
}

export function detail(entries, number) {
  const entry = entries[number - 1];
  if (!entry) throw new Error(`no request #${number}; the log has ${entries.length}`);
  const { request = {}, response } = entry;
  const lines = [
    `#${number} ${request.method ?? '-'} ${maskUrl(request.url ?? '')}`,
    `Status: ${statusOf(entry)}${response?.statusText ? ` ${response.statusText}` : ''}${response?._error ? ` (error: ${maskText(response._error)})` : ''}`,
    `Started: ${entry.startedDateTime ?? '-'}, took ${ms(entry.time)} ms`,
    'Request headers:',
    ...(request.headers ?? []).map((h) => `  ${maskHeader(h)}`),
    ...bodySection('Request body', request.postData?.text, request.postData?.mimeType ?? '', undefined, request.postData?.params),
    'Response headers:',
    ...(response?.headers ?? []).map((h) => `  ${maskHeader(h)}`),
    ...bodySection('Response body', response?.content?.text, mimeOf(entry), response?.content?.encoding),
  ];
  return lines.join('\n');
}

// Reads only a .har file of at most MAX_BYTES
export function readHar(path) {
  if (extname(path).toLowerCase() !== '.har') throw new Error('only .har files are read');
  const { size } = statSync(path);
  if (size > MAX_BYTES) throw new Error(`file is ${(size / 1024 ** 2).toFixed(0)} MB; the limit is ${MAX_BYTES / 1024 ** 2} MB`);
  return parseHar(readFileSync(path, 'utf8'));
}

export function parseArgs(argv) {
  const options = { all: false, limit: 60 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') options.all = true;
    else if (arg === '--entry' || arg === '--limit') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error(`${arg} needs a whole number of 1 or more`);
      options[arg.slice(2)] = value;
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (options.file) throw new Error('give one HAR file');
    else options.file = arg;
  }
  if (!options.file) throw new Error('usage: node scripts/har-summary.mjs <file.har> [--entry N] [--limit N] [--all]');
  return options;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const entries = readHar(options.file);
    console.log(options.entry ? detail(entries, options.entry) : summary(entries, options));
  } catch (err) {
    console.log(`ERROR: ${err.code === 'ENOENT' ? 'file not found' : err.message}`);
    process.exit(1);
  }
}
