#!/usr/bin/env node
// Lists Android emulators, starts one and watches it boot, or stops one. Used by the
// start-device skill.
//
//   node start-emulator.mjs --list
//   node start-emulator.mjs <avd> [--cold] [--gpu <mode>] [--timeout <seconds>]
//   node start-emulator.mjs --stop <avd> [--timeout <seconds>]
//
// The emulator is started detached and keeps running after this script exits. If the AVD
// is already running (or still starting), the script waits for that instance instead.
// Exit codes: 0 booted, 1 emulator exited before boot (crash), 2 timed out (still running),
// 3 usage/setup error, including startup flags for an AVD that is already running.
// With --stop: 0 stopped or not running, 2 still running after the timeout (default 60 s),
// 3 usage/setup error, including an instance adb cannot name yet (it is not stopped) and
// adb or the process list failing while it waits (whether it stopped is then unknown).
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { POWERSHELL } from './system-tools.mjs';
import { commandRunsAvd, consoleAvdName, KILL_GRACE_MS, killOutcome, leftAdb, parseStopArgs, reusedSerials, sameAvd, stopState, waitForStop } from './emulator-stop.mjs';
import { findAndroidSdk } from './android-sdk.mjs';
import { formatAvdLine, readAvdInfo } from './avd-info.mjs';

const isWindows = process.platform === 'win32';
// Without either variable (as in Cowork), the default SDK folder, like the launcher uses.
const sdk = (process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '').trim() || findAndroidSdk();

function sdkTool(dir, name) {
  const file = isWindows ? `${name}.exe` : name;
  return sdk && existsSync(join(sdk, dir, file)) ? join(sdk, dir, file) : name;
}
const EMULATOR = sdkTool('emulator', 'emulator');
const ADB = sdkTool('platform-tools', 'adb');

// { ok, out }: ok is false if the command is missing, fails or times out
function exec(cmd, args, timeout = 15_000) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }).trim() };
  } catch {
    return { ok: false, out: '' };
  }
}
const run = (cmd, args, timeout) => exec(cmd, args, timeout).out;

function fail(code, msg, usageLine = false) {
  console.error(`✘ ${msg}`);
  if (usageLine) console.error('Usage: node start-emulator.mjs --list | <avd> [--cold] [--gpu <mode>] [--timeout <seconds>] | --stop <avd> [--timeout <seconds>]');
  process.exit(code);
}

// Setup checks first, so a missing tool is reported as such rather than as a hang or as
// "no AVDs"
if (!exec(ADB, ['version']).ok) {
  fail(3, `SETUP: adb not found or not working (${ADB}). Install Android SDK platform-tools and set ANDROID_HOME.`);
}
const avdList = exec(EMULATOR, ['-list-avds']);
if (!avdList.ok) {
  fail(3, `SETUP: could not list AVDs with ${EMULATOR}. Install the Android Emulator and set ANDROID_HOME.`);
}
const avds = avdList.out.split(/\r?\n/).map((l) => l.trim())
  // The emulator prints INFO/WARNING lines to stdout on some versions
  .filter((l) => l && !/^(INFO|WARNING|ERROR)\b/.test(l) && !l.includes(' '));

// AVD name of a running emulator. Newer emulators require console auth for `adb emu`,
// so read the system property first (ro.boot.* on newer images, ro.kernel.* on older ones).
function avdName(serial) {
  for (const prop of ['ro.boot.qemu.avd_name', 'ro.kernel.qemu.avd_name']) {
    const name = run(ADB, ['-s', serial, 'shell', 'getprop', prop], 5_000);
    if (name) return name;
  }
  return consoleAvdName(exec(ADB, ['-s', serial, 'emu', 'avd', 'name'], 5_000));
}

// Emulators adb knows about, as { serial, state, avd }. The AVD name is only readable once
// the device is online.
// strict: exit with a setup error if `adb devices` fails (e.g. its server can't start),
// rather than treating that as "no emulators running"
function adbEmulators(strict = false) {
  const devices = exec(ADB, ['devices']);
  if (!devices.ok && strict) fail(3, 'SETUP: `adb devices` failed; the adb server may not start. Try `adb kill-server` then `adb devices`.');
  return devices.out.split(/\r?\n/).slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter(([serial]) => serial?.startsWith('emulator-'))
    .map(([serial, state]) => ({ serial, state, avd: state === 'device' ? avdName(serial) : null }));
}

// Whether an emulator process for this AVD is running, from process command lines. This
// works while adb still lists the emulator as offline (or not at all), when its AVD name
// can't be read yet. null if the process list can't be read.
function avdProcessRunning(name) {
  const listing = isWindows
    ? exec(POWERSHELL, ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name like 'emulator%' or Name like 'qemu-system%'\" | ForEach-Object { $_.CommandLine }"])
    : exec('ps', ['-A', '-o', 'args=']);
  if (!listing.ok) return null;
  return listing.out.split(/\r?\n/).some((line) => commandRunsAvd(line, name));
}

// True if nothing is listening on this local port (the emulator binds 127.0.0.1)
const portFree = (port) => new Promise((resolve) => {
  const server = createServer();
  server.once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});

const args = process.argv.slice(2);

if (args[0] === '--list') {
  const running = adbEmulators(true);
  console.log(`emulator: ${EMULATOR}`);
  console.log(`AVDs: ${avds.length ? avds.join(', ') : '(none found)'}`);
  // What each AVD runs, read from its files, so one can be picked by Android version
  for (const name of avds) console.log(formatAvdLine(name, readAvdInfo(name)));
  for (const r of running) console.log(`running: ${r.serial} ${r.state} avd=${r.avd ?? 'unknown (still starting)'}`);
  if (!running.length) console.log('running: (none)');
  process.exit(avds.length ? 0 : 3);
}

const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (args[0] === '--stop') {
  const parsed = parseStopArgs(args.slice(1));
  if (parsed.error) fail(3, parsed.error, true);
  const { name, timeoutMs: stopMs } = parsed;
  if (!avds.includes(name)) fail(3, `AVD "${name}" not found. Run with --list to see available AVDs.`, true);
  const started = Date.now();
  // Only instances adb names as this AVD: never a serial guessed from a port or another AVD
  const targets = adbEmulators(true).filter((r) => r.avd === name).map((r) => r.serial);
  if (!targets.length) {
    const proc = avdProcessRunning(name);
    if (proc === null) fail(3, `SETUP: could not read the process list to check whether ${name} is running, so nothing was stopped.`);
    if (proc) {
      console.log(`STATUS: NOT STOPPED: ${name} is running but adb cannot name it yet (still starting or offline). Wait for it to come online and run again, or close its window.`);
      process.exit(3);
    }
    console.log(`STATUS: NOT RUNNING: ${name}`);
    process.exit(0);
  }
  // Serials still to watch until they leave adb. One that now runs another AVD is dropped:
  // the approved instance has already left it, and the other AVD was never approved
  const watched = [...targets];
  const reused = (serial) => watched.splice(watched.indexOf(serial), 1);
  for (const target of targets) {
    // Name the device again right before the first stop command too: with more than one
    // instance, an earlier one's stop can take seconds, and if this one exited meanwhile,
    // another AVD may have taken over the serial
    const nameBefore = avdName(target);
    const before = sameAvd(nameBefore, name);
    if (before !== 'same') {
      console.log(`not stopping: ${target} ${before === 'other' ? `is now ${nameBefore}` : 'could not be named again'}`);
      if (before === 'other') reused(target);
      continue;
    }
    console.log(`stopping: ${target} (${name})`);
    // `adb emu kill` asks the emulator to exit through its console; if the console refuses
    // (auth), power the guest off instead, which also ends the emulator process. When adb
    // prints nothing, first give the emulator a few seconds to leave adb: that is also what a
    // kill that worked looks like while the console auth token file is empty.
    const outcome = killOutcome(exec(ADB, ['-s', target, 'emu', 'kill'], 10_000));
    const isOnline = () => {
      const devices = exec(ADB, ['devices']);
      if (!devices.ok) return null;
      return devices.out.split(/\r?\n/).some((l) => {
        const [serial, state] = l.trim().split(/\s+/);
        return serial === target && state === 'device';
      });
    };
    // A second shutdown command only on a refusal or a successful read showing it still
    // online; if adb can't be read, the wait below reports that instead
    const after = outcome === 'unclear' ? await leftAdb({ isOnline }) : null;
    if (after === 'unknown') {
      console.log(`  adb emu kill gave no answer and adb devices could not be read; not powering off`);
    } else if (outcome === 'refused' || after === 'online') {
      const why = outcome === 'refused' ? 'was refused' : `gave no answer and ${target} was still online after ${KILL_GRACE_MS / 1000}s`;
      // Name the device again right before powering it off: if this emulator exited and
      // another AVD took over the serial meanwhile, that one was never approved
      const nameNow = avdName(target);
      const identity = sameAvd(nameNow, name);
      if (identity === 'same') {
        console.log(`  adb emu kill ${why}; powering off with adb shell reboot -p`);
        exec(ADB, ['-s', target, 'shell', 'reboot', '-p'], 10_000);
      } else {
        console.log(`  adb emu kill ${why}, but ${target} ${identity === 'other' ? `is now ${nameNow}` : 'could not be named again'}; not powering off`);
        if (identity === 'other') reused(target);
      }
    }
  }
  // Both observers must be read: a failed `adb devices` or process list is 'unknown', never
  // 'stopped', so it can't be reported as STOPPED while the emulator is still up. A watched
  // serial that adb now names as another AVD is dropped, as before the stop commands; the
  // process check for the requested AVD still has to show it gone.
  const observe = () => {
    const devices = exec(ADB, ['devices']);
    const listed = devices.out.split(/\r?\n/).slice(1).map((l) => l.trim().split(/\s+/)).filter(([s]) => s)
      .map(([serial, state]) => ({ serial, state }));
    if (devices.ok) {
      for (const serial of reusedSerials({ watched, devices: listed, nameOf: avdName, name })) {
        console.log(`no longer watching: ${serial} now runs another AVD`);
        reused(serial);
      }
    }
    const left = listed.map((d) => d.serial).filter((s) => watched.includes(s));
    return { state: stopState({ adb: { ok: devices.ok, devices: listed }, proc: avdProcessRunning(name), targets: watched }), left };
  };
  const last = await waitForStop({ observe, started, timeoutMs: stopMs });
  if (last.state === 'stopped') {
    console.log(`STATUS: STOPPED: ${targets.join(', ')} (${name}) in ${Math.round((Date.now() - started) / 1000)}s`);
    process.exit(0);
  }
  if (last.state === 'unknown') {
    fail(3, `SETUP: could not read adb devices or the process list, so it is unknown whether ${name} stopped. Check with --list.`);
  }
  console.log(`STATUS: TIMEOUT: ${name} still running after ${stopMs / 1000}s${last.left.length ? ` (${last.left.join(', ')})` : ' (process still up)'}`);
  process.exit(2);
}

const avd = args[0];
if (!avd || avd.startsWith('--')) fail(3, 'missing AVD name', true);
const cold = flag('--cold');
const gpu = option('--gpu');
const timeoutMs = (Number(option('--timeout')) || 300) * 1000;

if (!avds.includes(avd)) fail(3, `AVD "${avd}" not found. Run with --list to see available AVDs.`, true);

const start = Date.now();
const elapsed = () => `${Math.round((Date.now() - start) / 1000)}s`;
const known = adbEmulators(true);
let serial = known.find((r) => r.avd === avd)?.serial ?? null;
// Already running: adb names it, or its process is up while adb can't name it yet
const processRunning = serial === null ? avdProcessRunning(avd) : true;
// Not knowing is not "not running": guessing could launch a second copy of the AVD
if (processRunning === null) {
  fail(3, `SETUP: could not read the process list to check whether ${avd} is already running, so it was not started.`);
}
const existing = serial !== null || processRunning;
let child = null;
let logPath = null;

if (existing) {
  if (cold || gpu) {
    console.log(`STATUS: ALREADY RUNNING: ${avd}${serial ? ` (${serial})` : ''} is already running, and --cold/--gpu only apply when the emulator starts. Close it first, then run again.`);
    process.exit(3);
  }
  console.log(serial ? `already running as ${serial}; waiting for boot only` : `${avd} is already starting; waiting for it to come online`);
} else {
  // Pick a free console/adb port pair (port, port + 1) so the serial is known up front.
  // adb only knows the emulators it lists, so also check that both ports are really free.
  const used = new Set(known.map((r) => Number(r.serial.split('-')[1])));
  let port = 5554;
  while (port <= 5584 && (used.has(port) || !(await portFree(port)) || !(await portFree(port + 1)))) port += 2;
  if (port > 5584) fail(3, 'SETUP: no free emulator port pair between 5554 and 5585.');
  serial = `emulator-${port}`;

  const emuArgs = ['-avd', avd, '-port', String(port)];
  if (cold) emuArgs.push('-no-snapshot-load');
  if (gpu) emuArgs.push('-gpu', gpu);
  // A fresh private folder, and 'wx' so an existing file (or link) is never written through
  logPath = join(mkdtempSync(join(tmpdir(), 'soma-emulator-')), `${avd}.log`);
  const log = openSync(logPath, 'wx');
  console.log(`starting: ${EMULATOR} ${emuArgs.join(' ')}`);
  console.log(`log: ${logPath}`);
  child = spawn(EMULATOR, emuArgs, { detached: true, stdio: ['ignore', log, log], windowsHide: true });
  child.unref();
  child.on('error', (err) => {
    exited = true;
    finish(3, `SETUP: could not start ${EMULATOR}: ${err.message}`);
  });
}

function logFacts() {
  if (!logPath || !existsSync(logPath)) return;
  const lines = readFileSync(logPath, 'utf8').split(/\r?\n/);
  const pick = (re) => lines.filter((l) => re.test(l));
  for (const l of pick(/OpenGL (Vendor|Renderer)=/)) console.log(`  ${l.trim()}`);
  for (const l of pick(/snapshot/i)) console.log(`  ${l.trim()}`);
  console.log('--- emulator log (last 15 lines)');
  console.log(lines.filter(Boolean).slice(-15).join('\n'));
}

function finish(code, status) {
  clearInterval(poll);
  clearTimeout(timer);
  console.log(`STATUS: ${status}`);
  if (code !== 0) logFacts();
  process.exit(code);
}

let last = '';
let exited = false;
child?.on('exit', (code) => {
  exited = true;
  finish(1, `CRASHED: emulator exited after ${elapsed()} with code ${code}, before boot completed`);
});

let adbFailures = 0;
const poll = setInterval(() => {
  if (exited) return;
  // adb that stops working looks like "not listed" until the timeout; a single slow call
  // during boot is tolerated, three failures in a row are a setup error
  if (!exec(ADB, ['devices'], 5_000).ok) {
    if (++adbFailures >= 3) finish(3, 'SETUP: `adb devices` stopped working while waiting for the boot.');
    return;
  }
  adbFailures = 0;
  // An instance that was still starting: find its serial once adb can name it
  if (!serial) serial = adbEmulators().find((r) => r.avd === avd)?.serial ?? null;
  const state = (serial && run(ADB, ['-s', serial, 'get-state'], 5_000)) || 'not listed';
  const booted = state === 'device' && run(ADB, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], 5_000) === '1';
  // An emulator we didn't start has no exit event: notice when its process is gone. Only
  // when the boot check also failed, so a process-list mismatch can't fake a crash.
  if (existing && !booted && avdProcessRunning(avd) === false) {
    finish(1, `CRASHED: the running ${avd} emulator exited after ${elapsed()}, before boot completed`);
    return;
  }
  const now = booted ? 'boot completed' : state;
  if (now !== last) {
    console.log(`[${elapsed()}] ${serial ?? avd}: ${now}`);
    last = now;
  }
  if (booted) {
    const android = run(ADB, ['-s', serial, 'shell', 'getprop', 'ro.build.version.release'], 5_000);
    finish(0, `BOOTED: ${serial} (${avd}, Android ${android}) in ${elapsed()}`);
  }
}, 3_000);

const timer = setTimeout(
  () => finish(2, `TIMEOUT: ${serial ?? avd} not booted after ${timeoutMs / 1000}s (last state: ${last || 'none'}); the emulator is still running`),
  timeoutMs,
);
