// Golden fixtures of the sidecar protocol (R1.5 of docs/specs/2026-12-openidea-plugin.md).
//
// The real sidecar handler answers a fixture project with OSV and the registry stubbed, and each reply is compared with
// src/test/fixtures/protocol/<stem>.json. The Kotlin (JetBrains) and Rust (OpenIDEA) clients deserialize the same files,
// so a protocol change fails all three clients in one PR. A file's stem is the name of its type in src/types/protocol.ts:
//   scan -> ScanResponse, compat -> CompatResponse.
// Rewrite the files after an intended protocol change with:  UPDATE_FIXTURES=1 pnpm cli core test
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { clearOsvCache } from '../sources/osv';
import { clearRegistryCache } from '../ecosystems/npm/registry';
import { handle } from '../server';

const fixtureDir = path.resolve(__dirname, '../../src/test/fixtures/protocol');
const update = process.env.UPDATE_FIXTURES === '1';

const REGISTRY = 'https://registry.example';
const settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: REGISTRY, ignoredAdvisories: [], ignoredPackages: [], suppressions: [],
};

const MANIFEST = '{\n  "name": "golden",\n  "dependencies": {\n    "left": "^1.0.0",\n    "right": "2.0.0"\n  }\n}\n';
const LOCK = {
  name: 'golden', lockfileVersion: 3,
  packages: {
    '': { name: 'golden', dependencies: { left: '^1.0.0', right: '2.0.0' } },
    'node_modules/left': { version: '1.0.0', dependencies: { deep: '^1.0.0' } },
    'node_modules/right': { version: '2.0.0' },
    'node_modules/deep': { version: '1.0.0' },
  },
};
const ADVISORY = {
  id: 'GHSA-gold-0001', summary: 'deep can be tricked into doing things', aliases: ['CVE-2026-0001'],
  database_specific: { severity: 'HIGH' },
  affected: [{ package: { ecosystem: 'npm', name: 'deep' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }],
};
const PACKAGES: Record<string, { latest: string; versions: Record<string, object> }> = {
  left: { latest: '2.0.0', versions: { '1.0.0': {}, '1.1.0': {}, '1.2.0': {}, '2.0.0': {} } },
  right: { latest: '3.0.0', versions: { '2.0.0': { peerDependencies: { left: '^1.0.0' } }, '3.0.0': { peerDependencies: { left: '^2.0.0' }, engines: { node: '>=99' } } } },
  deep: { latest: '1.0.1', versions: { '1.0.0': {}, '1.0.1': {} } },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Answers OSV and the registry from the tables above; any other request fails the test. */
async function stubbed<T>(body: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith('/querybatch')) {
      const queries: any[] = JSON.parse(init.body).queries;
      return json({ results: queries.map((q) => ({ vulns: q.package.name === 'deep' && q.version === '1.0.0' ? [{ id: ADVISORY.id }] : [] })) });
    }
    if (url.includes('/vulns/')) return json(ADVISORY);
    if (url.startsWith(`${REGISTRY}/`)) {
      const pkg = PACKAGES[decodeURIComponent(url.slice(REGISTRY.length + 1))];
      return pkg ? json({ 'dist-tags': { latest: pkg.latest }, versions: pkg.versions }) : json({}, 404);
    }
    throw new Error(`unexpected request in a golden fixture test: ${url}`);
  }) as typeof fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}

/** Replies with the project's temp folder replaced, so the files are the same on every machine. */
function normalise(value: unknown, dir: string): string {
  const variants = [dir, dir.replace(/\\/g, '/'), JSON.stringify(dir).slice(1, -1)];
  let text = JSON.stringify(value, null, 2);
  for (const variant of variants) text = text.split(variant).join('<project>');
  return `${text}\n`;
}

async function check(stem: string, actual: string): Promise<void> {
  const file = path.join(fixtureDir, `${stem}.json`);
  if (update) {
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.writeFileSync(file, actual);
    return;
  }
  assert.ok(fs.existsSync(file), `${file} is missing: run UPDATE_FIXTURES=1 pnpm cli core test`);
  assert.equal(actual, fs.readFileSync(file, 'utf8'), `${stem}.json differs from the sidecar's reply; if the protocol change is intended, run UPDATE_FIXTURES=1 pnpm cli core test and review the diff`);
}

async function withProject<T>(body: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-golden-')));
  fs.writeFileSync(path.join(dir, 'package.json'), MANIFEST);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(LOCK));
  // an installed `right` whose peer range on `left` the update to left 2.0.0 would break (compat reads node_modules)
  fs.mkdirSync(path.join(dir, 'node_modules', 'right'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'right', 'package.json'), JSON.stringify({ name: 'right', version: '2.0.0', peerDependencies: { left: '^1.0.0' } }));
  clearOsvCache();
  clearRegistryCache();
  try {
    return await body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function ask(id: number, method: string, params: object): Promise<any> {
  const reply = JSON.parse(await handle(JSON.stringify({ id, method, params })));
  assert.equal(reply.error, undefined, `${method}: ${reply.error}`);
  assert.equal(reply.id, id);
  return reply.result;
}

test('golden protocol fixture: scan -> ScanResponse', async () => {
  await withProject(async (dir) => {
    const result = await stubbed(() => ask(1, 'scan', { text: MANIFEST, pkgFile: path.join(dir, 'package.json'), settings }));
    assert.equal(result.ecosystem, 'npm');
    assert.ok(result.findings.length > 0, 'the fixture project must produce Findings');
    await check('scan', normalise(result, dir));
  });
});

test('golden protocol fixture: compat -> CompatResponse', async () => {
  await withProject(async (dir) => {
    const params = { text: MANIFEST, pkgFile: path.join(dir, 'package.json'), name: 'left', target: '2.0.0', installed: { left: '1.0.0', right: '2.0.0' }, registry: REGISTRY };
    const result = await stubbed(() => ask(2, 'compat', params));
    assert.ok(result.issues.length > 0, 'the fixture update must have Compatibility issues');
    await check('compat', normalise(result, dir));
  });
});

test('golden protocol fixtures: every file is named after a protocol type the clients read', () => {
  if (update) return;
  const known = new Set(['scan', 'compat']);
  const stems = fs.readdirSync(fixtureDir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5));
  assert.deepEqual(stems.filter((stem) => !known.has(stem)), []);
  assert.deepEqual([...known].filter((stem) => !stems.includes(stem)), []);
});
