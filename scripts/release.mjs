#!/usr/bin/env node
// Prepares a release: bumps the version in both plugin manifests (Claude Code
// and Codex) and the README badge,
// and collects the changelog.d/ entries into CHANGELOG.md under a dated version heading.
//
//   node scripts/release.mjs 0.3.0 --summary "One or two sentences."   # today's date (UTC)
//   node scripts/release.mjs 0.3.0 --date 2026-12-01   # summary already under Unreleased
//   node scripts/release.mjs --notes 0.3.0       # print the release notes: that version's summary and a changelog link
//   node scripts/release.mjs 0.3.0 --pr          # also branch from origin/develop, commit, push, open the PR into develop
//   node scripts/release.mjs --promote 0.3.0     # after that PR merged: open the develop -> main PR
//   node scripts/release.mjs --pending           # fail if changelog.d/ has entries (CI, on PRs into main)
//
// Run with the version already in plugin.json to date a heading that was
// prepared earlier (e.g. "## [0.2.0] - not yet tagged"). The release itself
// (tag and GitHub release) is made by .github/workflows/release.yml when the
// version change lands on main. --pr and --promote need git and a signed-in gh.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function isValidSemver(version) {
  return SEMVER.test(version ?? '');
}

// Runs fn on the text with LF line endings and restores CRLF if the text used it
// (Windows checkouts with core.autocrlf).
export function keepEol(text, fn) {
  const crlf = text.includes('\r\n');
  const out = fn(crlf ? text.replace(/\r\n/g, '\n') : text);
  return crlf ? out.replace(/\n/g, '\r\n') : out;
}

// SemVer precedence: core numbers first; a prerelease sorts before its release;
// prerelease identifiers compare numerically when both are numeric, numeric
// before alphanumeric, otherwise as text; a shorter identifier list sorts first.
export function compareVersions(a, b) {
  const split = (v) => {
    const i = v.indexOf('-');
    return i === -1 ? [v, ''] : [v.slice(0, i), v.slice(i + 1)];
  };
  const [ca, pa] = split(a);
  const [cb, pb] = split(b);
  const na = ca.split('.').map(Number);
  const nb = cb.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (na[i] !== nb[i]) return na[i] - nb[i];
  if (pa === pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const ia = pa.split('.');
  const ib = pb.split('.');
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    if (ia[i] === undefined) return -1;
    if (ib[i] === undefined) return 1;
    const da = /^\d+$/.test(ia[i]);
    const db = /^\d+$/.test(ib[i]);
    if (da && db && Number(ia[i]) !== Number(ib[i])) return Number(ia[i]) - Number(ib[i]);
    if (da !== db) return da ? -1 : 1;
    if (ia[i] !== ib[i]) return ia[i] < ib[i] ? -1 : 1;
  }
  return 0;
}

// True for a real calendar date in YYYY-MM-DD form.
export function isValidDate(date) {
  if (!DATE.test(date ?? '')) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

export function bumpManifest(text, version) {
  const re = /("version"\s*:\s*")[^"]*(")/;
  if (!re.test(text)) throw new Error('plugin.json: "version" not found');
  return text.replace(re, `$1${version}$2`);
}

export function bumpBadge(text, version) {
  const re = /(badge\/version-)[\w.-]+?(-\w+\.svg)/;
  if (!re.test(text)) throw new Error('README.md: version badge not found');
  // shields.io reads a single hyphen as a field separator; "--" is a literal one
  return text.replace(re, `$1${version.replaceAll('-', '--')}$2`);
}

const heading = (version) => new RegExp(`^## \\[${escape(version)}\\][^\\n]*$`, 'm');

// Unreleased changes live in changelog.d/, one file per change, so PRs never edit
// the same lines of CHANGELOG.md. A fragment is named <slug>.<group>.md and holds
// one "- " entry; release.mjs collects them into the version's section.
export const FRAGMENT_DIR = 'changelog.d';
export const GROUPS = {
  added: 'Added',
  changed: 'Changed',
  deprecated: 'Deprecated',
  removed: 'Removed',
  fixed: 'Fixed',
  security: 'Security',
  contributors: 'For contributors',
};
const FRAGMENT_NAME = /^([a-z0-9][a-z0-9-]*)\.([a-z]+)\.md$/;
// Files in changelog.d/ that are not fragments: its README, dotfiles (.DS_Store,
// .gitkeep) and Windows thumbnails
export const isFragmentFile = (name) => name !== 'README.md' && name !== 'Thumbs.db' && !name.startsWith('.');

// What a changelog.d/ folder holds: the fragment file names, and any subfolders
// (entries belong directly in changelog.d/; a subfolder is reported, never read).
// A symlink counts as what it points to; a broken one is listed as a file, so reading it fails
export function readFragmentDir(dir) {
  const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
  const files = [];
  const folders = [];
  for (const e of entries) {
    const target = e.isSymbolicLink() ? statSync(join(dir, e.name), { throwIfNoEntry: false }) : e;
    if (target?.isDirectory()) folders.push(e.name);
    else if ((!target || target.isFile()) && isFragmentFile(e.name)) files.push(e.name);
  }
  return { files: files.sort(), folders: folders.sort() };
}
export const folderProblem = (folders) =>
  `${folders.map((f) => `${FRAGMENT_DIR}/${f}/`).join(', ')}: no folders in ${FRAGMENT_DIR}/; put each entry file directly in it`;

// Problems with fragments given as [{ name, text }]: the name's form and group,
// and that the file holds exactly one entry of at most MAX_ENTRY characters.
export function fragmentProblems(fragments) {
  const problems = [];
  for (const { name, text } of fragments) {
    const m = FRAGMENT_NAME.exec(name);
    if (!m) {
      problems.push(`${name}: name it <slug>.<group>.md, e.g. env-header.added.md`);
      continue;
    }
    // Own keys only: an inherited name such as "constructor" is not a group
    if (!Object.hasOwn(GROUPS, m[2])) problems.push(`${name}: unknown group "${m[2]}"; use one of ${Object.keys(GROUPS).join(', ')}`);
    if (!text.trim()) {
      problems.push(`${name}: the file is empty; write the entry in it`);
      continue;
    }
    const lines = text.replace(/\r\n/g, '\n').trim().split('\n');
    if (!lines[0].startsWith('- ')) problems.push(`${name}: start the entry with "- "`);
    if (lines.some((l) => !l.trim())) problems.push(`${name}: one entry only, without blank lines`);
    else if (lines.slice(1).some((l) => l.startsWith('- '))) problems.push(`${name}: one entry per file; put the other change in its own file`);
    // A line at the left margin could be a heading that ends the release's section
    else if (lines.slice(1).some((l) => !/^\s/.test(l))) problems.push(`${name}: indent the entry's continuation lines`);
    const entry = lines.map((l) => l.trim()).join(' ');
    if (entry.length > MAX_ENTRY) problems.push(`${name}: entry is ${entry.length} characters (max ${MAX_ENTRY}); move the detail to the PR`);
  }
  return problems;
}

// The "###" groups of a section, built from fragments: groups in GROUPS order,
// entries in each by the last "#123" they cite (the PR or issue an entry ends with),
// then by file name.
export function fragmentGroups(fragments) {
  const number = (f) => Number([...f.text.matchAll(/#(\d+)/g)].at(-1)?.[1] ?? Infinity);
  const byGroup = new Map();
  for (const f of fragments) {
    const group = FRAGMENT_NAME.exec(f.name)[2];
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(f);
  }
  return Object.keys(GROUPS).filter((g) => byGroup.has(g)).map((g) => {
    const entries = byGroup.get(g)
      .sort((a, b) => number(a) - number(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((f) => f.text.replace(/\r\n/g, '\n').trim());
    return `### ${GROUPS[g]}\n\n${entries.join('\n')}`;
  }).join('\n\n');
}

// Where the Unreleased section's body starts and ends in the text.
function unreleasedBounds(text) {
  const unreleased = /^## \[Unreleased\][^\n]*\n/m.exec(text);
  if (!unreleased) return null;
  const start = unreleased.index + unreleased[0].length;
  const next = text.slice(start).search(/^## \[/m);
  return { start, end: next === -1 ? text.length : start + next };
}

// Returns the changelog with the version's heading dated. If the heading does not
// exist yet, it is created from the fragments, under the summary (from --summary,
// or else the text already under Unreleased), which then leaves Unreleased.
// A heading prepared earlier is only dated, so fragments or a --summary given
// with one are refused rather than dropped.
export function cutChangelog(text, version, date, { fragments = [], summary = '' } = {}) {
  const dated = `## [${version}] - ${date}`;
  if (heading(version).test(text)) {
    const dropped = [fragments.length && `${fragments.length} ${FRAGMENT_DIR}/ entries`, summary.trim() && 'the --summary text'].filter(Boolean);
    if (dropped.length) {
      throw new Error(`CHANGELOG.md already has a ${version} heading, which release.mjs only dates, so ${dropped.join(' and ')} would be dropped. ` +
        `Remove the heading so release.mjs builds the section, or move them into it by hand and delete the ${FRAGMENT_DIR}/ files`);
    }
    return text.replace(heading(version), dated);
  }
  const bounds = unreleasedBounds(text);
  if (!bounds) throw new Error('CHANGELOG.md: "## [Unreleased]" heading not found');
  // Checked here because check-plugin.mjs, run after the cut, does not see them
  const problems = [...changelogProblems(text), ...fragmentProblems(fragments).map((p) => `${FRAGMENT_DIR}/${p}`)];
  if (problems.length) throw new Error(problems.join('; '));
  const intro = summary.trim() || text.slice(bounds.start, bounds.end).trim();
  if (!intro) throw new Error('no release summary: pass --summary "<one or two sentences>", or write it under "## [Unreleased]" in CHANGELOG.md');
  // A heading or entry in the summary would end the section or split it
  if (/^(#|- )/m.test(intro)) throw new Error('the release summary must be plain sentences, without "#" headings or "- " entries');
  if (intro.length > MAX_ENTRY) throw new Error(`the release summary is ${intro.length} characters; keep it under ${MAX_ENTRY}`);
  // With no fragments (only internal changes) the section is the summary alone
  const groups = fragments.length ? `${fragmentGroups(fragments)}\n\n` : '';
  return `${text.slice(0, bounds.start)}\n${dated}\n\n${intro}\n\n${groups}${text.slice(bounds.end)}`;
}

// The section's text under its heading, and the heading's date (null if undated or invalid).
export function changelogSection(text, version) {
  const m = heading(version).exec(text);
  if (!m) return null;
  const start = m.index + m[0].length;
  const next = text.slice(start).search(/^## \[/m);
  const body = (next === -1 ? text.slice(start) : text.slice(start, start + next)).trim();
  const rawDate = m[0].match(/ - (\d{4}-\d{2}-\d{2})\s*$/)?.[1] ?? null;
  const date = isValidDate(rawDate) ? rawDate : null;
  return { body, date };
}

// The summary line(s) a section opens with: its text before the first "###" heading or entry.
export function sectionSummary(body) {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const end = lines.findIndex((l) => /^(### |- )/.test(l));
  return (end === -1 ? lines : lines.slice(0, end)).join('\n').trim();
}

export const MAX_ENTRY = 300;

// Problems in CHANGELOG.md's Unreleased section, which holds at most the release
// summary (one or two sentences, at most MAX_ENTRY characters): entries belong in
// changelog.d/. Released sections are left as they were written.
export function changelogProblems(text) {
  text = text.replace(/\r\n/g, '\n');
  const bounds = unreleasedBounds(text);
  if (!bounds) return ['"## [Unreleased]" heading not found'];
  const body = text.slice(bounds.start, bounds.end);
  const problems = [];
  if (/^(- |### )/m.test(body)) {
    problems.push(`entries under "## [Unreleased]": move each to its own ${FRAGMENT_DIR}/<slug>.<group>.md (see ${FRAGMENT_DIR}/README.md), so PRs do not conflict here`);
  }
  const summary = sectionSummary(body);
  if (summary.length > MAX_ENTRY) problems.push(`the Unreleased summary is ${summary.length} characters; keep it under ${MAX_ENTRY}`);
  return problems;
}

// The GitHub release body: the section's summary (or, for an older section with
// none, the whole section) and a link to the changelog at the tag. release.yml
// passes --generate-notes, so GitHub appends the merged PRs and the compare link.
export function releaseNotes(section, version, repoUrl) {
  const intro = sectionSummary(section.body) || section.body;
  return `${intro}\n\nDetails: [CHANGELOG.md](${repoUrl}/blob/v${version}/CHANGELOG.md)\n`;
}

export const releaseBranch = (version) => `release/v${version}`;

// Why develop cannot be promoted to main for this version, or null if it can.
// developManifest and mainManifest are plugin.json as text; developChangelog is CHANGELOG.md;
// developFragments lists the file names in changelog.d/ on develop.
export function promoteProblem(version, developManifest, mainManifest, developChangelog, developFragments = []) {
  const onDevelop = JSON.parse(developManifest).version;
  const onMain = JSON.parse(mainManifest).version;
  if (onDevelop !== version) return `origin/develop has version ${onDevelop}, not ${version}; merge the release PR into develop first`;
  if (compareVersions(version, onMain) <= 0) return `origin/main already has version ${onMain}; nothing to promote`;
  const section = changelogSection(developChangelog.replace(/\r\n/g, '\n'), version);
  if (!section?.date) return `CHANGELOG.md on origin/develop has no dated ${version} heading`;
  // release.yml publishes these notes with --notes, which refuses an empty section
  if (!section.body) return `CHANGELOG.md on origin/develop has an empty ${version} section`;
  // Changes merged after the release PR would ship in this version without being listed in it
  const pending = developFragments.filter(isFragmentFile);
  if (pending.length) {
    return `origin/develop has changes merged after the ${version} release PR (${FRAGMENT_DIR}/${pending.join(`, ${FRAGMENT_DIR}/`)}): ` +
      'they would ship in it without being listed. Cut a new version that includes them, or revert them on develop and promote first';
  }
  return null;
}

function main(argv) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const path = (f) => join(root, f);
  const fail = (msg) => {
    console.error(`✘ ${msg}`);
    process.exit(1);
  };
  // Runs git or gh in the repo; exits with its output on failure.
  const run = (cmd, args) => {
    const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8' });
    if (r.error) fail(`${cmd} not found or failed to start: ${r.error.message}`);
    if (r.status !== 0) fail(`${cmd} ${args.slice(0, 2).join(' ')} failed:\n${(r.stderr || r.stdout).trim()}`);
    return r.stdout.trim();
  };
  const notesFor = (changelog, version) => changelogSection(changelog.replace(/\r\n/g, '\n'), version).body;

  if (argv[0] === '--promote') {
    const version = argv[1];
    if (!isValidSemver(version)) fail('usage: release.mjs --promote <version>');
    run('git', ['fetch', '--quiet', 'origin', 'develop', 'main']);
    const show = (ref, f) => run('git', ['show', `${ref}:${f}`]);
    const changelog = show('origin/develop', 'CHANGELOG.md');
    // Empty output when develop has no changelog.d/. Files ("blob") only: a subfolder
    // ("tree") is no entry, and check-plugin.mjs fails on it in CI
    const fragments = run('git', ['ls-tree', 'origin/develop', `${FRAGMENT_DIR}/`])
      .split('\n').filter((l) => l.split(/\s/)[1] === 'blob').map((l) => l.slice(l.lastIndexOf('/') + 1));
    const problem = promoteProblem(version, show('origin/develop', '.claude-plugin/plugin.json'), show('origin/main', '.claude-plugin/plugin.json'), changelog, fragments);
    if (problem) fail(problem);
    const open = run('gh', ['pr', 'list', '--base', 'main', '--head', 'develop', '--state', 'open', '--json', 'url', '--jq', '.[].url']);
    if (open) fail(`a develop -> main PR is already open: ${open}`);
    const body = `Promotes develop to main for ${version}. When this merges, release.yml tags v${version} and publishes the release.\n\n` +
      `**Merge with "Create a merge commit"**, not squash or rebase, so develop and main keep a shared history.\n\n## ${version}\n\n${notesFor(changelog, version)}\n`;
    const url = run('gh', ['pr', 'create', '--base', 'main', '--head', 'develop', '--title', `Release v${version}`, '--label', 'release', '--body', body]);
    console.log(`✔ Opened ${url}\nMerge it with a merge commit: gh pr merge ${url} --merge`);
    return;
  }

  if (argv[0] === '--pending') {
    // CI runs this on PRs into main: anything still in changelog.d/ would ship unlisted
    const pending = readFragmentDir(path(FRAGMENT_DIR)).files;
    if (pending.length) {
      fail(`${pending.map((n) => `${FRAGMENT_DIR}/${n}`).join(', ')}: merged after the release PR, so this would ship without listing them. ` +
        'Cut a new version that includes them (release.mjs <version> --pr), or revert them on develop');
    }
    console.log(`✔ No unreleased ${FRAGMENT_DIR}/ entries`);
    return;
  }

  if (argv[0] === '--notes') {
    const version = argv[1];
    if (!isValidSemver(version)) fail('usage: release.mjs --notes <version>');
    const section = changelogSection(readFileSync(path('CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n'), version);
    if (!section) fail(`CHANGELOG.md: no section for ${version}`);
    if (!isValidDate(section.date)) fail(`CHANGELOG.md: the ${version} heading has no date; run release.mjs ${version} first`);
    if (!section.body) fail(`CHANGELOG.md: the ${version} section is empty`);
    const repoUrl = JSON.parse(readFileSync(path('.claude-plugin/plugin.json'), 'utf8')).repository.replace(/\/$/, '');
    process.stdout.write(releaseNotes(section, version, repoUrl));
    return;
  }

  const version = argv[0];
  const dateIdx = argv.indexOf('--date');
  const date = dateIdx === -1 ? new Date().toISOString().slice(0, 10) : argv[dateIdx + 1];
  const summaryIdx = argv.indexOf('--summary');
  const summary = summaryIdx === -1 ? '' : argv[summaryIdx + 1] ?? '';
  const pr = argv.includes('--pr');
  if (!isValidSemver(version)) fail('usage: release.mjs <version> [--summary "<text>"] [--date YYYY-MM-DD] [--pr]');
  if (summaryIdx !== -1 && (!summary.trim() || summary.startsWith('--'))) fail('--summary needs the summary text');
  if (!isValidDate(date)) fail(`--date must be a real date in YYYY-MM-DD form, got ${date}`);

  const branch = releaseBranch(version);
  if (pr) {
    if (run('git', ['status', '--porcelain'])) fail('the working tree has changes; commit or set them aside first');
    run('git', ['fetch', '--quiet', 'origin', 'develop']);
    run('git', ['switch', '--quiet', '--no-track', '-c', branch, 'origin/develop']);
    console.log(`✔ On ${branch}, from origin/develop`);
  }

  const manifestPath = path('.claude-plugin/plugin.json');
  const manifest = readFileSync(manifestPath, 'utf8');
  const current = JSON.parse(manifest).version;
  if (!isValidSemver(current)) fail(`plugin.json: current version is not semver (${current})`);
  if (compareVersions(version, current) < 0) fail(`${version} is lower than the current version ${current}`);

  // Read after the switch above, so --pr releases develop's fragments
  const changelog = readFileSync(path('CHANGELOG.md'), 'utf8');
  const fragmentDir = path(FRAGMENT_DIR);
  const { files: fragmentFiles, folders } = readFragmentDir(fragmentDir);
  if (folders.length) fail(folderProblem(folders));
  // Read even for a prepared heading, so cutChangelog refuses them instead of leaving them behind
  const fragments = fragmentFiles.map((name) => ({ name, text: readFileSync(join(fragmentDir, name), 'utf8') }));

  // The Codex manifest carries the same version (check-plugin.mjs fails when they differ)
  const codexPath = path('.codex-plugin/plugin.json');
  let files;
  try {
    files = {
      [manifestPath]: keepEol(manifest, (t) => bumpManifest(t, version)),
      [codexPath]: keepEol(readFileSync(codexPath, 'utf8'), (t) => bumpManifest(t, version)),
      [path('README.md')]: keepEol(readFileSync(path('README.md'), 'utf8'), (t) => bumpBadge(t, version)),
      [path('CHANGELOG.md')]: keepEol(changelog, (t) => cutChangelog(t, version, date, { fragments, summary })),
    };
  } catch (e) {
    fail(e.message);
  }
  for (const [f, text] of Object.entries(files)) writeFileSync(f, text);
  // The fragments are now in CHANGELOG.md
  const removed = fragments.map(({ name }) => join(fragmentDir, name));
  for (const f of removed) rmSync(f);
  console.log(`✔ ${current} → ${version}, changelog dated ${date}${fragments.length ? `, ${fragments.length} entries from ${FRAGMENT_DIR}/` : ''}`);

  const check = spawnSync(process.execPath, [path('scripts/check-plugin.mjs')], { stdio: 'inherit' });
  if (check.status !== 0) process.exit(check.status ?? 1);
  if (!pr) {
    console.log(`Next: review the diff, open a PR into develop and merge it, then run release.mjs --promote ${version}`);
    return;
  }

  // Adding a deleted path stages its removal
  run('git', ['add', '--', ...Object.keys(files), ...removed]);
  run('git', ['commit', '--quiet', '-m', `Release ${version}`]);
  run('git', ['push', '--quiet', '-u', 'origin', branch]);
  const body = `Bumps the version to ${version} and dates its changelog section. After this merges, run \`node scripts/release.mjs --promote ${version}\` to open the develop -> main PR.\n\n## ${version}\n\n${notesFor(files[path('CHANGELOG.md')], version)}\n`;
  const url = run('gh', ['pr', 'create', '--base', 'develop', '--head', branch, '--title', `Release ${version}`, '--label', 'release', '--body', body]);
  console.log(`✔ Opened ${url}\nReview and merge it, then: node scripts/release.mjs --promote ${version}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
