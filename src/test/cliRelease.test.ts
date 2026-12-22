import * as assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createRepoFixture, emptyChangelog, type RepoFixture } from './repoFixture';

let repo: RepoFixture;
beforeEach(() => { repo = createRepoFixture(); });
afterEach(() => repo.dispose());

const versionFiles = ['version.yml', 'package.json', 'platforms/vscode/package.json', 'platforms/jetbrains/gradle.properties', 'platforms/openidea/Cargo.toml', 'platforms/openidea/Cargo.lock', 'platforms/openidea/plugin.toml', 'CHANGELOG.md'];
const snapshot = () => ({ files: versionFiles.map((file) => repo.read(file)), status: repo.git('status', '--porcelain'), tags: repo.git('tag', '--list'), head: repo.git('rev-parse', 'HEAD') });

test('release refuses on a dirty tree', () => {
  repo.write('stray.txt', 'x');
  const before = snapshot();
  const result = repo.cli('release', 'patch', '--skip-checks');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Working tree is not clean/);
  assert.deepEqual(snapshot(), before);
  assert.equal(repo.git('tag', '--list'), '');
});

test('release refuses off master', () => {
  repo.git('checkout', '-b', 'feature');
  const before = snapshot();
  const result = repo.cli('release', 'patch', '--skip-checks');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Release from master, not feature/);
  assert.deepEqual(snapshot(), before);
});

test('release refuses when master is behind origin', () => {
  repo.pushFromOtherClone('chore: elsewhere');
  const result = repo.cli('release', 'patch', '--skip-checks');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /1 commit\(s\) behind origin/);
});

test('release commits, tags and updates version.yml and the changelog', () => {
  const result = repo.cli('release', 'minor', '--skip-checks');
  assert.equal(result.status, 0, result.stderr);
  assert.match(repo.read('version.yml'), /^version: 0\.2\.0$/m);
  assert.equal(JSON.parse(repo.read('package.json')).version, '0.2.0');
  assert.match(repo.read('platforms/jetbrains/gradle.properties'), /^version=0\.2\.0$/m);
  assert.match(repo.read('platforms/openidea/Cargo.toml'), /^version = "0\.2\.0"$/m);
  assert.match(repo.read('platforms/openidea/plugin.toml'), /^version = "0\.2\.0"$/m);
  assert.match(repo.read('CHANGELOG.md'), /^## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}$/m);
  assert.equal(repo.git('log', '-1', '--pretty=%s'), 'chore: release v0.2.0');
  assert.equal(repo.git('status', '--porcelain'), '');
  // An annotated tag is a tag object, not a plain commit ref.
  assert.equal(repo.git('cat-file', '-t', 'v0.2.0'), 'tag');
  assert.equal(repo.git('tag', '-l', '--format=%(contents:subject)', 'v0.2.0'), 'Pkg Guard v0.2.0');
  assert.equal(repo.git('ls-remote', '--tags', 'origin'), '');
});

test('release accepts an explicit version', () => {
  assert.equal(repo.cli('release', '1.0.0', '--skip-checks').status, 0);
  assert.equal(repo.git('describe', '--tags', '--abbrev=0'), 'v1.0.0');
});

test('a failure after the bump reverts the files', () => {
  repo.write('CHANGELOG.md', emptyChangelog);
  repo.git('commit', '-am', 'chore: empty unreleased');
  const before = snapshot();
  const result = repo.cli('release', 'patch', '--skip-checks');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the version bump was reverted/);
  assert.deepEqual(snapshot(), before);
  assert.match(repo.read('version.yml'), /^version: 0\.1\.0$/m);
  assert.equal(JSON.parse(repo.read('package.json')).version, '0.1.0');
  assert.equal(JSON.parse(repo.read('platforms/vscode/package.json')).version, '0.1.0');
  assert.match(repo.read('platforms/jetbrains/gradle.properties'), /^version=0\.1\.0$/m);
  assert.equal(repo.git('tag', '--list'), '');
});

test('release rc tags the next minor candidate and leaves the changelog byte-for-byte unchanged', () => {
  const changelog = repo.read('CHANGELOG.md');
  const result = repo.cli('release', 'rc', '--skip-checks');
  assert.equal(result.status, 0, result.stderr);
  assert.match(repo.read('version.yml'), /^version: 0\.2\.0-rc\.1$/m);
  assert.equal(JSON.parse(repo.read('package.json')).version, '0.2.0-rc.1');
  assert.match(repo.read('platforms/jetbrains/gradle.properties'), /^version=0\.2\.0-rc\.1$/m);
  assert.equal(repo.read('CHANGELOG.md'), changelog);
  assert.equal(repo.git('log', '-1', '--pretty=%s'), 'chore: release v0.2.0-rc.1');
  assert.equal(repo.git('status', '--porcelain'), '');
  assert.equal(repo.git('cat-file', '-t', 'v0.2.0-rc.1'), 'tag');
  assert.equal(repo.git('tag', '-l', '--format=%(contents:subject)', 'v0.2.0-rc.1'), 'Pkg Guard v0.2.0-rc.1');
  assert.equal(repo.git('ls-remote', '--tags', 'origin'), '');
});

test('release rc works when Unreleased is empty', () => {
  repo.write('CHANGELOG.md', emptyChangelog);
  repo.git('commit', '-am', 'chore: empty unreleased');
  assert.equal(repo.cli('release', 'rc', '--skip-checks').status, 0);
  assert.equal(repo.read('CHANGELOG.md'), emptyChangelog);
});

test('a second release rc increments the candidate number', () => {
  assert.equal(repo.cli('release', 'rc', '--skip-checks').status, 0);
  const result = repo.cli('release', 'rc', '--skip-checks');
  assert.equal(result.status, 0, result.stderr);
  assert.match(repo.read('version.yml'), /^version: 0\.2\.0-rc\.2$/m);
  assert.deepEqual(repo.git('tag', '--list').split('\n').sort(), ['v0.2.0-rc.1', 'v0.2.0-rc.2']);
  assert.equal(repo.git('log', '-1', '--pretty=%s'), 'chore: release v0.2.0-rc.2');
});

test('release rc --push pushes master and the candidate tag', () => {
  assert.equal(repo.cli('release', 'rc', '--push', '--skip-checks').status, 0);
  assert.equal(repo.git('--git-dir', repo.origin, 'rev-parse', 'master'), repo.git('rev-parse', 'HEAD'));
  assert.match(repo.git('ls-remote', '--tags', 'origin'), /refs\/tags\/v0\.2\.0-rc\.1$/m);
});

for (const kind of ['patch', 'minor', 'major']) {
  test(`release ${kind} after a candidate tags v0.2.0 and moves Unreleased into its section`, () => {
    assert.equal(repo.cli('release', 'rc', '--skip-checks').status, 0);
    const result = repo.cli('release', kind, '--skip-checks');
    assert.equal(result.status, 0, result.stderr);
    assert.match(repo.read('version.yml'), /^version: 0\.2\.0$/m);
    assert.equal(repo.git('log', '-1', '--pretty=%s'), 'chore: release v0.2.0');
    assert.equal(repo.git('cat-file', '-t', 'v0.2.0'), 'tag');
    const changelog = repo.read('CHANGELOG.md');
    assert.match(changelog, /^## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}\n\n### Added\n\n- A new thing\.$/m);
    assert.match(changelog, /^## \[Unreleased\]\n\n## \[0\.2\.0\]/m);
  });
}

test('release help lists rc', () => {
  assert.match(repo.cli('release', '--help').stdout, /patch\|minor\|major\|rc\|x\.y\.z/);
});

test('release --push pushes master and the tag to origin', () => {
  const result = repo.cli('release', 'patch', '--push', '--skip-checks');
  assert.equal(result.status, 0, result.stderr);
  const head = repo.git('rev-parse', 'HEAD');
  assert.equal(repo.git('--git-dir', repo.origin, 'rev-parse', 'master'), head);
  assert.match(repo.git('ls-remote', '--tags', 'origin'), /refs\/tags\/v0\.1\.1$/m);
});
