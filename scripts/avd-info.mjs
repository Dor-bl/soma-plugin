// Reads what an Android Virtual Device runs (API level, Android version, system image tag,
// ABI, device profile) from its files, without starting it. Used by `start-emulator.mjs
// --list`, so the start-device skill can pick an AVD when the tester asks for an Android
// version or a Play Store image rather than an AVD name.
//
// An AVD is `<avd home>/<name>.ini`, whose `path=` points at the `<name>.avd` folder, and
// that folder's `config.ini`, which names the system image (`image.sysdir.1=
// system-images/android-34/google_apis_playstore/x86_64/`). Values are printed for Claude to
// read, so only short plain tokens are kept; anything else is left out.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// API level to Android version. Unknown levels (newer than this table) print only the API.
const ANDROID_VERSIONS = {
  21: '5.0', 22: '5.1', 23: '6', 24: '7.0', 25: '7.1', 26: '8.0', 27: '8.1', 28: '9',
  29: '10', 30: '11', 31: '12', 32: '12L', 33: '13', 34: '14', 35: '15', 36: '16',
};

const SAFE = /^[A-Za-z0-9._-]{1,64}$/;
const safe = (value) => (typeof value === 'string' && SAFE.test(value) ? value : undefined);

// Where the emulator looks for AVDs, in its own order of precedence. A variable of only
// spaces is not set.
export function avdHome({ env = process.env, home = homedir() } = {}) {
  const set = (name) => (env[name] ?? '').trim();
  if (set('ANDROID_AVD_HOME')) return set('ANDROID_AVD_HOME');
  if (set('ANDROID_EMULATOR_HOME')) return join(set('ANDROID_EMULATOR_HOME'), 'avd');
  if (set('ANDROID_USER_HOME')) return join(set('ANDROID_USER_HOME'), 'avd');
  if (set('ANDROID_SDK_HOME')) return join(set('ANDROID_SDK_HOME'), '.android', 'avd');
  return join(home, '.android', 'avd');
}

// `key=value` lines; later keys win, comments and blank lines are skipped
export function parseIni(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([^#;=\s][^=]*?)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// API level from `android-34`, `android-36.1` or an add-on target (`Google Inc.:Google APIs:24`)
export function apiLevel(value) {
  if (typeof value !== 'string') return undefined;
  const m = /^android-(\d{1,3}(?:\.\d{1,2})?)$/.exec(value.trim()) ?? /:(\d{1,3})$/.exec(value.trim());
  return m ? m[1] : undefined;
}

export const androidVersion = (api) => (api ? ANDROID_VERSIONS[Number.parseInt(api, 10)] : undefined);

// { api, android, tag, abi, device } from config.ini (and the <name>.ini as a fallback for
// the target); each field undefined when not found or not a plain token
export function describeAvd(config = {}, ini = {}) {
  // system-images/android-34/google_apis_playstore/x86_64/ (backslashes on Windows)
  const parts = String(config['image.sysdir.1'] ?? '').split(/[\\/]+/).filter(Boolean);
  const at = parts.findIndex((p) => /^android-/.test(p));
  const image = at >= 0 ? { api: apiLevel(parts[at]), tag: parts[at + 1], abi: parts[at + 2] } : {};
  const api = safe(image.api ?? apiLevel(config.target) ?? apiLevel(ini.target));
  return {
    api,
    android: androidVersion(api),
    tag: safe(config['tag.id'] || image.tag),
    abi: safe(config['abi.type'] || image.abi),
    device: safe(config['hw.device.name']),
  };
}

// The AVD's details, or null if its files cannot be read. `name` comes from
// `emulator -list-avds`; a name that could leave the AVD folder is not looked up.
export function readAvdInfo(name, { env = process.env, home = homedir(), readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  if (!safe(name)) return null;
  const dir = avdHome({ env, home });
  let ini = {};
  try {
    ini = parseIni(readFile(join(dir, `${name}.ini`)));
  } catch {
    // No <name>.ini: fall back to the default folder name below
  }
  const folders = [];
  if (ini.path && isAbsolute(ini.path)) folders.push(ini.path);
  folders.push(join(dir, `${name}.avd`));
  for (const folder of folders) {
    try {
      return describeAvd(parseIni(readFile(join(folder, 'config.ini'))), ini);
    } catch {
      // try the next folder
    }
  }
  return null;
}

// One `avd:` line for `--list`
export function formatAvdLine(name, info) {
  if (!info) return `avd: ${name} details=unknown`;
  const fields = [
    info.api && `api=${info.api}`,
    info.android && `android=${info.android}`,
    info.tag && `tag=${info.tag}`,
    info.abi && `abi=${info.abi}`,
    info.device && `device=${info.device}`,
  ].filter(Boolean);
  return `avd: ${name} ${fields.length ? fields.join(' ') : 'details=unknown'}`;
}
