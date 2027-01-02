// Summarize an Android logcat file for triage-failure: Java crashes, ANRs and native
// crashes with their stack, then the error lines by tag, masking secrets before Claude
// reads any of it.
//
// Usage: node scripts/logcat-summary.mjs <file> [--package NAME] [--frames N]
//   default         one header line, each crash or ANR (latest 20) with its exception and
//                   first stack frames, then a table of the other error (E/F) lines by tag.
//   --package NAME  only events and error lines from that app's processes (found from
//                   "Start proc", crash and tombstone lines); process deaths are listed too.
//   --frames N      stack frames shown per exception or backtrace (default 8).
// Reads the threadtime (adb logcat default), time and brief formats. Only .txt, .log and
// .logcat files up to 50 MB are read; UTF-16 files (PowerShell's `>` redirect) are decoded.
// Masking reuses har-summary's value patterns and adds key=value pairs, URLs and device
// identifiers; it is a first pass, not a guarantee.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSensitiveKey, maskText, maskUrl } from './har-summary.mjs';

export const MAX_BYTES = 50 * 1024 ** 2;
export const EXTENSIONS = ['.txt', '.log', '.logcat'];
const MAX_EVENTS = 20;
const BLOCK_LINES = 400;
// Lines scanned past an event's first line while collecting it, so many crashes in a long
// capture do not each rescan the rest of the file
const SCAN_LINES = 4000;
const LINE_CHARS = 300;
const MASK = '[REDACTED]';

// Device and personal identifiers that har-summary's key list does not cover
const DEVICE_KEY = /serial|imei|meid|iccid|imsi|android_?id|advertising_?id|gaid|adid|idfa|msisdn|phone|e-?mail/i;
const isLogSensitiveKey = (key) => {
  const last = String(key).split('.').pop();
  return isSensitiveKey(last) || DEVICE_KEY.test(last);
};

// One line of log text with URLs, sensitive key=value pairs and value patterns masked.
// A `key: value` pair counts only when the key is not a CamelCase class name, so
// "AuthInterceptor: retry" and "SessionManager.java:42" stay readable. A field name
// (lowerCamel, "authToken: x") or a class-style key whose last word names a secret
// ("AuthToken: x", "SessionId: x") still counts.
export function maskLine(text) {
  return maskPairs(maskText(String(text))
    .replace(/\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>]+/gi, (url) => maskUrl(url)));
}

const SECRET_WORD = /^(?:token|key|password|passwd|pwd|secret|cookie|otp|nonce|signature|credentials?|cvv|cvc|ssn|iban|id)$/i;
// "AuthInterceptor" or "TokenRefresher": a class name, not a field holding a secret
function isClassName(key) {
  const last = String(key).split('.').pop();
  if (!/^[A-Z]/.test(last) || !/[a-z][A-Z]/.test(last)) return false;
  return !SECRET_WORD.test(/[A-Z][a-z0-9]*$/.exec(last)?.[0] ?? '');
}

// A value that is not masked is scanned again, so "login: password=x" still masks x.
// A quoted value (password="a b", "password": "a b") is matched whole, spaces included,
// before an unquoted one. Only a key and its separator are matched first; the value is
// matched only under a sensitive key, and scanning goes on inside any other value, so
// the work stays linear however long or nested the line is. An unquoted value has no
// length cap, so a long secret is masked whole. A quoted value is matched up to
// QUOTED_CHARS (a logcat message holds about 4000 bytes); a longer or unclosed one is
// masked up to its first delimiter instead. The separator takes all the whitespace around
// it: any left before the value would keep VALUE from matching and the value from being masked.
const QUOTED_CHARS = 8192;
const KEY_SEP = /([A-Za-z_][\w.-]{0,63})(\s*=\s*|"\s*:\s*|\s*:\s+)/g;
const VALUE = new RegExp(String.raw`"(?:[^"\\\n]|\\.){0,${QUOTED_CHARS}}"|'(?:[^'\\\n]|\\.){0,${QUOTED_CHARS}}'|(?:(?:Bearer|Basic)\s+)?(?:\[REDACTED\]|[^\s,;&"'}\])]+)`, 'y');
const OPEN_QUOTED = /["'][^\s,;&"'}\])]*/y;
function maskPairs(text) {
  let out = '';
  let done = 0;
  KEY_SEP.lastIndex = 0;
  for (let m; (m = KEY_SEP.exec(text));) {
    const [, key, sep] = m;
    const from = m.index + m[0].length;
    const camel = /^\s*:/.test(sep) && isClassName(key);
    if (camel || !isLogSensitiveKey(key)) {
      KEY_SEP.lastIndex = from;
      continue;
    }
    VALUE.lastIndex = from;
    let value = VALUE.exec(text)?.[0];
    if (value === undefined) {
      OPEN_QUOTED.lastIndex = from;
      value = OPEN_QUOTED.exec(text)?.[0];
      if (!value || value.length < 2) {
        KEY_SEP.lastIndex = from;
        continue;
      }
      out += `${text.slice(done, from)}${value[0]}${MASK}`;
    } else {
      const quote = /^["']/.test(value) ? value[0] : '';
      const inner = quote ? value.slice(1, -1) : value;
      out += inner === MASK ? text.slice(done, from + value.length) : `${text.slice(done, from)}${quote}${MASK}${quote}`;
    }
    done = from + value.length;
    KEY_SEP.lastIndex = done;
  }
  return out + text.slice(done);
}

const TS = String.raw`(?:\d{4}-)?\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+`;
const THREADTIME = new RegExp(String.raw`^(${TS})\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.*?)\s*: ?(.*)$`);
const TIME_BRIEF = new RegExp(String.raw`^(?:(${TS})\s+)?([VDIWEFA])\/(.*?)\(\s*(\d+)\): ?(.*)$`);

// One parsed line: { n, time, pid, level, tag, msg }, or null when it is not a log line
export function parseLine(raw, n) {
  let m = THREADTIME.exec(raw);
  if (m) return { n, time: m[1], pid: Number(m[2]), level: m[4], tag: m[5].trim(), msg: m[6] };
  m = TIME_BRIEF.exec(raw);
  if (m) return { n, time: m[1] ?? '', pid: Number(m[4]), level: m[2], tag: m[3].trim(), msg: m[5] };
  return null;
}

// Text of a logcat file: a UTF-16 byte order mark (Windows PowerShell 5 writes `>` as
// UTF-16LE) or a UTF-8 one is handled
export function decodeLog(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  const text = buffer.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function parseLog(text) {
  return text.split(/\r?\n/).map((raw, i) => parseLine(raw, i + 1)).filter(Boolean);
}

// Lines after index `start` with the same tag and pid, up to a message for which stop()
// is true. Lines from other processes or with another tag are skipped, not treated as the
// end: other threads of the crashing app keep logging while it writes its stack. The scan
// stops SCAN_LINES lines after `start` or once BLOCK_LINES lines are collected.
function block(lines, start, stop = () => false) {
  const { tag, pid } = lines[start];
  const out = [];
  const end = Math.min(lines.length, start + 1 + SCAN_LINES);
  for (let i = start + 1; i < end && out.length < BLOCK_LINES; i++) {
    const line = lines[i];
    if (line.pid !== pid || line.tag !== tag) continue;
    if (stop(line.msg, line)) break;
    out.push(line);
  }
  return out;
}

const FRAME = /^\s*at\s/;
const MORE = /^\s*\.\.\.\s*\d+\s+more/;

function javaCrash(lines, i) {
  const head = lines[i];
  const body = block(lines, i, (msg) => /^FATAL EXCEPTION/.test(msg));
  const proc = body.map((l) => /^Process:\s*([^,\s]+),\s*PID:\s*(\d+)/.exec(l.msg)).find(Boolean);
  // Sections: the top exception and each "Caused by", with their frames
  const sections = [];
  for (const { msg } of body) {
    if (/^Process:/.test(msg) || MORE.test(msg)) continue;
    if (FRAME.test(msg)) sections.at(-1)?.frames.push(msg.trim());
    else if (!sections.length || /^Caused by:/.test(msg.trim())) sections.push({ title: msg.trim(), frames: [] });
    else sections.at(-1).title += ` ${msg.trim()}`;
  }
  return {
    kind: 'Java crash',
    line: head,
    thread: head.msg.replace(/^FATAL EXCEPTION:\s*/, '').trim(),
    process: proc?.[1],
    pid: proc ? Number(proc[2]) : head.pid,
    sections,
    used: [head, ...body],
  };
}

function anr(lines, i) {
  const head = lines[i];
  // The ANR report is one log call, so its lines share the head's timestamp; a later
  // ActivityManager line is not part of it and stays in the error table
  const body = block(lines, i, (msg, line) => /^ANR in /.test(msg) || Boolean(head.time && line.time !== head.time)).slice(0, 40);
  const m = /^ANR in\s+(\S+)(?:\s+\((.*)\))?/.exec(head.msg);
  const pid = body.map((l) => /^PID:\s*(\d+)/.exec(l.msg)).find(Boolean);
  const reason = body.find((l) => /^Reason:/.test(l.msg));
  return {
    kind: 'ANR',
    line: head,
    process: m[1],
    component: m[2],
    pid: pid ? Number(pid[1]) : undefined,
    sections: [{ title: reason ? reason.msg.trim() : 'Reason: (not in the log)', frames: [] }],
    used: [head, ...body],
  };
}

function nativeCrash(lines, i) {
  const head = lines[i];
  const body = block(lines, i, (msg) => /^\*\*\* \*\*\* \*\*\*/.test(msg));
  const who = body.map((l) => /pid:\s*(\d+),\s*tid:\s*(\d+),\s*name:\s*(.*?)\s*>>>\s*(.*?)\s*<<</.exec(l.msg)).find(Boolean);
  const signal = body.find((l) => /^signal\s+\d+/.test(l.msg.trim()));
  const abort = body.find((l) => /^Abort message:/.test(l.msg.trim()));
  const backtrace = body.filter((l) => /^\s*#\d+\s+pc\s/.test(l.msg)).map((l) => l.msg.trim());
  const title = [signal?.msg.trim() ?? 'signal: (not in the log)', abort?.msg.trim()].filter(Boolean).join('; ');
  return {
    kind: 'Native crash',
    line: head,
    process: who?.[4],
    thread: who?.[3],
    pid: who ? Number(who[1]) : undefined,
    sections: [{ title, frames: backtrace }],
    used: [head, ...body],
  };
}

// libc "Fatal signal" without a tombstone (DEBUG) block, e.g. when the log was cut
function fatalSignal(line) {
  const m = /Fatal signal\s+\d+\s+\(\w+\).*?\bpid\s+(\d+)\s+\(([^)]*)\)/.exec(line.msg);
  return {
    kind: 'Native crash',
    line,
    process: m?.[2],
    pid: m ? Number(m[1]) : line.pid,
    sections: [{ title: line.msg.trim(), frames: [] }],
    used: [line],
  };
}

// Process lifetimes per pid, so a pid Android reuses in a long capture is not mixed up
// with the app that had it before. A "Start proc" line begins a lifetime and a death line
// ends one; crash lines that name their process are hints within one.
function lifetimeIndex() {
  const marks = new Map();
  const add = (pid, n, name, kind) => {
    if (!marks.has(pid)) marks.set(pid, []);
    marks.get(pid).push({ n, name, kind });
  };
  // Per pid: the marks sorted by line, and after each mark the name it leaves in effect
  // (the lifetime's start, else its latest hint), so each lookup is a binary search
  // rather than a walk over every mark: a log with many forged crash lines for one pid
  // must not make --package quadratic.
  const sorted = new Map();
  const indexed = (pid) => {
    if (!sorted.has(pid)) {
      const list = (marks.get(pid) ?? []).slice().sort((x, y) => x.n - y.n);
      const names = [];
      let begin;
      let hint;
      for (const mark of list) {
        if (mark.kind === 'start') { begin = mark; hint = undefined; }
        else if (mark.kind === 'death') { begin = undefined; hint = undefined; }
        else hint = mark;
        names.push((begin ?? hint)?.name);
      }
      sorted.set(pid, { list, names });
    }
    return sorted.get(pid);
  };
  // The process name for `pid` at line `n`, or undefined when no line says
  const nameAt = (pid, n) => {
    const { list, names } = indexed(pid);
    // First mark at or after line n
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].n < n) lo = mid + 1;
      else hi = mid;
    }
    const next = lo;
    // Marks on line n itself count, up to a death line there
    let upto = next;
    while (upto < list.length && list[upto].n === n && list[upto].kind !== 'death') upto++;
    const name = upto > 0 ? names[upto - 1] : undefined;
    if (name !== undefined) return name;
    // Lifetime with no start line in the log: the next hint or its death line names it
    if (next < list.length) return list[next].kind === 'start' ? undefined : list[next].name;
    return undefined;
  };
  return { add, nameAt };
}

// Crashes, ANRs, process deaths, a pid -> process name map (latest name per pid) and
// nameAt(pid, line number), which follows process lifetimes
export function findEvents(lines) {
  const events = [];
  const deaths = [];
  const procs = new Map();
  const used = new Set();
  const lifetimes = lifetimeIndex();
  for (let i = 0; i < lines.length; i++) {
    const { tag, msg } = lines[i];
    let start;
    if (tag === 'AndroidRuntime' && /^FATAL EXCEPTION/.test(msg)) events.push(javaCrash(lines, i));
    else if (tag === 'ActivityManager' && /^ANR in /.test(msg)) events.push(anr(lines, i));
    else if (tag === 'DEBUG' && /^\*\*\* \*\*\* \*\*\*/.test(msg)) events.push(nativeCrash(lines, i));
    else if (tag === 'libc' && /Fatal signal/.test(msg)) events.push(fatalSignal(lines[i]));
    else if ((start = /Start proc\s+(\d+):([^/\s]+)/.exec(msg))) {
      procs.set(Number(start[1]), start[2]);
      lifetimes.add(Number(start[1]), lines[i].n, start[2], 'start');
    } else if ((start = /^Process\s+(\S+)\s+\(pid\s+(\d+)\)\s+has died/.exec(msg))) {
      deaths.push({ line: lines[i], process: start[1], pid: Number(start[2]) });
      procs.set(Number(start[2]), start[1]);
      lifetimes.add(Number(start[2]), lines[i].n, start[1], 'death');
    }
  }
  for (const event of events) {
    if (event.pid && event.process) {
      procs.set(event.pid, event.process);
      lifetimes.add(event.pid, event.line.n, event.process, 'hint');
    }
    for (const line of event.used) used.add(line.n);
  }
  // A libc line is dropped only when the next tombstone for its pid pairs with it; a later
  // crash of a reused pid whose tombstone is missing is kept
  const pending = new Map();
  const paired = new Set();
  for (const event of events) {
    if (event.kind !== 'Native crash' || !event.pid) continue;
    if (event.line.tag === 'libc') pending.set(event.pid, event);
    else if (pending.has(event.pid)) {
      paired.add(pending.get(event.pid));
      pending.delete(event.pid);
    }
  }
  const kept = events.filter((e) => !paired.has(e));
  return { events: kept, deaths, procs, used, nameAt: lifetimes.nameAt };
}

const cut = (text, max = LINE_CHARS) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const show = (text) => cut(maskLine(text));
const at = (line) => `${line.time || 'no time'} (line ${line.n})`;

function eventLines(event, number, frames) {
  const who = [
    event.process ? `process ${show(event.process)}` : 'process unknown',
    event.pid ? `pid ${event.pid}` : '',
    event.thread ? `thread ${show(event.thread)}` : '',
    event.component ? `component ${show(event.component)}` : '',
  ].filter(Boolean).join(', ');
  const out = ['', `## ${number}. ${event.kind} at ${at(event.line)}, ${who}`];
  if (!event.sections.length) out.push('(no exception lines followed)');
  for (const [s, section] of event.sections.entries()) {
    const limit = s === 0 ? frames : Math.min(frames, 4);
    out.push(show(section.title));
    for (const frame of section.frames.slice(0, limit)) out.push(`  ${show(frame)}`);
    if (section.frames.length > limit) out.push(`  … ${section.frames.length - limit} more frames`);
  }
  return out;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : word.endsWith('sh') ? 'es' : 's'}`;

export function summary(lines, { pkg, frames = 8, totalLines } = {}) {
  const { events, deaths, procs, used, nameAt } = findEvents(lines);
  const isPkg = (name) => name === pkg || Boolean(name?.startsWith(`${pkg}:`));
  const pids = pkg ? new Set([...procs].filter(([, name]) => isPkg(name)).map(([pid]) => pid)) : null;
  // A line or event is the app's when it names the app, or when its pid belonged to the
  // app at that line (not merely at some point in the capture)
  const mine = (pid, name, n) => !pkg || isPkg(name) || (pid !== undefined && isPkg(nameAt(pid, n)));
  // Pids the app ever had, including names known only from lifetimes
  if (pids) for (const line of lines) if (!pids.has(line.pid) && isPkg(nameAt(line.pid, line.n))) pids.add(line.pid);
  const shownEvents = events.filter((e) => mine(e.pid, e.process, e.line.n));
  const count = (kind) => shownEvents.filter((e) => e.kind === kind).length;

  const head = [`Logcat: ${totalLines ?? lines.length} lines, ${lines.length} parsed as log lines.`];
  if (lines.length) head[0] += ` From ${lines[0].time || '-'} to ${lines.at(-1).time || '-'}.`;
  head.push(`Found: ${plural(count('Java crash'), 'Java crash')}, ${plural(count('ANR'), 'ANR')}, ${plural(count('Native crash'), 'native crash')}.`);
  if (pkg) {
    const list = [...pids].sort((a, b) => a - b);
    head.push(list.length
      ? `Package ${show(pkg)}: pids ${list.join(', ')}.`
      : `Package ${show(pkg)}: no process start, crash or death line names it; crashes are matched by name only and the error table shows all processes.`);
  }
  if (!lines.length) head.push('No log lines recognized: export with `adb logcat -d -v threadtime` (the default format).');

  const out = [...head];
  const listed = shownEvents.slice(-MAX_EVENTS);
  if (shownEvents.length > listed.length) out.push(`${shownEvents.length - listed.length} older events not listed.`);
  listed.forEach((event, i) => out.push(...eventLines(event, shownEvents.length - listed.length + i + 1, frames)));

  if (pkg) {
    const died = deaths.filter((d) => mine(d.pid, d.process, d.line.n));
    if (died.length) {
      out.push('', '## Process deaths');
      for (const d of died.slice(-MAX_EVENTS)) out.push(`- ${at(d.line)}: ${show(d.line.msg)}`);
    }
  } else if (deaths.length) {
    out.push('', `${plural(deaths.length, 'process death')} not listed (--package lists the app's).`);
  }

  // Error lines by tag, outside the events above
  const filterPids = pids && pids.size ? pids : null;
  const byTag = new Map();
  for (const line of lines) {
    if (!/[EFA]/.test(line.level) || used.has(line.n)) continue;
    if (filterPids && !isPkg(nameAt(line.pid, line.n))) continue;
    const entry = byTag.get(line.tag) ?? { count: 0, first: line };
    entry.count++;
    byTag.set(line.tag, entry);
  }
  const tags = [...byTag].sort((a, b) => b[1].count - a[1].count);
  out.push('', '## Error lines by tag (E and F, outside the events above)');
  if (!tags.length) out.push('(none)');
  else {
    out.push('| Tag | Count | First at | First message |', '| --- | --- | --- | --- |');
    for (const [tag, { count: n, first }] of tags.slice(0, 15)) {
      const cell = (text, max) => cut(maskLine(text), max).replace(/\|/g, '\\|');
      out.push(`| ${cell(tag, 40)} | ${n} | ${at(first)} | ${cell(first.msg, 160)} |`);
    }
    if (tags.length > 15) out.push(`${tags.length - 15} more tags not listed.`);
  }
  return out.join('\n');
}

// Reads only a .txt, .log or .logcat file of at most MAX_BYTES
export function readLog(path) {
  if (!EXTENSIONS.includes(extname(path).toLowerCase())) throw new Error(`only ${EXTENSIONS.join(', ')} files are read`);
  const { size } = statSync(path);
  if (size > MAX_BYTES) throw new Error(`file is ${(size / 1024 ** 2).toFixed(0)} MB; the limit is ${MAX_BYTES / 1024 ** 2} MB`);
  const text = decodeLog(readFileSync(path));
  return { lines: parseLog(text), totalLines: text.split(/\r?\n/).length };
}

// Filesystem errors carry the path in err.message, so they get fixed messages instead
const FS_ERRORS = {
  ENOENT: 'file not found',
  ENOTDIR: 'file not found',
  EACCES: 'file cannot be read (permission denied)',
  EPERM: 'file cannot be read (permission denied)',
  EISDIR: 'the path is a folder, not a file',
  ELOOP: 'file cannot be read (too many symbolic links)',
};
export function errorMessage(err) {
  if (err?.code) return FS_ERRORS[err.code] ?? `file cannot be read (${err.code})`;
  return err?.message ?? String(err);
}

export function parseArgs(argv) {
  const options = { frames: 8 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--frames') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error('--frames needs a whole number of 1 or more');
      options.frames = value;
    } else if (arg === '--package') {
      const value = argv[++i];
      if (!value || !/^[A-Za-z][\w.]*(:[\w.]+)?$/.test(value)) throw new Error('--package needs an app package name such as com.example.app');
      options.pkg = value;
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (options.file) throw new Error('give one logcat file');
    else options.file = arg;
  }
  if (!options.file) throw new Error('usage: node scripts/logcat-summary.mjs <file> [--package NAME] [--frames N]');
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
    const { lines, totalLines } = readLog(options.file);
    console.log(summary(lines, { ...options, totalLines }));
  } catch (err) {
    console.log(`ERROR: ${errorMessage(err)}`);
    process.exit(1);
  }
}
