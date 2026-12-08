// Finds the Android SDK when neither ANDROID_HOME nor ANDROID_SDK_ROOT is set.
//
// appium-mcp needs one of them to start adb. A terminal session inherits them from the
// shell profile, but the Claude desktop app (Cowork) starts plugin servers without them,
// and on macOS a `launchctl setenv` did not reach the server either (2026-12-07). So the
// launcher looks in the folder Android Studio installs the SDK to by default, and uses it
// only if adb is there.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultSdkDirs({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === 'darwin') return [join(home, 'Library', 'Android', 'sdk')];
  if (platform === 'win32') return env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Android', 'Sdk')] : [];
  return [join(home, 'Android', 'Sdk')];
}

// Windows environment names ignore case (`Android_Home` is ANDROID_HOME), but a copied env
// object does not, so compare names without case there. A value of only spaces is not set.
export function sdkVariableSet(env, platform = process.platform) {
  const names = ['ANDROID_HOME', 'ANDROID_SDK_ROOT'];
  return Object.entries(env).some(
    ([name, value]) => names.includes(platform === 'win32' ? name.toUpperCase() : name) && String(value ?? '').trim() !== '',
  );
}

// Returns the SDK folder to set as ANDROID_HOME, or null: one of the variables is already
// set (it is left alone, even if wrong), or no default folder has adb in it.
export function findAndroidSdk({ platform = process.platform, env = process.env, home = homedir(), exists = existsSync } = {}) {
  if (sdkVariableSet(env, platform)) return null;
  const adb = platform === 'win32' ? 'adb.exe' : 'adb';
  return defaultSdkDirs({ platform, env, home }).find((dir) => exists(join(dir, 'platform-tools', adb))) ?? null;
}
