// Behaviour tests for issue #66: Duplicate versions Findings, from package-lock.json fixtures through scan() to the Findings.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { buildFindings } from '../analysis/findings';
import { scan } from '../analysis/scan';
import { Finding, Hit, Settings } from '../types';

const offline: Settings = {
  enableVulnerabilities: false, checkTransitive: true, enableOutdated: false, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};

type Packages = Record<string, { version: string; dependencies?: Record<string, string> }>;

/** Runs the scan over a project with the given direct dependencies and package-lock.json entries; returns its duplicate Findings. */
async function duplicates(deps: Record<string, string>, packages: Packages, hits: Hit[] = []): Promise<Finding[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-dup-'));
  const text = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: deps }, null, 2);
  const lock = { name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0', dependencies: deps }, ...packages } };
  fs.writeFileSync(path.join(dir, 'package.json'), text);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
  const r = await scan(text, path.join(dir, 'package.json'), offline, { stopAt: dir });
  r.hits = hits;
  return buildFindings(r, offline).filter((f) => f.kind === 'duplicate');
}

const vuln = (pkg: string, version: string): Hit['vuln'] => ({ id: 'GHSA-test', url: 'https://x', summary: 'bad', severity: 'high', pkg, version });

test('two direct dependencies that pull different copies of a package each get a Finding naming their copy', async () => {
  const fs2 = await duplicates({ a: '^1.0.0', b: '^1.0.0' }, {
    'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b/node_modules/lodash': { version: '3.10.1' },
  });
  assert.deepEqual(fs2.map((f) => f.entry.name), ['a', 'b']);
  assert.match(fs2[0].message, /^lodash is installed 2 times \(3\.10\.1, 4\.17\.21\); a pulls in 4\.17\.21\./);
  assert.equal(fs2[0].level, 'info');
  assert.equal(fs2[0].inline, '⧉ 2 copies');
  // different majors: a Pin would hit both, so none is offered
  assert.equal(fs2[0].fixes.length, 0);
  assert.match(fs2[0].message, /No Pin offered: its copies span more than one major/);
});

test('copies that share a major get a Pin to the highest copy', async () => {
  const f = await duplicates({ a: '^1.0.0', b: '^1.0.0' }, {
    'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b/node_modules/lodash': { version: '4.17.15' },
  });
  assert.equal(f.length, 2);
  assert.deepEqual(f[1].fixes, [{ type: 'addOverride', section: 'overrides', name: 'lodash', range: '^4.17.21', title: 'Pin lodash to ^4.17.21 via overrides (one version for 2 copies)' }]);
});

test('a vulnerable copy is called out on the direct dependency that pulls it in', async () => {
  const hits: Hit[] = [{ root: 'b', path: ['b', 'lodash'], vuln: vuln('lodash', '3.10.1') }];
  const f = await duplicates({ a: '^1.0.0', b: '^1.0.0' }, {
    'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b/node_modules/lodash': { version: '3.10.1' },
  }, hits);
  const onB = f.find((x) => x.entry.name === 'b')!;
  assert.equal(onB.level, 'warning');
  assert.match(onB.message, /Vulnerable: lodash@3\.10\.1 \(1 known vulnerability\)\./);
  assert.equal(onB.inline, '⧉ 2 copies, 1 vulnerable');
  assert.doesNotMatch(f.find((x) => x.entry.name === 'a')!.message, /Vulnerable/);
});

test('a package the project declares directly keeps its Finding when its copies are pulled by duplicated parents', async () => {
  // a is installed twice, each copy pulls lodash@3: the lodash copies are explained by a, but lodash is also declared directly
  const packages: Packages = {
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b': { version: '1.0.0', dependencies: { a: '^1.0.0' } },
    'node_modules/c': { version: '1.0.0', dependencies: { a: '^2.0.0' } },
    'node_modules/b/node_modules/a': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/c/node_modules/a': { version: '2.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/b/node_modules/a/node_modules/lodash': { version: '3.10.1' },
    'node_modules/c/node_modules/a/node_modules/lodash': { version: '3.10.1' },
  };
  const f = await duplicates({ lodash: '^4.0.0', b: '^1.0.0', c: '^1.0.0' }, packages);
  const onLodash = f.find((x) => x.entry.name === 'lodash');
  assert.ok(onLodash, 'the direct dependency keeps its Finding');
  assert.match(onLodash.message, /lodash is installed 3 times/);
  assert.match(onLodash.message, /lodash pulls in 4\.17\.21\./);
  assert.ok(f.some((x) => x.entry.name === 'b' && /^a is installed 2 times/.test(x.message)));
});

test('copies pulled only by duplicated parents, and not declared directly, are left out', async () => {
  const packages: Packages = {
    'node_modules/b': { version: '1.0.0', dependencies: { a: '^1.0.0' } },
    'node_modules/c': { version: '1.0.0', dependencies: { a: '^2.0.0' } },
    'node_modules/b/node_modules/a': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/c/node_modules/a': { version: '2.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/b/node_modules/a/node_modules/lodash': { version: '3.10.1' },
    'node_modules/c/node_modules/a/node_modules/lodash': { version: '3.10.1' },
  };
  const f = await duplicates({ b: '^1.0.0', c: '^1.0.0' }, packages);
  assert.ok(!f.some((x) => x.message.startsWith('lodash ')), 'lodash is explained by the duplicated a');
  assert.deepEqual(f.map((x) => x.entry.name).sort(), ['b', 'c']);
  assert.ok(f.every((x) => x.message.startsWith('a is installed 2 times')));
});

test('duplicated platform binaries whose copies come from duplicated packages stay suppressed', async () => {
  const packages: Packages = {
    'node_modules/x': { version: '1.0.0', dependencies: { esbuild: '^0.21.0' } },
    'node_modules/y': { version: '1.0.0', dependencies: { esbuild: '^0.25.0' } },
    'node_modules/x/node_modules/esbuild': { version: '0.21.5', dependencies: { '@esbuild/linux-x64': '0.21.5' } },
    'node_modules/y/node_modules/esbuild': { version: '0.25.0', dependencies: { '@esbuild/linux-x64': '0.25.0' } },
    'node_modules/x/node_modules/@esbuild/linux-x64': { version: '0.21.5' },
    'node_modules/y/node_modules/@esbuild/linux-x64': { version: '0.25.0' },
  };
  const f = await duplicates({ x: '^1.0.0', y: '^1.0.0' }, packages);
  assert.ok(!f.some((x) => x.message.startsWith('@esbuild/linux-x64 ')));
  assert.ok(f.some((x) => x.entry.name === 'x' && x.message.startsWith('esbuild is installed 2 times')));
});

test('a package installed once gets no Duplicate versions Finding', async () => {
  const f = await duplicates({ a: '^1.0.0' }, { 'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } }, 'node_modules/lodash': { version: '4.17.21' } });
  assert.deepEqual(f, []);
});
