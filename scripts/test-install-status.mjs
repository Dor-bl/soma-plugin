import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installStatus, message } from './install-status.mjs';

const lockfile = readFileSync(new URL('../runtime/package-lock.json', import.meta.url));
const name = `appium-mcp-${createHash('sha256').update(lockfile).digest('hex').slice(0, 16)}`;
const binPath = JSON.parse(lockfile).packages['node_modules/appium-mcp'].bin['appium-mcp'];
const script = fileURLToPath(new URL('./install-status.mjs', import.meta.url));

const dir = mkdtempSync(join(tmpdir(), 'soma-install-'));
const cli = () => spawnSync(process.execPath, [script, dir], { encoding: 'utf8', timeout: 30_000 }).stdout;
try {
  assert.equal(installStatus(join(dir, 'missing')).state, 'NOT INSTALLED');
  assert.equal(installStatus(dir).state, 'NOT INSTALLED');

  // An install of another version does not count
  mkdirSync(join(dir, `appium-mcp-0000000000000000.tmp-${process.pid}`));
  assert.equal(installStatus(dir).state, 'NOT INSTALLED');

  // A staging folder counts only while its installer runs
  const staging = join(dir, `${name}.tmp-${process.pid}`);
  mkdirSync(staging);
  assert.deepEqual(installStatus(dir), { state: 'INSTALLING', minutes: undefined });
  const copied = join(staging, 'package-lock.json');
  writeFileSync(copied, '');
  const now = Date.now();
  utimesSync(copied, new Date(now - 190_000), new Date(now - 190_000));
  assert.deepEqual(installStatus(dir, { now }), { state: 'INSTALLING', minutes: 3 });
  assert.match(cli(), /^INSTALLING: .*370 MB, started 3 min ago.*\/mcp/);

  const log = join(dir, `${name}.install.log`);
  writeFileSync(log, 'npm error');
  assert.equal(installStatus(dir).state, 'INSTALLING', 'the log exists during an install too');
  assert.deepEqual(installStatus(dir, { running: () => false }), { state: 'FAILED', log });

  // A finished install wins over leftovers: the log stays if the session closed meanwhile
  const entry = join(dir, name, 'node_modules', 'appium-mcp', binPath);
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, '');
  assert.equal(installStatus(dir).state, 'INSTALLED');
  assert.match(cli(), /^INSTALLED: /);

  assert.match(message({ state: 'INSTALLING', minutes: 0 }), /less than a minute ago/);
  assert.doesNotMatch(message({ state: 'INSTALLING' }), /started|undefined/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('install-status tests passed');
