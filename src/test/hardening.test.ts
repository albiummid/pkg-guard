// Behaviour tests for issue #1: vulnerability lookup that cannot silently miss, safer Fixes, tolerant manifest parsing.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { attribute } from '../analysis/attribute';
import { auditInvocation, parseNpmAudit, parseYarnAudit } from '../ecosystems/npm/audit';
import { buildFindings } from '../analysis/findings';
import { buildBunGraph, buildNpmGraph, buildYarnGraph, lockRequests, parseJsonc } from '../ecosystems/npm/lockfile';
import { changelogBetween, isTagFor, tagVersion } from '../ecosystems/npm/changelog';
import { npmrcScopeFor } from '../ecosystems/npm/npmrc';
import { locateKeys } from '../ecosystems/npm/packageJsonEdit';
import { clearOsvCache, cvssScore, osvQuery, severityOf, toVuln } from '../sources/osv';
import { clearRegistryCache, fetchInfo } from '../ecosystems/npm/registry';
import { addToSection, locateDeps } from '../ecosystems/npm/packageJson';
import { fixEffect, pinsEffect } from '../analysis/fixes';
import { scan } from '../analysis/scan';
import { ScanResult, Settings } from '../types';
import { Vuln } from '../types/index';

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: true, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};
const offline: Settings = { ...settings, enableVulnerabilities: false, enableOutdated: false };

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pg-h-'));
const V = (pkg: string, version: string, extra: Partial<Vuln> = {}): Vuln => ({
  id: `GHSA-${pkg}`, url: `https://x/${pkg}`, summary: `${pkg} bad`, severity: 'high', pkg, version, ...extra,
});

/** Replaces global fetch for one test. */
async function withFetch<T>(impl: (url: string, init?: any) => Promise<Response> | Response, body: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init?: any) => impl(String(url), init)) as typeof fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

// ---------------------------------------------------------------- audit fallback

test('audit output that is not a complete report is a failed check, never an empty result', () => {
  assert.throws(() => parseNpmAudit('{"error":{"code":"ENOTFOUND","summary":"request failed"}}'));
  assert.throws(() => parseNpmAudit('{"advisories":{},"metadata":{}}'), /npm 7/);
  assert.throws(() => parseNpmAudit('not json'));
  assert.deepEqual(parseNpmAudit('{"auditReportVersion":2,"vulnerabilities":{}}'), []);
  assert.throws(() => parseYarnAudit('{"type":"info","data":"Network error"}\n'));
  assert.deepEqual(parseYarnAudit('{"type":"auditSummary","data":{}}\n'), []);
});

test('audit runs without a shell on POSIX and through cmd.exe with a constant command line on Windows', () => {
  assert.deepEqual(auditInvocation('npm', 'linux'), { file: 'npm', args: ['audit', '--json'] });
  assert.deepEqual(auditInvocation('yarn', 'darwin'), { file: 'yarn', args: ['audit', '--json'] });
  assert.deepEqual(auditInvocation('npm', 'win32'), { file: 'cmd.exe', args: ['/d', '/s', '/c', 'npm audit --json'] });
});

// ---------------------------------------------------------------- lockfile graphs

test('yarn alias entries are named after the real package', () => {
  const lock = `# yarn lockfile v1

"string-width-cjs@npm:string-width@^4.2.0":
  version "4.2.3"

"@scoped-alias@npm:@scope/real@^1.0.0":
  version "1.4.0"
`;
  const g = buildYarnGraph(lock, { 'string-width-cjs': 'npm:string-width@^4.2.0', '@scoped-alias': 'npm:@scope/real@^1.0.0' })!;
  assert.deepEqual([...g.nodes.values()].map((n) => n.name).sort(), ['@scope/real', 'string-width']);
  assert.equal(g.nodes.get(g.roots.get('string-width-cjs')!)!.name, 'string-width');
});

test('npm alias entries use the name recorded in the lockfile', () => {
  const lock = { packages: { '': {}, 'node_modules/string-width-cjs': { name: 'string-width', version: '4.2.3' } } };
  const g = buildNpmGraph(lock, { 'string-width-cjs': 'npm:string-width@^4' })!;
  assert.equal(g.nodes.get(g.roots.get('string-width-cjs')!)!.name, 'string-width');
});

test('npm workspace members resolve their own nested copy before the root copy', () => {
  const lock = {
    packages: {
      '': { workspaces: ['packages/*'] },
      'node_modules/lodash': { version: '4.17.21' },
      'packages/api': { name: 'api', version: '1.0.0' },
      'packages/api/node_modules/lodash': { version: '4.17.15' },
    },
  };
  const member = buildNpmGraph(lock, { lodash: '^4' }, 'packages/api')!;
  assert.equal(member.nodes.get(member.roots.get('lodash')!)!.version, '4.17.15');
  const root = buildNpmGraph(lock, { lodash: '^4' })!;
  assert.equal(root.nodes.get(root.roots.get('lodash')!)!.version, '4.17.21');
  const other = buildNpmGraph(lock, { lodash: '^4' }, 'packages/web')!; // no nested copy: falls back to the root
  assert.equal(other.nodes.get(other.roots.get('lodash')!)!.version, '4.17.21');
});

test('npm graph follows peer dependencies that npm installed', () => {
  const lock = {
    packages: {
      '': {},
      'node_modules/a': { version: '1.0.0', peerDependencies: { b: '^1' } },
      'node_modules/b': { version: '1.2.0' },
    },
  };
  const g = buildNpmGraph(lock, { a: '^1' })!;
  assert.deepEqual(g.nodes.get('node_modules/a')!.deps, ['node_modules/b']);
});

// ---------------------------------------------------------------- severity and aliases

test('severity: rated value first, malware is critical, CVSS v3 vectors are scored', () => {
  assert.equal(severityOf({ id: 'GHSA-1', database_specific: { severity: 'MODERATE' } }), 'moderate');
  assert.equal(severityOf({ id: 'MAL-2024-1' }), 'critical');
  assert.equal(severityOf({ id: 'GHSA-2', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }] }), 'critical');
  assert.equal(severityOf({ id: 'GHSA-3', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N' }] }), 'moderate');
  assert.equal(severityOf({ id: 'GHSA-4' }), 'unknown');
  assert.equal(severityOf({ id: 'GHSA-5', severity: [{ type: 'CVSS_V4', score: 'CVSS:4.0/AV:N' }] }), 'unknown');
  assert.equal(cvssScore('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H'), 10);
  assert.equal(cvssScore('garbage'), undefined);
});

test('toVuln keeps the advisory aliases', () => {
  assert.deepEqual(toVuln({ id: 'GHSA-x', aliases: ['CVE-2024-1'] }, 'p', '1.0.0').aliases, ['CVE-2024-1']);
});

// ---------------------------------------------------------------- OSV lookup

const OSV_ID_RESPONSE = { results: [{ vulns: [{ id: 'GHSA-aaa' }] }] };
const DETAIL = { id: 'GHSA-aaa', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'p' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.1.0' }] }] }] };

test('a failed advisory detail request is retried by the next scan instead of cached as unknown', async () => {
  clearOsvCache();
  let detailCalls = 0;
  await withFetch(
    (url) => {
      if (url.endsWith('/querybatch')) return json(OSV_ID_RESPONSE);
      detailCalls++;
      return detailCalls === 1 ? json({}, 503) : json(DETAIL);
    },
    async () => {
      const first = (await osvQuery([{ name: 'p', version: '1.0.0' }])).get('p@1.0.0')!;
      assert.equal(first[0].severity, 'unknown');
      const second = (await osvQuery([{ name: 'p', version: '1.0.0' }])).get('p@1.0.0')!;
      assert.equal(second[0].severity, 'high');
      assert.equal(second[0].fixedIn, '1.1.0');
    },
  );
});

test('concurrent scans share one OSV request for the same package', async () => {
  clearOsvCache();
  let batches = 0;
  await withFetch(
    (url) => {
      if (url.endsWith('/querybatch')) {
        batches++;
        return json(OSV_ID_RESPONSE);
      }
      return json(DETAIL);
    },
    async () => {
      const q = { name: 'p', version: '1.0.0' };
      const [a, b] = await Promise.all([osvQuery([q]), osvQuery([q])]);
      assert.equal(batches, 1);
      assert.equal(a.get('p@1.0.0')!.length, 1);
      assert.equal(b.get('p@1.0.0')!.length, 1);
    },
  );
});

test('paged OSV results are followed to the end', async () => {
  clearOsvCache();
  const pages: unknown[] = [];
  await withFetch(
    (url, init) => {
      if (url.endsWith('/querybatch')) {
        const body = JSON.parse(init.body);
        pages.push(body.queries[0].page_token ?? null);
        return body.queries[0].page_token
          ? json({ results: [{ vulns: [{ id: 'GHSA-bbb' }] }] })
          : json({ results: [{ vulns: [{ id: 'GHSA-aaa' }], next_page_token: 'T2' }] });
      }
      return json({ ...DETAIL, id: url.split('/').pop() });
    },
    async () => {
      const out = (await osvQuery([{ name: 'p', version: '1.0.0' }])).get('p@1.0.0')!;
      assert.deepEqual(out.map((v) => v.id).sort(), ['GHSA-aaa', 'GHSA-bbb']);
      assert.deepEqual(pages, [null, 'T2']);
    },
  );
});

test('a transient registry failure is retried soon while a missing package is remembered', async () => {
  clearRegistryCache();
  let calls = 0;
  await withFetch(
    () => {
      calls++;
      return calls === 1 ? json({}, 429) : json({ 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } });
    },
    async () => {
      assert.equal(await fetchInfo('flaky', 'https://registry.example'), null);
      assert.equal(await fetchInfo('flaky', 'https://registry.example'), null); // still inside the short back-off
      assert.equal(calls, 1);
      clearRegistryCache();
      assert.equal((await fetchInfo('flaky', 'https://registry.example'))!.latest, '1.0.0');
    },
  );
  clearRegistryCache();
  let notFound = 0;
  await withFetch(
    () => {
      notFound++;
      return json({}, 404);
    },
    async () => {
      await fetchInfo('ghost', 'https://registry.example');
      await fetchInfo('ghost', 'https://registry.example');
      assert.equal(notFound, 1);
    },
  );
});

test('a registry lookup is retried once after a timeout, network error or 5xx', async () => {
  const ok = () => json({ 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': {} } });
  for (const first of [
    () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    () => Promise.reject(new TypeError('fetch failed')),
    () => json({}, 503),
  ]) {
    clearRegistryCache();
    let calls = 0;
    await withFetch(
      () => (++calls === 1 ? first() : ok()),
      async () => {
        assert.equal((await fetchInfo('big', 'https://registry.example'))?.latest, '2.0.0');
        assert.equal(calls, 2);
      },
    );
  }
  clearRegistryCache();
  let calls = 0;
  await withFetch(
    () => {
      calls++;
      return Promise.reject(new TypeError('fetch failed'));
    },
    async () => {
      assert.equal(await fetchInfo('down', 'https://registry.example'), null);
      assert.equal(calls, 2);
      assert.equal(await fetchInfo('down', 'https://registry.example'), null); // the failure is remembered briefly
      assert.equal(calls, 2);
    },
  );
  clearRegistryCache();
});

// ---------------------------------------------------------------- findings

const PKG = '{\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
function result(over: Partial<ScanResult> = {}): ScanResult {
  return {
    entries: locateDeps(PKG), installed: new Map([['p', '1.0.0']]), installedFrom: new Map([['p', 'lock']]),
    hits: [], info: new Map(), lock: 'npm',
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv', notes: [], ...over,
  };
}

test('advisories of unknown severity are never removed by the minimum severity', () => {
  const r = result({ hits: [{ root: 'p', path: ['p'], vuln: V('p', '1.0.0', { severity: 'unknown' }) }] });
  assert.equal(buildFindings(r, { ...settings, minSeverity: 'critical' }).filter((f) => f.kind === 'vuln').length, 1);
  const rated = result({ hits: [{ root: 'p', path: ['p'], vuln: V('p', '1.0.0', { severity: 'low' }) }] });
  assert.equal(buildFindings(rated, { ...settings, minSeverity: 'high' }).filter((f) => f.kind === 'vuln').length, 0);
});

test('an advisory can be ignored by any of its aliases', () => {
  const r = result({ hits: [{ root: 'p', path: ['p'], vuln: V('p', '1.0.0', { aliases: ['CVE-2024-9'] }) }] });
  assert.equal(buildFindings(r, { ...settings, ignoredAdvisories: ['CVE-2024-9'] }).filter((f) => f.kind === 'vuln').length, 0);
  assert.equal(buildFindings(r, { ...settings, ignoredAdvisories: ['CVE-0000-0'] }).filter((f) => f.kind === 'vuln').length, 1);
});

test('a vulnerability found against a guessed floor version says it may apply', () => {
  const hits = [{ root: 'p', path: ['p'], vuln: V('p', '1.0.0') }];
  const guessed = buildFindings(result({ hits, installedFrom: new Map([['p', 'floor']]) }), settings).find((f) => f.kind === 'vuln')!;
  assert.match(guessed.message, /may be vulnerable/);
  const confirmed = buildFindings(result({ hits }), settings).find((f) => f.kind === 'vuln')!;
  assert.doesNotMatch(confirmed.message, /may be vulnerable/);
});

test('an update title counts only the advisories its version fixes', () => {
  const hits = [
    { root: 'p', path: ['p'], vuln: V('p', '1.0.0', { id: 'A', fixedIn: '1.1.0' }) },
    { root: 'p', path: ['p'], vuln: V('p', '1.0.0', { id: 'B' }) },
  ];
  const f = buildFindings(result({ hits }), settings).find((x) => x.kind === 'vuln')!;
  assert.equal(f.fixes[0].type, 'setVersion');
  assert.match(f.fixes[0].title, /fixes 1 advisory\)/);
});

test('a dist-tag range is not reported as out of sync', () => {
  const text = '{\n  "dependencies": {\n    "react": "canary"\n  }\n}\n';
  const r = result({ entries: locateDeps(text), installed: new Map([['react', '19.0.0']]), installedFrom: new Map([['react', 'lock']]), onDisk: new Map([['react', '19.0.0']]), hasNodeModules: true });
  assert.equal(buildFindings(r, settings).filter((f) => f.kind === 'unsynced').length, 0);
});

test('a range with a pinned major keeps its operator in the update', () => {
  const text = '{\n  "dependencies": {\n    "p": ">=1.0.0"\n  }\n}\n';
  const hits = [{ root: 'p', path: ['p'], vuln: V('p', '1.0.0', { fixedIn: '1.2.0' }) }];
  const r = result({ entries: locateDeps(text), hits });
  const f = buildFindings(r, settings).find((x) => x.kind === 'vuln')!;
  assert.equal((f.fixes[0] as any).range, '>=1.2.0');
});

const TRANSITIVE_PKG = '{\n  "dependencies": {\n    "express": "^4.0.0",\n    "debug": "^4.0.0"\n  }\n}\n';
function transitive(copies: Record<string, string[]>, over: Partial<ScanResult> = {}): ScanResult {
  return {
    entries: locateDeps(TRANSITIVE_PKG),
    installed: new Map([['express', '4.0.0'], ['debug', '4.1.0']]),
    installedFrom: new Map([['express', 'lock'], ['debug', 'lock']]),
    hits: [{ root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0', { fixedIn: '6.0.4' }) }],
    info: new Map(), lock: 'npm', copies: new Map(Object.entries(copies)),
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv', notes: [], ...over,
  };
}

test('a pin is offered for a single-copy transitive package', () => {
  const f = buildFindings(transitive({ qs: ['6.0.0'] }), settings).find((x) => x.kind === 'transitive')!;
  assert.ok(f.fixes.some((x) => x.type === 'addOverride'));
});

test('a pin is not offered when it would force other majors of the same package together', () => {
  const f = buildFindings(transitive({ qs: ['6.0.0', '2.3.0'] }), settings).find((x) => x.kind === 'transitive')!;
  assert.ok(!f.fixes.some((x) => x.type === 'addOverride'));
});

test('a pin is not offered when the package is also a direct dependency the pin would not satisfy', () => {
  const text = '{\n  "dependencies": {\n    "express": "^4.0.0",\n    "qs": "^5.0.0"\n  }\n}\n';
  const f = buildFindings(transitive({ qs: ['6.0.0'] }, { entries: locateDeps(text), installed: new Map([['express', '4.0.0'], ['qs', '5.1.0']]), installedFrom: new Map([['express', 'lock'], ['qs', 'lock']]) }), settings).find((x) => x.kind === 'transitive')!;
  assert.ok(!f.fixes.some((x) => x.type === 'addOverride'));
});

test('a pin is not offered when the root manifest it is written to declares the package', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'yarn.lock'), '# yarn lockfile v1\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{\n  "name": "root",\n  "workspaces": ["packages/*"],\n  "dependencies": { "qs": "^5.0.0" }\n}\n');
  const member = path.join(root, 'packages', 'api');
  fs.mkdirSync(member, { recursive: true });
  const scanned = await scan(TRANSITIVE_PKG, path.join(member, 'package.json'), offline);
  assert.ok(scanned.rootDeclared?.has('qs'));
  assert.ok(!scanned.rootDeclared?.has('express'));
  const f = buildFindings(transitive({ qs: ['6.0.0'] }, { rootDeclared: scanned.rootDeclared }), settings).find((x) => x.kind === 'transitive')!;
  assert.ok(!f.fixes.some((x) => x.type === 'addOverride'));
  // the same finding without a declaring root still offers the pin
  const free = buildFindings(transitive({ qs: ['6.0.0'] }), settings).find((x) => x.kind === 'transitive')!;
  assert.ok(free.fixes.some((x) => x.type === 'addOverride'));
});

test('a transitive copy whose fix is only in a newer major gets no Pin, and the finding names the parent to upgrade', () => {
  const hits = [{ root: 'express', path: ['express', 'qs'], vuln: V('qs', '1.4.0', { fixedIn: '2.0.0' }) }];
  const f = buildFindings(transitive({ qs: ['1.4.0'] }, { hits }), settings).find((x) => x.kind === 'transitive')!;
  assert.ok(!f.fixes.some((x) => x.type === 'addOverride'));
  assert.match(f.message, /fixed only in 2\.0\.0 \(a new major\); upgrade the parent express/);
});

test('the Pin title counts only the advisories whose fixed version the pin reaches', () => {
  const hits = [
    { root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0', { id: 'GHSA-a', fixedIn: '6.0.2' }) },
    { root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0', { id: 'GHSA-b', fixedIn: '6.0.4' }) },
    { root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0', { id: 'GHSA-c' }) },
  ];
  const f = buildFindings(transitive({ qs: ['6.0.0'] }, { hits }), settings).find((x) => x.kind === 'transitive')!;
  const pin = f.fixes.find((x) => x.type === 'addOverride')!;
  // the pin is ^6.0.4, which reaches both 6.0.2 and 6.0.4; the advisory with no fixed version is not counted
  assert.equal(pin.range, '^6.0.4');
  assert.match(pin.title, /fixes 2 advisories\)$/);
  // all three advisories are still listed for ignoring
  assert.equal(f.fixes.filter((x) => x.type === 'ignoreAdvisory').length, 3);
});

test('a copy with no parseable version is not taken for a new major', () => {
  const hits = [{ root: 'express', path: ['express', 'qs'], vuln: V('qs', '', { fixedIn: '2.0.0' }) }];
  const f = buildFindings(transitive({ qs: [''] }, { hits }), settings).find((x) => x.kind === 'transitive')!;
  assert.doesNotMatch(f.message, /new major/);
  const q = buildFindings(transitive({ qs: ['6.0.0'] }, { hits: [{ root: 'express', path: ['express', 'qs'], vuln: V('qs', '?', { fixedIn: '6.0.4' }) }] }), settings).find((x) => x.kind === 'transitive')!;
  assert.doesNotMatch(q.message, /new major/);
});

test('a Pin is not offered for a copy that other majors of the package share, and the new-major note does not apply', () => {
  // the vulnerable copy is in the fix's major, but another major of qs is installed: the Pin would drag it along
  const hits = [{ root: 'express', path: ['express', 'qs'], vuln: V('qs', '2.0.0', { fixedIn: '2.1.0' }) }];
  const f = buildFindings(transitive({ qs: ['2.0.0', '1.9.0'] }, { hits }), settings).find((x) => x.kind === 'transitive')!;
  assert.ok(!f.fixes.some((x) => x.type === 'addOverride'));
  assert.doesNotMatch(f.message, /new major/);
  assert.match(f.message, /Fixed in 2\.1\.0/);
});

test('scan: a root dependency with no lockfile entry for its floor keeps the lockfile node that has its transitive deps', async () => {
  const d = tmp();
  // foo@^1.0.0 resolves to 1.0.0 and depends on bar; the manifest now pins foo to 1.0.0, which has no entry of its own
  fs.writeFileSync(path.join(d, 'yarn.lock'), '# yarn lockfile v1\n\nfoo@^1.0.0:\n  version "1.0.0"\n  dependencies:\n    bar "^2.0.0"\n\nbar@^2.0.0:\n  version "2.0.0"\n');
  const text = '{\n  "dependencies": {\n    "foo": "1.0.0"\n  }\n}\n';
  clearOsvCache();
  const r = await withFetch(
    (url, init) => {
      if (url.endsWith('/querybatch')) {
        const { queries } = JSON.parse(String(init?.body));
        return json({ results: queries.map((q: any) => ({ vulns: q.package.name === 'bar' ? [{ id: 'GHSA-bar' }] : [] })) });
      }
      return json({ id: 'GHSA-bar', summary: 'bar bad' });
    },
    () => scan(text, path.join(d, 'package.json'), { ...settings, enableOutdated: false, auditFallback: false }),
  );
  assert.equal(r.source, 'osv');
  assert.ok(r.hits.some((h) => h.root === 'foo' && h.path.join('>') === 'foo>bar'), JSON.stringify(r.hits.map((h) => [h.root, h.path])));
});

// ---------------------------------------------------------------- manifest parsing and editing

test('dependencies are located in compact, single-line and unusually laid-out manifests', () => {
  const compact = '{"name":"x","dependencies":{"a":"^1.0.0","b":"2.0.0"},"devDependencies":{"c":"~3.0.0"}}';
  const e = locateDeps(compact);
  assert.deepEqual(e.map((x) => [x.name, x.range, x.section]), [['a', '^1.0.0', 'dependencies'], ['b', '2.0.0', 'dependencies'], ['c', '~3.0.0', 'devDependencies']]);
  for (const x of e) assert.equal(compact.slice(x.versionStart, x.versionEnd), x.range);
  const spaced = '{\n  "devDependencies"\n  :\n  {\n    "jest": "30.0.0"\n  }\n}';
  assert.equal(locateDeps(spaced).length, 1);
  assert.equal(locateDeps(spaced)[0].line, 4);
});

test('nested keys that only look like a dependency section are ignored', () => {
  const text = '{\n  "pnpm": {\n    "overrides": { "dependencies": { "x": "1.0.0" } }\n  },\n  "dependencies": {\n    "a": "1.0.0"\n  }\n}';
  assert.deepEqual(locateDeps(text).map((x) => x.name), ['a']);
});

test('adding a pin changes only that entry and keeps the rest of the file byte for byte', () => {
  const text = '{\n  "name": "x",\n  "files": ["a", "b"],\n  "overrides": {\n    "foo": "1.0.0"\n  },\n  "keywords": ["k"]\n}\n';
  const out = addToSection(text, 'overrides', 'qs', '^6.0.4');
  assert.equal(out, '{\n  "name": "x",\n  "files": ["a", "b"],\n  "overrides": {\n    "foo": "1.0.0",\n    "qs": "^6.0.4"\n  },\n  "keywords": ["k"]\n}\n');
  const replaced = addToSection(out, 'overrides', 'foo', '2.0.0');
  assert.ok(replaced.includes('"foo": "2.0.0"') && replaced.includes('"files": ["a", "b"]'));
});

test('adding a pin to a new section appends it with the file indent', () => {
  const out = addToSection('{\n    "name": "x"\n}\n', 'resolutions', 'qs', '^6.0.4');
  assert.deepEqual(JSON.parse(out), { name: 'x', resolutions: { qs: '^6.0.4' } });
  assert.ok(out.includes('\n    "resolutions": {\n        "qs": "^6.0.4"\n    }\n}'));
});

test('a pin keeps an existing nested npm override instead of replacing it', () => {
  const text = '{\n  "overrides": {\n    "qs": { ".": "6.0.0", "deep": "1.0.0" }\n  }\n}\n';
  const out = JSON.parse(addToSection(text, 'overrides', 'qs', '^6.0.4'));
  assert.deepEqual(out.overrides.qs, { '.': '^6.0.4', deep: '1.0.0' });
});

// ---------------------------------------------------------------- scan

test('scan: a binary bun.lockb produces a note that transitive checks are off', async () => {
  for (const lockfile of ['bun.lockb']) {
    const d = tmp();
    fs.writeFileSync(path.join(d, lockfile), '');
    const r = await scan(PKG, path.join(d, 'package.json'), offline);
    assert.ok(r.notes.some((n) => n.includes(lockfile) && /transitive/i.test(n)), `${lockfile}: ${r.notes.join(' | ')}`);
  }
});

test('scan: a bun.lock gives the installed version and the nested copies', async () => {
  const d = tmp();
  fs.copyFileSync(path.join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'bun.lock'), path.join(d, 'bun.lock'));
  const text = JSON.stringify({ dependencies: { express: '^4.18.0' } });
  const r = await scan(text, path.join(d, 'package.json'), offline);
  assert.equal(r.lock, 'bun');
  assert.equal(r.installed.get('express'), '4.18.2');
  assert.deepEqual(r.copies!.get('qs')!.sort(), ['6.0.1', '6.11.0', '6.11.2']);
  assert.equal(r.pm.overrideSection, 'overrides');
});

test('scan: the nearest lockfile wins over one in a parent folder', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'yarn.lock'), '# yarn lockfile v1\n\np@^1.0.0:\n  version "9.9.9"\n');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'pnpm-lock.yaml'), '');
  const r = await scan(PKG, path.join(proj, 'package.json'), offline);
  assert.notEqual(r.installed.get('p'), '9.9.9');
});

test('scan: dependencies that could not be located on a line are reported', async () => {
  const text = '{\n  "dependencies":\n  {\n    "a":\n      "^1.0.0"\n  }\n}';
  const r = await scan(text, path.join(tmp(), 'package.json'), offline);
  assert.ok(r.notes.some((n) => /could not be located/.test(n) && n.includes('a')), r.notes.join(' | '));
});

test('scan: dependencies with no known version are listed in a note', async () => {
  const text = '{\n  "dependencies": {\n    "tagged": "next",\n    "union": "^1.0.0 || ^2.0.0"\n  }\n}';
  const r = await scan(text, path.join(tmp(), 'package.json'), offline);
  assert.ok(r.notes.some((n) => /no version/i.test(n) && n.includes('tagged') && n.includes('union')), r.notes.join(' | '));
});

test('scan: an npm workspace member is checked against its own nested copy', async () => {
  const root = tmp();
  const member = path.join(root, 'packages', 'api');
  fs.mkdirSync(member, { recursive: true });
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { workspaces: ['packages/*'] },
      'node_modules/lodash': { version: '4.17.21' },
      'packages/api': { name: 'api', version: '1.0.0' },
      'packages/api/node_modules/lodash': { version: '4.17.15' },
    },
  }));
  const text = '{\n  "name": "api",\n  "dependencies": {\n    "lodash": "^4.17.0"\n  }\n}\n';
  const r = await scan(text, path.join(member, 'package.json'), offline);
  assert.equal(r.installed.get('lodash'), '4.17.15');
});

test('scan: when OSV fails and the audit fallback is off, the check is reported as failed, not as clean', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/p': { version: '1.0.0' } } }));
  clearOsvCache();
  const r = await withFetch(
    () => {
      throw new Error('offline');
    },
    () => scan(PKG, path.join(d, 'package.json'), { ...settings, enableOutdated: false, auditFallback: false }),
  );
  assert.equal(r.source, 'none');
  assert.ok(r.notes.some((n) => /vulnerability check failed/.test(n)), r.notes.join(' | '));
});

// ---------------------------------------------------------------- sidecar protocol

test('server: a scan response lists only the versions newer than the installed one, newest first', async () => {
  const { handle } = require('../server') as typeof import('../server');
  clearRegistryCache();
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'node_modules', 'p'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'p', 'package.json'), '{"version":"1.2.0"}');
  const versions = Object.fromEntries(['1.0.0', '1.1.0', '1.2.0', '1.3.0', '2.0.0', '2.1.0-beta.1'].map((v) => [v, {}]));
  const reply = await withFetch(
    () => json({ 'dist-tags': { latest: '2.0.0' }, versions }),
    async () =>
      JSON.parse(await handle(JSON.stringify({ id: 1, method: 'scan', params: { text: PKG, pkgFile: path.join(dir, 'package.json'), settings: { ...settings, enableVulnerabilities: false } } }))),
  );
  assert.deepEqual(reply.result.newer.p, ['2.0.0', '1.3.0']);
});

// ---------------------------------------------------------------- pins target the manifest the package manager reads

test('fixEffect: a pin for a workspace member edits the root manifest', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'yarn.lock'), '# yarn lockfile v1\n');
  const rootPkg = '{\n  "name": "root",\n  "workspaces": ["packages/*"]\n}\n';
  fs.writeFileSync(path.join(root, 'package.json'), rootPkg);
  const member = path.join(root, 'packages', 'api');
  fs.mkdirSync(member, { recursive: true });
  const memberText = '{\n  "name": "api",\n  "dependencies": {\n    "express": "^4.0.0"\n  }\n}\n';
  const entry = locateDeps(memberText)[0];
  const fx = { type: 'addOverride' as const, title: 't', section: 'resolutions', name: 'qs', range: '^6.0.4' };
  const effect = fixEffect(memberText, entry, fx, path.join(member, 'package.json'));
  assert.equal(effect.type, 'edit');
  if (effect.type !== 'edit') return;
  assert.equal(effect.file, path.join(root, 'package.json'));
  assert.ok(effect.edits[0].newText.includes('"resolutions"'));
  const same = fixEffect(rootPkg, locateDeps(rootPkg)[0] ?? entry, fx, path.join(root, 'package.json'));
  assert.equal(same.type === 'edit' ? same.file : 'x', undefined); // the scanned manifest is the root: no redirect
});

test('pinsEffect: several pins land in the root manifest in one edit', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'yarn.lock'), '# yarn lockfile v1\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'] }, null, 2) + '\n');
  const member = path.join(root, 'packages', 'api');
  fs.mkdirSync(member, { recursive: true });
  const effect = pinsEffect('{}', [
    { section: 'resolutions', name: 'qs', range: '^6.0.4' },
    { section: 'resolutions', name: 'ws', range: '^8.17.1' },
  ], path.join(member, 'package.json'));
  assert.equal(effect.type, 'edit');
  if (effect.type !== 'edit') return;
  assert.equal(effect.file, path.join(root, 'package.json'));
  assert.equal(effect.edits.length, 1);
  assert.ok(effect.edits[0].newText.includes('"qs"') && effect.edits[0].newText.includes('"ws"'));
});

const BERRY = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 8
  cacheKey: 10c0

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    express: "npm:^4.0.0"
    string-width-cjs: "npm:string-width@^4.2.0"
  languageName: unknown
  linkType: soft

"api@workspace:packages/api":
  version: 0.0.0-use.local
  resolution: "api@workspace:packages/api"
  dependencies:
    express: "npm:^5.0.0"
  languageName: unknown
  linkType: soft

"express@npm:^4.0.0":
  version: 4.18.0
  resolution: "express@npm:4.18.0"
  dependencies:
    body-parser: "npm:^1.0.0"
  checksum: 10c0/abc
  languageName: node
  linkType: hard

"express@npm:^5.0.0":
  version: 5.0.1
  resolution: "express@npm:5.0.1"
  dependencies:
    body-parser: "npm:^2.0.0"
  languageName: node
  linkType: hard

"body-parser@npm:^1.0.0, body-parser@npm:^1.1.0":
  version: 1.20.0
  resolution: "body-parser@npm:1.20.0"
  languageName: node
  linkType: hard

"body-parser@npm:^2.0.0":
  version: 2.0.2
  resolution: "body-parser@npm:2.0.2"
  languageName: node
  linkType: hard

"string-width-cjs@npm:string-width@^4.2.0":
  version: 4.2.3
  resolution: "string-width@npm:4.2.3"
  languageName: node
  linkType: hard
`;

test('yarn berry graph resolves ranges, aliases and each workspace member from its own entry', () => {
  const root = buildYarnGraph(BERRY, { express: '^4.0.0', 'string-width-cjs': 'npm:string-width@^4.2.0' }, '')!;
  assert.equal(root.kind, 'yarn');
  assert.equal(root.roots.get('express'), 'express@4.18.0');
  assert.equal(root.nodes.get(root.roots.get('string-width-cjs')!)!.name, 'string-width');
  assert.deepEqual(root.nodes.get('express@4.18.0')!.deps, ['body-parser@1.20.0']);
  // workspace entries are not packages
  assert.deepEqual([...root.nodes.keys()].sort(), ['body-parser@1.20.0', 'body-parser@2.0.2', 'express@4.18.0', 'express@5.0.1', 'string-width@4.2.3']);
  const api = buildYarnGraph(BERRY, { express: '^5.0.0' }, 'packages/api')!;
  assert.equal(api.roots.get('express'), 'express@5.0.1');
  const hits = attribute(api, new Map([['body-parser@2.0.2', [{ pkg: 'body-parser', version: '2.0.2' } as any]]]));
  assert.equal(hits[0].root, 'express');
});

test('yarn berry lockfile: requested ranges per package, from packages, workspaces and aliases', () => {
  const reqs = lockRequests(BERRY)!;
  const of = (name: string) => reqs.filter((q) => q.name === name).map((q) => `${q.range} by ${q.by || '(project)'}`).sort();
  assert.deepEqual(of('body-parser'), ['^1.0.0 by express', '^1.1.0 by (project)', '^2.0.0 by express']);
  assert.deepEqual(of('express'), ['^4.0.0 by (project)', '^5.0.0 by (project)']);
  // an alias requests the package it installs
  assert.deepEqual(of('string-width'), ['^4.2.0 by (project)']);
  assert.deepEqual(of('string-width-cjs'), []);
});

test('a Pin for a bun project goes to overrides', () => {
  const r = transitive({ qs: ['6.0.0'] }, { pm: { name: 'bun', installCmd: 'bun install', overrideSection: 'overrides' }, lock: 'bun' });
  const pin = buildFindings(r, settings).find((x) => x.kind === 'transitive')!.fixes.find((x) => x.type === 'addOverride')!;
  assert.equal((pin as any).section, 'overrides');
  assert.match(pin.title, /via overrides/);
});

// ---------------------------------------------------------------- parser and lookup hygiene (audit phase 6)

const PUBLIC = 'https://registry.npmjs.org';
const BUN_WORKSPACE = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root" },
    "packages/a": { "name": "a", "dependencies": { "lodash": "^4.17.0" } },
  },
  "packages": {
    "a": ["a@workspace:packages/a"],
    "lodash": ["lodash@4.17.21", "", {}, "sha512-x"],
    "a/lodash": ["lodash@4.17.15", "", {}, "sha512-y"],
  }
}`;

test('bun.lock: a workspace member resolves its own copy of a dependency before the hoisted one', async () => {
  const g = buildBunGraph(BUN_WORKSPACE, { lodash: '^4.17.0' }, 'packages/a')!;
  assert.equal(g.roots.get('lodash'), 'a/lodash');
  assert.equal(g.nodes.get(g.roots.get('lodash')!)!.version, '4.17.15');
  assert.equal(buildBunGraph(BUN_WORKSPACE, { lodash: '^4.17.0' })!.roots.get('lodash'), 'lodash');

  const root = tmp();
  fs.mkdirSync(path.join(root, 'packages', 'a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/a'] }));
  fs.writeFileSync(path.join(root, 'bun.lock'), BUN_WORKSPACE);
  const pkgFile = path.join(root, 'packages', 'a', 'package.json');
  const text = JSON.stringify({ name: 'a', dependencies: { lodash: '^4.17.0' } });
  fs.writeFileSync(pkgFile, text);
  const r = await scan(text, pkgFile, offline);
  assert.equal(r.lock, 'bun');
  assert.equal(r.installed.get('lodash'), '4.17.15');
  assert.equal(r.installedFrom!.get('lodash'), 'lock');
});

test('bun.lock: a member with no nested copy of a dependency falls back to the hoisted one', () => {
  const alone = BUN_WORKSPACE.replace(/\n\s*"a\/lodash"[^\n]*/, '');
  assert.equal(alone.includes('a/lodash'), false);
  const g = buildBunGraph(alone, { lodash: '^4.17.0' }, 'packages/a')!;
  assert.equal(g.roots.get('lodash'), 'lodash');
  assert.equal(g.nodes.get('lodash')!.version, '4.17.21');
});

test('JSONC: a comma inside a string value survives, only trailing commas go', () => {
  assert.deepEqual(parseJsonc('{"a": "x,}", "b": [1, 2,], // note\n "c": "y,]",}'), { a: 'x,}', b: [1, 2], c: 'y,]' });
});

test('npmrc: a workspace member reads the root .npmrc; a folder outside any workspace declaration is not read', async () => {
  const base = tmp();
  fs.writeFileSync(path.join(base, 'user.npmrc'), '');
  fs.writeFileSync(path.join(base, '.npmrc'), '@corp:registry=https://stray.example/\n');
  const ws = path.join(base, 'ws');
  const member = path.join(ws, 'packages', 'a');
  fs.mkdirSync(member, { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'ws', workspaces: ['packages/*'] }));
  fs.writeFileSync(path.join(ws, '.npmrc'), '@corp:registry=https://npm.corp.example/repo/\n//npm.corp.example/repo/:_authToken=sekret\n');
  const loose = path.join(base, 'loose', 'app');
  fs.mkdirSync(loose, { recursive: true });
  fs.writeFileSync(path.join(base, 'loose', 'package.json'), JSON.stringify({ name: 'loose' }));
  fs.writeFileSync(path.join(base, 'loose', '.npmrc'), '@corp:registry=https://loose.example/\n');
  const old = process.env.NPM_CONFIG_USERCONFIG;
  process.env.NPM_CONFIG_USERCONFIG = path.join(base, 'user.npmrc');
  clearRegistryCache();
  const seen: { url: string; auth?: string }[] = [];
  const deps = JSON.stringify({ dependencies: { '@corp/lib': '^1.0.0' } });
  const doc = { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } };
  const scanSettings = { ...settings, enableVulnerabilities: false, enableOutdated: true, trusted: true, registry: PUBLIC };
  try {
    await withFetch((url, init) => {
      seen.push({ url, auth: init?.headers?.authorization });
      return json(doc);
    }, async () => {
      fs.writeFileSync(path.join(member, 'package.json'), deps);
      await scan(deps, path.join(member, 'package.json'), scanSettings);
      fs.writeFileSync(path.join(loose, 'package.json'), deps);
      await scan(deps, path.join(loose, 'package.json'), scanSettings);
    });
  } finally {
    if (old === undefined) delete process.env.NPM_CONFIG_USERCONFIG;
    else process.env.NPM_CONFIG_USERCONFIG = old;
    fs.rmSync(base, { recursive: true, force: true });
  }
  assert.deepEqual(seen[0], { url: 'https://npm.corp.example/repo/@corp%2flib', auth: 'Bearer sekret' });
  assert.equal(seen[1].url, `${PUBLIC}/@corp%2flib`);
  assert.equal(seen.some((s) => s.url.includes('stray.example') || s.url.includes('loose.example')), false);
});

test('npmrcScopeFor: the root is the workspace that lists the folder, nearest first, pnpm included', () => {
  const base = tmp();
  const pnpm = path.join(base, 'pnpm');
  fs.mkdirSync(path.join(pnpm, 'apps', 'web'), { recursive: true });
  fs.writeFileSync(path.join(pnpm, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
  const other = path.join(base, 'other');
  fs.mkdirSync(path.join(other, 'packages', 'a'), { recursive: true });
  fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ workspaces: ['tools/*'] }));
  try {
    assert.equal(npmrcScopeFor(path.join(pnpm, 'apps', 'web'), true).root, pnpm);
    assert.equal(npmrcScopeFor(path.join(other, 'packages', 'a'), true).root, undefined);
    assert.equal(npmrcScopeFor(pnpm, true).root, undefined);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('locateKeys: a scripts object that opens and closes on one line lists its keys', () => {
  assert.deepEqual(locateKeys('{"scripts": {"a": "x", "b": "y"}}', 'scripts'), [{ key: 'a', line: 0 }, { key: 'b', line: 0 }]);
  const t = '{\n  "scripts": {"build": "x,}", "dev": "y"},\n  "dependencies": {"q": "1"}\n}';
  assert.deepEqual(locateKeys(t, 'scripts'), [{ key: 'build', line: 1 }, { key: 'dev', line: 1 }]);
});

test('locateKeys: only the top-level section counts, not a nested key or text inside a string', () => {
  const t = '{\n  "config": {"scripts": {"nested": "1"}},\n  "description": "a, \\"scripts\\": {\\"fake\\": 1}",\n  "scripts": {"real": "x"}\n}';
  assert.deepEqual(locateKeys(t, 'scripts'), [{ key: 'real', line: 3 }]);
});

test('changelog: release tags match the package as whole tokens: scoped names, v prefix, bare versions, prereleases', () => {
  assert.equal(isTagFor('@scope/pkg', '@scope/pkg@1.0.0', '1.0.0'), true);
  assert.equal(isTagFor('@scope/pkg', 'pkg@1.0.0', '1.0.0'), true);
  assert.equal(isTagFor('@scope/pkg', '@other/pkg@1.0.0', '1.0.0'), false);
  assert.equal(isTagFor('react', 'v18.3.0', '18.3.0'), true);
  assert.equal(isTagFor('react', '18.3.0', '18.3.0'), true);
  assert.equal(isTagFor('react', ' react@18.3.0 ', '18.3.0'), true);
  assert.equal(isTagFor('react', 'react@18.3.0-rc.1', '18.3.0-rc.1'), true);
  assert.equal(isTagFor('react', 'react@18.3.0', '18.3.0-rc.1'), false);
  assert.equal(isTagFor('react', 'react-dom@18.3.0', '18.3.0'), false);
  assert.equal(isTagFor('foo', 'foo-v1.2.3', '1.2.3'), false);
  assert.equal(tagVersion(' react@18.3.0-rc.1 '), '18.3.0-rc.1');
});

test('changelog: a release tag must name the package as a whole token, so react does not pick react-dom', async () => {
  const releases = [
    { tag_name: 'react-dom@18.3.0', body: 'dom notes', html_url: 'https://x/dom' },
    { tag_name: 'react@18.3.0', body: 'react notes', html_url: 'https://x/react' },
  ];
  await withFetch((url) => {
    if (url.includes('api.github.com')) return json(url.includes('page=1') ? releases : []);
    return new Response('', { status: 404 });
  }, async () => {
    const r = await changelogBetween('react', { url: 'x', host: 'github', owner: 'pkgguard-ph6', repo: 'react-fixture' }, '18.0.0', '18.3.0');
    assert.ok(r?.markdown.includes('react notes'), JSON.stringify(r));
    assert.ok(!r?.markdown.includes('dom notes') && !r?.markdown.includes('react-dom'), r?.markdown);
  });
});
