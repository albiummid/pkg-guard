// Regression tests for the advisory-data audit fixes (F6-F9, F14): OSV range evaluation, cache expiry, failed detail requests,
// the registry's `latest` ceiling, and guessed Floor versions.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { mock, test } from 'node:test';
import { buildFindings } from '../analysis/findings';
import { buildUpgradeReport } from '../analysis/report';
import { scan } from '../analysis/scan';
import { clearOsvCache, fixedFor, isAffected, osvQuery } from '../sources/osv';
import { clearRegistryCache, pickAtLeast, suggest } from '../sources/registry';
import { latestStable } from '../analysis/fixes';
import { locateDeps } from '../manifest/packageJson';
import { RegistryInfo, ScanResult, Settings } from '../types';
import { Vuln } from '../types/index';

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pg-adv-'));
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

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

const semver = (...events: any[]) => ({ type: 'SEMVER', events });
const affectedOf = (...ranges: any[]) => [{ package: { name: 'p', ecosystem: 'npm' }, ranges }];

// ---------------------------------------------------------------- F6: fixed version from the range that contains the version

test('F6: a version in an open-ended range is not given a fixed version from a later range', () => {
  const affected = affectedOf(semver({ introduced: '1.0.0' }), semver({ introduced: '3.0.0' }, { fixed: '3.2.0' }));
  assert.equal(fixedFor(affected, 'p', '1.5.0'), undefined);
  assert.equal(isAffected(affected, 'p', '1.5.0'), true);
  // without the open range, the closed one gives its fix
  assert.equal(fixedFor(affectedOf(semver({ introduced: '3.0.0' }, { fixed: '3.2.0' })), 'p', '3.1.0'), '3.2.0');
});

test('F6: an open range that comes after a closed one still blocks the fixed version', () => {
  const closedFirst = affectedOf(semver({ introduced: '1.0.0' }, { fixed: '3.2.0' }), semver({ introduced: '1.0.0' }));
  const openFirst = affectedOf(semver({ introduced: '1.0.0' }), semver({ introduced: '1.0.0' }, { fixed: '3.2.0' }));
  assert.equal(fixedFor(closedFirst, 'p', '1.5.0'), undefined);
  assert.equal(fixedFor(openFirst, 'p', '1.5.0'), undefined);
});

test('F6: when every range covering the version closes it, the highest fix is used', () => {
  const affected = affectedOf(semver({ introduced: '1.0.0' }, { fixed: '2.0.0' }), semver({ introduced: '1.5.0' }, { fixed: '1.8.0' }));
  assert.equal(fixedFor(affected, 'p', '1.6.0'), '2.0.0');
});

test('F6: a fix in a later affected entry still counts, because entries describe separate packages or ecosystems', () => {
  const affected = [
    { package: { name: 'p', ecosystem: 'npm' }, ranges: [semver({ introduced: '1.0.0' })] },
    { package: { name: 'p', ecosystem: 'npm' }, ranges: [semver({ introduced: '0' }, { fixed: '2.0.0' })] },
  ];
  assert.equal(fixedFor(affected, 'p', '1.5.0'), '2.0.0');
});

test('F6: a closed interval followed by an open one in the same range (OSV GO-2026-7067) is open from its introduced version', () => {
  // trimmed from OSV GO-2026-7067 (github.com/docker/docker), fetched 2026-12-15
  const affected = [{ package: { name: 'github.com/docker/docker', ecosystem: 'Go' }, ranges: [{ type: 'SEMVER', events: [
    { introduced: '0' }, { fixed: '25.0.19-0.20260930191804-250d0dd1b699+incompatible' }, { introduced: '26.0.0-rc1+incompatible' },
  ] }] }];
  assert.equal(fixedFor(affected, 'github.com/docker/docker', '25.0.0+incompatible'), '25.0.19-0.20260930191804-250d0dd1b699+incompatible');
  assert.equal(fixedFor(affected, 'github.com/docker/docker', '26.1.0+incompatible'), undefined);
  assert.equal(isAffected(affected, 'github.com/docker/docker', '26.1.0+incompatible'), true);
  assert.equal(isAffected(affected, 'github.com/docker/docker', '25.0.19-0.20260930191804-250d0dd1b699+incompatible'), false);
});

test('F6: PyPI pre-release events (OSV PYSEC-2026-4035, django) do not open the range for lower versions', () => {
  // trimmed from OSV PYSEC-2026-4035 (django), fetched 2026-12-15: "6.0a1" used to compare equal to every version
  const affected = affectedOf(semver({ introduced: '0' }, { fixed: '5.2.17' }, { introduced: '6.0a1' }, { fixed: '6.0.8' }));
  const pypi = [{ package: { name: 'django', ecosystem: 'PyPI' }, ranges: [{ type: 'ECOSYSTEM', events: [
    { introduced: '0' }, { fixed: '5.2.17' }, { introduced: '6.0a1' }, { fixed: '6.0.8' },
  ] }] }];
  assert.equal(isAffected(pypi, 'django', '5.2.17'), false);
  assert.equal(isAffected(pypi, 'django', '5.2.16'), true);
  assert.equal(fixedFor(pypi, 'django', '1.0.1'), '5.2.17');
  assert.equal(isAffected(pypi, 'django', '6.0a1'), true);
  assert.equal(isAffected(pypi, 'django', '6.0.8'), false);
  assert.equal(isAffected(affected, 'p', '5.2.17'), false);
});

// ---------------------------------------------------------------- F7: advisory details expire like the ids

test('F7: advisory details older than 6 h are fetched again', async () => {
  clearOsvCache();
  mock.timers.enable({ apis: ['Date'], now: 0 });
  const DETAIL = { id: 'GHSA-aaa', database_specific: { severity: 'HIGH' }, affected: affectedOf(semver({ introduced: '0' }, { fixed: '1.1.0' })) };
  let detailCalls = 0;
  try {
    await withFetch(
      (url) => {
        if (url.endsWith('/querybatch')) return json({ results: [{ vulns: [{ id: 'GHSA-aaa' }] }] });
        detailCalls++;
        return json({ ...DETAIL, summary: `call ${detailCalls}` });
      },
      async () => {
        const q = [{ name: 'p', version: '1.0.0' }];
        await osvQuery(q);
        mock.timers.setTime(6 * 60 * 60 * 1000 - 60_000);
        await osvQuery(q);
        assert.equal(detailCalls, 1, 'still inside the TTL');
        mock.timers.setTime(6 * 60 * 60 * 1000 + 1);
        const again = (await osvQuery(q)).get('p@1.0.0')!;
        assert.equal(detailCalls, 2);
        assert.equal(again[0].summary, 'call 2');
      },
    );
  } finally {
    mock.timers.reset();
    clearOsvCache();
  }
});

// ---------------------------------------------------------------- F8: a failed detail request does not flood findings

const ID_ONLY = { results: [{ vulns: [{ id: 'GHSA-aaa' }] }] };

test('F8: an advisory whose details fail is not reported for the allowed versions it would match', async () => {
  clearOsvCache();
  const stats = { unloaded: 0 };
  const out = await withFetch(
    (url) => (url.endsWith('/querybatch') ? json(ID_ONLY) : json({}, 500)),
    () => osvQuery([{ name: 'p', version: '1.0.0', allowed: ['1.0.0', '1.5.0', '2.0.0'] }], stats),
  );
  assert.equal(out.get('p@1.0.0'), undefined);
  assert.equal(stats.unloaded, 1);
});

test('F8: an exact-version match whose details fail is still reported, by its id, since OSV matched that version', async () => {
  clearOsvCache();
  const stats = { unloaded: 0 };
  const out = await withFetch(
    (url) => (url.endsWith('/querybatch') ? json(ID_ONLY) : json({}, 500)),
    () => osvQuery([{ name: 'p', version: '1.0.0' }], stats),
  );
  assert.equal(out.get('p@1.0.0')![0].id, 'GHSA-aaa');
  assert.equal(stats.unloaded, 1);
});

test('F8: a scan notes that advisories could not be loaded, and the failure is not cached', async () => {
  clearOsvCache();
  clearRegistryCache();
  const dir = tmp();
  const pkg = '{\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
  let detailCalls = 0;
  const registry = { 'dist-tags': { latest: '1.5.0' }, versions: { '1.0.0': {}, '1.5.0': {} } };
  const run = () =>
    withFetch(
      (url) => {
        if (url.endsWith('/querybatch')) return json(ID_ONLY);
        if (url.includes('/vulns/')) {
          detailCalls++;
          return json({}, 500);
        }
        return json(registry);
      },
      () => scan(pkg, path.join(dir, 'package.json'), settings),
    );
  const r = await run();
  assert.equal(r.hits.length, 0, 'no finding comes from the advisory whose details failed');
  assert.ok(r.notes.some((n) => /1 advisory could not be loaded; results may be incomplete/.test(n)), r.notes.join(' | '));
  await run();
  assert.equal(detailCalls, 2, 'the failed details are requested again by the next scan');
});

// ---------------------------------------------------------------- F9: the registry's latest dist-tag is the ceiling

test('F9: a stable `latest` is the newest version suggested, even when a higher stable version is listed', () => {
  assert.equal(latestStable({ latest: '1.9.0', versions: ['1.9.0', '2.0.0'] } as RegistryInfo), '1.9.0');
});

test('F9: without a stable `latest`, the newest stable version listed is used', () => {
  assert.equal(latestStable({ versions: ['1.9.0', '2.0.0', '3.0.0-beta.1'] } as RegistryInfo), '2.0.0');
  assert.equal(latestStable({ latest: '3.0.0-beta.1', versions: ['1.9.0', '2.0.0'] } as RegistryInfo), '2.0.0');
});

test('F9: suggestions never go above a stable `latest`', () => {
  const info = { latest: '1.9.0', versions: ['1.8.0', '1.9.0', '1.10.0', '2.0.0'], deprecated: {}, manifests: {} } as unknown as RegistryInfo;
  assert.deepEqual(suggest('1.8.0', info), { inMajor: '1.9.0', nextMajor: undefined });
});

// ---------------------------------------------------------------- F14: a guessed Floor version is not an installed copy

const PKG = '{\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
function floorResult(over: Partial<ScanResult> = {}): ScanResult {
  const info: RegistryInfo = { latest: '2.0.0', versions: ['1.0.0', '1.1.0', '2.0.0'], deprecated: { '1.0.0': 'use q' }, manifests: {} } as unknown as RegistryInfo;
  return {
    entries: locateDeps(PKG), installed: new Map([['p', '1.0.0']]), installedFrom: new Map([['p', 'floor']]),
    hits: [], info: new Map([['p', info]]), lock: 'none',
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv', notes: [], ...over,
  } as ScanResult;
}
const V = (over: Partial<Vuln> = {}): Vuln => ({ id: 'GHSA-p', url: 'https://x/p', summary: 'p bad', severity: 'high', pkg: 'p', version: '1.0.0', ...over });

test('F14: with nothing installed, a deprecated Floor version and its outdated versions give no findings', () => {
  const kinds = buildFindings(floorResult(), settings).map((f) => f.kind);
  assert.equal(kinds.includes('deprecated'), false);
  assert.equal(kinds.includes('outdated'), false);
  const control = buildFindings(floorResult({ installedFrom: new Map([['p', 'lock']]) }), settings).map((f) => f.kind);
  assert.equal(control.includes('deprecated'), true);
  assert.equal(control.includes('outdated'), true);
});

test('F14: a scan with no lockfile or node_modules gives no deprecation for the Floor version', async () => {
  clearRegistryCache();
  const dir = tmp();
  const registry = { 'dist-tags': { latest: '1.1.0' }, versions: { '1.0.0': { deprecated: 'use q' }, '1.1.0': {} } };
  const r = await withFetch(
    () => json(registry),
    () => scan(PKG, path.join(dir, 'package.json'), { ...settings, enableVulnerabilities: false }),
  );
  assert.equal(r.installedFrom?.get('p'), 'floor');
  assert.deepEqual(buildFindings(r, settings).filter((f) => f.kind === 'deprecated' || f.kind === 'outdated'), []);
});

test('F14: a vulnerability on a Floor version stays, labelled as a range floor', () => {
  const r = floorResult({ hits: [{ root: 'p', path: ['p'], vuln: V() }] });
  const vuln = buildFindings(r, settings).find((f) => f.kind === 'vuln')!;
  assert.match(vuln.message, /may be vulnerable/);
  assert.match(vuln.inline, /\(range floor\)/);
});

test('F14: the report lists a Floor version as not installed, with no upgrades or deprecations', () => {
  const r = floorResult({ hits: [{ root: 'p', path: ['p'], vuln: V() }] });
  const report = buildUpgradeReport(r, buildFindings(r, settings), settings);
  assert.equal(report.rows.length, 0);
  assert.equal(report.deprecated.length, 0);
  assert.deepEqual(report.unchecked, [{ name: 'p', reason: 'not installed' }]);
  assert.equal(report.vulns.length, 1);
  assert.equal(report.vulns[0].floor, true);
});

test('F9: a Pin or fix suggestion stops at a held-back stable latest, not at a higher stable version', () => {
  const info = { latest: '1.9.0', versions: ['1.8.0', '1.9.0', '1.9.1'] } as RegistryInfo;
  assert.equal(pickAtLeast('1.8.0', '1.7.0', info), '1.9.0');
});

test('F9: when latest is below the fix floor, the suggestion still meets the floor', () => {
  const info = { latest: '1.9.0', versions: ['1.9.0', '2.0.0', '2.0.1'] } as RegistryInfo;
  assert.equal(pickAtLeast('2.0.0', '1.9.0', info), '2.0.1');
});
