// Behaviour tests for issue #62: the shared policy file (pkg-guard.json) and its precedence over host settings.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { applyPolicy, effectiveSettings, parsePolicy, POLICY_FILE, readPolicy } from '../analysis/policy';
import { buildFindings } from '../analysis/findings';
import { locateDeps } from '../ecosystems/npm/packageJson';
import { ScanResult, Settings, Vuln } from '../types';

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};
const PKG = '{\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
const vuln: Vuln = { id: 'GHSA-p', url: 'https://x/p', summary: 'p bad', severity: 'high', pkg: 'p', version: '1.0.0', aliases: ['CVE-2026-1'] };

function result(): ScanResult {
  return {
    entries: locateDeps(PKG), installed: new Map([['p', '1.0.0']]), installedFrom: new Map([['p', 'lock']]),
    hits: [{ root: 'p', path: ['p'], vuln }], info: new Map(), lock: 'npm',
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv', notes: [],
  };
}
const vulnCount = (s: Settings) => buildFindings(result(), s).filter((f) => f.kind === 'vuln').length;

/** A temporary project folder with package.json and, when given, a policy file. */
function project(policy?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-policy-'));
  fs.writeFileSync(path.join(dir, 'package.json'), PKG);
  if (policy !== undefined) fs.writeFileSync(path.join(dir, POLICY_FILE), policy);
  return path.join(dir, 'package.json');
}

test('a valid policy file reads its minimum Severity and Suppressions', () => {
  const r = parsePolicy(JSON.stringify({
    minSeverity: 'high',
    suppressions: [
      { kind: 'advisory', id: 'GHSA-p', reason: 'not reachable', expires: '2027-01-01' },
      { kind: 'package', id: 'p' },
    ],
  }));
  assert.deepEqual(r, {
    ok: true,
    policy: {
      minSeverity: 'high',
      suppressions: [
        { kind: 'advisory', id: 'GHSA-p', reason: 'not reachable', expires: '2027-01-01' },
        { kind: 'package', id: 'p' },
      ],
    },
  });
});

test('an empty object is a policy with no rules, and a byte-order mark is allowed', () => {
  assert.deepEqual(parsePolicy('\uFEFF{}'), { ok: true, policy: { suppressions: [] } });
});

test('a misspelt key is rejected rather than dropping the rule silently', () => {
  const r = parsePolicy('{ "minSeverty": "high" }');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /unknown key minSeverty/);
  const nested = parsePolicy('{ "suppressions": [ { "kind": "advisory", "id": "GHSA-p", "why": "x" } ] }');
  assert.equal(nested.ok, false);
});

test('invalid values are rejected with the field named', () => {
  const cases: [string, RegExp][] = [
    ['[]', /must be a JSON object/],
    ['{ "minSeverity": "severe" }', /minSeverity must be one of/],
    ['{ "suppressions": {} }', /suppressions must be an array/],
    ['{ "suppressions": [ 1 ] }', /suppressions\[0\] must be an object/],
    ['{ "suppressions": [ { "kind": "cve", "id": "x" } ] }', /kind must be/],
    ['{ "suppressions": [ { "kind": "advisory", "id": " " } ] }', /id must be a non-empty string/],
    ['{ "suppressions": [ { "kind": "advisory", "id": "x", "reason": 3 } ] }', /reason must be a string/],
    ['{ "suppressions": [ { "kind": "advisory", "id": "x", "expires": "next week" } ] }', /expires must be an ISO 8601/],
    ['{ "minSeverity": ', /is not valid JSON/],
  ];
  for (const [text, message] of cases) {
    const r = parsePolicy(text);
    assert.equal(r.ok, false, text);
    if (!r.ok) assert.match(r.error, message);
  }
});

test('the policy minimum Severity replaces the host one, and the host keeps everything else', () => {
  const merged = applyPolicy({ ...settings, minSeverity: 'critical', registry: 'https://mine.example' }, { minSeverity: 'low', suppressions: [] });
  assert.equal(merged.minSeverity, 'low');
  assert.equal(merged.registry, 'https://mine.example');
  const unset = applyPolicy({ ...settings, minSeverity: 'high' }, { suppressions: [] });
  assert.equal(unset.minSeverity, 'high');
});

test('policy and host Suppressions both apply, each with its own expiry', () => {
  const host = { ...settings, suppressions: [{ kind: 'advisory' as const, id: 'GHSA-p', expires: '2020-01-01' }] };
  const policy = { suppressions: [{ kind: 'advisory' as const, id: 'CVE-2026-1' }] };
  // the host's expired one does not hide it, but the policy's alias match does
  assert.equal(vulnCount(applyPolicy(host, policy)), 0);
  // without the policy's Suppression the expired host one leaves the Finding visible
  assert.equal(vulnCount(applyPolicy(host, { suppressions: [] })), 1);
});

test('a policy Suppression that has expired turns its Finding back on', () => {
  const policy = { suppressions: [{ kind: 'advisory' as const, id: 'GHSA-p', expires: '2020-01-01' }] };
  assert.equal(vulnCount(applyPolicy(settings, policy)), 1);
});

test('the policy file is read from the folder of the scanned package.json', async () => {
  const pkgFile = project(JSON.stringify({ minSeverity: 'critical', suppressions: [{ kind: 'advisory', id: 'GHSA-p' }] }));
  const eff = await effectiveSettings(settings, pkgFile);
  assert.deepEqual(eff.notes, []);
  assert.equal(eff.settings.minSeverity, 'critical');
  assert.equal(vulnCount(eff.settings), 0);
});

test('without a policy file the host settings are used unchanged', async () => {
  const eff = await effectiveSettings(settings, project());
  assert.equal(eff.settings, settings);
  assert.deepEqual(eff.notes, []);
});

test('an invalid policy file is a note, and its rules are not applied', async () => {
  const pkgFile = project('{ "suppressions": [ { "kind": "advisory", "id": "GHSA-p", "expires": "soon" } ] }');
  const eff = await effectiveSettings(settings, pkgFile);
  assert.equal(eff.settings, settings);
  assert.equal(eff.notes.length, 1);
  assert.match(eff.notes[0], /pkg-guard\.json suppressions\[0\]\.expires/);
  assert.equal(vulnCount(eff.settings), 1);
});

test('a policy file that cannot be read is a note, not a crash', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-policy-'));
  fs.mkdirSync(path.join(dir, POLICY_FILE)); // a folder where the file should be
  const loaded = await readPolicy(dir);
  assert.equal(loaded.policy, undefined);
  assert.match(loaded.note ?? '', /could not be read/);
});

test('no package.json path means no policy is read', async () => {
  const eff = await effectiveSettings(settings, undefined);
  assert.equal(eff.settings, settings);
});
