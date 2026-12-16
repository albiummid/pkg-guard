// Behaviour tests for issue #61: Suppressions with a reason and an optional expiry, and the legacy ignore lists they sit beside.
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeSuppressions, isActive, MAX_TIMER_DELAY_MS, nextExpiryDelay } from '../analysis/suppressions';
import { buildFindings } from '../analysis/findings';
import { locateDeps } from '../ecosystems/npm/packageJson';
import { ScanResult, Settings, Suppression, Vuln } from '../types';

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};
const PKG = '{\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
const NOW = new Date('2026-06-01T00:00:00Z');
const vuln: Vuln = { id: 'GHSA-p', url: 'https://x/p', summary: 'p bad', severity: 'high', pkg: 'p', version: '1.0.0', aliases: ['CVE-2026-1'] };

function result(): ScanResult {
  return {
    entries: locateDeps(PKG), installed: new Map([['p', '1.0.0']]), installedFrom: new Map([['p', 'lock']]),
    hits: [{ root: 'p', path: ['p'], vuln }], info: new Map(), lock: 'npm',
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv', notes: [],
  };
}
const vulnFindings = (s: Settings, now?: Date) => buildFindings(result(), s, now).filter((f) => f.kind === 'vuln').length;

test('a Suppression without an expiry hides its Advisory at any time', () => {
  const s = { ...settings, suppressions: [{ kind: 'advisory' as const, id: 'GHSA-p', reason: 'not reachable' }] };
  assert.equal(vulnFindings(s, NOW), 0);
  assert.equal(vulnFindings(s, new Date('2099-01-01T00:00:00Z')), 0);
});

test('an expired Suppression turns back into a Finding', () => {
  const s = { ...settings, suppressions: [{ kind: 'advisory' as const, id: 'GHSA-p', expires: '2026-05-31T23:59:59Z' }] };
  assert.equal(vulnFindings(s, NOW), 1);
  const live = { ...settings, suppressions: [{ kind: 'advisory' as const, id: 'GHSA-p', expires: '2026-06-02T00:00:00Z' }] };
  assert.equal(vulnFindings(live, NOW), 0);
});

test('a Suppression matches an Advisory by any of its aliases', () => {
  const s = { ...settings, suppressions: [{ kind: 'advisory' as const, id: 'CVE-2026-1', expires: '2026-12-31' }] };
  assert.equal(vulnFindings(s, NOW), 0);
});

test('a Suppression whose expiry is not a date counts as expired, so the Finding stays visible', () => {
  const bad: Suppression = { kind: 'advisory', id: 'GHSA-p', expires: 'next tuesday' };
  assert.equal(isActive(bad, NOW), false);
  assert.equal(vulnFindings({ ...settings, suppressions: [bad] }, NOW), 1);
});

test('the legacy ignore lists still hide Findings and never expire', () => {
  assert.equal(vulnFindings({ ...settings, ignoredAdvisories: ['GHSA-p'] }, NOW), 0);
  assert.equal(vulnFindings({ ...settings, ignoredAdvisories: ['GHSA-p'] }, new Date('2099-01-01T00:00:00Z')), 0);
  const active = activeSuppressions({ ...settings, ignoredPackages: ['legacy'] }, NOW);
  assert.ok(active.packages.has('legacy'));
});

test('package Suppressions are active only until they expire', () => {
  const s = {
    ...settings,
    suppressions: [
      { kind: 'package' as const, id: 'pkg-a', expires: '2026-07-01T00:00:00Z' },
      { kind: 'package' as const, id: 'pkg-b', expires: '2026-05-01T00:00:00Z' },
      { kind: 'package' as const, id: 'pkg-c' },
    ],
  };
  const active = activeSuppressions(s, NOW);
  assert.deepEqual([...active.packages].sort(), ['pkg-a', 'pkg-c']);
  assert.equal(active.advisories.size, 0);
});

test('an empty expiry means no expiry', () => {
  assert.equal(isActive({ kind: 'advisory', id: 'x', expires: '' }, NOW), true);
});

test('nextExpiryDelay: the earliest active expiry, clamped to what setTimeout accepts', () => {
  const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
  const withSup = (suppressions: Suppression[]) => ({ ...settings, suppressions });
  assert.equal(nextExpiryDelay(withSup([]), NOW), undefined);
  assert.equal(nextExpiryDelay(withSup([{ kind: 'package', id: 'a' }]), NOW), undefined, 'no expiry: nothing to wake for');
  assert.equal(nextExpiryDelay(withSup([{ kind: 'advisory', id: 'x', expires: at(-1000) }]), NOW), undefined, 'already expired: nothing to wake for');
  const picked = withSup([
    { kind: 'advisory', id: 'far', expires: at(5_000_000) },
    { kind: 'advisory', id: 'near', expires: at(60_000) },
    { kind: 'advisory', id: 'gone', expires: at(-60_000) },
  ]);
  assert.equal(nextExpiryDelay(picked, NOW), 60_000);
  assert.equal(nextExpiryDelay(withSup([{ kind: 'package', id: 'p', expires: at(10 * 2_147_483_647) }]), NOW), MAX_TIMER_DELAY_MS, 'capped, then re-armed');
  assert.equal(nextExpiryDelay(withSup([{ kind: 'package', id: 'p', expires: 'not a date' }]), NOW), undefined, 'an unreadable expiry is expired already');
});

test('nextExpiryDelay reads the clock it is given, so a later now shortens the delay', () => {
  const s = { ...settings, suppressions: [{ kind: 'advisory' as const, id: 'x', expires: '2026-06-01T00:10:00Z' }] };
  assert.equal(nextExpiryDelay(s, NOW), 600_000);
  assert.equal(nextExpiryDelay(s, new Date('2026-06-01T00:09:59Z')), 1_000);
  assert.equal(nextExpiryDelay(s, new Date('2026-06-01T00:10:00Z')), undefined);
});
