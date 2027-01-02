import assert from 'node:assert/strict';
import { isStrictCi, toolPattern, unlistedUnprefixed } from './tool-names.mjs';

const UNPREFIXED = ['select_device', 'generate_locators', 'prepare_ios_simulator'];
const found = (text) => [...text.matchAll(toolPattern(UNPREFIXED))].map((m) => m[0]);

// Plain and backticked names
{
  assert.deepEqual(found('Call `select_device`, then appium_find_element.'), ['select_device', 'appium_find_element']);
  console.log('✔ finds plain and backticked tool names');
}

// Fully qualified names: `__` before the tool name still counts as a boundary
{
  assert.deepEqual(found('mcp__plugin_soma_appium-mcp__select_device'), ['select_device']);
  assert.deepEqual(found('mcp__plugin_soma_appium-mcp__appium_foo'), ['appium_foo']);
  assert.deepEqual(found('mcp__remote-devices__plugin_soma_appium-mcp__generate_locators'), ['generate_locators']);
  console.log('✔ finds fully qualified tool names');
}

// Longer words are not tool names
{
  assert.deepEqual(found('select_devices preselect_device xappium_foo select_device2'), []);
  console.log('✔ ignores names that only contain a tool name');
}

// snake_case text with a single `_` before the name is not a tool name
{
  assert.deepEqual(found('def test_appium_login(): my_select_device = 1 _appium_find_element_'), []);
  console.log('✔ ignores snake_case text that contains a tool name');
}

// Unlisted unprefixed tools
{
  const tools = new Set(['appium_gesture', 'select_device', 'boot_simulator', undefined, 42]);
  assert.deepEqual(unlistedUnprefixed(tools, UNPREFIXED), ['boot_simulator']);
  assert.deepEqual(unlistedUnprefixed(['appium_x', ...UNPREFIXED], UNPREFIXED), []);
  console.log('✔ lists unprefixed tools missing from the list, skips entries without a string name');
}

// Strict mode only for the values CI services set
{
  for (const env of [{ CI: 'true' }, { CI: 'TRUE' }, { CI: '1' }, { GITHUB_ACTIONS: 'true' }]) {
    assert.equal(isStrictCi(env), true, JSON.stringify(env));
  }
  for (const env of [{}, { CI: '' }, { CI: 'false' }, { CI: '0' }, { CI: 'no' }, { GITHUB_ACTIONS: 'false' }]) {
    assert.equal(isStrictCi(env), false, JSON.stringify(env));
  }
  console.log('✔ strict only when CI is true or 1, or in GitHub Actions');
}
