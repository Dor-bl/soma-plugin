// Reads SOMA's plugin settings (remote_server_url, capabilities_file) for the launcher.
//
// .mcp.json cannot pass them as ${user_config.*}: the Claude desktop app (Cowork) refuses to
// start a plugin MCP server whose config references user_config (state
// `user_config_unsupported`), whatever the defaults. So the launcher reads them itself from
// where Claude Code saves a plugin's non-sensitive options: `pluginConfigs` in the user
// settings file. The shape `pluginConfigs.<plugin id>.options.<key>` comes from Claude Code
// (2.1.x), not from its docs, so anything unexpected counts as "not set": local devices only.
//
// Only the user settings file is read, never a project's .claude/settings.json or
// settings.local.json: those arrive with a cloned repo and must not be able to choose the
// remote URL the allowlist trusts. Values from managed settings or --settings are not seen.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const KEYS = ['remote_server_url', 'capabilities_file'];
const PLUGIN_NAME = 'soma';

export function userSettingsPath(env = process.env, home = homedir()) {
  return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json');
}

// Returns { remote_server_url, capabilities_file }, each a string ('' when not set).
export function readPluginSettings({ env = process.env, home = homedir(), readFile = readFileSync, warn = console.error } = {}) {
  const unset = Object.fromEntries(KEYS.map((key) => [key, '']));
  const path = userSettingsPath(env, home);
  let settings;
  try {
    settings = JSON.parse(readFile(path, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') warn(`[soma] could not read plugin settings from ${path} (${err.message}); using local devices only.`);
    return unset;
  }
  const configs = settings?.pluginConfigs;
  if (!configs || typeof configs !== 'object') return unset;

  // The plugin id is `<name>@<marketplace>`, and the marketplace part differs by how SOMA
  // was installed, so match on the name.
  const options = Object.entries(configs)
    .filter(([id, entry]) => id.split('@')[0] === PLUGIN_NAME && entry?.options && typeof entry.options === 'object')
    .map(([, entry]) => entry.options);

  const result = { ...unset };
  for (const key of KEYS) {
    const values = [...new Set(options.map((o) => o[key]).filter((v) => typeof v === 'string' && v.trim()))];
    if (values.length === 1) result[key] = values[0];
    else if (values.length > 1) warn(`[soma] ${path} has more than one SOMA install with different ${key} values; ignoring ${key}.`);
  }
  return result;
}

// What the launcher uses: a value already in the environment wins (SOMA_REMOTE_SERVER_URL,
// CAPABILITIES_CONFIG; used by the local-scope dev setup and by testers who export them),
// otherwise the plugin settings.
export function resolveSettings({ env = process.env, ...rest } = {}) {
  const fromEnv = (name) => (env[name] && !env[name].includes('${') ? env[name] : '');
  const remote = fromEnv('SOMA_REMOTE_SERVER_URL');
  const caps = fromEnv('CAPABILITIES_CONFIG');
  if (remote && caps) return { remoteServerUrl: remote, capabilitiesFile: caps };
  const saved = readPluginSettings({ env, ...rest });
  return {
    remoteServerUrl: remote || saved.remote_server_url,
    capabilitiesFile: caps || saved.capabilities_file,
  };
}
