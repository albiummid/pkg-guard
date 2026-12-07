import * as assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { changelogWithEntry, createRepoFixture, emptyChangelog, type RepoFixture } from './repoFixture';

// The CLI reads PKG_GUARD_ROOT when it loads, so the fixture must exist first.
let fixture: RepoFixture;
let cli: any;
let previousRoot: string | undefined;
before(() => {
  fixture = createRepoFixture();
  previousRoot = process.env.PKG_GUARD_ROOT;
  process.env.PKG_GUARD_ROOT = fixture.dir;
  cli = require('../../scripts/cli.js');
});
after(() => {
  if (previousRoot === undefined) delete process.env.PKG_GUARD_ROOT;
  else process.env.PKG_GUARD_ROOT = previousRoot;
  fixture.dispose();
});
// Every file is tracked, so a hard reset restores the pristine fixture and keeps tests order-independent.
beforeEach(() => { fixture.git('reset', '--hard'); });

const writeChangelog = (content: string) => fixture.write('CHANGELOG.md', content);

test('loading the CLI as a module runs no command and exports its functions', () => {
  for (const name of ['bumpVersion', 'changelogProblems', 'editVersionFiles', 'formatReleaseNotes', 'manageChangelog', 'notesToHtml', 'parseChangelog', 'readVersionConfig', 'renderChangelog']) {
    assert.equal(typeof cli[name], 'function', name);
  }
});

test('bumpVersion: patch, minor, major', () => {
  assert.equal(cli.bumpVersion('1.2.3', 'patch'), '1.2.4');
  assert.equal(cli.bumpVersion('1.2.3', 'minor'), '1.3.0');
  assert.equal(cli.bumpVersion('1.2.3', 'major'), '2.0.0');
  assert.throws(() => cli.bumpVersion('nope', 'patch'), /expected x\.y\.z/);
  assert.throws(() => cli.bumpVersion('1.2.3', 'bogus'), /Unknown bump "bogus"/);
});

test('editVersionFiles: bumps a keyword across every version file', () => {
  assert.equal(cli.editVersionFiles(['minor']), 0);
  assert.equal(cli.readVersionConfig().version, '0.2.0');
  assert.equal(JSON.parse(fixture.read('package.json')).version, '0.2.0');
  assert.equal(JSON.parse(fixture.read('platforms/vscode/package.json')).version, '0.2.0');
  assert.match(fixture.read('platforms/jetbrains/gradle.properties'), /^version=0\.2\.0$/m);
  assert.equal(cli.editVersionFiles(['--check']), 0);
});

test('editVersionFiles: takes an explicit version', () => {
  cli.editVersionFiles(['3.4.5-beta.1']);
  assert.equal(cli.readVersionConfig().version, '3.4.5-beta.1');
  assert.equal(JSON.parse(fixture.read('package.json')).version, '3.4.5-beta.1');
});

test('editVersionFiles: rejects an invalid version and leaves the files alone', () => {
  assert.throws(() => cli.editVersionFiles(['1.2']), /Invalid version: 1\.2/);
  assert.equal(cli.readVersionConfig().version, '0.1.0');
  assert.equal(fixture.git('status', '--porcelain'), '');
});

test('changelog: parse and render round-trip', () => {
  const parsed = cli.parseChangelog(changelogWithEntry);
  assert.deepEqual(parsed.sections.map((s: any) => [s.name, s.date]), [['Unreleased', undefined], ['0.1.0', '2026-01-01']]);
  assert.equal(parsed.sections[0].body, '### Added\n\n- A new thing.');
  assert.equal(cli.renderChangelog(parsed), changelogWithEntry);
});

test('changelog add: moves Unreleased into a dated section', () => {
  assert.equal(cli.manageChangelog(['add', '0.2.0']), 0);
  const sections = cli.parseChangelog(fixture.read('CHANGELOG.md')).sections;
  assert.deepEqual(sections.map((s: any) => s.name), ['Unreleased', '0.2.0', '0.1.0']);
  assert.equal(sections[0].body, '');
  assert.equal(sections[1].body, '### Added\n\n- A new thing.');
  assert.match(sections[1].date, /^\d{4}-\d{2}-\d{2}$/);
  assert.throws(() => cli.manageChangelog(['add', '0.2.0']), /already has 0\.2\.0/);
});

test('changelog add: fails when there is nothing to release', () => {
  writeChangelog(emptyChangelog);
  assert.throws(() => cli.manageChangelog(['add', '0.2.0']), /Nothing to release/);
});

test('changelog check: accepts a valid file and reports problems', () => {
  assert.deepEqual(cli.changelogProblems(changelogWithEntry), []);
  const bad = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - soon\n\n### Misc\n\n- x\n\n### Fixed\n\n### Fixed\n';
  const problems: string[] = cli.changelogProblems(bad);
  assert.ok(problems.some((p) => /bad heading for "0\.1\.0"/.test(p)));
  assert.ok(problems.some((p) => /unknown section "### Misc"/.test(p)));
  assert.ok(problems.some((p) => /duplicate section "### Fixed"/.test(p)));
  assert.ok(cli.changelogProblems('# Changelog\n\n## [0.1.0] - 2026-01-01\n').some((p: string) => /first section must be/.test(p)));
  assert.ok(cli.changelogProblems('## [Unreleased]\n').some((p: string) => /must start with/.test(p)));
});

test('release notes: formatting with the section, downloads and installation', () => {
  const notes: string = cli.formatReleaseNotes('0.1.0');
  assert.ok(notes.startsWith("## What's New\n\n### Fixed\n\n- An old thing.\n"));
  assert.match(notes, /`pkg-guard-0\.1\.0\.vsix`/);
  assert.match(notes, /`pkg-guard-jetbrains-0\.1\.0\.zip`/);
  assert.match(notes, /### Installation/);
  assert.throws(() => cli.formatReleaseNotes('9.9.9'), /no notes for 9\.9\.9/);
});

test('release notes: notesToHtml renders headings, bullets, code, bold and links', () => {
  assert.equal(
    cli.notesToHtml('### Added\n\n- **Bold** `code` <b>\n- [site](https://example.com)\n\ntext'),
    '<h3>Added</h3>\n<ul>\n<li><b>Bold</b> <code>code</code> &lt;b&gt;</li>\n<li><a href="https://example.com">site</a></li>\n</ul>\n<p>text</p>',
  );
});
