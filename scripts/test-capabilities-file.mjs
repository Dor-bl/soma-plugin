// Tests the launcher's capabilities file check (capabilities-file.mjs): missing, unreadable,
// invalid and over-shared files are reported, and no message carries the path or contents.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilitiesFileProblems } from './capabilities-file.mjs';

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
const posix = (path) => capabilitiesFileProblems(path, { platform: 'linux', stat });
const leaks = (problems, path) => problems.some((p) => p.includes(path) || p.includes(secret) || p.includes(dir));

try {
  // A private, valid file has no problems
  const good = file('good.json', JSON.stringify({ 'bstack:options': { accessKey: secret } }));
  assert.deepEqual(posix(good), []);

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
  assert.deepEqual(capabilitiesFileProblems(shared, { platform: 'win32' }), []);
  // Both problems at once
  assert.equal(posix(file('both.json', 'nope', 0o640)).length, 2);

  // Errors other than "not found" (permissions, I/O) are reported without their message
  const denied = Object.assign(new Error(`EACCES: permission denied, stat '${good}'`), { code: 'EACCES' });
  const noStat = capabilitiesFileProblems(good, { platform: 'linux', stat: () => { throw denied; } });
  assert.deepEqual(noStat, ['capabilities file cannot be checked; appium-mcp may not be able to read it']);
  const noRead = capabilitiesFileProblems(good, { platform: 'linux', stat, read: () => { throw denied; } });
  assert.deepEqual(noRead, ['capabilities file cannot be read; appium-mcp will start without it']);

  // No message names the file or quotes what is in it
  for (const path of [good, missing, folder, broken, shared]) assert.equal(leaks(posix(path), path), false, path);
  assert.equal(leaks(noStat, good) || leaks(noRead, good), false);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('✔ the launcher reports a missing, invalid or shared capabilities file without its path or contents');
