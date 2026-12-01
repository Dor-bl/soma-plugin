// Checks the app map files in a folder against the format in backends/app-map.md, so a map that
// explore-app wrote wrongly (an XPath locator, a duplicate locator, a file named for another app)
// is found before a run quietly ignores or misuses it.
//
// Usage: node scripts/app-map-check.mjs <folder>
//
// The maps are data: this prints only file names, counts and fixed rule messages, never a
// screen name, element name or locator value from a map, so text in a map never reaches the
// session that runs the check. A file name that is not a map name is printed quoted and escaped.
// It reads only regular `*.json` files directly in the folder (no subfolders, no symlinks) and
// changes nothing. Exit 0 when every map is valid, 1 when one is not, 2 when the folder cannot be read.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STRATEGIES = ['accessibility id', 'id'];
export const MAX_BYTES = 1024 * 1024;
const MAX_NAME = 120;

// <package-or-bundleId>.<android|ios>.<locale>.json
const NAME = /^([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+)\.(android|ios)\.([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*)\.json$/;
// Shown back only when it looks like a version, so a map cannot put free text in the report
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// { app, platform, locale } from a file name, or null when the skills do not use the file
export function parseMapName(name) {
  const m = NAME.exec(name);
  return m ? { app: m[1], platform: m[2], locale: m[3] } : null;
}

// { problems: [string], screens, locators, appVersion }; problems use fixed wording and counts only
export function checkMap(name, text) {
  const parsed = parseMapName(name);
  const result = { problems: [], screens: 0, locators: 0, appVersion: null };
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
  else if (VERSION.test(map.appVersion)) result.appVersion = map.appVersion;
  if (!isObject(map.screens)) {
    problem('`screens` is missing or not an object');
    return result;
  }

  const counts = { badScreen: 0, badEntry: 0, badStrategy: 0, xpath: 0, emptyValue: 0, duplicate: 0, badTo: 0, toMissing: 0 };
  for (const screen of Object.values(map.screens)) {
    result.screens += 1;
    if (!isObject(screen) || (screen.elements !== undefined && !isObject(screen.elements))) {
      counts.badScreen += 1;
      continue;
    }
    const elements = screen.elements ?? {};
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

// [{ name, status: 'OK' | 'INVALID' | 'SKIPPED', detail, platform }] for the folder's *.json files
export function checkFolder(dir) {
  const rows = [];
  for (const name of readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    const parsed = parseMapName(name);
    if (!stat.isFile()) {
      rows.push({ name, status: 'SKIPPED', detail: stat.isSymbolicLink() ? 'a symlink; not followed' : 'not a regular file' });
      continue;
    }
    if (!parsed) {
      rows.push({ name, status: 'SKIPPED', detail: 'not named <package-or-bundleId>.<android|ios>.<locale>.json, so the skills do not use it' });
      continue;
    }
    if (stat.size > MAX_BYTES) {
      rows.push({ name, status: 'INVALID', platform: parsed.platform, detail: `larger than ${MAX_BYTES / 1024} KB; not read` });
      continue;
    }
    const r = checkMap(name, readFileSync(path, 'utf8'));
    const counts = `${plural(r.screens, 'screen')}, ${plural(r.locators, 'locator')}${r.appVersion ? `, appVersion ${r.appVersion}` : ''}`;
    rows.push(r.problems.length
      ? { name, status: 'INVALID', platform: parsed.platform, detail: r.problems.join('; ') }
      : { name, status: 'OK', platform: parsed.platform, detail: counts });
  }
  return rows;
}

// A file name for the report. A valid map name is printed as is (NAME allows only letters, digits,
// dots, dashes and underscores). Any other name is untrusted text: cut to length, quoted, and with
// everything but printable ASCII escaped, so it cannot add a line, a fake status or hidden text.
export function displayName(name) {
  if (name.length <= MAX_NAME && parseMapName(name)) return name;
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
    if (!statSync(dir).isDirectory()) throw new Error('not a folder');
    rows = checkFolder(dir);
  } catch (err) {
    console.error(`Cannot read the app map folder: ${err.code ?? err.message}`);
    process.exit(2);
  }
  console.log(formatReport(rows));
  process.exit(rows.some((r) => r.status === 'INVALID') ? 1 : 0);
}
