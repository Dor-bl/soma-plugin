import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existingAncestor, installFolder, isInstalled, NEEDED_BYTES, savedFiles, savedLine, verdict } from './disk-space.mjs';

// Same fallback as the launcher: empty or a literal placeholder means SOMA_DATA_DIR, and
// without that the plugin's .runtime/
const runtime = fileURLToPath(new URL('../.runtime/', import.meta.url));
for (const unset of [undefined, '', '${CLAUDE_PLUGIN_DATA}']) {
  assert.equal(installFolder(unset, null), runtime, `${unset}`);
  assert.equal(installFolder(unset, ''), runtime, `${unset}, empty SOMA_DATA_DIR`);
  assert.equal(installFolder(unset, '${CLAUDE_PLUGIN_DATA}'), runtime, `${unset}, placeholder SOMA_DATA_DIR`);
  assert.equal(installFolder(unset, '/env/soma'), resolve('/env/soma'), `${unset}, SOMA_DATA_DIR set`);
}
assert.equal(installFolder('/data/soma', null), resolve('/data/soma'));
assert.equal(installFolder('/data/soma', '/env/soma'), resolve('/data/soma'), 'the argument wins over SOMA_DATA_DIR');

// A folder that does not exist yet is measured at its nearest existing parent
const real = new Set([resolve('/'), resolve('/home'), resolve('/home/tester')]);
assert.equal(existingAncestor('/home/tester/.claude/plugins/data/soma', (p) => real.has(p)), resolve('/home/tester'));
assert.equal(existingAncestor('/home/tester', (p) => real.has(p)), resolve('/home/tester'));
assert.equal(existingAncestor('/nowhere/at/all', () => false), resolve('/'));

// OK at or above the need; below it, LOW before the first install and WARN after it
assert.equal(verdict(NEEDED_BYTES, false, '/x').level, 'OK');
assert.match(verdict(5 * 1024 ** 3, false, '/x').line, /^OK: 5\.0 GB free on \/x\.$/);
assert.equal(verdict(NEEDED_BYTES - 1, true, '/x').level, 'WARN');
const low = verdict(300 * 1024 ** 2, false, '/x');
assert.equal(low.level, 'LOW');
assert.match(low.line, /^LOW: only 0\.3 GB free on \/x; .*needs about 1\.0 GB/);

// An empty data folder holds no install
const empty = mkdtempSync(join(tmpdir(), 'soma-disk-'));
try {
  assert.equal(isInstalled(empty), false);
  // Installed means the launcher's entry point exists, not just package.json
  const lockfile = readFileSync(fileURLToPath(new URL('../runtime/package-lock.json', import.meta.url)));
  const lockHash = createHash('sha256').update(lockfile).digest('hex').slice(0, 16);
  const binPath = JSON.parse(lockfile).packages['node_modules/appium-mcp'].bin['appium-mcp'];
  const pkgDir = join(empty, 'data', `appium-mcp-${lockHash}`, 'node_modules', 'appium-mcp');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), '{}');
  assert.equal(isInstalled(join(empty, 'data')), false, 'package.json without the entry point is incomplete');
  mkdirSync(dirname(join(pkgDir, binPath)), { recursive: true });
  writeFileSync(join(pkgDir, binPath), '');
  assert.equal(isInstalled(join(empty, 'data')), true);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./disk-space.mjs', import.meta.url)), join(empty, 'not-yet')], { encoding: 'utf8', timeout: 30_000 });
  assert.match(run.stdout, /^(OK|LOW|UNKNOWN): /, run.stderr);
  assert.equal(run.status, run.stdout.startsWith('LOW') ? 1 : 0);
  assert.ok(run.stdout.includes(empty), `measures the existing parent ${empty}: ${run.stdout}`);
  assert.ok(!run.stdout.includes('SAVED'), 'no SAVED line without saved files');

  // Saved screenshots and page sources: counted with subfolders, symlinks skipped, names never printed
  const data = join(empty, 'saved');
  assert.deepEqual(savedFiles(data), { files: 0, bytes: 0, oldestMs: null }, 'missing folders count as empty');
  assert.equal(savedLine(savedFiles(data), data), null);
  mkdirSync(join(data, 'screenshots', 'run-1'), { recursive: true });
  mkdirSync(join(data, 'page-sources'), { recursive: true });
  writeFileSync(join(data, 'screenshots', 'secret-name-1.png'), Buffer.alloc(1000));
  writeFileSync(join(data, 'screenshots', 'run-1', 'secret-name-2.png'), Buffer.alloc(2000));
  writeFileSync(join(data, 'page-sources', 'secret-name-3.xml'), Buffer.alloc(500));
  writeFileSync(join(data, 'other.txt'), 'not in a saved folder');
  const old = new Date('2026-11-07T12:00:00Z');
  utimesSync(join(data, 'page-sources', 'secret-name-3.xml'), old, old);
  let linked = false;
  try {
    symlinkSync(join(data, 'other.txt'), join(data, 'screenshots', 'link.png'));
    linked = true;
  } catch {
    // Windows without the symlink privilege: the symlink case is skipped
  }
  const found = savedFiles(data);
  assert.equal(found.files, 3, `regular files only${linked ? ', symlink skipped' : ''}`);
  assert.equal(found.bytes, 3500);
  assert.equal(found.oldestMs, old.getTime());
  const line = savedLine(found, data);
  assert.match(line, /^SAVED: 3 screenshot and page source files \(0\.0 MB, oldest from 2026-11-07\) in /);
  assert.ok(line.includes(join(data, 'screenshots')) && line.includes(join(data, 'page-sources')), line);
  assert.ok(!line.includes('secret-name'), 'file names are never printed');
  assert.match(savedLine({ files: 1, bytes: 5 * 1024 ** 2, oldestMs: old.getTime() }, data), /^SAVED: 1 screenshot and page source file \(5\.0 MB,/);
  assert.match(savedLine({ files: 9, bytes: 2 * 1024 ** 3, oldestMs: old.getTime() }, data), /\(2\.0 GB,/);
  // An unreadable or vanished subfolder skips only itself: the readable files beside it still count
  const failingSub = join(data, 'screenshots', 'run-1');
  const partial = savedFiles(data, {
    readdir: (dir, options) => {
      if (dir === failingSub) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return readdirSync(dir, options);
    },
  });
  assert.equal(partial.files, 2, 'files beside the failing subfolder are still counted');
  assert.equal(partial.bytes, 1500);
  assert.equal(partial.oldestMs, old.getTime());
  // A folder that cannot be read counts as empty rather than failing the report
  assert.deepEqual(savedFiles(data, { lstat: () => { throw new Error('EACCES'); } }), { files: 0, bytes: 0, oldestMs: null });
  const withSaved = spawnSync(process.execPath, [fileURLToPath(new URL('./disk-space.mjs', import.meta.url)), data], { encoding: 'utf8', timeout: 30_000 });
  const lines = withSaved.stdout.trim().split('\n');
  assert.match(lines[0], /^(OK|LOW|UNKNOWN): /, withSaved.stderr);
  if (!lines[0].startsWith('UNKNOWN')) assert.match(lines[1] ?? '', /^SAVED: 3 /, withSaved.stdout);
} finally {
  rmSync(empty, { recursive: true, force: true });
}

console.log('disk-space tests passed');
