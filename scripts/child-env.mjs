// The environment appium-mcp and its dependencies run with. They need PATH, HOME, the
// Android and Java locations and so on, so those pass through. Variables that look like
// credentials do not: device-cloud keys belong in the capabilities file, not the environment.
// Mobile build setups add their own: keystore and fastlane passwords, App Store sessions,
// and connection URLs with a user name and password in them (DATABASE_URL, SENTRY_DSN).
const SECRET_NAME = new RegExp([
  'TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTHORIZATION|COOKIE',
  '_(PASS|PAT|AUTH|DSN)$',
  '^(AWS|GITHUB|GH|NPM|ANTHROPIC|OPENAI)_',
  '^(SSH_AUTH_SOCK|DOCKER_AUTH_CONFIG|FASTLANE_SESSION)$',
].join('|'), 'i');

// A URL with a user name or password (scheme://user:pass@host). Proxy settings keep theirs:
// appium-mcp downloads through them, and they are the tester's own network settings.
const URL_WITH_USERINFO = /[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/i;
const PROXY_NAME = /^(HTTPS?|ALL|NO)_PROXY$/i;

export function isSecretVariable(name, value) {
  if (SECRET_NAME.test(name)) return true;
  return !PROXY_NAME.test(name) && URL_WITH_USERINFO.test(String(value ?? ''));
}

export function childEnv(parent) {
  return Object.fromEntries(Object.entries(parent).filter(([name, value]) => !isSecretVariable(name, value)));
}
