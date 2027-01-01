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
// only starts at the beginning of a run, and the search for the '@' that ends a password
// reuses the positions of the next '@' and whitespace, so every value is checked in linear
// time (a long list of URLs with ports but no '@' is not rescanned for each URL).
const URL_START = /(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/([^\s\/?#@:]*)([@:])/gi;

function hasUrlWithUserinfo(text) {
  if (!text.includes('@')) return false;
  URL_START.lastIndex = 0;
  let nextAt = -1;
  let nextSpace = -1;
  const whitespace = /\s/g;
  for (let match = URL_START.exec(text); match; match = URL_START.exec(text)) {
    const end = URL_START.lastIndex;
    // The '@' or ':' just matched may be the character before the next URL's scheme.
    URL_START.lastIndex = end - 1;
    if (match[2] === '@') {
      if (match[1].length > 0) return true;
      continue;
    }
    // user:password@ — the password runs up to an '@' before the next whitespace.
    if (nextAt < end) nextAt = text.indexOf('@', end);
    if (nextAt === -1) return false;
    if (nextSpace < end && nextSpace !== Infinity) {
      whitespace.lastIndex = end;
      const space = whitespace.exec(text);
      nextSpace = space ? space.index : Infinity;
    }
    if (nextAt < nextSpace) return true;
  }
  return false;
}
// The names appium-mcp's HTTP client (proxy-from-env) reads, and other proxy settings.
const PROXY_NAME = /^(npm_config_)?(HTTPS?|ALL|NO)_PROXY$|^npm_config_proxy$|^(SOCKS|FTP)_PROXY$/i;

export function isSecretVariable(name, value) {
  // Checked first: npm's proxy names would otherwise match ^NPM_ in SECRET_NAME.
  if (PROXY_NAME.test(name)) return false;
  return SECRET_NAME.test(name) || hasUrlWithUserinfo(String(value ?? ''));
}

export function childEnv(parent) {
  return Object.fromEntries(Object.entries(parent).filter(([name, value]) => !isSecretVariable(name, value)));
}
