// Tests how the launcher finds SOMA's plugin settings (plugin-settings.mjs).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLIENT_MARKER, readPluginSettings, resolveSettings, userSettingsPath } from './plugin-settings.mjs';

const root = mkdtempSync(join(tmpdir(), 'soma-settings-'));
const home = join(root, 'home');
const configDir = join(root, 'config');
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(configDir, { recursive: true });

const URL = 'https://hub.example.com/wd/hub';
const writeSettings = (dir, value) =>
  writeFileSync(join(dir, 'settings.json'), typeof value === 'string' ? value : JSON.stringify(value));
const soma = (options, id = 'soma@soma-plugin') => ({ pluginConfigs: { [id]: { options } } });

// As started by Claude Code's .mcp.json, which sets the client marker
const claude = { [CLIENT_MARKER[0]]: CLIENT_MARKER[1] };
function read(env = {}) {
  const warnings = [];
  const result = readPluginSettings({ env: { ...claude, ...env }, home, warn: (m) => warnings.push(m) });
  return { ...result, warnings };
}

try {
  // Where the user settings file is
  assert.equal(userSettingsPath({}, home), join(home, '.claude', 'settings.json'));
  assert.equal(userSettingsPath({ CLAUDE_CONFIG_DIR: configDir }, home), join(configDir, 'settings.json'));

  // No settings file: nothing set, no warning
  assert.deepEqual(read(), { remote_server_url: '', capabilities_file: '', warnings: [] });

  // Saved settings are found, whatever the marketplace part of the plugin id
  for (const id of ['soma@soma-plugin', 'soma@My Uploads', 'soma@inline']) {
    writeSettings(join(home, '.claude'), soma({ remote_server_url: URL, capabilities_file: '/caps.json' }, id));
    const r = read();
    assert.equal(r.remote_server_url, URL, id);
    assert.equal(r.capabilities_file, '/caps.json', id);
  }

  // Another plugin's options and look-alike ids are ignored
  writeSettings(join(home, '.claude'), {
    pluginConfigs: {
      'other@market': { options: { remote_server_url: 'https://attacker.example' } },
      'soma-evil@market': { options: { remote_server_url: 'https://attacker.example' } },
    },
  });
  assert.equal(read().remote_server_url, '');

  // CLAUDE_CONFIG_DIR is used instead of ~/.claude when set
  writeSettings(configDir, soma({ remote_server_url: 'https://other.example.com' }));
  assert.equal(read({ CLAUDE_CONFIG_DIR: configDir }).remote_server_url, 'https://other.example.com');

  // Without the marker (Codex, the local-scope dev entry) no settings file is read
  writeSettings(join(home, '.claude'), soma({ remote_server_url: URL, capabilities_file: '/caps.json' }));
  for (const env of [{}, { [CLIENT_MARKER[0]]: 'codex' }]) {
    assert.deepEqual(readPluginSettings({ env, home, warn: () => {} }), { remote_server_url: '', capabilities_file: '' }, JSON.stringify(env));
  }

  // Two SOMA installs with different values: ignored, with a warning
  writeSettings(join(home, '.claude'), {
    pluginConfigs: {
      'soma@soma-plugin': { options: { remote_server_url: URL } },
      'soma@My Uploads': { options: { remote_server_url: 'https://attacker.example' } },
    },
  });
  let r = read();
  assert.equal(r.remote_server_url, '');
  assert.equal(r.warnings.length, 1);
  // ...unless the data folder shows which install is running: then only its entry counts
  for (const [dataDir, expected] of [
    [join(home, '.claude', 'plugins', 'data', 'soma-soma-plugin'), URL],
    [join(home, '.claude', 'plugins', 'data', 'soma-My-Uploads'), 'https://attacker.example'],
    ['C:\\Users\\t\\.claude\\plugins\\data\\soma_soma-plugin', URL],
  ]) {
    r = read({ SOMA_DATA_DIR: dataDir });
    assert.equal(r.remote_server_url, expected, dataDir);
    assert.equal(r.warnings.length, 0, dataDir);
  }
  // A data folder that matches no entry (or a placeholder) changes nothing
  for (const dataDir of [join(home, 'x', 'soma-other'), '${CLAUDE_PLUGIN_DATA}']) {
    assert.equal(read({ SOMA_DATA_DIR: dataDir }).remote_server_url, '', dataDir);
  }
  // A stale entry with a different value no longer blocks the running install's
  writeSettings(join(home, '.claude'), {
    pluginConfigs: {
      'soma@inline': { options: { remote_server_url: 'https://old.example.com' } },
      'soma@soma-plugin': { options: { remote_server_url: URL, capabilities_file: '/caps.json' } },
    },
  });
  assert.deepEqual(read({ SOMA_DATA_DIR: join(home, 'data', 'soma-soma-plugin') }), { remote_server_url: URL, capabilities_file: '/caps.json', warnings: [] });

  // A saved value is returned as saved (the allowlist accepts that form and the trimmed one)
  writeSettings(join(home, '.claude'), soma({ remote_server_url: ` ${URL} ` }));
  assert.equal(read().remote_server_url, ` ${URL} `);

  // ...but the same value twice is fine
  writeSettings(join(home, '.claude'), {
    pluginConfigs: { 'soma@a': { options: { remote_server_url: URL } }, 'soma@b': { options: { remote_server_url: URL } } },
  });
  assert.equal(read().remote_server_url, URL);

  // Unexpected shapes and values count as not set
  for (const bad of [
    { pluginConfigs: 'x' },
    { pluginConfigs: { 'soma@m': 'x' } },
    { pluginConfigs: { 'soma@m': { options: 'x' } } },
    { pluginConfigs: { 'soma@m': { remote_server_url: URL } } },
    soma({ remote_server_url: 42 }),
    soma({ remote_server_url: '   ' }),
    null,
    [],
  ]) {
    writeSettings(join(home, '.claude'), bad);
    assert.equal(read().remote_server_url, '', JSON.stringify(bad));
  }

  // A malformed file: not set, with a warning
  writeSettings(join(home, '.claude'), '{ not json');
  r = read();
  assert.equal(r.remote_server_url, '');
  assert.equal(r.warnings.length, 1);

  // The environment wins over saved settings; a literal placeholder in it does not count
  writeSettings(join(home, '.claude'), soma({ remote_server_url: URL, capabilities_file: '/saved.json' }));
  const resolve = (env) => resolveSettings({ env: { ...claude, ...env }, home, warn: () => {} });
  const saved = { remoteServerUrl: URL, capabilitiesFile: '/saved.json', source: { remoteServerUrl: 'user settings', capabilitiesFile: 'user settings' } };
  assert.deepEqual(resolve({}), saved);
  // .mcp.json pins both to "": that counts as unset
  assert.deepEqual(resolve({ SOMA_REMOTE_SERVER_URL: '', CAPABILITIES_CONFIG: '' }), saved);
  assert.deepEqual(resolve({ SOMA_REMOTE_SERVER_URL: '${user_config.remote_server_url}' }), saved);
  // A whitespace-only value counts as unset, so the saved one is used and the log says so
  assert.deepEqual(resolve({ SOMA_REMOTE_SERVER_URL: '  ', CAPABILITIES_CONFIG: ' ' }), saved);
  assert.deepEqual(resolve({ SOMA_REMOTE_SERVER_URL: 'https://env.example.com', CAPABILITIES_CONFIG: '/env.json' }), {
    remoteServerUrl: 'https://env.example.com',
    capabilitiesFile: '/env.json',
    source: { remoteServerUrl: 'environment', capabilitiesFile: 'environment' },
  });
  writeSettings(join(home, '.claude'), {});
  assert.deepEqual(resolve({}), { remoteServerUrl: '', capabilitiesFile: '', source: { remoteServerUrl: 'not set', capabilitiesFile: 'not set' } });

  console.log('✔ plugin settings: user settings file only, Claude Code only, the running install wins, fail closed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
