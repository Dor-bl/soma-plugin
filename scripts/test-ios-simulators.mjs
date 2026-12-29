// Tests the simulator list `ios-simulators.mjs` prints for the start-device skill.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanName, compareVersions, formatSimLine, iosVersion, matchesVersion, parseArgs, parseSimctl, report } from './ios-simulators.mjs';

// Runtime keys, current and pre-Xcode 10.1; other platforms are skipped
assert.equal(iosVersion('com.apple.CoreSimulator.SimRuntime.iOS-18-2'), '18.2');
assert.equal(iosVersion('com.apple.CoreSimulator.SimRuntime.iOS-17-0-1'), '17.0.1');
assert.equal(iosVersion('iOS 12.1'), '12.1');
assert.equal(iosVersion('com.apple.CoreSimulator.SimRuntime.watchOS-11-2'), undefined);
assert.equal(iosVersion('com.apple.CoreSimulator.SimRuntime.tvOS-18-2'), undefined);
assert.equal(iosVersion('com.apple.CoreSimulator.SimRuntime.xrOS-2-2'), undefined);
assert.equal(iosVersion(undefined), undefined);

// Names: printable text kept, quotes, backslashes and control characters dropped
assert.equal(cleanName('iPad Pro 13-inch (M4)'), 'iPad Pro 13-inch (M4)');
assert.equal(cleanName('My "test"\nphone\\'), 'My testphone');
assert.equal(cleanName('\u0007'), 'unknown');
assert.equal(cleanName('x'.repeat(100)).length, 64);
// Non-Latin names are kept, so simulators named in other scripts stay distinct
assert.equal(cleanName('测试'), '测试');
assert.equal(cleanName('開発 iPhone'), '開発 iPhone');
assert.equal(cleanName('Тест'), 'Тест');
assert.notEqual(cleanName('测试'), cleanName('开发'));
// Bidi overrides, zero-width and line-separator characters are dropped
assert.equal(cleanName('a\u202Eb\u200Bc\u2028d'), 'abcd');
// The 64-character cut never splits a character in two
assert.equal(Array.from(cleanName('😀'.repeat(100))).length, 64);
assert.equal(cleanName('😀'.repeat(100)), '😀'.repeat(64));

// Versions compare numerically and match on whole components
assert.ok(compareVersions('18.10', '18.9') > 0);
assert.ok(compareVersions('18', '18.0') === 0);
assert.ok(compareVersions('17.5', '18.0') < 0);
assert.ok(matchesVersion('18.2', '18'));
assert.ok(matchesVersion('18.2.1', '18.2'));
assert.ok(matchesVersion('18.0', '18.0'));
assert.ok(!matchesVersion('18.20', '18.2'));
assert.ok(!matchesVersion('1.8', '18'));
assert.ok(!matchesVersion('17.5', '18'));
assert.ok(matchesVersion('17.5', undefined));

// simctl JSON: iOS only, available only, valid UDIDs only, newest iOS first, then name
const U = (n) => `${String(n).repeat(8)}-AAAA-BBBB-CCCC-${String(n).repeat(12)}`;
const simctl = {
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [
      { name: 'iPhone 15', udid: U(1), state: 'Shutdown', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
      { name: 'iPhone 16', udid: U(2).toLowerCase(), state: 'Booted', isAvailable: true },
      { name: 'iPad Air 11-inch (M2)', udid: U(3), state: 'Shutting Down', isAvailable: true },
      { name: 'Broken', udid: U(4), state: 'Shutdown', isAvailable: false },
      { name: 'Old style', udid: U(5), state: 'Shutdown', availability: '(unavailable)' },
      { name: 'Bad udid', udid: '../../etc', state: 'Shutdown', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-11-2': [
      { name: 'Apple Watch Series 10', udid: U(6), state: 'Shutdown', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-18-10': [
      { name: 'iPhone 17', udid: U(7), state: 'weird;state', isAvailable: true },
    ],
  },
};
const sims = parseSimctl(JSON.stringify(simctl));
assert.deepEqual(sims.map((s) => [s.ios, s.name]), [
  ['18.10', 'iPhone 17'],
  ['18.2', 'iPad Air 11-inch (M2)'],
  ['18.2', 'iPhone 16'],
  ['17.5', 'iPhone 15'],
]);
assert.equal(sims[2].udid, U(2), 'UDIDs are printed upper case');
assert.equal(sims[1].state, 'Shutting_Down');
assert.equal(sims[0].state, 'unknown');
assert.equal(formatSimLine(sims[2]), `sim: udid=${U(2)} ios=18.2 state=Booted name="iPhone 16"`);
assert.throws(() => parseSimctl('{}'), /devices/);
assert.throws(() => parseSimctl('not json'));

// Report: all, filtered, no match, none
let lines = report(sims);
assert.equal(lines.length, 5);
assert.equal(lines.at(-1), 'STATUS: LISTED 4 simulators (1 booted). iOS versions here: 18.10, 18.2, 17.5.');
lines = report(sims, '18.2');
assert.equal(lines.length, 3);
assert.equal(lines.at(-1), 'STATUS: LISTED 2 simulators (1 booted) on iOS 18.2. iOS versions here: 18.10, 18.2, 17.5.');
assert.equal(report(sims, '17').at(-1), 'STATUS: LISTED 1 simulator (0 booted) on iOS 17. iOS versions here: 18.10, 18.2, 17.5.');
assert.deepEqual(report(sims, '16'), ['STATUS: NO MATCH no simulator on iOS 16. iOS versions here: 18.10, 18.2, 17.5.']);
assert.match(report([])[0], /^STATUS: NONE no iOS simulators\./);

// Arguments
assert.deepEqual(parseArgs([]), {});
assert.deepEqual(parseArgs(['--ios', '18.2']), { ios: '18.2' });
assert.throws(() => parseArgs(['--ios']), /--ios needs/);
assert.throws(() => parseArgs(['--ios', '18;rm']), /--ios needs/);
assert.throws(() => parseArgs(['iPhone']), /unknown argument/);

// CLI: a usage error exits 3; off macOS it is a setup error, not a crash
const script = fileURLToPath(new URL('./ios-simulators.mjs', import.meta.url));
let r = spawnSync(process.execPath, [script, '--bogus'], { encoding: 'utf8' });
assert.equal(r.status, 3);
assert.match(r.stderr, /unknown argument --bogus/);
if (process.platform !== 'darwin') {
  r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /SETUP: iOS simulators run only on macOS/);
}

console.log('ios-simulators tests passed');
