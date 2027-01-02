import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_STEPS, clean, escapeXml, toJUnit, validateRun } from './junit-report.mjs';

const run = {
  name: 'Login with a test user',
  header: { engine: 'Appium', device: 'Pixel 6', os: 'Android 13', mode: 'local', app: 'com.example.app', version: '4.2.0', date: '2027-01-02' },
  steps: [
    { step: 1, action: 'Open the app', expected: 'Login screen', observed: 'Login screen shown', status: 'PASS' },
    { step: 2, action: 'Tap "Sign in" & wait', expected: 'Home <main>', observed: 'Error: token Bearer abcdefghijklmnop', status: 'FAIL', screenshot: '/data/screenshots/shot 1.png' },
    { step: 3, action: 'Open profile', expected: 'Profile', observed: 'Depends on step 2', status: 'blocked' },
  ],
  verdict: 'FAIL at step 2',
};

const xml = toJUnit(run);
assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="SOMA" tests="3" failures="1" errors="0" skipped="1">'));
assert.ok(xml.includes('<testsuite name="Login with a test user" tests="3" failures="1" errors="0" skipped="1" timestamp="2027-01-02">'));
assert.ok(xml.includes('<property name="device" value="Pixel 6"/>'));
assert.ok(xml.includes('<property name="verdict" value="FAIL at step 2"/>'));
assert.ok(xml.includes('<testcase classname="Login with a test user" name="step 1: Open the app"/>'), 'a PASS is an empty testcase');
assert.ok(xml.includes('name="step 2: Tap &quot;Sign in&quot; &amp; wait">'), 'attributes are escaped');
assert.ok(xml.includes('Expected: Home &lt;main&gt;\nObserved: Error: token Bearer [REDACTED]</failure>'), 'text is escaped and masked');
assert.ok(!xml.includes('abcdefghijklmnop'), 'a bearer token never reaches the file');
assert.ok(xml.includes('<system-out>[[ATTACHMENT|/data/screenshots/shot 1.png]]</system-out>'));
assert.ok(xml.includes('<skipped message="Depends on step 2"/>'), 'status is case-insensitive; BLOCKED is skipped');
assert.ok(xml.endsWith('</testsuites>\n'));

// Newlines in attributes survive as character references; invalid XML characters are dropped
const multi = toJUnit({ steps: [{ action: 'a', observed: 'line 1\nline 2\u0000\u001b', status: 'FAIL' }] });
assert.ok(multi.includes('<failure message="line 1&#10;line 2" type="FAIL">'));
assert.ok(multi.includes('<testsuite name="Manual test case"'), 'a missing name gets a default');
assert.ok(multi.includes('name="step 1: a"'), 'steps without a number are numbered in order');
assert.ok(!multi.includes('<properties>'), 'no header, no properties');

assert.equal(escapeXml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;');
assert.equal(clean('mail tester@example.com'), 'mail [REDACTED]');
assert.equal(clean('x'.repeat(20), 5), 'xxxxx…');
assert.equal(clean(undefined), '');

// Invalid runs are refused
assert.throws(() => validateRun(null), /JSON object/);
assert.throws(() => validateRun([]), /JSON object/);
assert.throws(() => validateRun({ steps: [] }), /non-empty/);
assert.throws(() => validateRun({ steps: [{ status: 'SKIPPED' }] }), /PASS, FAIL or BLOCKED/);
assert.throws(() => validateRun({ steps: [{ status: 'PASS' }], header: 'x' }), /header/);
assert.throws(() => validateRun({ steps: Array(MAX_STEPS + 1).fill({ status: 'PASS' }) }), /at most/);

// The CLI: reads only .json, writes only .xml, never overwrites
const script = fileURLToPath(new URL('./junit-report.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'soma-junit-'));
try {
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const input = join(dir, 'run.json');
  writeFileSync(input, `\uFEFF${JSON.stringify(run)}`);
  const out = join(dir, 'report.xml');

  let r = cli(input, out);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /3 steps, 1 passed, 1 failed, 1 blocked/);
  assert.equal(readFileSync(out, 'utf8'), xml, 'a BOM in the run file is ignored');

  r = cli(input, out);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /already exists/);
  assert.equal(readFileSync(out, 'utf8'), xml, 'the existing report is left as it was');

  r = cli(input, join(dir, 'report.txt'));
  assert.match(r.stdout, /must end in \.xml/);
  r = cli(join(dir, 'run.txt'), join(dir, 'b.xml'));
  assert.match(r.stdout, /only a \.json run file/);
  r = cli(join(dir, 'missing.json'), join(dir, 'c.xml'));
  assert.match(r.stdout, /file not found/);
  writeFileSync(join(dir, 'bad.json'), '{ nope');
  r = cli(join(dir, 'bad.json'), join(dir, 'd.xml'));
  assert.match(r.stdout, /not valid JSON/);
  r = cli(input);
  assert.match(r.stdout, /usage/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('junit-report tests passed');
