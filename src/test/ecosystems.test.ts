import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { adapterById, adapterForManifest, DEFAULT_ECOSYSTEM, listEcosystems, resolveAdapter } from '../ecosystems/registry';
import { handle } from '../server';

test('the registry lists npm as stable, the others as preview, with unique ids', () => {
  const all = listEcosystems();
  assert.deepEqual(all.map((e) => [e.adapter.id, e.status]), [['npm', 'stable'], ['docker', 'preview'], ['Packagist', 'preview'], ['Pub', 'preview'], ['crates.io', 'preview'], ['Go', 'preview'], ['PyPI', 'preview']]);
  assert.equal(new Set(all.map((e) => e.adapter.id)).size, all.length, 'ids are unique');
  assert.equal(DEFAULT_ECOSYSTEM, 'npm');
});

test('an adapter is found by id and by the manifest file name', () => {
  assert.equal(adapterById('npm')?.id, 'npm');
  assert.equal(adapterById('Packagist')?.id, 'Packagist');
  assert.equal(adapterById('NuGet'), undefined);
  assert.equal(adapterForManifest('/work/app/package.json')?.id, 'npm');
  assert.equal(adapterForManifest('/work/app/composer.json')?.id, 'Packagist');
  assert.equal(adapterForManifest('/work/app/Gemfile'), undefined);
});

test('a request names its ecosystem, or the manifest implies it, or it gets the default', () => {
  assert.equal(resolveAdapter({ ecosystem: 'npm' }).id, 'npm');
  assert.equal(resolveAdapter({ pkgFile: '/work/app/package.json' }).id, 'npm');
  assert.equal(resolveAdapter({ pkgFile: '/work/app/unknown.manifest' }).id, 'npm');
  assert.equal(resolveAdapter().id, 'npm');
  assert.throws(() => resolveAdapter({ ecosystem: 'NuGet' }), /unknown ecosystem: NuGet/);
});

test('an ecosystem every adapter must declare: manifests, a version scheme, a registry and the report wording', () => {
  for (const { adapter } of listEcosystems()) {
    assert.ok(adapter.manifestNames.length > 0);
    for (const fn of ['compare', 'gt', 'isStable', 'satisfies', 'floorVersion', 'bumpTargets'] as const) assert.equal(typeof adapter.versions[fn], 'function', fn);
    for (const fn of ['fetchInfo', 'suggest', 'pickAtLeast', 'latestStable', 'changelog', 'repoUrl', 'clearCache'] as const) assert.equal(typeof adapter.registry[fn], 'function', fn);
    assert.equal(typeof adapter.resolve, 'function');
    assert.equal(typeof adapter.report.installCommands, 'function');
  }
});

test('the sidecar names an unknown ecosystem as an error instead of scanning it as npm', async () => {
  const reply = JSON.parse(await handle(JSON.stringify({ id: 1, method: 'rangeEdits', params: { ecosystem: 'NuGet', text: '{}', updates: [] } })));
  assert.match(reply.error, /unknown ecosystem: NuGet/);
});

test('a scan response carries the ecosystem the manifest was read as', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-eco-'));
  try {
    const pkgFile = path.join(dir, 'package.json');
    const text = '{\n  "dependencies": {\n    "left-pad": "^1.0.0"\n  }\n}\n';
    const settings = { enableVulnerabilities: false, checkTransitive: true, enableOutdated: false, showMajorUpdates: true, checkSync: true, minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [] };
    const reply = JSON.parse(await handle(JSON.stringify({ id: 1, method: 'scan', params: { text, pkgFile, settings } })));
    assert.equal(reply.result.ecosystem, 'npm');
    assert.equal(reply.result.entries[0].name, 'left-pad');
    // naming the ecosystem explicitly gives the same answer
    const named = JSON.parse(await handle(JSON.stringify({ id: 2, method: 'scan', params: { text, pkgFile, settings, ecosystem: 'npm' } })));
    assert.equal(named.result.ecosystem, 'npm');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
