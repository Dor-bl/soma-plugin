import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeLog, findEvents, maskLine, parseArgs, parseLine, parseLog, readLog, summary,
} from './logcat-summary.mjs';

// Line formats: threadtime (adb default), with year, time and brief
assert.deepEqual(
  parseLine('12-30 06:41:10.512  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main', 1),
  { n: 1, time: '12-30 06:41:10.512', pid: 4321, level: 'E', tag: 'AndroidRuntime', msg: 'FATAL EXCEPTION: main' },
);
assert.equal(parseLine('2026-12-30 06:41:10.512  4321  4321 W Tag : msg: with colon', 2).msg, 'msg: with colon');
assert.equal(parseLine('2026-12-30 06:41:10.512  4321  4321 W Tag : msg: with colon', 2).tag, 'Tag');
assert.deepEqual(
  parseLine('12-30 06:41:10.512 E/AndroidRuntime( 4321): FATAL EXCEPTION: main', 3),
  { n: 3, time: '12-30 06:41:10.512', pid: 4321, level: 'E', tag: 'AndroidRuntime', msg: 'FATAL EXCEPTION: main' },
);
assert.equal(parseLine('E/AndroidRuntime( 4321): boom', 4).time, '');
assert.equal(parseLine('--------- beginning of crash', 5), null);
assert.equal(parseLine('', 6), null);

// Masking: value patterns, key=value pairs, URLs and device identifiers; class names,
// file:line frames and ordinary text stay readable
assert.equal(maskLine('login ok for tester@example.com'), 'login ok for [REDACTED]');
assert.equal(maskLine('login: password=hunter2 user=bob'), 'login: password=[REDACTED] user=bob');
assert.equal(maskLine('Authorization: Bearer abcdefgh1234'), 'Authorization: [REDACTED]');
assert.equal(maskLine('{"access_token":"opaque9xyz","status":"ok"}'), '{"access_token":"[REDACTED]","status":"ok"}');
assert.equal(maskLine('GET https://api.example.com/v1/me?token=abc&page=2 failed'), 'GET https://api.example.com/v1/me?token=[REDACTED]&page=2 failed');
assert.equal(maskLine('device serial=R58M12ABCDE imei: 356938035643809'), 'device serial=[REDACTED] imei: [REDACTED]');
assert.equal(maskLine('ro.serialno=R58M12ABCDE'), 'ro.serialno=[REDACTED]');
assert.equal(maskLine('at com.example.auth.SessionManager.refresh(SessionManager.java:42)'), 'at com.example.auth.SessionManager.refresh(SessionManager.java:42)');
assert.equal(maskLine('AuthInterceptor: retry 2'), 'AuthInterceptor: retry 2');
assert.equal(maskLine('java.lang.IllegalStateException: Fragment not attached'), 'java.lang.IllegalStateException: Fragment not attached');
assert.equal(maskLine('session expired, code 401'), 'session expired, code 401');
// Quoted values are masked whole, spaces included
assert.equal(maskLine('login password="opaque secret" user=bob'), 'login password="[REDACTED]" user=bob');
assert.equal(maskLine("login password='opaque secret'"), "login password='[REDACTED]'");
assert.equal(maskLine('{"password": "two words here", "status": "ok"}'), '{"password": "[REDACTED]", "status": "ok"}');
assert.equal(maskLine('{"note": "x password=hunter2"}'), '{"note": "x password=[REDACTED]"}');
// Any amount of whitespace around the separator, so none is left in front of the value
for (const gap of ['', ' ', '    ', '\t\t\t\t\t', ' '.repeat(500)]) {
  assert.equal(maskLine(`{"password"${gap}:${gap}"hunter2-secret"}`), `{"password"${gap}:${gap}"[REDACTED]"}`);
  assert.equal(maskLine(`password${gap}=${gap}hunter2-secret user=bob`), `password${gap}=${gap}[REDACTED] user=bob`);
  assert.equal(maskLine(`password${gap}: ${gap}hunter2-secret`), `password${gap}: ${gap}[REDACTED]`);
  assert.equal(maskLine(`SessionManager${gap}: ${gap}retry 2`), `SessionManager${gap}: ${gap}retry 2`);
}
// The reported case: the first message of an error tag, as shown in the error table
{
  const table = summary(parseLog('12-30 06:41:10.512  4321  4321 E Login   : {"password":    "hunter2-secret"}'));
  assert.ok(table.includes('"password":    "[REDACTED]"') && !table.includes('hunter2'), table);
}
// CamelCase field names are masked; class names stay readable unless their last word names a secret
for (const key of ['authToken', 'accessToken', 'refreshToken', 'apiKey', 'sessionKey', 'userPassword', 'sessionId', 'androidId', 'advertisingId', 'AuthToken', 'SessionId']) {
  assert.equal(maskLine(`${key}: hunter2-secret-value`), `${key}: [REDACTED]`, key);
}
for (const key of ['AuthInterceptor', 'SessionManager', 'TokenRefresher', 'PasswordField']) {
  assert.equal(maskLine(`${key}: retry 2`), `${key}: retry 2`, key);
}
// Long values are masked whole, with no tail left after the mask
assert.equal(maskLine(`token=${'x'.repeat(3000)}`), 'token=[REDACTED]');
assert.equal(maskLine(`password="${'x'.repeat(3000)}" user=bob`), 'password="[REDACTED]" user=bob');
assert.equal(maskLine(`GET https://api.example.com/${'p'.repeat(3000)}?token=abc`), `GET https://api.example.com/${'p'.repeat(3000)}?token=[REDACTED]`);

// Hostile input cannot make the patterns backtrack for long
const started = Date.now();
for (const hostile of ['a'.repeat(400000), `token=${'x'.repeat(400000)}`, `${'a='.repeat(100000)}`, `http://${'a'.repeat(400000)}`, `${'a'.repeat(64)}${' '.repeat(400000)}`, `password:${' '.repeat(400000)}x`, 'a    '.repeat(80000)]) maskLine(hostile);
assert.ok(Date.now() - started < 5000, `masking took ${Date.now() - started} ms`);

// Many forged libc crash lines for one pid do not make --package quadratic
{
  const forged = [];
  for (let i = 0; i < 40000; i++) forged.push(`12-30 06:41:10.512  4321  4321 F libc    : Fatal signal 6 (SIGABRT), code -6 in tid 4321 (main), pid 4321 (com.evil.app)`);
  const t0 = Date.now();
  summary(parseLog(forged.join('\n')), { pkg: 'com.shop.app' });
  assert.ok(Date.now() - t0 < 5000, `--package summary took ${Date.now() - t0} ms`);
}

// A log with one of each event, interleaved with other processes
const LOG = [
  '--------- beginning of main',
  '12-30 06:40:00.000  1000  1100 I ActivityManager: Start proc 4321:com.example.shop/u0a123 for activity {com.example.shop/.MainActivity}',
  '12-30 06:40:01.000  4321  4321 E OkHttp  : <-- HTTP FAILED: java.net.SocketTimeoutException token=abc123',
  '12-30 06:40:02.000  4321  4321 E OkHttp  : <-- HTTP FAILED again',
  '12-30 06:40:03.000  2222  2222 E OtherApp: noise from another app',
  '--------- beginning of crash',
  '12-30 06:41:10.512  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main',
  '12-30 06:41:10.512  4321  4321 E AndroidRuntime: Process: com.example.shop, PID: 4321',
  '12-30 06:41:10.512  4321  4321 E AndroidRuntime: java.lang.RuntimeException: Unable to start activity for tester@example.com',
  '12-30 06:41:10.513  2222  2222 I OtherApp: interleaved line',
  ...Array.from({ length: 12 }, (_, i) => `12-30 06:41:10.513  4321  4321 E AndroidRuntime: \tat com.example.shop.Frame${i}.run(Frame${i}.kt:${i + 1})`),
  '12-30 06:41:10.513  4321  4321 E AndroidRuntime: Caused by: java.lang.NullPointerException: cart was null',
  '12-30 06:41:10.513  4321  4321 E AndroidRuntime: \tat com.example.shop.Cart.total(Cart.kt:12)',
  '12-30 06:41:10.513  4321  4321 E AndroidRuntime: \t... 12 more',
  '12-30 06:41:10.600  1000  1100 I ActivityManager: Process com.example.shop (pid 4321) has died: fg  TOP',
  '12-30 06:41:20.000  1000  1100 I ActivityManager: Process com.other (pid 2222) has died: cch',
  '12-30 06:42:00.000  1000  1100 I ActivityManager: Start proc 5555:com.example.shop/u0a123 for activity {com.example.shop/.MainActivity}',
  '12-30 06:42:30.000  1000  1100 E ActivityManager: ANR in com.example.shop (com.example.shop/.CheckoutActivity)',
  '12-30 06:42:30.000  1000  1100 E ActivityManager: PID: 5555',
  '12-30 06:42:30.000  1000  1100 E ActivityManager: Reason: Input dispatching timed out',
  '12-30 06:42:30.000  1000  1100 E ActivityManager: Load: 3.2 / 2.1 / 1.0',
  '12-30 06:43:00.000  5555  5600 F libc    : Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 in tid 5600 (RenderThread), pid 5555 (com.example.shop)',
  '12-30 06:43:00.100  6000  6000 F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***',
  '12-30 06:43:00.100  6000  6000 F DEBUG   : pid: 5555, tid: 5600, name: RenderThread  >>> com.example.shop <<<',
  '12-30 06:43:00.100  6000  6000 F DEBUG   : signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0',
  '12-30 06:43:00.100  6000  6000 F DEBUG   : backtrace:',
  '12-30 06:43:00.100  6000  6000 F DEBUG   :       #00 pc 000000000004e3a8  /data/app/com.example.shop/lib/arm64/libshop.so (render+40)',
  '12-30 06:43:00.100  6000  6000 F DEBUG   :       #01 pc 0000000000012abc  /system/lib64/libhwui.so',
  '12-30 06:43:05.000  7000  7000 F libc    : Fatal signal 6 (SIGABRT), code -1 (SI_QUEUE) in tid 7000 (main), pid 7000 (com.cut.log)',
].join('\n');

const lines = parseLog(LOG);
const { events, deaths, procs } = findEvents(lines);
assert.deepEqual(events.map((e) => e.kind), ['Java crash', 'ANR', 'Native crash', 'Native crash']);
const [crash, anr, native, cutLog] = events;
assert.equal(crash.process, 'com.example.shop');
assert.equal(crash.thread, 'main');
assert.equal(crash.sections.length, 2, 'top exception and one Caused by');
assert.equal(crash.sections[0].frames.length, 12);
assert.match(crash.sections[1].title, /^Caused by: java.lang.NullPointerException/);
assert.equal(anr.pid, 5555);
assert.equal(anr.component, 'com.example.shop/.CheckoutActivity');
assert.equal(anr.sections[0].title, 'Reason: Input dispatching timed out');
assert.equal(native.line.tag, 'DEBUG', 'the libc line before a tombstone is dropped');
assert.equal(native.process, 'com.example.shop');
assert.equal(native.sections[0].frames.length, 2);
assert.equal(cutLog.process, 'com.cut.log', 'a libc line without a tombstone is kept');
assert.equal(deaths.length, 2);
assert.equal(procs.get(4321), 'com.example.shop');
assert.equal(procs.get(5555), 'com.example.shop');

// Summary: counts, masked text, frame cap, deaths hidden without --package
const all = summary(lines, { frames: 8 });
assert.match(all, /^Logcat: \d+ lines, \d+ parsed as log lines\. From 12-30 06:40:00\.000 to 12-30 06:43:05\.000\./);
assert.match(all, /Found: 1 Java crash, 1 ANR, 2 native crashes\./);
assert.match(all, /## 1\. Java crash at 12-30 06:41:10\.512 \(line 7\), process com\.example\.shop, pid 4321, thread main/);
assert.match(all, /Unable to start activity for \[REDACTED\]/);
assert.ok(!all.includes('tester@example.com'));
assert.ok(!all.includes('abc123'), 'the token in the OkHttp error line is masked');
assert.match(all, /… 4 more frames/);
assert.match(all, /2 process deaths not listed/);
assert.match(all, /\| OkHttp \| 2 \| 12-30 06:40:01\.000 \(line 3\) \|/);
assert.match(all, /\| OtherApp \| 1 \|/);
assert.ok(!/\| AndroidRuntime \|/.test(all), 'crash lines are not counted again in the table');
assert.ok(!/interleaved line/.test(all));

// --package: only that app's events, deaths and error lines
const shop = summary(lines, { pkg: 'com.example.shop', frames: 2 });
assert.match(shop, /Found: 1 Java crash, 1 ANR, 1 native crash\./);
assert.match(shop, /Package com\.example\.shop: pids 4321, 5555\./);
assert.match(shop, /## Process deaths\n- 12-30 06:41:10\.600 \(line 26\): Process com\.example\.shop/);
assert.ok(!shop.includes('com.other'));
assert.ok(!shop.includes('OtherApp'));
assert.ok(!shop.includes('com.cut.log'));
assert.match(shop, /… 10 more frames/);
const none = summary(lines, { pkg: 'com.absent' });
assert.match(none, /Found: 0 Java crashes, 0 ANRs, 0 native crashes\./);
assert.match(none, /no process start, crash or death line names it/);
assert.match(summary([], {}), /No log lines recognized/);

// Another thread of the crashing app logging between the crash lines does not cut it
const interleaved = parseLog([
  '12-30 07:00:00.000  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main',
  '12-30 07:00:00.001  4321  4400 W OkHttp  : still logging on another thread',
  '12-30 07:00:00.002  4321  4321 E AndroidRuntime: Process: com.example.shop, PID: 4321',
  '12-30 07:00:00.003  4321  4321 E AndroidRuntime: java.lang.IllegalStateException: boom',
  '12-30 07:00:00.004  4321  4321 E AndroidRuntime: \tat com.example.shop.A.run(A.kt:1)',
].join('\n'));
const [cut] = findEvents(interleaved).events;
assert.equal(cut.process, 'com.example.shop');
assert.equal(cut.sections[0].title, 'java.lang.IllegalStateException: boom');
assert.equal(cut.sections[0].frames.length, 1);
assert.match(summary(interleaved, { pkg: 'com.example.shop' }), /Found: 1 Java crash/);

// An ActivityManager error logged after the ANR report is not swallowed by it
const afterAnr = parseLog([
  '12-30 09:00:00.000  1000  1100 E ActivityManager: ANR in com.example.shop (com.example.shop/.MainActivity)',
  '12-30 09:00:00.000  1000  1100 E ActivityManager: Reason: Input dispatching timed out',
  '12-30 09:00:00.500  1000  1200 I WindowManager: interleaved',
  '12-30 09:00:01.000  1000  1100 E ActivityManager: Unable to bind service later',
].join('\n'));
assert.equal(findEvents(afterAnr).events[0].sections[0].title, 'Reason: Input dispatching timed out');
assert.match(summary(afterAnr, {}), /\| ActivityManager \| 1 \| 12-30 09:00:01\.000 \(line 4\) \| Unable to bind service later \|/);

// A reused pid: errors and crashes go to the app that had the pid at that line, and a
// tombstone pairs only with the libc line before it
const reused = parseLog([
  '12-30 08:00:00.000  1000  1100 I ActivityManager: Start proc 3000:com.example.shop/u0a1 for activity',
  '12-30 08:00:01.000  3000  3000 E ShopTag : shop error',
  '12-30 08:00:02.000  3000  3000 F libc    : Fatal signal 11 (SIGSEGV), code 1 in tid 3000 (main), pid 3000 (com.example.shop)',
  '12-30 08:00:02.100  6000  6000 F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***',
  '12-30 08:00:02.100  6000  6000 F DEBUG   : pid: 3000, tid: 3000, name: main  >>> com.example.shop <<<',
  '12-30 08:00:02.100  6000  6000 F DEBUG   : signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0',
  '12-30 08:00:03.000  1000  1100 I ActivityManager: Process com.example.shop (pid 3000) has died: fg TOP',
  '12-30 08:10:00.000  1000  1100 I ActivityManager: Start proc 3000:com.other/u0a2 for service',
  '12-30 08:10:01.000  3000  3000 E OtherTag: other error',
  '12-30 08:10:02.000  3000  3000 F libc    : Fatal signal 6 (SIGABRT), code -1 in tid 3000 (main), pid 3000 (com.other)',
].join('\n'));
const reusedEvents = findEvents(reused).events;
assert.deepEqual(reusedEvents.map((e) => `${e.line.tag}:${e.process}`), ['DEBUG:com.example.shop', 'libc:com.other']);
const shopReused = summary(reused, { pkg: 'com.example.shop' });
assert.match(shopReused, /Found: 0 Java crashes, 0 ANRs, 1 native crash\./);
assert.match(shopReused, /\| ShopTag \| 1 \|/);
assert.ok(!shopReused.includes('OtherTag'), 'errors after the pid was reused are not the app\'s');
assert.match(summary(reused, { pkg: 'com.other' }), /Found: 0 Java crashes, 0 ANRs, 1 native crash\./);

// Decoding: UTF-16LE with BOM (PowerShell redirect), UTF-16BE, UTF-8 BOM
const sample = '12-30 06:41:10.512  4321  4321 E Tag: hi';
assert.equal(decodeLog(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample, 'utf16le')])), sample);
const be = Buffer.from(sample, 'utf16le');
be.swap16();
assert.equal(decodeLog(Buffer.concat([Buffer.from([0xfe, 0xff]), be])), sample);
assert.equal(decodeLog(Buffer.from(`\ufeff${sample}`, 'utf8')), sample);

// Arguments
assert.deepEqual(parseArgs(['crash.txt']), { frames: 8, file: 'crash.txt' });
assert.deepEqual(parseArgs(['crash.txt', '--package', 'com.example.app', '--frames', '3']), { frames: 3, file: 'crash.txt', pkg: 'com.example.app' });
assert.throws(() => parseArgs([]), /usage/);
assert.throws(() => parseArgs(['a.txt', 'b.txt']), /one logcat file/);
assert.throws(() => parseArgs(['a.txt', '--frames', '0']), /whole number/);
assert.throws(() => parseArgs(['a.txt', '--package', '$(rm)']), /package name/);
assert.throws(() => parseArgs(['a.txt', '--tail']), /unknown option/);

// Files: only .txt, .log and .logcat are read; the CLI prints errors without the path
const dir = mkdtempSync(join(tmpdir(), 'logcat-summary-'));
try {
  const file = join(dir, 'crash.log');
  writeFileSync(file, LOG);
  assert.equal(readLog(file).lines.length, lines.length);
  const env = join(dir, '.env');
  writeFileSync(env, 'TOKEN=secret');
  assert.throws(() => readLog(env), /only \.txt, \.log, \.logcat files are read/);
  assert.throws(() => readLog(join(dir, 'caps.json')), /only/);
  const script = fileURLToPath(new URL('./logcat-summary.mjs', import.meta.url));
  const ok = spawnSync(process.execPath, [script, file, '--package', 'com.example.shop'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Found: 1 Java crash/);
  const missing = spawnSync(process.execPath, [script, join(dir, 'missing.txt')], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout.trim(), 'ERROR: file not found');
  // Other filesystem errors print a fixed message too, never the path
  const folder = join(dir, 'secret-folder.log');
  mkdirSync(folder);
  const isDir = spawnSync(process.execPath, [script, folder], { encoding: 'utf8' });
  assert.equal(isDir.status, 1);
  assert.equal(isDir.stdout.trim(), 'ERROR: the path is a folder, not a file');
  assert.ok(!isDir.stdout.includes('secret-folder'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('✔ logcat-summary tests passed');
