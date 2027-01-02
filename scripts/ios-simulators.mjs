#!/usr/bin/env node
// Lists the iOS simulators on this Mac, one line each with its iOS version, state and UDID,
// so the start-device skill can pick one by iOS version as well as by name. Local only:
// it runs `xcrun simctl` on this machine and says nothing about a remote server's devices.
//
//   node ios-simulators.mjs [--ios <version>]
//
// --ios 18 keeps simulators on iOS 18.x; --ios 18.2 keeps 18.2 (and 18.2.x) only.
// Output: one `sim: udid=<UDID> ios=<version> state=<state> name="<name>"` line per
// simulator, newest iOS first, then a `STATUS:` line. Names come from the tester's machine
// and are printed for Claude to read, so only printable characters are kept.
// Exit codes: 0 listed (also when none match), 3 setup error (not macOS, xcrun or simctl
// missing or failing, unreadable output) or usage error.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const STATE = /^[A-Za-z ]{1,32}$/;
const VERSION = /^\d{1,3}(?:\.\d{1,3}){0,2}$/;

// iOS version from a runtime key: `com.apple.CoreSimulator.SimRuntime.iOS-18-2` (Xcode 10.1
// and later) or `iOS 12.0` (older Xcode). Other platforms (watchOS, tvOS, xrOS) give undefined.
export function iosVersion(runtime) {
  const key = String(runtime ?? '').replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, '');
  const m = /^iOS[- ](\d{1,3})[-.](\d{1,3})(?:[-.](\d{1,3}))?$/.exec(key);
  return m ? m.slice(1).filter(Boolean).join('.') : undefined;
}

// Printable characters only (any script, so 测试 and Тест stay distinct), without control or
// format characters (bidi overrides included), line breaks, quotes or backslashes; at most 64
// characters, cut on a character boundary; empty becomes `unknown`
export function cleanName(name) {
  const clean = String(name ?? '').replace(/[\p{C}\p{Zl}\p{Zp}"\\]/gu, '').trim();
  return Array.from(clean).slice(0, 64).join('').trim() || 'unknown';
}

// Compares dotted versions numerically: 18.10 is newer than 18.9
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

// True if `version` is `wanted` or a later point release of it (18 matches 18.2, 18.2 matches
// 18.2.1, but 18 does not match 1.8 and 18.2 does not match 18.20)
export function matchesVersion(version, wanted) {
  if (!wanted) return true;
  const v = version.split('.');
  const w = wanted.split('.');
  return w.every((part, i) => Number(part) === Number(v[i] ?? 0));
}

// [{ name, udid, ios, state }] from `xcrun simctl list devices available -j`: iOS runtimes
// only, available devices only, a device without a valid UDID skipped; newest iOS first,
// then by name
export function parseSimctl(json) {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  if (!data || typeof data.devices !== 'object' || data.devices === null) throw new Error('no "devices" in simctl output');
  const sims = [];
  for (const [runtime, devices] of Object.entries(data.devices)) {
    const ios = iosVersion(runtime);
    if (!ios || !Array.isArray(devices)) continue;
    for (const d of devices) {
      if (!d || d.isAvailable === false || d.availability === '(unavailable)') continue;
      if (typeof d.udid !== 'string' || !UDID.test(d.udid)) continue;
      sims.push({
        name: cleanName(d.name),
        udid: d.udid.toUpperCase(),
        ios,
        state: typeof d.state === 'string' && STATE.test(d.state) ? d.state.replace(/ /g, '_') : 'unknown',
      });
    }
  }
  return sims.sort((a, b) => compareVersions(b.ios, a.ios) || a.name.localeCompare(b.name) || a.udid.localeCompare(b.udid));
}

export const formatSimLine = (s) => `sim: udid=${s.udid} ios=${s.ios} state=${s.state} name="${s.name}"`;

// The lines the script prints, and its exit code, for a parsed list
export function report(sims, wanted) {
  const shown = sims.filter((s) => matchesVersion(s.ios, wanted));
  const lines = shown.map(formatSimLine);
  const versions = [...new Set(sims.map((s) => s.ios))].join(', ') || 'none';
  if (!sims.length) {
    lines.push('STATUS: NONE no iOS simulators. Install an iOS runtime in Xcode > Settings > Components, then create a simulator in Window > Devices and Simulators.');
  } else if (!shown.length) {
    lines.push(`STATUS: NO MATCH no simulator on iOS ${wanted}. iOS versions here: ${versions}.`);
  } else {
    const booted = shown.filter((s) => s.state === 'Booted').length;
    lines.push(`STATUS: LISTED ${shown.length} simulator${shown.length === 1 ? '' : 's'} (${booted} booted)${wanted ? ` on iOS ${wanted}` : ''}. iOS versions here: ${versions}.`);
  }
  return lines;
}

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--ios') {
      const value = argv[++i];
      if (!value || !VERSION.test(value)) throw new Error('--ios needs a version such as 18 or 18.2');
      options.ios = value;
    } else {
      throw new Error(`unknown argument ${argv[i]}`);
    }
  }
  return options;
}

function fail(msg) {
  console.error(`✘ ${msg}`);
  process.exit(3);
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    fail(`${err.message}\nUsage: node ios-simulators.mjs [--ios <version>]`);
  }
  if (process.platform !== 'darwin') fail('SETUP: iOS simulators run only on macOS with Xcode.');
  let out;
  try {
    out = execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], {
      encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    fail('SETUP: `xcrun simctl list devices` failed. Check `xcode-select -p` and that Xcode (not only the Command Line Tools) is installed.');
  }
  let sims;
  try {
    sims = parseSimctl(out);
  } catch {
    fail('SETUP: could not read the output of `xcrun simctl list devices -j`.');
  }
  console.log(report(sims, options.ios).join('\n'));
}
