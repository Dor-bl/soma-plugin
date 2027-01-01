// Summarize a HAR file (the network log browsers, Charles, Proxyman and mitmproxy export)
// for triage-failure, masking secrets before Claude reads any of it (#89).
//
// Usage: node scripts/har-summary.mjs <file.har> [--entry N] [--limit N] [--all]
//                                    [--around TIME [--window S]]
//   default    one header line and a table of requests: failed ones (status >= 400, or no
//              response) always, then the latest others up to --limit (default 60).
//              Images, fonts, stylesheets and scripts are counted, not listed, unless --all.
//   --around T only requests that started within --window seconds (default 30) of T:
//              an ISO time with a zone (2026-12-15T14:32:05Z, ...+01:00) or +S, seconds
//              after the first request (the table's +s column).
//   --entry N  one request in detail (row number from the table): redacted headers and
//              bodies, each body cut to 2000 characters, binary bodies skipped.
// Only .har files up to 50 MB are read. Masking covers sensitive header, query, form and
// JSON key names plus common value patterns (bearer tokens, JWTs, emails, card-like
// numbers); it is a first pass, not a guarantee.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 50 * 1024 ** 2;
export const BODY_CHARS = 2000;
export const WINDOW_S = 30;
const URL_CHARS = 140;
const MASK = '[REDACTED]';

// Header, query, form and JSON key names whose values are masked
const SENSITIVE_KEY = /pass(word|wd)?|pwd|(^|[-_.])key$|secret|token|api[-_]?key|auth|session|cookie|csrf|xsrf|otp|nonce|signature|credential|private|cvv|cvc|card[-_]?number|iban|ssn/i;
// Also masked in URL query strings and fragments: an OAuth authorization code. Not in
// SENSITIVE_KEY, because a JSON "code" is usually an error code triage needs to see.
const SENSITIVE_PARAM = /^code$/i;

export const isSensitiveKey = (name) => SENSITIVE_KEY.test(String(name));

// Values that are secrets or personal data whatever key they sit under. Every repeat that
// a later part of its pattern must follow is bounded, so a long hostile body cannot make a
// pattern backtrack for minutes (the unbounded email pattern took 19 s on 200k characters).
export function maskText(text) {
  return String(text)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`)
    .replace(/\beyJ[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]*/g, MASK)
    .replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/g, MASK)
    .replace(/\b\d(?:[ -]?\d){12,18}\b/g, (digits) => (luhn(digits.replace(/\D/g, '')) ? MASK : digits));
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
    const sensitive = isSensitiveKey(name) || SENSITIVE_PARAM.test(name);
    return `${maskEncoded(pair.slice(0, eq))}=${sensitive ? MASK : maskEncoded(pair.slice(eq + 1))}`;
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
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => (
      [key, maskJson(inner, sensitive || isSensitiveKey(key))]
    )));
  }
  if (sensitive && value !== null) return MASK;
  return typeof value === 'string' ? maskText(value) : value;
}

// A request or response body, masked and cut to `limit` characters
export function maskBody(text, mimeType = '', limit = BODY_CHARS) {
  if (!text) return '';
  let masked;
  const trimmed = text.trim();
  if (/json/i.test(mimeType) || /^[[{]/.test(trimmed)) {
    try {
      masked = JSON.stringify(maskJson(JSON.parse(trimmed)));
    } catch { /* not JSON after all */ }
  }
  if (masked === undefined) {
    masked = /x-www-form-urlencoded/i.test(mimeType) ? maskParams(trimmed) : maskText(trimmed);
  }
  return masked.length > limit ? `${masked.slice(0, limit)}… [cut, ${masked.length} characters]` : masked;
}

// Header values that are URLs (Location, Referer) get the same masking as the request URL
const maskHeaderValue = (value) => {
  const text = String(value).trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? maskUrl(text) : maskText(value);
};
export const maskHeader = ({ name, value }) => `${name}: ${isSensitiveKey(name) ? MASK : maskHeaderValue(value)}`;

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

// --around as milliseconds since the epoch. A time without a zone is refused: the HAR is
// in UTC or carries its own offset, and guessing the tester's zone would pick the wrong
// requests without any sign of it.
export function resolveAround(entries, around) {
  const text = String(around).trim();
  if (/^\+\d+(\.\d+)?$/.test(text)) {
    const start = Date.parse(entries[0]?.startedDateTime);
    if (Number.isNaN(start)) throw new Error('--around +S needs a start time on the first request; give an ISO time instead');
    return start + Number(text.slice(1)) * 1000;
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(text);
  // Date.parse rolls an impossible day (2026-02-29, 04-31) into the next month, so check it first
  const day = date && new Date(0);
  if (day) day.setUTCFullYear(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
  if (!date || day.getUTCMonth() !== Number(date[2]) - 1 || day.getUTCDate() !== Number(date[3]) || Number.isNaN(Date.parse(text))) {
    throw new Error('--around needs an ISO time with a zone (2026-12-15T14:32:05Z or ...+01:00) or +S seconds after the first request');
  }
  return Date.parse(text);
}

// Whether a request started within window seconds of around (ms); undated ones never do
export function inWindow(entry, around, window = WINDOW_S) {
  const t = Date.parse(entry.startedDateTime);
  return !Number.isNaN(t) && Math.abs(t - around) <= window * 1000;
}

// Row indexes to show: every failure (never capped), then the latest others up to limit,
// in log order. With around (ms), only requests in its window are candidates.
export function selectRows(entries, { limit = 60, all = false, around, window = WINDOW_S } = {}) {
  const listed = entries.map((entry, i) => i).filter((i) => (all || !isStatic(entries[i]))
    && (around === undefined || inWindow(entries[i], around, window)));
  const failed = listed.filter((i) => isFailed(entries[i]));
  const room = Math.max(0, limit - failed.length);
  const others = room ? listed.filter((i) => !isFailed(entries[i])).slice(-room) : [];
  return [...failed, ...others].sort((a, b) => a - b);
}

const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const ms = (value) => (typeof value === 'number' && value >= 0 ? `${Math.round(value)}` : '-');
const statusOf = (entry) => (entry.response?.status > 0 ? String(entry.response.status) : 'none');

export function summary(entries, rawOptions = {}) {
  const options = { ...rawOptions };
  if (options.around !== undefined && typeof options.around !== 'number') options.around = resolveAround(entries, options.around);
  const { around, window = WINDOW_S } = options;
  const rows = selectRows(entries, options);
  const failed = entries.filter(isFailed).length;
  const inside = around === undefined ? entries : entries.filter((entry) => inWindow(entry, around, window));
  const staticCount = options.all ? 0 : inside.filter(isStatic).length;
  const start = Date.parse(entries[0]?.startedDateTime);
  const lines = [`${entries.length} requests, ${failed} failed (status 400 or more, or no response).`];
  if (!Number.isNaN(start)) lines[0] += ` First at ${entries[0].startedDateTime}.`;
  if (around !== undefined) {
    const offset = Number.isNaN(start) ? '' : `, +${((around - start) / 1000).toFixed(1)} s`;
    lines.push(`Window: ${window} s either side of ${new Date(around).toISOString()}${offset}; ${inside.length} requests in it.`);
    const outside = entries.length - inside.length;
    const outsideFailed = failed - inside.filter(isFailed).length;
    if (outside) lines.push(`${outside} requests outside the window not listed, ${outsideFailed} of them failed (drop --around to see them).`);
  }
  if (staticCount) lines.push(`${staticCount} image, font, style and script requests not listed (--all lists them).`);
  const hidden = inside.length - staticCount - rows.length;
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
    else if (arg === '--around') {
      if (i + 1 >= argv.length) throw new Error('--around needs a time');
      options.around = argv[++i];
    } else if (arg === '--window') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0 || value > 86400) throw new Error('--window needs a number of seconds, more than 0 and at most 86400');
      options.window = value;
    } else if (arg === '--entry' || arg === '--limit') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error(`${arg} needs a whole number of 1 or more`);
      options[arg.slice(2)] = value;
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (options.file) throw new Error('give one HAR file');
    else options.file = arg;
  }
  if (!options.file) throw new Error('usage: node scripts/har-summary.mjs <file.har> [--entry N] [--limit N] [--all] [--around TIME [--window S]]');
  if (options.window !== undefined && options.around === undefined) throw new Error('--window works only with --around');
  if (options.entry !== undefined && options.around !== undefined) throw new Error('--entry shows one request; give --around without it');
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
