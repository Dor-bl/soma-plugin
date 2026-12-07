// Tests the Android SDK lookup the launcher uses when ANDROID_HOME is not set (android-sdk.mjs).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { defaultSdkDirs, findAndroidSdk } from './android-sdk.mjs';

const home = join('/', 'home', 't');
const localAppData = join('C:', 'Users', 't', 'AppData', 'Local');
const mac = join(home, 'Library', 'Android', 'sdk');
const linux = join(home, 'Android', 'Sdk');
const win = join(localAppData, 'Android', 'Sdk');

assert.deepEqual(defaultSdkDirs({ platform: 'darwin', env: {}, home }), [mac]);
assert.deepEqual(defaultSdkDirs({ platform: 'linux', env: {}, home }), [linux]);
assert.deepEqual(defaultSdkDirs({ platform: 'win32', env: { LOCALAPPDATA: localAppData }, home }), [win]);
assert.deepEqual(defaultSdkDirs({ platform: 'win32', env: {}, home }), []);

const only = (...paths) => (p) => paths.includes(p);
const find = (platform, env, exists) => findAndroidSdk({ platform, env, home, exists });

// Found when adb is in the default folder
assert.equal(find('darwin', {}, only(join(mac, 'platform-tools', 'adb'))), mac);
assert.equal(find('linux', {}, only(join(linux, 'platform-tools', 'adb'))), linux);
assert.equal(find('win32', { LOCALAPPDATA: localAppData }, only(join(win, 'platform-tools', 'adb.exe'))), win);

// Not used without adb (an empty or partial SDK folder), or on Windows without adb.exe
assert.equal(find('darwin', {}, only(mac)), null);
assert.equal(find('win32', { LOCALAPPDATA: localAppData }, only(join(win, 'platform-tools', 'adb'))), null);

// A variable that is already set is left alone, even when the default folder exists
const everything = () => true;
assert.equal(find('darwin', { ANDROID_HOME: '/custom/sdk' }, everything), null);
assert.equal(find('darwin', { ANDROID_SDK_ROOT: '/custom/sdk' }, everything), null);
// On Windows a name in other capitals is the same variable; elsewhere it is a different one
assert.equal(find('win32', { LOCALAPPDATA: localAppData, Android_Home: 'D:\\sdk' }, everything), null);
assert.equal(find('darwin', { Android_Home: '/custom/sdk' }, only(join(mac, 'platform-tools', 'adb'))), mac);
// A variable holding only spaces is not set
assert.equal(find('darwin', { ANDROID_HOME: '  ' }, only(join(mac, 'platform-tools', 'adb'))), mac);

console.log('✔ the launcher finds the Android SDK in its default folder only when no SDK variable is set');
