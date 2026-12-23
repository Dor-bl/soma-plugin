// Reads SOMA's plugin settings (remote_server_url, capabilities_file) for the launcher.
//
// .mcp.json cannot pass them as ${user_config.*}: the Claude desktop app (Cowork) refuses to
// start a plugin MCP server whose config references user_config (state
// `user_config_unsupported`), whatever the defaults. So the launcher reads them itself from
// where Claude Code saves a plugin's non-sensitive options: `pluginConfigs` in the user
// settings file. The shape `pluginConfigs.<plugin id>.options.<key>` comes from Claude Code
// (2.1.x), not from its docs, so anything unexpected counts as "not set": local devices only.
//
// Only Claude Code's .mcp.json sets SOMA_SETTINGS_FROM=claude-code. Without it (Codex, the
// local-scope dev entry) no settings file is read: Codex has no plugin settings, and must not
// pick up the ones saved for Claude Code.
//
// Only the user settings file is read, never a project's .claude/settings.json or
// settings.local.json, which arrive with a cloned repo. Settings saved at project or local
// scope, in managed settings or with --settings are therefore not seen. The file's location
// comes from CLAUDE_CONFIG_DIR or the home folder; a project that can set environment
// variables for the session can also set NODE_OPTIONS and run its own code in this launcher,
// so that is outside what the allowlist can defend against.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const KEYS = ['remote_server_url', 'capabilities_file'];
export const CLIENT_MARKER = ['SOMA_SETTINGS_FROM', 'claude-code'];
const PLUGIN_NAME = 'soma';

export function userSettingsPath(env = process.env, home = homedir()) {
  return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json');
}

// Claude Code names a plugin's data folder after its id (`soma@inline` -> `soma-inline`).
// Compared with punctuation removed, so the exact replacement characters do not matter.
const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
// Either separator, whatever platform the tests run on.
const lastSegment = (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop();

// Returns { remote_server_url, capabilities_file }, each a string ('' when not set). A value is
// returned as saved, not trimmed: the skills pass it to appium-mcp as saved, and the allowlist
// accepts that exact form (and the trimmed one).
export function readPluginSettings({ env = process.env, home = homedir(), readFile = readFileSync, warn = console.error } = {}) {
  const unset = Object.fromEntries(KEYS.map((key) => [key, '']));
  if (env[CLIENT_MARKER[0]] !== CLIENT_MARKER[1]) return unset;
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
  // was installed, so match on the name. When the data folder shows which install is
  // running, use only that install's entry: an old entry left by another install
  // (`--plugin-dir`, an uploaded zip, another marketplace) must not override or block it.
  let entries = Object.entries(configs).filter(
    ([id, entry]) => id.split('@')[0] === PLUGIN_NAME && entry?.options && typeof entry.options === 'object',
  );
  const dataDir = env.SOMA_DATA_DIR && !env.SOMA_DATA_DIR.includes('${') ? squash(lastSegment(env.SOMA_DATA_DIR)) : '';
  const running = entries.filter(([id]) => dataDir && squash(id) === dataDir);
  if (running.length === 1) entries = running;

  const result = { ...unset };
  for (const key of KEYS) {
    const values = [...new Set(entries.map(([, e]) => e.options[key]).filter((v) => typeof v === 'string' && v.trim()))];
    if (values.length === 1) result[key] = values[0];
    else if (values.length > 1) {
      const ids = entries.map(([id]) => id).join(', ');
      warn(`[soma] ${path} has SOMA settings from more than one install (${ids}) with different ${key} values, and the running one could not be told apart; ignoring ${key}. Remove the entries you no longer use from "pluginConfigs" there.`);
    }
  }
  return result;
}

// What the launcher uses: a value already in the environment wins (SOMA_REMOTE_SERVER_URL,
// CAPABILITIES_CONFIG), otherwise the plugin settings. The plugin's .mcp.json pins both to ""
// so that a value exported in the tester's shell does not quietly replace the settings they
// saved; only a server started without .mcp.json, such as the local-scope dev entry in
// AGENTS.md, takes them from the shell. check-plugin.mjs enforces the pin.
// `source` says where each value came from, for the launcher's startup log line.
export function resolveSettings({ env = process.env, ...rest } = {}) {
  const fromEnv = (name) => {
    const v = env[name] ?? '';
    return v.trim() && !v.includes('${') ? v : '';
  };
  const remote = fromEnv('SOMA_REMOTE_SERVER_URL');
  const caps = fromEnv('CAPABILITIES_CONFIG');
  const saved = remote && caps ? {} : readPluginSettings({ env, ...rest });
  const pick = (fromEnvValue, savedValue) =>
    fromEnvValue ? [fromEnvValue, 'environment'] : savedValue ? [savedValue, 'user settings'] : ['', 'not set'];
  const [remoteServerUrl, remoteSource] = pick(remote, saved.remote_server_url);
  const [capabilitiesFile, capabilitiesSource] = pick(caps, saved.capabilities_file);
  return { remoteServerUrl, capabilitiesFile, source: { remoteServerUrl: remoteSource, capabilitiesFile: capabilitiesSource } };
}
