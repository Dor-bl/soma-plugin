// Turn a run-manual-test result into JUnit XML, the format CI servers and test management
// tools import (Jenkins, GitLab, Azure DevOps, TestRail, Xray). run-manual-test writes the
// already-redacted report as JSON, this script writes the XML next to it.
//
// Usage: node scripts/junit-report.mjs <run.json> <report.xml>
//
// Input (at most 1 MB):
//   { "name": "Login with a test user",
//     "header": { "engine": "Appium", "device": "Pixel 6", "os": "Android 13", ... },
//     "steps": [ { "step": 1, "action": "...", "expected": "...", "observed": "...",
//                  "status": "PASS" | "FAIL" | "BLOCKED", "screenshot": "<path>" } ],
//     "verdict": "FAIL at step 3" }
// Each step becomes a <testcase>: FAIL as <failure>, BLOCKED as <skipped>. Header values
// become <properties>, a FAIL screenshot path a [[ATTACHMENT|path]] line in <system-out>.
// Text is masked again with har-summary's patterns (bearer tokens, JWTs, emails, card
// numbers) as a second pass after the skill's redaction; it is not a guarantee.
// The output must end in .xml and must not exist yet: the script never overwrites a file.
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskText } from './har-summary.mjs';

export const MAX_BYTES = 1024 ** 2;
export const MAX_STEPS = 500;
const FIELD_CHARS = 4000;
const STATUSES = new Set(['PASS', 'FAIL', 'BLOCKED']);

// Characters XML 1.0 does not allow, even escaped, are dropped
const INVALID_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

export function clean(value, limit = FIELD_CHARS) {
  if (value === undefined || value === null) return '';
  let text = maskText(String(value)).replace(INVALID_XML, '');
  if (text.length > limit) text = `${text.slice(0, limit)}…`;
  return text;
}

export function escapeXml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const attr = (value, limit) => escapeXml(clean(value, limit)).replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');
const text = (value, limit) => escapeXml(clean(value, limit));

export function validateRun(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) throw new Error('the run must be a JSON object');
  if (!Array.isArray(run.steps) || run.steps.length === 0) throw new Error('"steps" must be a non-empty list');
  if (run.steps.length > MAX_STEPS) throw new Error(`at most ${MAX_STEPS} steps`);
  run.steps.forEach((step, i) => {
    if (!step || typeof step !== 'object') throw new Error(`step ${i + 1} must be an object`);
    const status = String(step.status ?? '').toUpperCase();
    if (!STATUSES.has(status)) throw new Error(`step ${i + 1}: status must be PASS, FAIL or BLOCKED`);
  });
  if (run.header !== undefined && (typeof run.header !== 'object' || run.header === null || Array.isArray(run.header))) {
    throw new Error('"header" must be an object');
  }
}

export function toJUnit(run) {
  validateRun(run);
  const suite = clean(run.name, 200) || 'Manual test case';
  const steps = run.steps.map((step, i) => ({ ...step, status: String(step.status).toUpperCase(), number: step.step ?? i + 1 }));
  const failures = steps.filter((s) => s.status === 'FAIL').length;
  const skipped = steps.filter((s) => s.status === 'BLOCKED').length;
  const date = run.header?.date;

  const lines = ['<?xml version="1.0" encoding="UTF-8"?>'];
  lines.push(`<testsuites name="SOMA" tests="${steps.length}" failures="${failures}" errors="0" skipped="${skipped}">`);
  lines.push(`  <testsuite name="${attr(suite)}" tests="${steps.length}" failures="${failures}" errors="0" skipped="${skipped}"${date ? ` timestamp="${attr(date, 40)}"` : ''}>`);

  const props = Object.entries(run.header ?? {}).filter(([, v]) => v !== undefined && v !== null && typeof v !== 'object');
  if (run.verdict) props.push(['verdict', run.verdict]);
  if (props.length) {
    lines.push('    <properties>');
    for (const [key, value] of props) lines.push(`      <property name="${attr(key, 64)}" value="${attr(value, 500)}"/>`);
    lines.push('    </properties>');
  }

  for (const step of steps) {
    const name = `step ${clean(step.number, 10)}: ${clean(step.action, 200)}`;
    const open = `    <testcase classname="${attr(suite)}" name="${attr(name)}"`;
    const details = `Expected: ${clean(step.expected)}\nObserved: ${clean(step.observed)}`;
    if (step.status === 'PASS') {
      lines.push(`${open}/>`);
      continue;
    }
    lines.push(`${open}>`);
    if (step.status === 'FAIL') {
      lines.push(`      <failure message="${attr(step.observed, 500)}" type="FAIL">${escapeXml(details)}</failure>`);
      if (step.screenshot) lines.push(`      <system-out>[[ATTACHMENT|${text(step.screenshot, 1000)}]]</system-out>`);
    } else {
      lines.push(`      <skipped message="${attr(step.observed || 'BLOCKED', 500)}"/>`);
    }
    lines.push('    </testcase>');
  }
  lines.push('  </testsuite>', '</testsuites>', '');
  return lines.join('\n');
}

export function readRun(path) {
  if (extname(path).toLowerCase() !== '.json') throw new Error('only a .json run file is read');
  if (statSync(path).size > MAX_BYTES) throw new Error('run file is larger than 1 MB');
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('run file is not valid JSON');
  }
}

export function writeReport(out, xml) {
  if (extname(out).toLowerCase() !== '.xml') throw new Error('the report must end in .xml');
  if (existsSync(out)) throw new Error('the report file already exists; choose another name');
  writeFileSync(out, xml, { encoding: 'utf8', flag: 'wx' });
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const [input, out, ...rest] = process.argv.slice(2);
    if (!input || !out || rest.length) throw new Error('usage: node scripts/junit-report.mjs <run.json> <report.xml>');
    const run = readRun(input);
    const xml = toJUnit(run);
    writeReport(out, xml);
    const statuses = run.steps.map((s) => String(s.status).toUpperCase());
    const count = (s) => statuses.filter((x) => x === s).length;
    console.log(`Wrote ${out}: ${statuses.length} steps, ${count('PASS')} passed, ${count('FAIL')} failed, ${count('BLOCKED')} blocked`);
  } catch (err) {
    console.log(`ERROR: ${err.code === 'ENOENT' ? 'file not found' : err.message}`);
    process.exit(1);
  }
}
