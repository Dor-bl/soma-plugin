#!/usr/bin/env node
// Tests for scripts/emulator-stop.mjs: `--stop` argument parsing and the stopped/running/unknown decision.
import assert from 'node:assert/strict';
import { commandRunsAvd, consoleAvdName, DEFAULT_STOP_SECONDS, killOutcome, leftAdb, parseStopArgs, reusedSerials, sameAvd, stopState, waitForStop } from './emulator-stop.mjs';

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`✔ ${name}`);
};

await test('parseStopArgs takes a name and an optional positive timeout', () => {
  assert.deepEqual(parseStopArgs(['Pixel_6']), { name: 'Pixel_6', timeoutMs: DEFAULT_STOP_SECONDS * 1000 });
  assert.deepEqual(parseStopArgs(['Pixel_6', '--timeout', '30']), { name: 'Pixel_6', timeoutMs: 30_000 });
  assert.deepEqual(parseStopArgs(['Pixel_6', '--timeout', '1.5']), { name: 'Pixel_6', timeoutMs: 1_500 });
});

await test('killOutcome needs the OK line: adb exits 0 even when the console refuses', () => {
  assert.equal(killOutcome({ ok: true, out: 'OK: killing emulator, bye bye' }), 'accepted');
  // What adb 35 prints (exit 0) for a console that refuses
  assert.equal(killOutcome({ ok: true, out: "KO: unknown command, try 'help'" }), 'refused');
  assert.equal(killOutcome({ ok: true, out: 'KO: not allowed' }), 'refused');
  // adb itself failed (no console port, timeout)
  assert.equal(killOutcome({ ok: false, out: '' }), 'refused');
  assert.equal(killOutcome({ ok: false, out: 'OK: killing emulator, bye bye' }), 'refused');
});

await test('killOutcome reads any KO line as refused, even next to an OK', () => {
  // The console's connect banner ends in OK before the kill's own KO
  assert.equal(killOutcome({ ok: true, out: "Android Console: type 'help' for a list of commands\nOK\nKO: unknown command, try 'help'" }), 'refused');
  assert.equal(killOutcome({ ok: true, out: 'OK\nKO: authentication required' }), 'refused');
  assert.equal(killOutcome({ ok: true, out: 'KO: not allowed\nOK: killing emulator, bye bye' }), 'refused');
  assert.equal(killOutcome({ ok: true, out: "Android Console: type 'help' for a list of commands\nOK\nOK: killing emulator, bye bye" }), 'accepted');
});

await test('consoleAvdName takes only a real name, never console text', () => {
  assert.equal(consoleAvdName({ ok: true, out: 'Pixel_6\nOK' }), 'Pixel_6');
  assert.equal(consoleAvdName({ ok: true, out: '\r\nPixel_6\r\nOK\r\n' }), 'Pixel_6');
  for (const out of ["KO: unknown command, try 'help'", 'Android Console: Authentication required', "Android Console: type 'help' for a list of commands\nOK\nPixel_6\nOK", 'Pixel_6\nKO: not allowed', 'OK', '']) {
    assert.equal(consoleAvdName({ ok: true, out }), null, JSON.stringify(out));
  }
  assert.equal(consoleAvdName({ ok: false, out: 'Pixel_6' }), null, 'a failed adb call names nothing');
  // So sameAvd reads console text as unknown, not as another AVD
  assert.equal(sameAvd(consoleAvdName({ ok: true, out: "KO: unknown command, try 'help'" }), 'Pixel_6'), 'unknown');
});

await test('killOutcome calls empty output unclear: a dropped connection, or a kill that worked with an empty token file', () => {
  assert.equal(killOutcome({ ok: true, out: '' }), 'unclear');
  assert.equal(killOutcome({ ok: true, out: '\r\n' }), 'unclear');
});

await test('sameAvd allows the fallback only for the approved AVD, read again', () => {
  assert.equal(sameAvd('Pixel_6', 'Pixel_6'), 'same');
  assert.equal(sameAvd('Pixel_6a', 'Pixel_6'), 'other');
  assert.equal(sameAvd('pixel_6', 'Pixel_6'), 'other', 'AVD names are compared exactly');
  for (const nameNow of [null, undefined, '']) assert.equal(sameAvd(nameNow, 'Pixel_6'), 'unknown');
});

// Runs leftAdb on a fake clock with the given isOnline readings (the last one repeats)
const runLeftAdb = async (readings, graceMs = 10_000) => {
  let t = 0;
  let i = 0;
  const result = await leftAdb({ isOnline: () => readings[Math.min(i++, readings.length - 1)], graceMs, intervalMs: 500, now: () => t, sleep: async (ms) => { t += ms; } });
  return { result, calls: i, t };
};

await test('leftAdb is left as soon as the emulator is offline or gone', async () => {
  const { result, calls, t } = await runLeftAdb([true, null, true, false]);
  assert.equal(result, 'left');
  assert.equal(calls, 4);
  assert.ok(t < 10_000);
});

await test('leftAdb is online only when a read that worked showed it online', async () => {
  const stays = await runLeftAdb([true]);
  assert.equal(stays.result, 'online');
  assert.equal(stays.calls, 21, 'checks every 500 ms and once at the deadline');
  // A later failed read does not hide an earlier successful one
  assert.equal((await runLeftAdb([true, null])).result, 'online');
  assert.equal((await runLeftAdb([null, null, true, null])).result, 'online');
});

await test('leftAdb is unknown, never online or left, when every adb read failed', async () => {
  const { result, calls } = await runLeftAdb([null]);
  assert.equal(result, 'unknown');
  assert.equal(calls, 21);
});

await test('leftAdb checks once at the deadline even with no grace left', async () => {
  assert.deepEqual(await runLeftAdb([false], 0), { result: 'left', calls: 1, t: 0 });
  assert.equal((await runLeftAdb([null], 0)).result, 'unknown');
  assert.equal((await runLeftAdb([true], 0)).result, 'online');
});

await test('commandRunsAvd sees both ways to name an AVD, and only that AVD', () => {
  for (const line of ['emulator.exe -avd Pixel_6', 'emulator -avd "Pixel_6" -port 5554', '/sdk/emulator @Pixel_6', 'C:\\sdk\\qemu-system-x86_64.exe @Pixel_6 -no-window', 'qemu-system-x86_64 "@Pixel_6" -port 5556']) {
    assert.ok(commandRunsAvd(line, 'Pixel_6'), line);
  }
  for (const line of ['emulator -avd Pixel_6a', 'emulator @Pixel_6a', 'emulator @My_Pixel_6', 'emulator -port 5554', 'notepad -avd Pixel_6', '']) {
    assert.ok(!commandRunsAvd(line, 'Pixel_6'), line);
  }
  assert.ok(!commandRunsAvd('emulator @PixelX6', 'Pixel.6'), 'the name is matched literally');
});

await test('parseStopArgs rejects a missing name and stray flags', () => {
  assert.ok(parseStopArgs([]).error);
  assert.ok(parseStopArgs(['--timeout', '30']).error);
  assert.ok(parseStopArgs(['Pixel_6', '--cold']).error);
  assert.ok(parseStopArgs(['Pixel_6', '--timeout']).error);
  assert.ok(parseStopArgs(['Pixel_6', '--timeout', '30', '--cold']).error);
});

await test('parseStopArgs rejects a timeout that is a flag, not finite, or not above 0', () => {
  for (const value of ['--cold', 'Infinity', '-Infinity', 'NaN', '0', '-5', '1e9999', 'abc', '']) {
    assert.ok(parseStopArgs(['Pixel_6', '--timeout', value]).error, `accepted --timeout ${JSON.stringify(value)}`);
  }
});

await test('reusedSerials drops a watched serial that another AVD took over while polling', () => {
  const names = { 'emulator-5554': 'Pixel_7', 'emulator-5556': 'Pixel_6', 'emulator-5558': null, 'emulator-5560': 'Pixel_7' };
  const nameOf = (serial) => names[serial];
  const devices = [
    { serial: 'emulator-5554', state: 'device' }, // reused by another AVD: dropped
    { serial: 'emulator-5556', state: 'device' }, // still the approved AVD: kept
    { serial: 'emulator-5558', state: 'device' }, // name unreadable: kept
    { serial: 'emulator-5560', state: 'device' }, // another AVD, but never watched
    { serial: 'emulator-5562', state: 'offline' }, // offline: not named, kept
  ];
  const watched = ['emulator-5554', 'emulator-5556', 'emulator-5558', 'emulator-5562'];
  assert.deepEqual(reusedSerials({ watched, devices, nameOf, name: 'Pixel_6' }), ['emulator-5554']);
  assert.deepEqual(reusedSerials({ watched, devices: [], nameOf, name: 'Pixel_6' }), []);
  // Once dropped, a serial adb still lists for the other AVD no longer holds the stop open
  assert.equal(stopState({ adb: { ok: true, devices: [{ serial: 'emulator-5554', state: 'device' }] }, proc: false, targets: [] }), 'stopped');
});

await test('stopState says stopped only when both observers read cleanly and show nothing', () => {
  const targets = ['emulator-5554'];
  assert.equal(stopState({ adb: { ok: true, devices: [] }, proc: false, targets }), 'stopped');
  assert.equal(stopState({ adb: { ok: true, devices: [{ serial: 'emulator-5556', state: 'device' }] }, proc: false, targets }), 'stopped');
  assert.equal(stopState({ adb: { ok: true, devices: [{ serial: 'emulator-5554', state: 'device' }] }, proc: false, targets }), 'running');
  assert.equal(stopState({ adb: { ok: true, devices: [] }, proc: true, targets }), 'running');
});

await test('stopState ignores a stale offline entry once the emulator process is gone', () => {
  const targets = ['emulator-5554'];
  const offline = { ok: true, devices: [{ serial: 'emulator-5554', state: 'offline' }] };
  assert.equal(stopState({ adb: offline, proc: false, targets }), 'stopped');
  assert.equal(stopState({ adb: offline, proc: true, targets }), 'running');
  assert.equal(stopState({ adb: offline, proc: null, targets }), 'unknown');
});

await test('stopState never treats a failed read as stopped', () => {
  const targets = ['emulator-5554'];
  assert.equal(stopState({ adb: { ok: false, devices: [] }, proc: false, targets }), 'unknown');
  assert.equal(stopState({ adb: { ok: true, devices: [] }, proc: null, targets }), 'unknown');
  assert.equal(stopState({ adb: { ok: false, devices: [] }, proc: null, targets }), 'unknown');
});

await test('waitForStop observes once even when the deadline has already passed', async () => {
  let calls = 0;
  const observe = () => (calls++, { state: 'stopped', left: [] });
  const last = await waitForStop({ observe, started: 0, timeoutMs: 1_000, now: () => 5_000, sleep: async () => {} });
  assert.equal(calls, 1);
  assert.equal(last.state, 'stopped');
});

await test('waitForStop returns the last real reading at the deadline', async () => {
  let t = 0;
  let i = 0;
  const readings = ['unknown', 'running', 'running'];
  const observe = () => ({ state: readings[Math.min(i++, readings.length - 1)], left: ['emulator-5554'] });
  const last = await waitForStop({ observe, started: 0, timeoutMs: 6_000, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(i, 3);
  assert.equal(last.state, 'running');
});

await test('waitForStop stops polling as soon as the emulator is gone', async () => {
  let t = 0;
  let i = 0;
  const observe = () => (i++ === 0 ? { state: 'running', left: ['emulator-5554'] } : { state: 'stopped', left: [] });
  const last = await waitForStop({ observe, started: 0, timeoutMs: 60_000, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(i, 2);
  assert.equal(last.state, 'stopped');
});

console.log(`\n${passed} tests passed`);
