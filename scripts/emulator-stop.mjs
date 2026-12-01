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

// Whether `adb emu kill` was accepted. adb exits 0 even when the console refuses the command
// (it prints `KO: ...`) or drops the connection (it prints nothing), so the exit code alone
// would hide a refusal: require the console's own `OK` line.
export function killAccepted({ ok, out }) {
  return ok && /^OK\b/m.test(out);
}

// adb: { ok, serials } from `adb devices`; proc: true / false / null (process list unreadable).
// 'stopped' only when both observers were read and neither still shows the emulator;
// 'unknown' when either read failed, so a failed read is never taken as "gone".
export function stopState({ adb, proc, targets }) {
  if (!adb.ok || proc === null) return 'unknown';
  if (proc || adb.serials.some((s) => targets.includes(s))) return 'running';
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
