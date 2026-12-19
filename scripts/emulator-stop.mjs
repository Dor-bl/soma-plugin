// Pure helpers for `start-emulator.mjs --stop`: argument parsing and deciding, from what
// adb and the process list report, whether the stopped emulator is really gone.
// Tested in test-emulator-stop.mjs.

export const DEFAULT_STOP_SECONDS = 60;

// args: everything after `--stop`. Returns { name, timeoutMs } or { error }.
// Only `--timeout <seconds>` may follow the name, and it must be a finite number above 0,
// so a stray flag (`--timeout --cold`) or `Infinity` is rejected before anything is stopped.
export function parseStopArgs(args) {
  const [name, ...rest] = args;
  if (!name || name.startsWith('--')) return { error: 'missing AVD name after --stop' };
  if (rest.length === 0) return { name, timeoutMs: DEFAULT_STOP_SECONDS * 1000 };
  if (rest.length !== 2 || rest[0] !== '--timeout') return { error: 'only --timeout <seconds> goes with --stop' };
  const value = rest[1];
  const seconds = /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return { error: `--timeout needs a number of seconds above 0, not "${value}"` };
  return { name, timeoutMs: seconds * 1000 };
}

// Whether a process command line is an emulator running this AVD, named either way the
// emulator accepts: `-avd <name>` or `@<name>`.
export function commandRunsAvd(line, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return /emulator|qemu-system/i.test(line)
    && new RegExp(`(^|\\s)(-avd\\s+"?|"?@)${escaped}"?(\\s|$)`).test(line);
}

export const KILL_GRACE_MS = 10_000;

// What `adb emu kill` did, from its exit code and output: 'refused' on any `KO` line or when
// adb itself failed; 'accepted' on the console's own `OK` line with no `KO`; 'unclear' when adb
// exits 0 with neither. adb exits 0 even when the console refuses, so the exit code alone would
// hide a refusal. `KO` is checked first: adb can pass through an `OK` from the console's connect
// banner or an `auth` reply before the kill's own `KO`. Empty output is what adb prints when the console drops the connection, and also,
// on a real emulator (Android 11 image, adb 35, Windows), after a kill that worked while
// ~/.emulator_console_auth_token is empty: check whether the emulator went away before
// treating it as refused.
export function killOutcome({ ok, out }) {
  if (!ok || /^KO\b/m.test(out)) return 'refused';
  if (/^OK\b/m.test(out)) return 'accepted';
  return 'unclear';
}

// The AVD name from `adb emu avd name` ({ ok, out }), or null when there is none: adb failed,
// the console refused (`KO`), or it printed its banner or an auth prompt (`Android Console: ...`)
// instead. Console text is never taken as a name, so it can't make an approved emulator look
// like another AVD.
export function consoleAvdName({ ok, out }) {
  if (!ok) return null;
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => /^KO\b/.test(l))) return null;
  const first = lines[0];
  if (!first || /^(OK\b|Android Console\b)/.test(first)) return null;
  return first;
}

// Before the reboot -p fallback: whether the serial still runs the AVD the tester approved,
// from its name read again just before ('same'), another AVD ('other'), or no name read
// ('unknown'). Only 'same' may be powered off.
export function sameAvd(nameNow, name) {
  if (!nameNow) return 'unknown';
  return nameNow === name ? 'same' : 'other';
}

// While polling for the stop: the watched serials that adb now lists online as another AVD.
// Once the approved emulator exits, another AVD can take over its serial; that one was never
// approved, and the approved instance has left it, so it is no longer watched. A serial that is
// offline or whose name cannot be read stays watched. devices: [{ serial, state }] from
// `adb devices`; nameOf(serial) reads the AVD name again.
export function reusedSerials({ watched, devices, nameOf, name }) {
  return devices
    .filter((d) => d.state === 'device' && watched.includes(d.serial))
    .map((d) => d.serial)
    .filter((serial) => sameAvd(nameOf(serial), name) === 'other');
}

// After an unclear kill: 'left' once the emulator leaves adb's online devices within graceMs,
// 'online' when it was still online at the last read that worked, 'unknown' when no
// `adb devices` read worked. isOnline() is true while adb lists it as `device`, false once it
// is offline or gone, and null when `adb devices` fails: a failed read counts neither as gone
// nor as online, so it never triggers a second shutdown command. Checks at least once, and
// once more at the deadline.
export async function leftAdb({ isOnline, graceMs = KILL_GRACE_MS, intervalMs = 500, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const started = now();
  let known = null;
  const check = () => {
    const reading = isOnline();
    if (reading !== null) known = reading;
    return reading === false;
  };
  while (now() - started < graceMs) {
    if (check()) return 'left';
    await sleep(intervalMs);
  }
  if (check()) return 'left';
  return known === true ? 'online' : 'unknown';
}

// adb: { ok, devices: [{ serial, state }] } from `adb devices`; proc: true / false / null (process
// list unreadable). 'stopped' only when both observers were read and neither still shows the
// emulator; 'unknown' when either read failed, so a failed read is never taken as "gone". With
// the process gone, a target adb lists only as `offline` is not counted: adb can keep a stale
// offline entry after the emulator exits.
export function stopState({ adb, proc, targets }) {
  if (!adb.ok || proc === null) return 'unknown';
  if (proc || adb.devices.some((d) => targets.includes(d.serial) && d.state !== 'offline')) return 'running';
  return 'stopped';
}

// Polls observe() until it reports 'stopped' or the deadline passes, and returns the last
// observation. It always observes at least once, so a deadline already used up by device
// discovery or the stop commands still ends on a real reading, never on a guessed 'unknown'.
export async function waitForStop({ observe, started, timeoutMs, intervalMs = 2_000, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let last;
  do {
    await sleep(intervalMs);
    last = observe();
    if (last.state === 'stopped') return last;
  } while (now() - started < timeoutMs);
  return last;
}
