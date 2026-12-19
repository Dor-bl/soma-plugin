#!/usr/bin/env node
// Tests for scripts/release.mjs: version bump, badge, changelog cut and release notes.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bumpBadge, bumpManifest, changelogProblems, changelogSection, compareVersions, cutChangelog, folderProblem, fragmentGroups, fragmentProblems, isFragmentFile, isValidDate, isValidSemver, keepEol, MAX_ENTRY, promoteProblem, readFragmentDir, releaseBranch, releaseNotes, sectionSummary } from './release.mjs';

let passed = 0;
const FRAGMENTS = [{ name: 'new-thing.added.md', text: '- New thing (#2)\n' }];
const cut = (text, opts = {}) => cutChangelog(text, '0.2.0', '2026-11-20', { fragments: FRAGMENTS, ...opts });

const test = (name, fn) => {
  fn();
  passed++;
  console.log(`✔ ${name}`);
};

const CHANGELOG = `# Changelog

Intro.

## [Unreleased]

One new thing.

## [0.1.0] - not tagged

### Added

- First thing
`;

test('compareVersions orders releases and prereleases', () => {
  assert.ok(compareVersions('0.2.0', '0.1.0') > 0);
  assert.ok(compareVersions('0.10.0', '0.9.9') > 0);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  assert.ok(compareVersions('1.0.0-beta.1', '1.0.0') < 0);
  assert.ok(compareVersions('0.1.0', '0.2.0') < 0);
  assert.ok(compareVersions('0.2.0-rc.10', '0.2.0-rc.2') > 0);
  assert.ok(compareVersions('1.0.0-alpha', '1.0.0-alpha.1') < 0);
  assert.ok(compareVersions('1.0.0-1', '1.0.0-alpha') < 0);
  assert.ok(compareVersions('1.0.0-beta', '1.0.0-alpha.9') > 0);
});

test('isValidSemver accepts strict SemVer and rejects malformed versions', () => {
  for (const good of ['0.1.0', '0.2.0', '1.10.20', '1.0.0-alpha', '1.0.0-alpha.1', '0.2.0-rc.1', '1.0.0-0a']) {
    assert.ok(isValidSemver(good), good);
  }
  for (const bad of ['00.2.0', '0.02.0', '0.2.00', '0.2.0-rc..1', '0.2.0-rc_1', '0.2.0-01', '0.2.0-rc.01', '0.2.0-', '0.2.0-.rc', '0.2.0-rc.', '', undefined]) {
    assert.equal(isValidSemver(bad), false, String(bad));
  }
});

test('isValidDate accepts real dates only', () => {
  assert.ok(isValidDate('2026-11-20'));
  assert.ok(isValidDate('2028-02-29'));
  for (const bad of ['2026-02-30', '2026-13-45', '2027-02-29', '2026-1-5', '', undefined]) {
    assert.equal(isValidDate(bad), false, String(bad));
  }
});

test('bumpManifest changes only the version and keeps formatting', () => {
  const text = '{\n  "name": "soma",\n  "version": "0.1.0",\n  "x": 1\n}\n';
  assert.equal(bumpManifest(text, '0.2.0'), text.replace('0.1.0', '0.2.0'));
  assert.throws(() => bumpManifest('{}', '0.2.0'), /version/);
});

test('bumpBadge rewrites the version badge only', () => {
  const text = '[![Version](https://img.shields.io/badge/version-0.1.0-blue.svg)](x) ![Status](https://img.shields.io/badge/status-beta-yellow.svg)';
  const out = bumpBadge(text, '0.2.0');
  assert.match(out, /badge\/version-0\.2\.0-blue\.svg/);
  assert.match(out, /status-beta-yellow/);
  assert.throws(() => bumpBadge('no badge', '0.2.0'), /badge/);
  const rc = bumpBadge(text, '1.0.0-rc.1');
  assert.match(rc, /badge\/version-1\.0\.0--rc\.1-blue\.svg/);
  assert.match(bumpBadge(rc, '1.0.0'), /badge\/version-1\.0\.0-blue\.svg/);
});

test('cutChangelog builds the dated section from the summary under Unreleased and the fragments', () => {
  const out = cut(CHANGELOG);
  assert.match(out, /## \[Unreleased\]\n\n## \[0\.2\.0\] - 2026-11-20\n\nOne new thing\.\n\n### Added\n\n- New thing \(#2\)\n\n## \[0\.1\.0\]/);
  assert.deepEqual(changelogSection(out, '0.2.0'), { body: 'One new thing.\n\n### Added\n\n- New thing (#2)', date: '2026-11-20' });
  assert.deepEqual(changelogProblems(out), [], 'Unreleased is empty after the cut');
});

test('cutChangelog takes --summary over the text under Unreleased', () => {
  const out = cut(CHANGELOG, { summary: 'From the flag.' });
  assert.deepEqual(changelogSection(out, '0.2.0').body, 'From the flag.\n\n### Added\n\n- New thing (#2)');
  assert.ok(!out.includes('One new thing.'), 'the old summary leaves Unreleased');
  const bare = CHANGELOG.replace('One new thing.\n\n', '');
  assert.match(cut(bare, { summary: 'Flag only.' }), /## \[0\.2\.0\] - 2026-11-20\n\nFlag only\.\n/);
});

test('cutChangelog orders groups and entries, and normalizes CRLF fragments', () => {
  const fragments = [
    { name: 'z.fixed.md', text: '- Fix (#9)\r\n' },
    { name: 'b.added.md', text: '- Later (#12)\n' },
    { name: 'a.added.md', text: '- Earlier (#3)\n' },
    { name: 'tooling.contributors.md', text: '- Script (#5)' },
    { name: 'c.added.md', text: '- No number\n' },
    { name: 'y.changed.md', text: '- Wrapped (#4)\r\n  over two lines\r\n' },
  ];
  assert.equal(fragmentGroups(fragments),
    '### Added\n\n- Earlier (#3)\n- Later (#12)\n- No number\n\n### Changed\n\n- Wrapped (#4)\n  over two lines\n\n### Fixed\n\n- Fix (#9)\n\n### For contributors\n\n- Script (#5)');
});

test('cutChangelog dates a heading prepared earlier and leaves Unreleased alone', () => {
  const prepared = CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\n## [0.2.0] - not yet tagged\n');
  const out = cutChangelog(prepared, '0.2.0', '2026-11-20');
  assert.ok(out.includes('One new thing.'));
  assert.match(out, /## \[Unreleased\]\n\n## \[0\.2\.0\] - 2026-11-20\n/);
  assert.equal(out.match(/## \[0\.2\.0\]/g).length, 1);
});

test('cutChangelog releases a summary alone when there are no fragments', () => {
  const out = cut(CHANGELOG, { fragments: [] });
  assert.match(out, /## \[Unreleased\]\n\n## \[0\.2\.0\] - 2026-11-20\n\nOne new thing\.\n\n## \[0\.1\.0\]/);
  assert.deepEqual(changelogSection(out, '0.2.0'), { body: 'One new thing.', date: '2026-11-20' });
  const bare = CHANGELOG.replace('One new thing.\n\n', '');
  assert.throws(() => cutChangelog(bare, '0.2.0', '2026-11-20'), /no release summary/);
});

test('cutChangelog refuses headings and entries in the summary', () => {
  assert.throws(() => cut(CHANGELOG, { summary: 'First.\n## [Other]\nMore.' }), /plain sentences/);
  assert.throws(() => cut(CHANGELOG, { summary: 'First.\n### Added' }), /plain sentences/);
  assert.throws(() => cut(CHANGELOG, { summary: 'First.\n- An entry' }), /plain sentences/);
  assert.ok(cut(CHANGELOG, { summary: 'Two lines,\nwrapped.' }).includes('Two lines,\nwrapped.'));
});

test('isFragmentFile skips the README, dotfiles and OS thumbnails', () => {
  assert.ok(isFragmentFile('env-header.added.md'));
  for (const name of ['README.md', '.DS_Store', '.gitkeep', 'Thumbs.db']) assert.equal(isFragmentFile(name), false, name);
});

test('changelogSection reports undated headings, invalid dates and missing versions', () => {
  assert.equal(changelogSection(CHANGELOG, '0.1.0').date, null);
  assert.equal(changelogSection(CHANGELOG.replace('not tagged', '2026-02-30'), '0.1.0').date, null);
  assert.equal(changelogSection(CHANGELOG, '9.9.9'), null);
  assert.equal(changelogSection(CHANGELOG, '0.1.0').body, '### Added\n\n- First thing');
});

test('keepEol cuts a CRLF changelog without extra lines and keeps CRLF', () => {
  const crlf = CHANGELOG.replace(/\n/g, '\r\n');
  const out = keepEol(crlf, (t) => cut(t));
  assert.equal(out, cut(CHANGELOG).replace(/\n/g, '\r\n'));
  assert.ok(!/(^|[^\r])\n/.test(out), 'no bare LF');
});

test('version dots are matched literally', () => {
  assert.equal(changelogSection(CHANGELOG.replace('[0.1.0]', '[0x1x0]'), '0.1.0'), null);
});

test('releaseBranch names the branch after the version', () => {
  assert.equal(releaseBranch('0.4.0'), 'release/v0.4.0');
});

test('promoteProblem allows only a dated, newer version that is on develop', () => {
  const m = (v) => JSON.stringify({ name: 'soma', version: v }, null, 2);
  const dated = cut(CHANGELOG);
  assert.equal(promoteProblem('0.2.0', m('0.2.0'), m('0.1.0'), dated), null);
  assert.equal(promoteProblem('0.2.0', m('0.2.0'), m('0.1.0'), dated.replace(/\n/g, '\r\n')), null);
  assert.match(promoteProblem('0.2.0', m('0.1.0'), m('0.1.0'), dated), /merge the release PR into develop first/);
  assert.match(promoteProblem('0.2.0', m('0.2.0'), m('0.2.0'), dated), /already has version 0\.2\.0/);
  assert.match(promoteProblem('0.2.0', m('0.2.0'), m('0.3.0'), dated), /already has version 0\.3\.0/);
  assert.match(promoteProblem('0.2.0', m('0.2.0'), m('0.1.0'), CHANGELOG), /no dated 0\.2\.0 heading/);
  const empty = CHANGELOG.replace('## [0.1.0]', '## [0.2.0] - 2026-11-20\n\n## [0.1.0]');
  assert.match(promoteProblem('0.2.0', m('0.2.0'), m('0.1.0'), empty), /empty 0\.2\.0 section/);
  assert.equal(promoteProblem('0.2.0', m('0.2.0'), m('0.1.0'), dated, ['README.md', '.gitkeep']), null);
  assert.match(promoteProblem('0.2.0', m('0.2.0'), m('0.1.0'), dated, ['README.md', 'late.added.md', 'fix.fixed.md']),
    /merged after the 0\.2\.0 release PR \(changelog\.d\/late\.added\.md, changelog\.d\/fix\.fixed\.md\): they would ship in it without being listed/);
});

test('cutChangelog refuses a release without a summary', () => {
  const bare = CHANGELOG.replace('One new thing.\n\n', '');
  assert.throws(() => cut(bare), /no release summary: pass --summary/);
  assert.throws(() => cut(bare, { summary: '  ' }), /no release summary/);
});

test('sectionSummary returns the text above the first heading or entry', () => {
  assert.equal(sectionSummary('One new thing.\n\n### Added\n\n- New thing'), 'One new thing.');
  assert.equal(sectionSummary('Two\nlines.\n\n- Entry'), 'Two\nlines.');
  assert.equal(sectionSummary('### Added\n\n- First thing'), '');
  assert.equal(sectionSummary('Only a summary.'), 'Only a summary.');
});

test('releaseNotes uses the summary, or the whole older section, and links the changelog', () => {
  const repo = 'https://github.com/o/r';
  assert.equal(releaseNotes({ body: 'One new thing.\n\n### Added\n\n- New thing' }, '0.2.0', repo),
    'One new thing.\n\nDetails: [CHANGELOG.md](https://github.com/o/r/blob/v0.2.0/CHANGELOG.md)\n');
  assert.match(releaseNotes({ body: '### Added\n\n- First thing' }, '0.1.0', repo), /^### Added\n\n- First thing\n\nDetails: /);
});

test('changelogProblems refuses entries under Unreleased and a long summary', () => {
  assert.deepEqual(changelogProblems(CHANGELOG), []);
  assert.deepEqual(changelogProblems(CHANGELOG.replace(/\n/g, '\r\n')), []);
  const long = 'x'.repeat(MAX_ENTRY);
  assert.match(changelogProblems(CHANGELOG.replace('One new thing.', `${long}.`)).join(), /summary is 301 characters/);
  assert.match(changelogProblems(CHANGELOG.replace('One new thing.\n', 'One new thing.\n\n- New thing\n')).join(), /move each to its own changelog\.d\//);
  assert.match(changelogProblems(CHANGELOG.replace('One new thing.\n', 'One new thing.\n\n### Added\n')).join(), /move each to its own changelog\.d\//);
  assert.deepEqual(changelogProblems(CHANGELOG.replace('- First thing', `- ${long}`)), [], 'released sections are not checked');
  assert.deepEqual(changelogProblems('# Changelog\n'), ['"## [Unreleased]" heading not found']);
});

test('fragmentProblems checks names, groups and that each file is one short entry', () => {
  assert.deepEqual(fragmentProblems(FRAGMENTS), []);
  assert.deepEqual(fragmentProblems([{ name: 'a.fixed.md', text: '- One (#1)\r\n  wrapped\r\n' }]), []);
  const one = (name, text = '- Entry (#1)\n') => fragmentProblems([{ name, text }]).join();
  assert.match(one('123.md'), /name it <slug>\.<group>\.md/);
  assert.match(one('Env.added.md'), /name it/);
  assert.match(one('notes.txt'), /name it/);
  assert.match(one('a.feature.md'), /unknown group "feature"/);
  for (const inherited of ['constructor', 'tostring', 'proto']) assert.match(one(`a.${inherited}.md`), /unknown group/, inherited);
  assert.match(one('a.constructor.md'), /unknown group "constructor"/);
  assert.match(one('a.added.md', '- Change (#1)\n## [0.9.0]\ncontinued detail\n'), /indent the entry's continuation lines/);
  assert.match(one('a.added.md', '- Change (#1)\nunindented\n'), /indent/);
  assert.match(one('a.added.md', 'Entry (#1)'), /start the entry with "- "/);
  assert.match(one('a.added.md', '- One (#1)\n- Two (#2)\n'), /one entry per file/);
  assert.match(one('a.added.md', '- One (#1)\n\n- Two (#2)\n'), /without blank lines/);
  assert.match(one('a.added.md', `- ${'x'.repeat(MAX_ENTRY)}`), /entry is 302 characters \(max 300\)/);
  assert.match(one('a.added.md', `- ${'x'.repeat(160)}\n  ${'y'.repeat(180)}`), /entry is 343 characters/);
  // An empty file gets one clear message, not "start with - " and "blank lines"
  for (const empty of ['', '\n', '  \r\n\r\n']) assert.equal(one('a.added.md', empty), 'a.added.md: the file is empty; write the entry in it', JSON.stringify(empty));
});

test('fragmentGroups sorts by the number an entry ends with, not one it cites earlier', () => {
  const fragments = [
    { name: 'b.added.md', text: '- Tool limits narrow what agents run (see #8). (#160)\n' },
    { name: 'a.added.md', text: '- Earlier change (#120)\n' },
  ];
  assert.equal(fragmentGroups(fragments), '### Added\n\n- Earlier change (#120)\n- Tool limits narrow what agents run (see #8). (#160)');
});

test('cutChangelog refuses fragments or a summary with a prepared heading instead of dropping them', () => {
  const prepared = CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\n## [0.2.0] - not yet tagged\n');
  assert.throws(() => cut(prepared), /already has a 0\.2\.0 heading.*1 changelog\.d\/ entries would be dropped/);
  assert.throws(() => cut(prepared, { fragments: [], summary: 'New.' }), /the --summary text would be dropped/);
  assert.throws(() => cut(prepared, { summary: 'New.' }), /1 changelog\.d\/ entries and the --summary text/);
  assert.match(cut(prepared, { fragments: [] }), /## \[0\.2\.0\] - 2026-11-20\n/);
});

test('readFragmentDir lists fragment files and reports subfolders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'soma-fragments-'));
  try {
    assert.deepEqual(readFragmentDir(join(dir, 'missing')), { files: [], folders: [] });
    for (const f of ['b.fixed.md', 'a.added.md', 'README.md', '.gitkeep']) writeFileSync(join(dir, f), '- X (#1)\n');
    mkdirSync(join(dir, 'archive'));
    assert.deepEqual(readFragmentDir(dir), { files: ['a.added.md', 'b.fixed.md'], folders: ['archive'] });
    assert.equal(folderProblem(['archive']), 'changelog.d/archive/: no folders in changelog.d/; put each entry file directly in it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readFragmentDir follows symlinks: to a file is a fragment, to a folder is reported', () => {
  const dir = mkdtempSync(join(tmpdir(), 'soma-fragments-'));
  try {
    writeFileSync(join(dir, 'a.added.md'), '- X (#1)\n');
    mkdirSync(join(dir, 'archive'));
    try {
      symlinkSync('a.added.md', join(dir, 'link.fixed.md'), 'file');
      symlinkSync('archive', join(dir, 'old'), 'dir');
      symlinkSync('missing.md', join(dir, 'broken.fixed.md'), 'file');
    } catch (e) {
      // Windows without Developer Mode cannot create symlinks
      if (e.code === 'EPERM') return console.log('  (symlinks not permitted here; skipped)');
      throw e;
    }
    assert.deepEqual(readFragmentDir(dir), { files: ['a.added.md', 'broken.fixed.md', 'link.fixed.md'], folders: ['archive', 'old'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cutChangelog refuses a summary or fragments that break the style rules', () => {
  assert.throws(() => cut(CHANGELOG.replace('One new thing.', `${'x'.repeat(MAX_ENTRY)}.`)), /summary is 301 characters/);
  assert.throws(() => cut(CHANGELOG, { summary: 'x'.repeat(MAX_ENTRY + 1) }), /summary is 301 characters/);
  assert.throws(() => cut(CHANGELOG, { fragments: [{ name: 'a.feature.md', text: '- X (#1)' }] }), /changelog\.d\/a\.feature\.md: unknown group/);
  assert.throws(() => cut(CHANGELOG.replace('One new thing.\n', 'One new thing.\n\n- Old style\n')), /move each to its own changelog\.d\//);
});

console.log(`✔ All ${passed} release tests passed`);
