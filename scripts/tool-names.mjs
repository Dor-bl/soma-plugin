// appium-mcp tool name helpers shared by check-plugin.mjs and mcp-smoke.mjs.

// Matches appium-mcp tool names in prompt text: any `appium_*` name, plus the listed tools that
// lack the prefix. The leading boundary is "no word character before, or exactly `__`", not `\b`,
// because `\b` treats `_` as a word character and would miss fully qualified names such as
// `mcp__plugin_soma_appium-mcp__select_device`. A single `_` is not a boundary, so snake_case
// text such as `test_appium_login` or `my_select_device` is not taken for a tool name.
export function toolPattern(unprefixed) {
  const names = ['appium_\\w+', ...unprefixed.map((n) => n.replace(/[^\w-]/g, ''))];
  return new RegExp(`(?:(?<!\\w)|(?<=__))(?:${names.join('|')})\\b`, 'g');
}

// Tool names the server registers without the `appium_` prefix that are not in `unprefixed`.
// Entries without a string name are ignored rather than thrown on.
export function unlistedUnprefixed(names, unprefixed) {
  return [...names].filter((t) => typeof t === 'string' && !t.startsWith('appium_') && !unprefixed.includes(t));
}

// Whether the smoke test runs in CI, where contributor-only checks fail the run. Only the values
// CI services actually set count: `CI=false`, `CI=0` or an empty value on a tester's machine
// (some shells and containers export `CI`) leave check-setup's run of the smoke test unaffected.
export function isStrictCi(env) {
  return env.GITHUB_ACTIONS === 'true' || /^(true|1)$/i.test(env.CI ?? '');
}
