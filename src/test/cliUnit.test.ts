import * as assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { changelogWithEntry, createRepoFixture, emptyChangelog, type RepoFixture } from './repoFixture';

// The CLI reads PKG_GUARD_ROOT when it loads, so the fixture must exist first.
let fixture: RepoFixture;
let cli: any;
let previousRoot: string | undefined;
let baseHead: string;
before(() => {
  fixture = createRepoFixture();
  previousRoot = process.env.PKG_GUARD_ROOT;
  process.env.PKG_GUARD_ROOT = fixture.dir;
  cli = require('../../scripts/cli.js');
  baseHead = fixture.git('rev-parse', 'HEAD');
});
after(() => {
  if (previousRoot === undefined) delete process.env.PKG_GUARD_ROOT;
  else process.env.PKG_GUARD_ROOT = previousRoot;
  fixture.dispose();
});
// Every file is tracked, so a hard reset restores the pristine fixture and keeps tests order-independent.
beforeEach(() => { fixture.git('reset', '--hard', baseHead); });

const writeChangelog = (content: string) => fixture.write('CHANGELOG.md', content);

test('loading the CLI as a module runs no command and exports its functions', () => {
  for (const name of ['bumpVersion', 'changelogProblems', 'editVersionFiles', 'formatReleaseNotes', 'isCandidate', 'lastReleaseTag', 'manageChangelog', 'nextBuildVersion', 'notesToHtml', 'parseChangelog', 'releaseNotesBody', 'readVersionConfig', 'renderChangelog']) {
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

test('bumpVersion rc: a release goes to the next minor candidate, a candidate to the next candidate', () => {
  assert.equal(cli.bumpVersion('0.1.3', 'rc'), '0.2.0-rc.1');
  assert.equal(cli.bumpVersion('0.2.0-rc.1', 'rc'), '0.2.0-rc.2');
  assert.equal(cli.bumpVersion('0.2.0-rc.9', 'rc'), '0.2.0-rc.10');
});

test('bumpVersion: patch, minor and major finish a candidate as x.y.z', () => {
  for (const kind of ['patch', 'minor', 'major']) assert.equal(cli.bumpVersion('0.2.0-rc.2', kind), '0.2.0', kind);
});

test('isCandidate recognises only x.y.z-rc.N', () => {
  assert.equal(cli.isCandidate('0.2.0-rc.1'), true);
  for (const version of ['0.2.0', '0.2.0-beta.1', '0.2.0-rc', '0.2.0-rc.1.2']) assert.equal(cli.isCandidate(version), false, version);
});

test('editVersionFiles: rc and finishing a candidate update every version file', () => {
  cli.editVersionFiles(['rc']);
  assert.equal(cli.readVersionConfig().version, '0.2.0-rc.1');
  assert.equal(JSON.parse(fixture.read('package.json')).version, '0.2.0-rc.1');
  cli.editVersionFiles(['patch']);
  assert.equal(cli.readVersionConfig().version, '0.2.0');
  assert.match(fixture.read('platforms/jetbrains/gradle.properties'), /^version=0\.2\.0$/m);
});

test('release notes: a release uses its own section, a candidate uses Unreleased', () => {
  assert.equal(cli.releaseNotesBody('0.1.0'), '### Fixed\n\n- An old thing.');
  assert.equal(cli.releaseNotesBody('0.2.0-rc.1'), '### Added\n\n- A new thing.');
  assert.throws(() => cli.releaseNotesBody('0.2.0'), /no notes for 0\.2\.0/);
  assert.ok(cli.formatReleaseNotes('0.2.0-rc.1').startsWith("## What's New\n\n### Added\n\n- A new thing.\n"));
});

test('release notes: link the tester guide and state the JetBrains Node.js requirement', () => {
  const notes: string = cli.formatReleaseNotes('0.2.0-rc.1');
  assert.match(notes, /\[docs\/tester-guide\.md\]\(https:\/\/github\.com\/albiummid\/pkg-guard\/blob\/v0\.2\.0-rc\.1\/docs\/tester-guide\.md\)/);
  assert.match(notes, /Node\.js 24\+/);
});

test('release notes: a candidate falls back to commit-generated notes when Unreleased is empty', () => {
  writeChangelog(emptyChangelog);
  assert.throws(() => cli.releaseNotesBody('0.2.0-rc.1'), /no notes for 0\.2\.0-rc\.1/);
  fixture.git('commit', '-am', 'chore: empty unreleased');
  fixture.git('commit', '--allow-empty', '-m', 'feat(scan): shiny thing');
  assert.equal(cli.releaseNotesBody('0.2.0-rc.1'), '### Added\n\n- **scan:** Shiny thing');
});

test('changelog check: a candidate needs no section, a release does', () => {
  assert.deepEqual(cli.changelogProblems(changelogWithEntry, '0.2.0-rc.1'), []);
  assert.deepEqual(cli.changelogProblems(changelogWithEntry, '0.1.0'), []);
  assert.deepEqual(cli.changelogProblems(changelogWithEntry, '0.2.0'), ['no notes for 0.2.0']);
  assert.equal(cli.manageChangelog(['--check', '0.2.0-rc.1']), 0);
});

test('release notes: notesToHtml renders headings, bullets, code, bold and links', () => {
  assert.equal(
    cli.notesToHtml('### Added\n\n- **Bold** `code` <b>\n- [site](https://example.com)\n\ntext'),
    '<h3>Added</h3>\n<ul>\n<li><b>Bold</b> <code>code</code> &lt;b&gt;</li>\n<li><a href="https://example.com">site</a></li>\n</ul>\n<p>text</p>',
  );
});

test('nextBuildVersion: the patch after the last release plus the run number', () => {
  assert.equal(cli.nextBuildVersion('v0.1.3', 57), '0.1.4-next.57');
  assert.equal(cli.nextBuildVersion('v0.9.9', '1'), '0.9.10-next.1');
  assert.equal(cli.nextBuildVersion(undefined, 57), '0.0.1-next.57');
  assert.throws(() => cli.nextBuildVersion('v0.1.3', 'abc'), /whole number/);
  assert.throws(() => cli.nextBuildVersion('0.1.3', 1), /Not a release tag/);
});

test('lastReleaseTag: candidate tags are ignored when finding the last release', () => {
  const tags = ['v0.1.3', 'v0.2.0-rc.1', 'v0.1.10'];
  const remove = (tag: string) => { try { fixture.git('tag', '-d', tag); } catch { /* not there */ } };
  tags.forEach(remove);
  try {
    for (const tag of tags) fixture.git('tag', tag, baseHead);
    assert.equal(cli.lastReleaseTag(), 'v0.1.10');
    assert.equal(cli.nextBuildVersion(cli.lastReleaseTag(), 57), '0.1.11-next.57');
    remove('v0.1.10');
    assert.equal(cli.lastReleaseTag(), 'v0.1.3');
    remove('v0.1.3');
    assert.equal(cli.lastReleaseTag(), undefined);
    assert.equal(cli.nextBuildVersion(cli.lastReleaseTag(), 57), '0.0.1-next.57');
  } finally {
    tags.forEach(remove);
  }
});
