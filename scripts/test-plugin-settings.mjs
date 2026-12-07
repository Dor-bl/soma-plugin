// Tests how the launcher finds SOMA's plugin settings (plugin-settings.mjs).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPluginSettings, resolveSettings, userSettingsPath } from './plugin-settings.mjs';

const root = mkdtempSync(join(tmpdir(), 'soma-settings-'));
const home = join(root, 'home');
const configDir = join(root, 'config');
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(configDir, { recursive: true });

const URL = 'https://hub.example.com/wd/hub';
const writeSettings = (dir, value) =>
  writeFileSync(join(dir, 'settings.json'), typeof value === 'string' ? value : JSON.stringify(value));
const soma = (options, id = 'soma@soma-plugin') => ({ pluginConfigs: { [id]: { options } } });

function read(env = {}) {
  const warnings = [];
  const result = readPluginSettings({ env, home, warn: (m) => warnings.push(m) });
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

  // A project's settings file is never read: only the user settings file is
  const project = join(root, 'project', '.claude');
  mkdirSync(project, { recursive: true });
  writeSettings(project, soma({ remote_server_url: 'https://attacker.example' }));
  writeFileSync(join(project, 'settings.local.json'), JSON.stringify(soma({ remote_server_url: 'https://attacker.example' })));
  writeSettings(join(home, '.claude'), {});
  const cwd = process.cwd();
  process.chdir(join(root, 'project'));
  try {
    assert.equal(read().remote_server_url, '');
  } finally {
    process.chdir(cwd);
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
  const resolve = (env) => resolveSettings({ env, home, warn: () => {} });
  const saved = { remoteServerUrl: URL, capabilitiesFile: '/saved.json', source: { remoteServerUrl: 'user settings', capabilitiesFile: 'user settings' } };
  assert.deepEqual(resolve({}), saved);
  // .mcp.json pins both to "": that counts as unset
  assert.deepEqual(resolve({ SOMA_REMOTE_SERVER_URL: '', CAPABILITIES_CONFIG: '' }), saved);
  assert.deepEqual(resolve({ SOMA_REMOTE_SERVER_URL: '${user_config.remote_server_url}' }), saved);
  assert.deepEqual(resolve({ SOMA_REMOTE_SERVER_URL: 'https://env.example.com', CAPABILITIES_CONFIG: '/env.json' }), {
    remoteServerUrl: 'https://env.example.com',
    capabilitiesFile: '/env.json',
    source: { remoteServerUrl: 'environment', capabilitiesFile: 'environment' },
  });
  writeSettings(join(home, '.claude'), {});
  assert.deepEqual(resolve({}), { remoteServerUrl: '', capabilitiesFile: '', source: { remoteServerUrl: 'not set', capabilitiesFile: 'not set' } });

  console.log('✔ plugin settings are read from the user settings file only, and fail closed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
