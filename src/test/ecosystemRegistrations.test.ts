import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_ECOSYSTEM, ecosystemEnabled, listEcosystems, manifestEnabled, previewNote, registryUrlFor } from '../ecosystems/registry';
import { type EcosystemRegistration, ECOSYSTEM_REGISTRATIONS, globRegex, registrationOf } from '../ecosystems/registrations';

// The generator is plain Node in scripts/, loaded the way the repository CLI loads it.
const gen = require('../../scripts/ecosystemRegistrations.js');

/** A registration that is not in the repository. It goes through the generator only and never reaches the engine. */
function fakeEntry(overrides: Partial<EcosystemRegistration> = {}): EcosystemRegistration {
  return {
    id: 'cargo',
    status: 'preview',
    displayName: 'Cargo',
    manifests: ['Cargo.toml'],
    globs: ['**/Cargo.toml'],
    excludes: [],
    languageIds: ['toml'],
    format: 'toml',
    keywords: ['cargo'],
    registry: { url: 'https://crates.io', setting: 'pkgGuard.ecosystems.cargo.registry' },
    ...overrides,
  };
}

/** The part of package.json the registrations write into. */
const basePackage = () => ({
  name: 'pkg-guard',
  activationEvents: ['workspaceContains:**/package.json'],
  keywords: ['npm'],
  capabilities: { untrustedWorkspaces: { restrictedConfigurations: ['pkgGuard.registry'] } },
  contributes: { configuration: { properties: { 'pkgGuard.registry': { type: 'string' } } } },
});

/** plugin.xml with empty generated blocks, as the generator needs them. */
const PLUGIN_XML = [
  '<idea-plugin>',
  '  <depends>com.intellij.modules.json</depends>',
  '  <!-- BEGIN GENERATED: ecosystem depends -->',
  '  <!-- END GENERATED: ecosystem depends -->',
  '  <extensions defaultExtensionNs="com.intellij">',
  '    <!-- BEGIN GENERATED: ecosystem annotators -->',
  '    <!-- END GENERATED: ecosystem annotators -->',
  '  </extensions>',
  '</idea-plugin>',
  '',
].join('\n');

test('the registry data lists each adapter once, with the status and manifest names the adapter uses', () => {
  const adapters = listEcosystems();
  assert.deepEqual(adapters.map((e) => e.adapter.id).sort(), ECOSYSTEM_REGISTRATIONS.map((r) => r.id).sort());
  for (const { adapter, status } of adapters) {
    const registration = registrationOf(adapter.id)!;
    assert.equal(status, registration.status, adapter.id);
    assert.deepEqual([...adapter.manifestNames], registration.manifests, adapter.id);
  }
});

test('npm is stable, docker is in preview, and npm is the default ecosystem', () => {
  assert.equal(registrationOf('npm')?.status, 'stable');
  assert.equal(registrationOf('docker')?.status, 'preview');
  assert.equal(DEFAULT_ECOSYSTEM, 'npm');
});

test('loadRegistrations rejects an entry the generator cannot register', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-registry-'));
  try {
    const load = (ecosystems: unknown[]) => {
      const file = path.join(dir, 'ecosystems.json');
      fs.writeFileSync(file, JSON.stringify({ ecosystems }));
      return gen.loadRegistrations(file);
    };
    assert.equal(load([fakeEntry()]).length, 1);
    assert.throws(() => load([{ ...fakeEntry(), status: 'beta' }]), /status must be/);
    assert.throws(() => load([{ ...fakeEntry(), id: 'bad id' }]), /letters, digits/);
    assert.throws(() => load([{ ...fakeEntry(), format: 'xml' }]), /format must be/);
    assert.throws(() => load([{ ...fakeEntry(), globs: [] }]), /at least one manifest and one glob/);
    assert.throws(() => load([{ ...fakeEntry(), registry: { url: 'https://crates.io', setting: 'pkgGuard.registry' } }]), /registry needs a url/);
    assert.throws(() => load([fakeEntry(), fakeEntry()]), /listed twice/);
    assert.throws(() => load([]), /no ecosystems/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ecosystemEnabled: a preview ecosystem is off unless the user turns it on, a stable one is on unless turned off', () => {
  assert.equal(ecosystemEnabled('docker'), false);
  assert.equal(ecosystemEnabled('docker', { docker: true }), true);
  assert.equal(ecosystemEnabled('npm'), true);
  assert.equal(ecosystemEnabled('npm', { npm: false }), false);
});

test('manifestEnabled: a disabled ecosystem has nothing scanned, and a node_modules copy is never a manifest', () => {
  assert.equal(manifestEnabled('/work/package.json'), true);
  assert.equal(manifestEnabled('/work/Dockerfile'), false, 'preview is off by default');
  assert.equal(manifestEnabled('/work/Dockerfile', { docker: true }), true);
  assert.equal(manifestEnabled('/work/Dockerfile', { docker: false }), false);
  assert.equal(manifestEnabled('/work/package.json', { npm: false }), false);
  assert.equal(manifestEnabled('/work/Dockerfile.dockerignore', { docker: true }), false, 'an ignore file is not a manifest');
  assert.equal(manifestEnabled('/work/notes.txt', { docker: true }), false);
  assert.equal(manifestEnabled('/work/node_modules/left-pad/package.json'), false);
});

test('manifestEnabled: folders above the workspace exclude nothing', () => {
  const on = { 'crates.io': true };
  assert.equal(manifestEnabled('/home/a/target/app/Cargo.toml', on, '/home/a/target/app'), true);
  assert.equal(manifestEnabled('/home/a/app/target/x/Cargo.toml', on, '/home/a/app'), false);
});

test('previewNote: only a preview ecosystem says it is in preview', () => {
  assert.match(previewNote('docker') ?? '', /in preview/);
  assert.equal(previewNote('npm'), undefined);
});

test('registryUrlFor: npm keeps its registry, and no other ecosystem is ever given it', () => {
  const s = { registry: 'https://registry.example.test' };
  assert.equal(registryUrlFor('npm', s), 'https://registry.example.test');
  assert.equal(registryUrlFor('docker', s), '', 'docker names its registries in each Dockerfile');
  assert.equal(registryUrlFor('docker', { ...s, registries: { docker: 'https://mirror.example.test' } }), 'https://mirror.example.test');
  assert.equal(registryUrlFor('npm', { registry: 'https://a.example.test', registries: { npm: 'https://b.example.test' } }), 'https://a.example.test');
});

test('a TOML ecosystem is registered through an optional dependency on the TOML plugin, not the main plugin', () => {
  const regs = [fakeEntry()];
  const plugin = gen.renderPluginXml(PLUGIN_XML, regs);
  assert.ok(plugin.includes('<depends optional="true" config-file="pkgguard-toml.xml">org.toml.lang</depends>'), plugin);
  assert.ok(plugin.includes('<depends optional="true" config-file="pkgguard-yaml.xml">org.jetbrains.plugins.yaml</depends>'), plugin);
  assert.ok(!plugin.includes('language="TOML"'), 'the main plugin does not name the TOML language');

  const toml = gen.renderOptionalConfig('toml', regs);
  assert.match(toml, /<idea-plugin>[\s\S]*<externalAnnotator language="TOML" implementationClass="dev\.pkgguard\.ManifestAnnotator"\/>[\s\S]*<\/idea-plugin>/);
  assert.ok(!gen.renderOptionalConfig('yaml', regs).includes('externalAnnotator'), 'nothing in YAML is registered');
});

test('a YAML ecosystem is registered in its own optional file, and an unused optional file stays empty', () => {
  const regs = [fakeEntry({ id: 'chart', format: 'yaml', languageIds: ['yaml'], manifests: ['Chart.yaml'], globs: ['**/Chart.yaml'], registry: null })];
  assert.match(gen.renderOptionalConfig('yaml', regs), /<externalAnnotator language="yaml" implementationClass="dev\.pkgguard\.ManifestAnnotator"\/>/);
  assert.ok(!gen.renderOptionalConfig('toml', regs).includes('externalAnnotator'));
  assert.ok(gen.renderOptionalConfig('toml', []).includes('<idea-plugin>'));
});

test('the main plugin annotates JSON and other-format manifests, and a missing generated block is an error', () => {
  const plugin = gen.renderPluginXml(PLUGIN_XML, ECOSYSTEM_REGISTRATIONS);
  assert.ok(!plugin.includes('<externalAnnotator language="JSON" implementationClass="dev.pkgguard.ManifestAnnotator"/>'), plugin);
  assert.ok(plugin.includes('<externalAnnotator language="" implementationClass="dev.pkgguard.ManifestAnnotator"/>'), plugin);
  assert.throws(() => gen.renderPluginXml('<idea-plugin/>', []), /no "ecosystem depends" block/);
});

test('package.json gets the activation events, keywords, settings and restrictions of an ecosystem', () => {
  const pkg = gen.applyVscodeRegistrations(basePackage(), [fakeEntry()]);
  assert.deepEqual(pkg.activationEvents, ['workspaceContains:**/Cargo.toml', 'onLanguage:toml']);
  assert.ok(pkg.keywords.includes('cargo') && pkg.keywords.includes('vulnerability'));
  const properties = pkg.contributes.configuration.properties;
  assert.equal(properties['pkgGuard.ecosystems.cargo.enabled'].default, false, 'preview is off by default');
  assert.equal(properties['pkgGuard.ecosystems.cargo.registry'].default, 'https://crates.io');
  assert.ok(properties['pkgGuard.registry'], 'the npm registry setting is not generated over');
  const restricted = pkg.capabilities.untrustedWorkspaces.restrictedConfigurations;
  assert.ok(restricted.includes('pkgGuard.ecosystems.cargo.registry'));
  assert.ok(restricted.includes('pkgGuard.registry'));
});

test('applying the registrations twice gives the same package.json, and a removed ecosystem leaves no settings behind', () => {
  const once = gen.applyVscodeRegistrations(basePackage(), [fakeEntry()]);
  assert.deepEqual(gen.applyVscodeRegistrations(structuredClone(once), [fakeEntry()]), once);
  const without = gen.applyVscodeRegistrations(structuredClone(once), []);
  assert.equal(without.contributes.configuration.properties['pkgGuard.ecosystems.cargo.enabled'], undefined);
  assert.ok(without.contributes.configuration.properties['pkgGuard.registry']);
});

test('the selectors and the Kotlin patterns follow the globs and the exclusions', () => {
  assert.ok(gen.renderVscodeSelectors([fakeEntry()]).includes("{ scheme: 'file', pattern: '**/Cargo.toml' },"));

  const docker = registrationOf('docker')!;
  const dockerfiles = new RegExp(gen.globSource('**/Dockerfile.*', docker.excludes));
  assert.ok(dockerfiles.test('app/Dockerfile.dev'));
  assert.ok(!dockerfiles.test('app/Dockerfile.dockerignore'), 'an ignore file is excluded');
  assert.ok(!dockerfiles.test('app/Dockerfile.containerignore'), 'an ignore file is excluded');
  assert.ok(new RegExp(gen.globSource('**/*.dockerfile')).test('a/b/web.dockerfile'));
  assert.ok(!new RegExp(gen.globSource('**/*.dockerfile')).test('a/b/web.txt'));
  assert.ok(new RegExp(gen.globSource('**/package.json')).test('/work/package.json'));

  const kotlin = gen.renderKotlinRegistrations([fakeEntry()]);
  assert.ok(kotlin.includes('EcosystemRegistration("cargo", "Cargo", true, "https://crates.io", listOf('), kotlin);
  assert.ok(kotlin.includes('Regex("^(?:.*/)?Cargo\\\\.toml\\$")'), kotlin);
});

test('an id with a dot gives a dotted setting key, as crates.io does', () => {
  const pkg = gen.applyVscodeRegistrations(basePackage(), [fakeEntry({ id: 'crates.io', registry: null })]);
  assert.equal(pkg.contributes.configuration.properties['pkgGuard.ecosystems.crates.io.enabled'].default, false);
});

test('the engine reads a glob the way the generator does', () => {
  for (const { globs, excludes } of ECOSYSTEM_REGISTRATIONS) {
    for (const glob of [...globs, ...excludes]) assert.equal(`${globRegex(glob).source}`, new RegExp(gen.globSource(glob)).source, glob);
  }
});

test('with an every-language annotator, the optional TOML and YAML files register none', () => {
  const regs = [fakeEntry(), fakeEntry({ id: 'other', format: 'other', registry: null })];
  assert.ok(!gen.renderOptionalConfig('toml', regs).includes('externalAnnotator'));
});

test('manifestEnabled leaves out what an ecosystem excludes, and only that ecosystem', () => {
  const all = { Packagist: true, PyPI: true, Go: true };
  assert.equal(manifestEnabled('C:\\work\\vendor\\acme\\lib\\composer.json', all), false);
  assert.equal(manifestEnabled('/work/.venv/lib/x/requirements.txt', all), false);
  assert.equal(manifestEnabled('/work/vendor/thing/package.json'), true);
  assert.equal(manifestEnabled('/work/go.mod', all), true);
});
