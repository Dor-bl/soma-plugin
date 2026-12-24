#!/usr/bin/env node
// Runs start-emulator.mjs --stop end to end against fake adb and emulator tools (in a
// temporary ANDROID_HOME) and a fake ps first on PATH, so the device choice, the name
// rechecks, the shutdown commands and the exit codes are tested, not only the helpers in
// emulator-stop.mjs, and an emulator running on the developer's machine does not change the
// results. POSIX only: the fakes are node scripts run through their shebang.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  console.log('skipped: the fake adb and emulator are POSIX scripts');
  process.exit(0);
}

const script = join(dirname(fileURLToPath(import.meta.url)), 'start-emulator.mjs');

// The fake adb reads a scenario from FAKE_ADB_STATE and logs every call to FAKE_ADB_LOG.
// devices and names are sequences, one entry used per call, the last one repeating;
// a devices entry of null makes adb devices fail.
const FAKE_ADB = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  'const statePath = process.env.FAKE_ADB_STATE;',
  "const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));",
  'const args = process.argv.slice(2);',
  "fs.appendFileSync(process.env.FAKE_ADB_LOG, JSON.stringify(args) + ',');",
  'const next = (key) => {',
  '  const v = s[key].length > 1 ? s[key].shift() : s[key][0];',
  '  fs.writeFileSync(statePath, JSON.stringify(s));',
  '  return v;',
  '};',
  "const a = args[0] === '-s' ? args.slice(2) : args;",
  "if (a[0] === 'version') { console.log('Android Debug Bridge version 1.0.41'); process.exit(0); }",
  "if (a[0] === 'devices') {",
  '  const d = next(\'devices\');',
  '  if (d === null) process.exit(1);',
  "  console.log('List of devices attached');",
  '  if (d) console.log(d);',
  '  process.exit(0);',
  '}',
  "if (a[0] === 'shell' && a[1] === 'getprop') {",
  "  if (a[2] === 'ro.boot.qemu.avd_name') console.log(next('names'));",
  '  process.exit(0);',
  '}',
  "if (a[0] === 'emu' && a[1] === 'kill' && s.kill) console.log(s.kill);",
  'process.exit(0);',
  '',
].join('\n');
// The script reads the process list with plain `ps` (from PATH): the fake prints the
// scenario's ps lines, none by default, instead of the host's real processes.
const FAKE_PS = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  "const s = JSON.parse(fs.readFileSync(process.env.FAKE_ADB_STATE, 'utf8'));",
  "for (const line of s.ps ?? []) console.log(line);",
  'process.exit(0);',
  '',
].join('\n');
const FAKE_EMULATOR = [
  '#!/usr/bin/env node',
  "if (process.argv[2] === '-list-avds') console.log('Pixel_6');",
  'process.exit(0);',
  '',
].join('\n');

function runStop(scenario) {
  const home = mkdtempSync(join(tmpdir(), 'soma-stop-'));
  try {
    mkdirSync(join(home, 'platform-tools'));
    mkdirSync(join(home, 'emulator'));
    const adb = join(home, 'platform-tools', 'adb');
    const emulator = join(home, 'emulator', 'emulator');
    writeFileSync(adb, FAKE_ADB);
    writeFileSync(emulator, FAKE_EMULATOR);
    chmodSync(adb, 0o755);
    chmodSync(emulator, 0o755);
    mkdirSync(join(home, 'bin'));
    const ps = join(home, 'bin', 'ps');
    writeFileSync(ps, FAKE_PS);
    chmodSync(ps, 0o755);
    const state = join(home, 'state.json');
    const log = join(home, 'adb.log');
    writeFileSync(state, JSON.stringify(scenario));
    writeFileSync(log, '');
    const r = spawnSync(process.execPath, [script, '--stop', 'Pixel_6', '--timeout', '2'], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, PATH: join(home, 'bin') + delimiter + process.env.PATH, ANDROID_HOME: home, ANDROID_SDK_ROOT: '', FAKE_ADB_STATE: state, FAKE_ADB_LOG: log },
    });
    const calls = JSON.parse('[' + readFileSync(log, 'utf8').replace(/,$/, '') + ']').map((c) => c.join(' '));
    return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), calls };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
const sent = (r, cmd) => r.calls.some((c) => c.endsWith(cmd));

let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
  console.log('✔ ' + name);
};

test('--stop with nothing running exits 0 and sends no shutdown command', () => {
  const r = runStop({ devices: [''], names: ['Pixel_6'], kill: '' });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes('STATUS: NOT RUNNING: Pixel_6'), r.out);
  assert.ok(!sent(r, 'emu kill') && !sent(r, 'reboot -p'), r.calls.join(', '));
});

test('--stop leaves an emulator adb cannot name yet running and exits 3', () => {
  const r = runStop({ devices: ['emulator-5554 offline'], names: ['Pixel_6'], kill: '', ps: ['/sdk/emulator/qemu-system-x86_64 -avd Pixel_6 -port 5554'] });
  assert.equal(r.code, 3, r.out);
  assert.ok(r.out.includes('STATUS: NOT STOPPED: Pixel_6 is running but adb cannot name it yet'), r.out);
  assert.ok(!sent(r, 'emu kill') && !sent(r, 'reboot -p'), r.calls.join(', '));
});

test('--stop kills the named emulator and exits 0 once it leaves adb', () => {
  const r = runStop({ devices: ['emulator-5554 device', ''], names: ['Pixel_6'], kill: 'OK: killing emulator, bye bye' });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes('STATUS: STOPPED: emulator-5554 (Pixel_6)'), r.out);
  assert.ok(r.calls.includes('-s emulator-5554 emu kill'), r.calls.join(', '));
  assert.ok(!sent(r, 'reboot -p'), r.calls.join(', '));
});

test('--stop does not stop a serial whose AVD name changed before shutdown', () => {
  const r = runStop({ devices: ['emulator-5554 device'], names: ['Pixel_6', 'Other_AVD'], kill: 'OK: killing emulator, bye bye' });
  assert.ok(r.out.includes('not stopping: emulator-5554 is now Other_AVD'), r.out);
  assert.ok(!sent(r, 'emu kill') && !sent(r, 'reboot -p'), r.calls.join(', '));
  assert.equal(r.code, 0, r.out);
});

test('--stop does not power off after an empty kill reply when adb devices cannot be read, and exits 3', () => {
  const r = runStop({ devices: ['emulator-5554 device', null], names: ['Pixel_6'], kill: '' });
  assert.ok(r.out.includes('adb emu kill gave no answer and adb devices could not be read; not powering off'), r.out);
  assert.ok(r.calls.includes('-s emulator-5554 emu kill'), r.calls.join(', '));
  assert.ok(!sent(r, 'reboot -p'), r.calls.join(', '));
  assert.equal(r.code, 3, r.out);
  assert.ok(r.out.includes('unknown whether Pixel_6 stopped'), r.out);
});

console.log('');
console.log(passed + ' tests passed');
