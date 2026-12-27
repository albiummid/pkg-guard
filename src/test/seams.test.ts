// The seams the Pub, Cargo, Go and PyPI adapters build on.
import assert from 'node:assert/strict';
import * as os from 'node:os';
import { test } from 'node:test';
import { buildFindings } from '../analysis/findings';
import { pinRange, type PinCapability } from '../ecosystems/adapter';
import { adapterForManifest, listEcosystems } from '../ecosystems/registry';
import { programOnPath, runProgram, setProgramRunner } from '../programs';
import { mergeAliases } from '../sources/osv';
import type { ScanResult, Settings, Vuln } from '../types';

const vuln = (id: string, extra: Partial<Vuln> = {}): Vuln => ({ id, url: '', summary: id, severity: 'unknown', pkg: 'p', version: '1.0.0', ...extra });
const compare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

test('mergeAliases counts one flaw once, keeps the rated record and takes its missing fix from the others', () => {
  const merged = mergeAliases([vuln('RUSTSEC-1', { fixedIn: '1.0.5', aliases: ['CVE-1'] }), vuln('GHSA-a', { severity: 'high', aliases: ['CVE-1'] }), vuln('GHSA-b')], compare);
  assert.deepEqual(merged.map((v) => [v.id, v.severity, v.fixedIn, v.aliases]), [['GHSA-a', 'high', '1.0.5', ['RUSTSEC-1', 'CVE-1']], ['GHSA-b', 'unknown', undefined, undefined]]);
  // a borrowed fix has to clear every affected Allowed version
  const allowed = mergeAliases([vuln('GHSA-a', { severity: 'low', affectedAllowed: ['1.0.0', '2.0.0'] }), vuln('PYSEC-1', { aliases: ['GHSA-a'], fixedIn: '1.0.5' })], compare);
  assert.equal(allowed[0].fixedIn, undefined);
});

test('pinRange is a caret range unless the Pin says otherwise', () => {
  assert.equal(pinRange(undefined, '1.2.3'), '^1.2.3');
  assert.equal(pinRange({ range: (v: string) => `v${v}` } as PinCapability, '1.2.3'), 'v1.2.3');
});

test('a registered stub reads nothing and never passes for a clean check', async () => {
  for (const [file, id] of [['pubspec.yaml', 'Pub'], ['Cargo.toml', 'crates.io'], ['go.mod', 'Go'], ['pyproject.toml', 'PyPI']]) {
    const adapter = adapterForManifest(file)!;
    assert.equal(adapter.id, id);
    const { result, unreadable } = await adapter.resolve('', file, {} as Settings, {});
    assert.equal(unreadable, true);
    assert.equal(result.vulnGaps?.length, 1);
  }
  assert.equal(listEcosystems().length, 7);
});

test('an entry whose range is written elsewhere gets no Update', () => {
  const entry = { name: 'a', range: '^1.0.0', section: 'dependencies' as const, line: 1, nameStart: 0, end: 20, versionStart: 8, versionEnd: 8 };
  const result: ScanResult = {
    ecosystem: 'npm', entries: [entry], installed: new Map([['a', '1.0.0']]), info: new Map(), lock: 'none', source: 'osv', notes: [],
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    hits: [{ root: 'a', path: ['a'], vuln: vuln('GHSA-a', { pkg: 'a', fixedIn: '1.0.5' }) }],
  };
  const s = { enableVulnerabilities: true, minSeverity: 'low', ignoredAdvisories: [], ignoredPackages: [] } as unknown as Settings;
  assert.deepEqual(buildFindings(result, s)[0].fixes.map((f) => f.type), ['ignoreAdvisory']);
});

test('runProgram reports a missing program, and a test can stand in for it', async () => {
  assert.equal(programOnPath('pkg-guard-no-such-program'), undefined);
  assert.match((await runProgram('pkg-guard-no-such-program', [], { cwd: os.tmpdir() })).problem!, /not found/);
  setProgramRunner(async (name, args) => ({ stdout: `${name} ${args.join(' ')}` }));
  try {
    assert.equal((await runProgram('go', ['mod', 'graph'], { cwd: os.tmpdir() })).stdout, 'go mod graph');
  } finally {
    setProgramRunner(undefined);
  }
});
