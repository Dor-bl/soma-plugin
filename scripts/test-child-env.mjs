import assert from 'node:assert/strict';
import { childEnv, isSecretVariable } from './child-env.mjs';

const env = childEnv({
  PATH: '/usr/bin', HOME: '/home/t', ANDROID_HOME: '/sdk', JAVA_HOME: '/jdk', CAPABILITIES_CONFIG: '/c.json',
  GITHUB_TOKEN: 'x', NPM_TOKEN: 'x', AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'x',
  ANTHROPIC_API_KEY: 'x', BROWSERSTACK_ACCESS_KEY: 'x', MY_PASSWORD: 'x', github_token: 'x', SYSTEM_ACCESSTOKEN: 'x', MYTOKEN: 'x', DB_PASSWORD_FILE: 'x', SSH_AUTH_SOCK: '/tmp/agent', DOCKER_AUTH_CONFIG: '{}',
});
assert.deepEqual(Object.keys(env).sort(), ['ANDROID_HOME', 'CAPABILITIES_CONFIG', 'HOME', 'JAVA_HOME', 'PATH']);
console.log('✔ childEnv drops credential-looking variables and keeps the rest');

// Mobile signing and release tooling
for (const name of [
  'KEYSTORE_PASS', 'KEY_PASS', 'ANDROID_STORE_PASS', 'SIGNING_KEY_PASSPHRASE', 'GPG_PASSPHRASE',
  'FASTLANE_SESSION', 'MATCH_GIT_BASIC_AUTHORIZATION', 'AZURE_DEVOPS_EXT_PAT', 'SENTRY_DSN',
  'GRADLE_AUTH', 'SESSION_COOKIE', 'BUILD_CERTIFICATE_BASE64', 'SIGNING_KEY', 'SUPPLY_JSON_KEY_DATA',
  'KEYSTORE_PASS_B64', 'KEYSTORE_BASE64', 'DIST_P12',
]) {
  assert.ok(isSecretVariable(name, 'x'), `${name} should be dropped`);
}
console.log('✔ keystore, signing, fastlane, PAT, DSN and cookie variables are dropped');

// Values: a URL with a user name or password is dropped whatever the name
assert.ok(isSecretVariable('DATABASE_URL', 'postgres://app:hunter2@db.example.com/app'));
assert.ok(isSecretVariable('GIT_REMOTE', 'https://x-access:abc@github.com/o/r.git'));
assert.ok(isSecretVariable('MAVEN_REPO', 'https://deploy@repo.example.com/maven'));
// a '/' in the password
assert.ok(isSecretVariable('DATABASE_URL', 'postgres://app:ab/cd+ef@db/app'));
assert.ok(isSecretVariable('GIT_REMOTE', 'https://u:ab/c@github.com/o/r.git'));
assert.ok(isSecretVariable('CONFIG', 'see https://u:ab/c@github.com/o/r.git'));
// ...except the proxy settings, which appium-mcp downloads through
for (const name of [
  'HTTPS_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'npm_config_https_proxy', 'npm_config_http_proxy',
  'npm_config_proxy', 'SOCKS_PROXY', 'FTP_PROXY',
]) {
  assert.ok(!isSecretVariable(name, 'http://user:pass@proxy.example.com:3128'), `${name} should pass`);
}
console.log('✔ URLs with credentials are dropped, proxy settings pass');

// Look-alikes that must keep working
for (const [name, value] of [
  ['ANDROID_SDK_ROOT', '/sdk'], ['DEVELOPER_DIR', '/Applications/Xcode.app/Contents/Developer'],
  ['DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/user/1000/bus'], ['XDG_SESSION_TYPE', 'wayland'],
  ['TERM_SESSION_ID', 'w0t0p0'], ['NO_BYPASS', '1'], ['COMPASS', '1'], ['PATHEXT', '.COM;.EXE'],
  ['REMOTE_URL', 'https://hub.example.com/wd/hub'], ['MAILTO', 'qa@example.com'],
  ['APPIUM_MCP_WDA_APP_PATH', '/tmp/wda.app'], ['UNDEFINED_VALUE', undefined],
]) {
  assert.ok(!isSecretVariable(name, value), `${name} should pass`);
}
console.log('✔ session, path and plain URL variables pass');

// Long values without separators (hex, base64 blobs in CI) are checked in linear time
const long = 120_000;
const started = performance.now();
for (const value of ['a'.repeat(long), 'f0'.repeat(long / 2), 'Ab+/'.repeat(long / 4), 'x:'.repeat(long / 2)]) {
  assert.ok(!isSecretVariable('BLOB', value));
}
const elapsed = performance.now() - started;
assert.ok(elapsed < 1000, `long values took ${Math.round(elapsed)} ms`);
console.log('✔ long values are checked quickly');

// A long list of URLs with ports reaches the password check for every URL; it must not
// rescan the rest of the value each time, with or without a lone '@' at the end.
const urls = JSON.stringify(Array.from({ length: 8_000 }, () => 'https://example.com:443/path'));
const urlsStarted = performance.now();
for (const value of [urls, urls + ' @', urls.replaceAll(',', ' ') + ' @']) {
  assert.ok(!isSecretVariable('URL_LIST', value));
}
assert.ok(isSecretVariable('URL_LIST', urls + ',"https://u:p@h"'));
const urlsElapsed = performance.now() - urlsStarted;
assert.ok(urlsElapsed < 1000, `long URL lists took ${Math.round(urlsElapsed)} ms`);
console.log('✔ long URL lists are checked quickly');
