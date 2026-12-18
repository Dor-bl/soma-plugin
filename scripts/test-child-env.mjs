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
  'GRADLE_AUTH', 'SESSION_COOKIE',
]) {
  assert.ok(isSecretVariable(name, 'x'), `${name} should be dropped`);
}
console.log('✔ keystore, fastlane, PAT, DSN and cookie variables are dropped');

// Values: a URL with a user name or password is dropped whatever the name
assert.ok(isSecretVariable('DATABASE_URL', 'postgres://app:hunter2@db.example.com/app'));
assert.ok(isSecretVariable('GIT_REMOTE', 'https://x-access:abc@github.com/o/r.git'));
assert.ok(isSecretVariable('MAVEN_REPO', 'https://deploy@repo.example.com/maven'));
// ...except the proxy settings, which appium-mcp downloads through
for (const name of ['HTTPS_PROXY', 'http_proxy', 'ALL_PROXY']) {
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
