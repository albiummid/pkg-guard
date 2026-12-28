import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createRepoFixture, type RepoFixture } from './repoFixture';

// The CLI reads PKG_GUARD_ROOT when it loads, so the fixture must exist first (as in cliUnit.test.ts).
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
beforeEach(() => { fixture.git('reset', '--hard', baseHead); });

/** Runs `version --check` and returns its status with the lines it printed to stderr. */
function check(): { status: number; messages: string[] } {
  const messages: string[] = [];
  const original = console.error;
  console.error = (...parts: unknown[]) => { messages.push(parts.join(' ')); };
  try {
    return { status: cli.editVersionFiles(['--check']), messages };
  } finally {
    console.error = original;
  }
}

// Every file the registry generates, with text inside its generated part to change by hand. Changing it must fail the check.
// (plugin.xml is hand-written outside its generated blocks, so only text inside them counts.)
const GENERATED: [file: string, needle: string][] = [
  ['platforms/vscode/src/ecosystems.generated.ts', "pattern: '**/Dockerfile'"],
  ['platforms/jetbrains/src/main/resources/META-INF/plugin.xml', 'org.toml.lang'],
  ['platforms/jetbrains/src/main/resources/META-INF/pkgguard-toml.xml', '<idea-plugin>'],
  ['platforms/jetbrains/src/main/resources/META-INF/pkgguard-yaml.xml', '<idea-plugin>'],
  ['platforms/jetbrains/src/main/kotlin/dev/pkgguard/GeneratedEcosystems.kt', 'EcosystemRegistration("docker"'],
];

test('version --check passes on a repository whose generated IDE files are current', () => {
  assert.deepEqual(check(), { status: 0, messages: [] });
});

for (const [file, needle] of GENERATED) {
  test(`version --check fails when ${file} drifts from the registry, and passes once it is regenerated`, () => {
    const original = fixture.read(file);
    assert.ok(original.includes(needle), `${file} holds ${needle}`);
    fixture.write(file, original.replace(needle, `${needle} /* edited by hand */`));
    const drifted = check();
    assert.equal(drifted.status, 1);
    assert.ok(drifted.messages.some((m) => m.includes(`out of sync: ${file}`)), drifted.messages.join('\n'));
    fixture.write(file, original);
    assert.equal(check().status, 0);
  });
}

test('version --check fails when a generated IDE file is missing', () => {
  fixture.git('rm', '-q', 'platforms/jetbrains/src/main/resources/META-INF/pkgguard-toml.xml');
  const result = check();
  assert.equal(result.status, 1);
  assert.ok(result.messages.some((m) => m.includes('pkgguard-toml.xml')), result.messages.join('\n'));
});

test('version --check fails when package.json loses an activation event or a setting of an ecosystem', () => {
  const pkg = JSON.parse(fixture.read('platforms/vscode/package.json'));
  const withoutDocker = { ...pkg, activationEvents: pkg.activationEvents.filter((e: string) => e !== 'onLanguage:dockerfile') };
  fixture.write('platforms/vscode/package.json', `${JSON.stringify(withoutDocker, null, 2)}\n`);
  assert.equal(check().status, 1, 'an activation event is missing');

  const withoutSetting = JSON.parse(JSON.stringify(pkg));
  delete withoutSetting.contributes.configuration.properties['pkgGuard.ecosystems.docker.enabled'];
  fixture.write('platforms/vscode/package.json', `${JSON.stringify(withoutSetting, null, 2)}\n`);
  assert.equal(check().status, 1, 'a setting is missing');

  fixture.write('platforms/vscode/package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  assert.equal(check().status, 0);
});

test('version <bump> regenerates the IDE files, so the check passes after it', () => {
  fixture.git('rm', '-q', 'platforms/vscode/src/ecosystems.generated.ts');
  assert.equal(cli.editVersionFiles(['minor']), 0);
  assert.match(fixture.read('platforms/vscode/src/ecosystems.generated.ts'), /pattern: '\*\*\/Dockerfile'/);
  assert.equal(check().status, 0);
});
