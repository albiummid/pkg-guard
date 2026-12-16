// Behaviour tests for issue #59: an Unfixed Finding (no advisory names a fixed version) is marked as such, offers no Update or Pin,
// and keeps its level from the Severity (docs/adr/0001-level-for-unfixed-findings.md).
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFindings } from '../analysis/findings';
import { locateDeps } from '../ecosystems/npm/packageJson';
import { ScanResult, Settings, Vuln } from '../types';

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};

const V = (pkg: string, version: string, extra: Partial<Vuln> = {}): Vuln => ({
  id: `GHSA-${pkg}`, url: `https://x/${pkg}`, summary: `${pkg} bad`, severity: 'high', pkg, version, ...extra,
});

const PKG = '{\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
function direct(hits: ScanResult['hits']): ScanResult {
  return {
    entries: locateDeps(PKG), installed: new Map([['p', '1.0.0']]), installedFrom: new Map([['p', 'lock']]),
    hits, info: new Map(), lock: 'npm',
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv', notes: [],
  };
}

const TRANSITIVE_PKG = '{\n  "dependencies": {\n    "express": "^4.0.0",\n    "debug": "^4.0.0"\n  }\n}\n';
function transitive(copies: Record<string, string[]>, hits: ScanResult['hits'], text = TRANSITIVE_PKG, installed = new Map([['express', '4.0.0'], ['debug', '4.1.0']])): ScanResult {
  return {
    entries: locateDeps(text), installed, installedFrom: new Map([...installed.keys()].map((k) => [k, 'lock'])),
    hits, info: new Map(), lock: 'npm', copies: new Map(Object.entries(copies)),
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv', notes: [],
  };
}

const vulnFinding = (r: ScanResult) => buildFindings(r, settings).find((f) => f.kind === 'vuln')!;
const transitiveFinding = (r: ScanResult) => buildFindings(r, settings).find((f) => f.kind === 'transitive')!;

test('a direct vulnerability with no fixed version is marked unfixed and offers no Update', () => {
  const f = vulnFinding(direct([{ root: 'p', path: ['p'], vuln: V('p', '1.0.0') }]));
  assert.equal(f.unfixed, true);
  assert.equal(f.fixes.some((x) => x.type === 'setVersion'), false);
  assert.deepEqual(f.fixes.map((x) => x.type), ['ignoreAdvisory']);
  assert.match(f.message, /No fixed version known/);
  assert.match(f.message, /Mitigate by replacing p with another package, or ignoring the advisory/);
  assert.match(f.inline, /· no fix$/);
});

test('a direct vulnerability with a fixed version is not unfixed and keeps its Update', () => {
  const f = vulnFinding(direct([{ root: 'p', path: ['p'], vuln: V('p', '1.0.0', { fixedIn: '1.2.0' }) }]));
  assert.notEqual(f.unfixed, true);
  assert.equal(f.fixes[0].type, 'setVersion');
  assert.match(f.message, /Fixed in 1\.2\.0/);
  assert.doesNotMatch(f.message, /Mitigate by/);
  assert.doesNotMatch(f.inline, /no fix/);
});

test('an unfixed vulnerability keeps the level its Severity gives', () => {
  assert.equal(vulnFinding(direct([{ root: 'p', path: ['p'], vuln: V('p', '1.0.0', { severity: 'critical' }) }])).level, 'error');
  assert.equal(vulnFinding(direct([{ root: 'p', path: ['p'], vuln: V('p', '1.0.0', { severity: 'moderate' }) }])).level, 'warning');
  assert.equal(vulnFinding(direct([{ root: 'p', path: ['p'], vuln: V('p', '1.0.0', { severity: 'low' }) }])).level, 'info');
});

test('a Finding with one fixable and one unfixable advisory names the fix, counts the unfixable one and is not marked unfixed', () => {
  const f = vulnFinding(direct([
    { root: 'p', path: ['p'], vuln: V('p', '1.0.0', { id: 'A', fixedIn: '1.1.0' }) },
    { root: 'p', path: ['p'], vuln: V('p', '1.0.0', { id: 'B' }) },
  ]));
  assert.notEqual(f.unfixed, true);
  assert.equal(f.fixes[0].type, 'setVersion');
  assert.match(f.message, /Fixed in 1\.1\.0\. 1 advisory has no fixed version\./);
});

test('a transitive Finding with one fixable and one unfixable advisory counts the unfixable one', () => {
  const f = transitiveFinding(transitive({ qs: ['6.0.0'] }, [
    { root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0', { id: 'A', fixedIn: '6.0.4' }) },
    { root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0', { id: 'B' }) },
  ]));
  assert.notEqual(f.unfixed, true);
  assert.match(f.message, /Fixed in 6\.0\.4\. 1 advisory has no fixed version\./);
});

test('a transitive vulnerability with no fixed version is unfixed, offers no Pin and names the parent to replace', () => {
  const f = transitiveFinding(transitive({ qs: ['6.0.0'] }, [{ root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0') }]));
  assert.equal(f.unfixed, true);
  assert.equal(f.fixes.some((x) => x.type === 'addOverride'), false);
  assert.deepEqual(f.fixes.map((x) => x.type), ['ignoreAdvisory']);
  assert.match(f.message, /No fixed version known\. Mitigate by pinning qs to a version the advisory does not affect, or replacing express/);
  assert.match(f.inline, /· no fix$/);
});

test('a transitive vulnerability with a fixed version is not unfixed and keeps its Pin', () => {
  const f = transitiveFinding(transitive({ qs: ['6.0.0'] }, [{ root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0', { fixedIn: '6.0.4' }) }]));
  assert.notEqual(f.unfixed, true);
  assert.ok(f.fixes.some((x) => x.type === 'addOverride'));
  assert.doesNotMatch(f.message, /Mitigate by/);
});

test('the pinning hint is left out when the package is also declared directly', () => {
  const text = '{\n  "dependencies": {\n    "express": "^4.0.0",\n    "qs": "^5.0.0"\n  }\n}\n';
  const f = transitiveFinding(transitive(
    { qs: ['6.0.0'] },
    [{ root: 'express', path: ['express', 'qs'], vuln: V('qs', '6.0.0') }],
    text,
    new Map([['express', '4.0.0'], ['qs', '5.1.0']]),
  ));
  assert.equal(f.unfixed, true);
  assert.match(f.message, /Mitigate by replacing express, or ignoring/);
  assert.doesNotMatch(f.message, /pinning/);
});

test('a Finding of another kind is never marked unfixed', () => {
  const r = direct([]);
  r.info = new Map([['p', { versions: ['1.0.0', '1.1.0'], deprecated: { '1.0.0': 'old' }, manifests: {} }]]);
  const deprecated = buildFindings(r, settings).find((f) => f.kind === 'deprecated')!;
  assert.equal(deprecated.unfixed, undefined);
});
