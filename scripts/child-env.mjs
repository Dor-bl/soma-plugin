// The environment appium-mcp and its dependencies run with. They need PATH, HOME, the
// Android and Java locations and so on, so those pass through. Variables that look like
// credentials do not: device-cloud keys belong in the capabilities file, not the environment.
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)|^(AWS|GITHUB|GH|NPM|ANTHROPIC|OPENAI)_|^(SSH_AUTH_SOCK|DOCKER_AUTH_CONFIG)$/i;

// A plugin setting is unset when it is empty, still the literal `${user_config...}`
// placeholder (Codex, or the repo opened as a project), or `none`. `none` is the default in
// plugin.json: Cowork does not start an MCP server whose settings have no default. For a
// `file` setting, Claude Code may make the default an absolute path, so a path whose last
// segment is exactly `none` is unset too.
export function isUnsetSetting(value, { file = false } = {}) {
  const v = (value || '').trim();
  if (!v || v.startsWith('${') || v === 'none') return true;
  return file && /[\\/]none$/.test(v);
}

export function childEnv(parent) {
  const env = Object.fromEntries(Object.entries(parent).filter(([name]) => !SECRET_NAME.test(name)));
  // Never point appium-mcp at a capabilities file named `none`.
  if ('CAPABILITIES_CONFIG' in env && isUnsetSetting(env.CAPABILITIES_CONFIG, { file: true })) delete env.CAPABILITIES_CONFIG;
  return env;
}
