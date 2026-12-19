// The environment appium-mcp and its dependencies run with. They need PATH, HOME, the
// Android and Java locations and so on, so those pass through. Variables that look like
// credentials do not: device-cloud keys belong in the capabilities file, not the environment.
// Mobile build setups add their own: keystore and fastlane passwords, App Store sessions,
// and connection URLs with a user name and password in them (DATABASE_URL, SENTRY_DSN).
const SECRET_NAME = new RegExp([
  'TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTHORIZATION|COOKIE',
  'SIGNING_KEY|KEYSTORE|CERTIFICATE|_P12|JSON_KEY',
  '_(PASS|PAT|AUTH|DSN)(_|$)',
  '^(AWS|GITHUB|GH|NPM|ANTHROPIC|OPENAI)_',
  '^(SSH_AUTH_SOCK|DOCKER_AUTH_CONFIG|FASTLANE_SESSION)$',
].join('|'), 'i');

// A URL with a user name or password (scheme://user:pass@host). Proxy settings keep theirs:
// appium-mcp downloads through them, and they are the tester's own network settings.
// The password may contain '/'; the user name may not contain '/', '?' or '#'. The scheme
// only starts at the beginning of a run, so long values without separators are checked in
// linear time.
const URL_WITH_USERINFO = /(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/(?:[^\s\/?#@:]+@|[^\s\/?#@:]*:[^\s@]*@)/i;
// The names appium-mcp's HTTP client (proxy-from-env) reads, and other proxy settings.
const PROXY_NAME = /^(npm_config_)?(HTTPS?|ALL|NO)_PROXY$|^npm_config_proxy$|^(SOCKS|FTP)_PROXY$/i;

export function isSecretVariable(name, value) {
  // Checked first: npm's proxy names would otherwise match ^NPM_ in SECRET_NAME.
  if (PROXY_NAME.test(name)) return false;
  return SECRET_NAME.test(name) || URL_WITH_USERINFO.test(String(value ?? ''));
}

export function childEnv(parent) {
  return Object.fromEntries(Object.entries(parent).filter(([name, value]) => !isSecretVariable(name, value)));
}
