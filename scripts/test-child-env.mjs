import assert from 'node:assert/strict';
import { childEnv } from './child-env.mjs';

const env = childEnv({
  PATH: '/usr/bin', HOME: '/home/t', ANDROID_HOME: '/sdk', JAVA_HOME: '/jdk', CAPABILITIES_CONFIG: '/c.json',
  GITHUB_TOKEN: 'x', NPM_TOKEN: 'x', AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'x',
  ANTHROPIC_API_KEY: 'x', BROWSERSTACK_ACCESS_KEY: 'x', MY_PASSWORD: 'x', github_token: 'x', SYSTEM_ACCESSTOKEN: 'x', MYTOKEN: 'x', DB_PASSWORD_FILE: 'x', SSH_AUTH_SOCK: '/tmp/agent', DOCKER_AUTH_CONFIG: '{}',
});
assert.deepEqual(Object.keys(env).sort(), ['ANDROID_HOME', 'CAPABILITIES_CONFIG', 'HOME', 'JAVA_HOME', 'PATH']);
console.log('✔ childEnv drops credential-looking variables and keeps the rest');

for (const unset of ['', 'none', ' none ', '${user_config.capabilities_file}', '/home/t/proj/none', 'C:\\proj\\none']) {
  assert.equal('CAPABILITIES_CONFIG' in childEnv({ PATH: '/usr/bin', CAPABILITIES_CONFIG: unset }), false, `kept ${JSON.stringify(unset)}`);
}
for (const set of ['/home/t/none.json', '/home/t/none/caps.json', 'None']) {
  assert.equal(childEnv({ CAPABILITIES_CONFIG: set }).CAPABILITIES_CONFIG, set, `dropped ${JSON.stringify(set)}`);
}
console.log('✔ childEnv drops an unset capabilities file setting (empty, none, a path ending in /none, placeholder)');
