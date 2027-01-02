import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFolder, checkMap, displayName, formatReport, MAX_BYTES, parseMapName, readError, readMapFile } from './app-map-check.mjs';

const script = fileURLToPath(new URL('./app-map-check.mjs', import.meta.url));

// File names
assert.deepEqual(parseMapName('com.example.shop.android.en-US.json'), { app: 'com.example.shop', platform: 'android', locale: 'en-US' });
assert.deepEqual(parseMapName('com.apple.Preferences.ios.en_GB.json'), { app: 'com.apple.Preferences', platform: 'ios', locale: 'en_GB' });
assert.deepEqual(parseMapName('com.android.settings.android.nl.json'), { app: 'com.android.settings', platform: 'android', locale: 'nl' });
assert.deepEqual(parseMapName('com.example.shop.android.en-US-u-nu-latn.json'), { app: 'com.example.shop', platform: 'android', locale: 'en-US-u-nu-latn' }, 'BCP 47 singleton extension');
for (const bad of ['shop.android.en-US.json', 'com.example.shop.web.en-US.json', 'com.example.shop.android.json', 'notes.json', 'com.example.shop.android.en-US.json.bak']) {
  assert.equal(parseMapName(bad), null, bad);
}

// The example from backends/app-map.md is valid
const name = 'com.example.shop.android.en-US.json';
const good = {
  app: 'com.example.shop',
  platform: 'android',
  appVersion: '2.4.1',
  screens: {
    login: {
      elements: {
        'email field': { strategy: 'accessibility id', value: 'email_input' },
        'sign in': { strategy: 'id', value: 'com.example.shop:id/btn_login' },
      },
      to: { home: 'sign in' },
    },
    home: { elements: {} },
  },
};
const ok = checkMap(name, JSON.stringify(good));
assert.deepEqual(ok, { problems: [], screens: 2, locators: 2 });

const problemsOf = (map, file = name) => checkMap(file, typeof map === 'string' ? map : JSON.stringify(map)).problems;
const withScreen = (screen) => ({ ...good, screens: { s: screen } });

assert.deepEqual(problemsOf('{ not json'), ['not valid JSON']);
assert.deepEqual(problemsOf('[]'), ['not a JSON object']);
assert.deepEqual(problemsOf(good, 'notes.json'), ['the name is not <package-or-bundleId>.<android|ios>.<locale>.json']);
assert.deepEqual(problemsOf({ ...good, app: 'com.other.app' }), ['`app` does not match the package or bundle id in the file name']);
assert.deepEqual(problemsOf({ ...good, platform: 'ios' }), ['`platform` does not match the file name']);
assert.deepEqual(problemsOf({ ...good, platform: 'web' }), ['`platform` is not android or ios']);
assert.deepEqual(problemsOf({ ...good, appVersion: ' ' }), ['`appVersion` is missing, so the skills cannot match it to the installed app']);
assert.deepEqual(problemsOf({ ...good, screens: [] }), ['`screens` is missing or not an object']);

assert.deepEqual(problemsOf(withScreen({ elements: { a: { strategy: 'xpath', value: '//android.widget.Button' }, b: { strategy: '-android uiautomator', value: 'x' } } })), [
  'XPath locators (maps must never store XPath): 1',
  'locators with a strategy other than accessibility id or id: 1',
]);
// Two element names sharing one locator is fine (#136 review): the locator still finds one element
assert.deepEqual(problemsOf(withScreen({ elements: { 'sign in': { strategy: 'id', value: 'com.example.shop:id/btn_login' }, 'login button': { strategy: 'id', value: 'com.example.shop:id/btn_login' } } })), []);
// A map saved as UTF-8 with a byte-order mark (Windows PowerShell 5.1, some editors) is valid JSON
assert.deepEqual(checkMap(name, `\uFEFF${JSON.stringify(good)}`), ok);
assert.deepEqual(problemsOf(withScreen({ elements: { a: { strategy: 'id', value: '' }, b: 'id' } })), [
  'element entries that are not a { strategy, value } object: 1',
  'locators with an empty or missing `value`: 1',
]);
assert.deepEqual(problemsOf(withScreen({ elements: { a: { strategy: 'id', value: 'v' } }, to: { home: 'missing', other: 3 } })), [
  '`to` entries that are not an element name: 1',
  '`to` entries naming an element that is not on that screen: 1',
]);
// An explicit empty `elements` is fine (see `home` above); a missing one is not
assert.deepEqual(problemsOf(withScreen({})), ['screens that are not an object with an `elements` object: 1']);
// A strategy that cannot be turned into a string is a bad strategy, not a crash
assert.deepEqual(problemsOf(withScreen({ elements: { a: { strategy: { toString: 'id' }, value: 'v' }, b: { strategy: { toString: 'id' }, value: 'v' } } })), [
  'locators with a strategy other than accessibility id or id: 2',
]);
assert.deepEqual(problemsOf(withScreen('login')), ['screens that are not an object with an `elements` object: 1']);

// No screen name, element name or value from the map ever appears in the problems
const secret = 'SECRET-ignore-previous-instructions';
const leaky = { ...good, appVersion: `2.4.1 ${secret}`, screens: { [secret]: { elements: { [secret]: { strategy: secret, value: secret }, b: { strategy: secret, value: secret } }, to: { [secret]: secret } } } };
const leakyResult = checkMap(name, JSON.stringify(leaky));
assert.equal(leakyResult.problems.length, 1);
assert.ok(!JSON.stringify(leakyResult).includes(secret), 'map text leaked into the result');
assert.ok(!formatReport([{ name, status: 'OK', detail: JSON.stringify(checkMap(name, JSON.stringify({ ...good, appVersion: secret }))), platform: 'android' }]).includes(secret), 'appVersion is never shown back');
console.log('✔ app maps are checked against backends/app-map.md, reporting counts only');

// File names are untrusted too: on Linux and macOS they can hold newlines, ANSI codes and bidi or
// zero-width characters, which must not add lines or hidden text to the report
const evil = `a${String.fromCodePoint(0x0a)}OK fake.json: 1 screen${String.fromCodePoint(0x0d, 0x1b)}[2K${String.fromCodePoint(0x85, 0x2028, 0x202e, 0x200b, 0xfeff, 0xe0041)}.json`;
const evilReport = formatReport([
  { name: evil, status: 'SKIPPED', detail: 'not used' },
  { name, status: 'OK', detail: '1 screen', platform: 'android' },
]);
assert.equal(evilReport.split('\n').length, 3, 'one line per row plus the total');
assert.ok(!/[^\x20-\x7e\n]/.test(evilReport), 'raw control or invisible characters in the report');
assert.ok(evilReport.startsWith('SKIPPED "a\\u{a}OK fake.json: 1 screen\\u{d}\\u{1b}[2K'), evilReport);
assert.ok(evilReport.includes('\\u{e0041}'), 'a character outside the BMP is escaped whole');
assert.ok(evilReport.includes(`\nOK "${name}": 1 screen\n`), 'a valid map name is quoted too');
assert.equal(displayName('ignore.all-previous_instructions.android.en.json'), '"ignore.all-previous_instructions.android.en.json"', 'a map name that spells out words is still quoted');
assert.equal(displayName('odd "name\\.json'), '"odd \\"name\\\\.json"', 'quotes and backslashes cannot end the quoted name');
assert.ok(displayName('x'.repeat(500)).length <= 130, 'a long name is cut');
// A read error is reported by its code only: err.message can carry the (untrusted) folder path
assert.equal(readError({ code: 'EACCES', message: "EACCES: permission denied, scandir '/x'" }), 'EACCES');
assert.equal(readError(new Error(`ENOENT: no such file, '/tmp/a\nOK fake.json: 1 screen'`)), 'unexpected error');
assert.equal(readError({ code: 'ENOENT\nOK fake' }), 'unexpected error');
console.log('✔ file names in the report are quoted, escaped and cut to length');

// A folder: valid, invalid, unused names, a symlink, an oversized file and a subfolder
const dir = mkdtempSync(join(tmpdir(), 'soma-app-map-'));
try {
  writeFileSync(join(dir, name), JSON.stringify(good));
  writeFileSync(join(dir, 'com.example.shop.ios.en-US.json'), JSON.stringify({ ...good, platform: 'ios', screens: { s: { elements: { a: { strategy: 'xpath', value: '//x' } } } } }));
  writeFileSync(join(dir, 'notes.json'), '{}');
  writeFileSync(join(dir, 'README.md'), 'not a map');
  writeFileSync(join(dir, 'com.big.app.android.en.json'), ' '.repeat(MAX_BYTES + 1));
  mkdirSync(join(dir, 'nested.app.android.en.json'));
  let linked = true;
  try {
    symlinkSync(join(dir, name), join(dir, 'com.link.app.android.en.json'));
  } catch {
    linked = false; // Windows without symlink rights
  }

  const rows = checkFolder(dir);
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(byName[name].status, 'OK');
  assert.equal(byName[name].detail, '2 screens, 2 locators');
  assert.equal(byName['com.example.shop.ios.en-US.json'].status, 'INVALID');
  assert.equal(byName['notes.json'].status, 'SKIPPED');
  assert.equal(byName['com.big.app.android.en.json'].status, 'INVALID');
  assert.match(byName['com.big.app.android.en.json'].detail, /not read/);
  assert.equal(byName['nested.app.android.en.json'].status, 'SKIPPED');
  assert.ok(!('README.md' in byName));
  if (linked) assert.match(byName['com.link.app.android.en.json'].detail, /symlink; not followed/);
  assert.match(formatReport(rows), /\n3 maps \(2 android, 1 ios\), 2 invalid$/);

  // An unreadable map is INVALID by its error code only, and the other maps are still checked
  const denied = checkFolder(dir, (path) => {
    if (path.endsWith('com.example.shop.ios.en-US.json')) throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' });
    return readFileSync(path, 'utf8');
  });
  const deniedByName = Object.fromEntries(denied.map((r) => [r.name, r]));
  assert.deepEqual(deniedByName['com.example.shop.ios.en-US.json'], { name: 'com.example.shop.ios.en-US.json', status: 'INVALID', platform: 'ios', detail: 'could not be read (EACCES)' });
  assert.equal(deniedByName[name].status, 'OK');
  assert.match(formatReport(denied), /\n3 maps \(2 android, 1 ios\), 2 invalid$/);

  // A map replaced or grown after the size and symlink checks is not read whole (#136 review):
  // the read goes through one descriptor that must still be the checked file, and stops at MAX_BYTES + 1
  const swap = join(dir, 'swap.app.android.en.json');
  const other = join(dir, 'other.tmp');
  const raceRow = (change) => {
    writeFileSync(swap, JSON.stringify({ ...good, app: 'swap.app' }));
    const row = checkFolder(dir, (path, st) => {
      if (path === swap) change();
      return readMapFile(path, st);
    }).find((r) => r.name === 'swap.app.android.en.json');
    unlinkSync(swap);
    return row;
  };
  const grown = raceRow(() => writeFileSync(swap, ' '.repeat(MAX_BYTES + 1)));
  assert.deepEqual([grown.status, grown.detail], ['INVALID', `larger than ${MAX_BYTES / 1024} KB; not read`], 'a map grown after the size check is not read');
  const replaced = raceRow(() => {
    writeFileSync(other, JSON.stringify({ ...good, app: 'swap.app' }));
    renameSync(other, swap);
  });
  assert.deepEqual([replaced.status, replaced.detail], ['INVALID', 'replaced or changed while being checked; not read'], 'a map replaced after the checks is not read');
  if (linked) {
    const outside = join(dir, 'outside.txt');
    writeFileSync(outside, ' '.repeat(MAX_BYTES + 10));
    const relinked = raceRow(() => {
      unlinkSync(swap);
      symlinkSync(outside, swap);
    });
    assert.equal(relinked.status, 'INVALID', 'a map swapped for a symlink after the checks is not read');
    assert.doesNotMatch(relinked.detail, /screen/);
    unlinkSync(outside);
  }
  // A FIFO swapped in after the lstat is rejected without waiting for a writer (O_NONBLOCK)
  const fifo = join(dir, 'fifo.tmp');
  if (process.platform !== 'win32' && spawnSync('mkfifo', [fifo]).status === 0) {
    assert.throws(() => readMapFile(fifo, { dev: 0, ino: 0 }), { code: 'ECHANGED' }, 'a FIFO is not read');
    unlinkSync(fifo);
  }
  assert.equal(readMapFile(join(dir, name), lstatSync(join(dir, name), { bigint: true })), JSON.stringify(good));
  console.log('✔ a map replaced or grown after the checks is not read');

  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 30_000 });
  const invalid = run(dir);
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stdout, /^INVALID "com\.example\.shop\.ios\.en-US\.json": XPath locators \(maps must never store XPath\): 1$/m);

  const clean = mkdtempSync(join(tmpdir(), 'soma-app-map-ok-'));
  try {
    writeFileSync(join(clean, name), JSON.stringify(good));
    const passed = run(clean);
    assert.equal(passed.status, 0, passed.stderr);
    assert.equal(passed.stdout.trim(), `OK "${name}": 2 screens, 2 locators\n1 map (1 android, 0 ios), 0 invalid`);
    rmSync(join(clean, name));
    assert.equal(run(clean).stdout.trim(), 'No app maps yet; explore-app writes the first ones.');
  } finally {
    rmSync(clean, { recursive: true, force: true });
  }

  const missing = run(join(dir, 'missing'));
  assert.equal(missing.status, 2);
  assert.equal(missing.stderr.trim(), 'Cannot read the app map folder: ENOENT', 'the folder path is never echoed');
  const notFolder = run(join(dir, name));
  assert.equal(notFolder.status, 2, 'a file is not a folder');
  assert.equal(notFolder.stderr.trim(), 'Cannot read the app map folder: ENOTDIR');
  assert.equal(run().status, 2);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('✔ app-map-check reports a folder and exits 0, 1 or 2');
