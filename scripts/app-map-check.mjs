// Checks the app map files in a folder against the format in backends/app-map.md, so a map that
// explore-app wrote wrongly (an XPath locator, a duplicate locator, a file named for another app)
// is found before a run quietly ignores or misuses it.
//
// Usage: node scripts/app-map-check.mjs <folder>
//
// The maps are data: this prints only file names, counts and fixed rule messages, never a
// screen name, element name, locator value or `appVersion` from a map, so text in a map
// never reaches the session that runs the check. Every file name is printed quoted and escaped.
// It reads only regular `*.json` files directly in the folder (no subfolders, no symlinks) and
// changes nothing. Exit 0 when every map is valid, 1 when one is not, 2 when the folder cannot be read.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STRATEGIES = ['accessibility id', 'id'];
export const MAX_BYTES = 1024 * 1024;
const MAX_NAME = 120;

// <package-or-bundleId>.<android|ios>.<locale>.json
const NAME = /^([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+)\.(android|ios)\.([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8})*)\.json$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// { app, platform, locale } from a file name, or null when the skills do not use the file
export function parseMapName(name) {
  const m = NAME.exec(name);
  return m ? { app: m[1], platform: m[2], locale: m[3] } : null;
}

// { problems: [string], screens, locators }; problems use fixed wording and counts only
export function checkMap(name, text) {
  const parsed = parseMapName(name);
  const result = { problems: [], screens: 0, locators: 0 };
  const problem = (message) => result.problems.push(message);
  if (!parsed) {
    problem('the name is not <package-or-bundleId>.<android|ios>.<locale>.json');
    return result;
  }
  let map;
  try {
    map = JSON.parse(text);
  } catch {
    problem('not valid JSON');
    return result;
  }
  if (!isObject(map)) {
    problem('not a JSON object');
    return result;
  }

  if (typeof map.app !== 'string' || !map.app) problem('`app` is missing');
  else if (map.app !== parsed.app) problem('`app` does not match the package or bundle id in the file name');
  if (map.platform !== 'android' && map.platform !== 'ios') problem('`platform` is not android or ios');
  else if (map.platform !== parsed.platform) problem('`platform` does not match the file name');
  if (typeof map.appVersion !== 'string' || !map.appVersion.trim()) problem('`appVersion` is missing, so the skills cannot match it to the installed app');
  if (!isObject(map.screens)) {
    problem('`screens` is missing or not an object');
    return result;
  }

  const counts = { badScreen: 0, badEntry: 0, badStrategy: 0, xpath: 0, emptyValue: 0, duplicate: 0, badTo: 0, toMissing: 0 };
  for (const screen of Object.values(map.screens)) {
    result.screens += 1;
    if (!isObject(screen) || !isObject(screen.elements)) {
      counts.badScreen += 1;
      continue;
    }
    const { elements } = screen;
    const seen = new Set();
    for (const entry of Object.values(elements)) {
      if (!isObject(entry)) {
        counts.badEntry += 1;
        continue;
      }
      result.locators += 1;
      if (!STRATEGIES.includes(entry.strategy)) {
        if (typeof entry.strategy === 'string' && /xpath/i.test(entry.strategy)) counts.xpath += 1;
        else counts.badStrategy += 1;
      }
      if (typeof entry.value !== 'string' || !entry.value.trim()) {
        counts.emptyValue += 1;
        continue;
      }
      // A non-string strategy is already counted above, and may not convert to a string
      if (typeof entry.strategy !== 'string') continue;
      const key = `${entry.strategy}\u0000${entry.value}`;
      if (seen.has(key)) counts.duplicate += 1;
      seen.add(key);
    }
    if (screen.to === undefined) continue;
    if (!isObject(screen.to)) {
      counts.badTo += 1;
      continue;
    }
    for (const via of Object.values(screen.to)) {
      if (typeof via !== 'string') counts.badTo += 1;
      else if (!Object.hasOwn(elements, via)) counts.toMissing += 1;
    }
  }

  const report = [
    [counts.badScreen, 'screens that are not an object with an `elements` object'],
    [counts.badEntry, 'element entries that are not a { strategy, value } object'],
    [counts.xpath, 'XPath locators (maps must never store XPath)'],
    [counts.badStrategy, `locators with a strategy other than ${STRATEGIES.join(' or ')}`],
    [counts.emptyValue, 'locators with an empty or missing `value`'],
    [counts.duplicate, 'locators that repeat another on the same screen, so neither is unique'],
    [counts.badTo, '`to` entries that are not an element name'],
    [counts.toMissing, '`to` entries naming an element that is not on that screen'],
  ];
  for (const [n, label] of report) if (n) problem(`${label}: ${n}`);
  return result;
}

// Reads a map that lstat found to be a regular file, through one descriptor: it is opened without
// following a symlink where the OS allows it (O_NOFOLLOW; not on Windows), must still be the same
// regular file (device and inode) as the lstat result, and is read up to MAX_BYTES + 1 bytes only.
// So a file replaced (by a symlink or another file) or grown after the lstat is never read whole.
// Throws an error with code ECHANGED or EFBIG for those, or the open/read error.
export function readMapFile(path, expected) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== BigInt(expected.dev) || st.ino !== BigInt(expected.ino)) {
      throw Object.assign(new Error('the file changed while being checked'), { code: 'ECHANGED' });
    }
    const buf = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < buf.length) {
      const n = readSync(fd, buf, length, buf.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length > MAX_BYTES) throw Object.assign(new Error('the file is too large'), { code: 'EFBIG' });
    return buf.toString('utf8', 0, length);
  } finally {
    closeSync(fd);
  }
}

// [{ name, status: 'OK' | 'INVALID' | 'SKIPPED', detail, platform }] for the folder's *.json files.
// A file that cannot be read (EACCES, removed meanwhile) is reported as INVALID by its error code,
// and the other maps are still checked. read(path, lstat) is replaceable for the tests.
export function checkFolder(dir, read = readMapFile) {
  const rows = [];
  for (const name of readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
    const path = join(dir, name);
    const parsed = parseMapName(name);
    const unreadable = (err) => ({ name, status: 'INVALID', platform: parsed?.platform, detail: `could not be read (${readError(err)})` });
    let stat;
    try {
      stat = lstatSync(path, { bigint: true });
    } catch (err) {
      rows.push(parsed ? unreadable(err) : { name, status: 'SKIPPED', detail: `could not be read (${readError(err)})` });
      continue;
    }
    if (!stat.isFile()) {
      rows.push({ name, status: 'SKIPPED', detail: stat.isSymbolicLink() ? 'a symlink; not followed' : 'not a regular file' });
      continue;
    }
    if (!parsed) {
      rows.push({ name, status: 'SKIPPED', detail: 'not named <package-or-bundleId>.<android|ios>.<locale>.json, so the skills do not use it' });
      continue;
    }
    const tooLarge = { name, status: 'INVALID', platform: parsed.platform, detail: `larger than ${MAX_BYTES / 1024} KB; not read` };
    if (stat.size > BigInt(MAX_BYTES)) {
      rows.push(tooLarge);
      continue;
    }
    let text;
    try {
      text = read(path, stat);
    } catch (err) {
      if (err?.code === 'EFBIG') rows.push(tooLarge);
      else if (err?.code === 'ECHANGED') rows.push({ name, status: 'INVALID', platform: parsed.platform, detail: 'replaced or changed while being checked; not read' });
      else rows.push(unreadable(err));
      continue;
    }
    const r = checkMap(name, text);
    const counts = `${plural(r.screens, 'screen')}, ${plural(r.locators, 'locator')}`;
    rows.push(r.problems.length
      ? { name, status: 'INVALID', platform: parsed.platform, detail: r.problems.join('; ') }
      : { name, status: 'OK', platform: parsed.platform, detail: counts });
  }
  return rows;
}

// A file name for the report. Every name is untrusted text, a valid map name too (it can still spell
// out words): cut to length, quoted, and with everything but printable ASCII escaped, so it cannot
// add a line, a fake status or hidden text, and always reads as a quoted name.
export function displayName(name) {
  let shown = '';
  for (const c of name) {
    const safe = c === '"' || c === '\\' ? `\\${c}` : /^[\x20-\x7e]$/.test(c) ? c : `\\u{${c.codePointAt(0).toString(16)}}`;
    if (shown.length + safe.length > MAX_NAME) return `"${shown}..."`;
    shown += safe;
  }
  return `"${shown}"`;
}

export function formatReport(rows) {
  const maps = rows.filter((r) => r.platform);
  const perPlatform = ['android', 'ios'].map((p) => `${maps.filter((r) => r.platform === p).length} ${p}`).join(', ');
  const lines = rows.map((r) => `${r.status} ${displayName(r.name)}: ${r.detail}`);
  lines.push(maps.length ? `${plural(maps.length, 'map')} (${perPlatform}), ${rows.filter((r) => r.status === 'INVALID').length} invalid` : 'No app maps yet; explore-app writes the first ones.');
  return lines.join('\n');
}

// Why the folder or a file could not be read: a Node error code such as ENOENT, never err.message, which can
// carry the folder path (untrusted text that may hold newlines on Linux and macOS)
export function readError(err) {
  return typeof err?.code === 'string' && /^E[A-Z0-9_]{1,30}$/.test(err.code) ? err.code : 'unexpected error';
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
  const dir = process.argv[2];
  if (!dir || process.argv.length > 3) {
    console.error('Usage: node scripts/app-map-check.mjs <folder>');
    process.exit(2);
  }
  let rows;
  try {
    if (!statSync(dir).isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });
    rows = checkFolder(dir);
  } catch (err) {
    console.error(`Cannot read the app map folder: ${readError(err)}`);
    process.exit(2);
  }
  console.log(formatReport(rows));
  process.exit(rows.some((r) => r.status === 'INVALID') ? 1 : 0);
}
