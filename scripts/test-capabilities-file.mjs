// Tests the launcher's capabilities file check (capabilities-file.mjs): a leading ~ is expanded and a relative
// path flagged; missing, unreadable, invalid, BOM or UTF-16, flat (keys outside the platform sections), over-shared and
// in-repository files are reported, and no message carries the path or contents.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilitiesFileProblems, capabilitiesPath, encodingProblem, insideGitRepository, layoutProblems } from './capabilities-file.mjs';

const dir = mkdtempSync(join(tmpdir(), 'soma-caps-'));
const secret = 'sk_live_SECRET123';
// Permission bits are injected through `stat` instead of set with chmod: on Windows chmod
// cannot make a file owner-only, so real modes would fail the POSIX cases there.
const modes = new Map();
const file = (name, text, mode = 0o600) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  modes.set(path, mode);
  return path;
};
const stat = (path) => {
  const info = statSync(path);
  if (!modes.has(path)) return info;
  return { isFile: () => info.isFile(), mode: (info.mode & ~0o777) | modes.get(path) };
};
// Only `.git` entries made by this test count, so a repository around the temp folder
// (or a CI checkout) cannot change the results.
const exists = (path) => path.startsWith(dir) && existsSync(path);
const posix = (path) => capabilitiesFileProblems(path, { platform: 'linux', stat, exists });
const leaks = (problems, path) => problems.some((p) => p.includes(path) || p.includes(secret) || p.includes(dir));

try {
  // A private, valid file has no problems
  const good = file('good.json', JSON.stringify({ android: { 'bstack:options': { accessKey: secret } }, ios: {} }));
  assert.deepEqual(posix(good), []);
  // An empty object, and each section alone, are fine too
  for (const parsed of [{}, { android: {} }, { ios: { 'appium:udid': 'x' } }, { general: {} }]) {
    assert.deepEqual(layoutProblems(parsed), [], JSON.stringify(parsed));
  }

  // A flat file is valid JSON, but appium-mcp reads only the platform sections, so its keys
  // would be ignored without a word; so would keys next to a section
  const flat = file('flat.json', JSON.stringify({ platformName: 'Android', 'bstack:options': { accessKey: secret } }));
  assert.equal(posix(flat).length, 1);
  assert.match(posix(flat)[0], /keys outside its "android", "ios" and "general" sections; appium-mcp ignores them/);
  assert.equal(layoutProblems({ android: {}, [`${secret}:options`]: {} }).length, 1);
  // Section names are case-sensitive in appium-mcp
  assert.equal(layoutProblems({ Android: {} }).length, 1);
  // A section that is not an object; only the fixed section name is quoted
  const badSection = file('bad-section.json', JSON.stringify({ android: secret, ios: [] }));
  assert.deepEqual(posix(badSection), [
    'capabilities file\'s "android" section is not a JSON object; appium-mcp cannot use it',
    'capabilities file\'s "ios" section is not a JSON object; appium-mcp cannot use it',
  ]);
  assert.match(layoutProblems({ general: null })[0], /"general" section is not a JSON object/);

  // A UTF-8 byte order mark, or UTF-16 text (with or without its BOM): appium-mcp reads the
  // file as UTF-8 and JSON.parse rejects it, so it gets its own message instead of "not valid JSON"
  const body = JSON.stringify({ android: { 'bstack:options': { accessKey: secret } } });
  const bomMessage = 'capabilities file starts with a byte order mark (BOM); appium-mcp cannot parse it and will start without it, so save it as UTF-8 without BOM';
  const utf16Message = 'capabilities file looks like UTF-16 text; appium-mcp reads it as UTF-8 and will start without it, so save it as UTF-8';
  const bom = file('bom.json', `\uFEFF${body}`);
  assert.throws(() => JSON.parse(readFileSync(bom, 'utf8')), SyntaxError, 'Node keeps the BOM, so appium-mcp cannot parse it');
  assert.deepEqual(posix(bom), [bomMessage]);
  const utf16le = file('utf16le.json', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]));
  const utf16noBom = file('utf16-nobom.json', Buffer.from(body, 'utf16le'));
  const utf16be = file('utf16be.json', Buffer.from(`\uFEFF${body}`, 'utf16le').swap16());
  for (const path of [utf16le, utf16noBom, utf16be]) assert.deepEqual(posix(path), [utf16Message], path);
  // Plain UTF-8 with non-ASCII text, and a BOM-like character later in the file, are fine
  assert.equal(encodingProblem(JSON.stringify({ android: { 'appium:deviceName': 'Pixel – ß ✓', note: '\uFEFF' } })), null);
  // The encoding problem replaces the JSON one and adds to the others
  assert.equal(posix(file('bom-shared.json', `\uFEFF${body}`, 0o644)).length, 2);

  // Missing
  const missing = join(dir, 'missing.json');
  assert.deepEqual(posix(missing), ['capabilities file not found; appium-mcp will start without it']);

  // A folder instead of a file
  const folder = join(dir, 'folder.json');
  mkdirSync(folder);
  assert.match(posix(folder)[0], /does not point to a file/);

  // Invalid JSON, a JSON value that is not an object, and an empty file
  const broken = file('broken.json', `{"accessKey": "${secret}",}`);
  assert.deepEqual(posix(broken), ['capabilities file is not a valid JSON object; appium-mcp will start without it']);
  for (const text of ['[]', 'null', '"x"', '']) {
    assert.match(posix(file('value.json', text))[0], /not a valid JSON object/, JSON.stringify(text));
  }

  // Readable by group or others on macOS and Linux, not checked on Windows
  const shared = file('shared.json', '{}', 0o644);
  assert.equal(posix(shared).length, 1);
  assert.match(posix(shared)[0], /other users of this machine; restrict it to your account \(chmod 600\)/);
  assert.deepEqual(capabilitiesFileProblems(shared, { platform: 'win32', exists }), []);
  // Both problems at once
  assert.equal(posix(file('both.json', 'nope', 0o640)).length, 2);

  // Errors other than "not found" (permissions, I/O) are reported without their message
  const denied = Object.assign(new Error(`EACCES: permission denied, stat '${good}'`), { code: 'EACCES' });
  const noStat = capabilitiesFileProblems(good, { platform: 'linux', stat: () => { throw denied; } });
  assert.deepEqual(noStat, ['capabilities file cannot be checked; appium-mcp may not be able to read it']);
  const noRead = capabilitiesFileProblems(good, { platform: 'linux', stat, exists, read: () => { throw denied; } });
  assert.deepEqual(noRead, ['capabilities file cannot be read; appium-mcp will start without it']);

  // Inside a git repository: a .git folder, or a .git file (worktree, submodule), at any level above
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.git', 'objects'), { recursive: true });
  mkdirSync(join(repo, 'config', 'cloud'), { recursive: true });
  const inRepo = file(join('repo', 'config', 'cloud', 'caps.json'), '{}');
  const inRepoProblems = posix(inRepo);
  assert.equal(inRepoProblems.length, 1);
  assert.match(inRepoProblems[0], /inside a git repository; move it out of every repository folder/);
  assert.equal(insideGitRepository(inRepo, { exists }), true);
  const worktree = join(dir, 'worktree');
  mkdirSync(worktree);
  writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/w\n');
  assert.equal(insideGitRepository(file(join('worktree', 'caps.json'), '{}'), { exists }), true);
  // The check also runs on Windows, and adds to the other problems
  assert.equal(capabilitiesFileProblems(inRepo, { platform: 'win32', exists }).length, 1);
  assert.equal(posix(file(join('repo', 'bad.json'), 'nope', 0o644)).length, 3);
  // Outside any repository, and a relative path is resolved before the walk
  assert.equal(insideGitRepository(good, { exists }), false);
  assert.equal(insideGitRepository('caps.json', { exists: (p) => p === join(process.cwd(), '.git') }), true);
  // A symlinked folder that leads into a repository is still found (the real location is
  // injected, so the test needs no symlink permission on Windows), and a failing lookup is ignored
  const linked = file('linked.json', '{}');
  const intoRepo = (p) => (p === linked ? inRepo : p);
  assert.equal(insideGitRepository(linked, { exists, realpath: intoRepo }), true);
  assert.match(capabilitiesFileProblems(linked, { platform: 'linux', stat, exists, realpath: intoRepo })[0], /inside a git repository/);
  assert.equal(insideGitRepository(linked, { exists, realpath: () => { throw denied; } }), false);
  // A failing lookup (permissions) is not reported as a repository
  assert.equal(insideGitRepository(good, { exists: () => { throw denied; } }), false);

  // A leading ~ becomes the home folder (appium-mcp does not expand it); ~user and a ~ inside
  // the path are left alone. Only a path that is still relative is flagged, never by name.
  const onLinux = (value) => capabilitiesPath(value, { home: '/home/tester', platform: 'linux' });
  const onWindows = (value) => capabilitiesPath(value, { home: 'C:\\Users\\tester', platform: 'win32' });
  assert.deepEqual(onLinux('~/soma/caps.json'), { path: '/home/tester/soma/caps.json', problems: [] });
  assert.deepEqual(onLinux('~'), { path: '/home/tester', problems: [] });
  assert.deepEqual(onLinux('/etc/soma/caps.json'), { path: '/etc/soma/caps.json', problems: [] });
  assert.deepEqual(onLinux('/data/~/caps.json'), { path: '/data/~/caps.json', problems: [] });
  assert.deepEqual(onWindows('~\\soma\\caps.json'), { path: 'C:\\Users\\tester\\soma\\caps.json', problems: [] });
  assert.deepEqual(onWindows('~/soma/caps.json'), { path: 'C:\\Users\\tester/soma/caps.json', problems: [] });
  // Only the ~ is replaced; the rest is not normalized, so `..` after a symlinked folder still
  // resolves through that symlink, as appium-mcp will resolve it.
  assert.deepEqual(onLinux('~/keys-link/../caps.json'), { path: '/home/tester/keys-link/../caps.json', problems: [] });
  assert.deepEqual(onWindows('~\\keys-link\\..\\caps.json'), { path: 'C:\\Users\\tester\\keys-link\\..\\caps.json', problems: [] });
  assert.deepEqual(capabilitiesPath('~/caps.json', { home: '/', platform: 'linux' }), { path: '/caps.json', problems: [] });
  assert.deepEqual(capabilitiesPath('~', { home: '/', platform: 'linux' }), { path: '/', problems: [] });
  assert.deepEqual(onWindows('D:\\keys\\caps.json'), { path: 'D:\\keys\\caps.json', problems: [] });
  for (const [check, value] of [[onLinux, 'caps.json'], [onLinux, './keys/caps.json'], [onLinux, '~tester/caps.json'], [onLinux, '~\\caps.json'], [onWindows, 'caps.json'], [onWindows, '..\\caps.json']]) {
    const { path, problems } = check(value);
    assert.equal(path, value, value);
    assert.equal(problems.length, 1, value);
    assert.match(problems[0], /relative/);
    assert.equal(problems[0].includes(value), false, value);
  }

  // No message names the file or quotes what is in it
  for (const path of [good, missing, folder, broken, shared, inRepo, flat, badSection, bom, utf16le]) assert.equal(leaks(posix(path), path), false, path);
  assert.equal(leaks(noStat, good) || leaks(noRead, good), false);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('✔ the launcher expands a leading ~, flags a relative path, and reports a missing, invalid, BOM or UTF-16, misplaced-key, shared or in-repository capabilities file without its path or contents');
