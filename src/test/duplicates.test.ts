// Behaviour tests for issue #66 and its follow-up #89: Duplicate versions Findings, from lockfile fixtures through scan() to the Findings.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { buildFindings } from '../analysis/findings';
import { fixEffect } from '../analysis/fixes';
import { scan } from '../analysis/scan';
import { Finding, Hit, Settings } from '../types';

const offline: Settings = {
  enableVulnerabilities: false, checkTransitive: true, enableOutdated: false, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};

type Packages = Record<string, { version: string; name?: string; dependencies?: Record<string, string>; os?: string[]; cpu?: string[] }>;

/** The package.json of a project with the given direct dependencies. */
const manifest = (deps: Record<string, string>) => JSON.stringify({ name: 'app', version: '1.0.0', dependencies: deps }, null, 2);

/** A package-lock.json (v3) of the given packages; the project's own entry declares `deps`. */
const npmLock = (deps: Record<string, string>, packages: Packages) =>
  JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0', dependencies: deps }, ...packages } });

/** Scans a project written to a temporary folder (package.json plus its lockfile) and returns its duplicate Findings. */
async function duplicates(deps: Record<string, string>, lockName: string, lockText: string, hits: Hit[] = [], s: Settings = offline): Promise<Finding[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-dup-'));
  const text = manifest(deps);
  fs.writeFileSync(path.join(dir, 'package.json'), text);
  fs.writeFileSync(path.join(dir, lockName), lockText);
  const r = await scan(text, path.join(dir, 'package.json'), offline, { stopAt: dir });
  r.hits = hits;
  return buildFindings(r, s).filter((f) => f.kind === 'duplicate');
}

const npm = (deps: Record<string, string>, packages: Packages, hits: Hit[] = [], s: Settings = offline) => duplicates(deps, 'package-lock.json', npmLock(deps, packages), hits, s);
const vuln = (pkg: string, version: string, severity: Hit['vuln']['severity'] = 'high'): Hit['vuln'] => ({ id: 'GHSA-test', url: 'https://x', summary: 'bad', severity, pkg, version });
/** The Pin, bump and other fixes of a Finding, without the Suppression every Duplicate versions part also offers. */
const noIgnore = (x: { type: string }) => x.type !== 'ignorePackage';
const on = (fs: Finding[], name: string) => fs.find((f) => f.entry.name === name);

test('two direct dependencies that pull different copies of a package each get a Finding naming their copy', async () => {
  const f = await npm({ a: '^1.0.0', b: '^1.0.0' }, {
    'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b/node_modules/lodash': { version: '3.10.1' },
  });
  assert.deepEqual(f.map((x) => x.entry.name), ['a', 'b']);
  assert.equal(on(f, 'a')!.message, 'lodash is installed in 2 versions (3.10.1, 4.17.21); a pulls in 4.17.21. No fix offered: its copies are not caret-compatible (3.10.1, 4.17.21).');
  assert.equal(on(f, 'a')!.level, 'info');
  assert.equal(on(f, 'a')!.inline, '⧉ lodash ×2');
  assert.equal(on(f, 'a')!.fixes.filter(noIgnore).length, 0);
});

test('copies that share a caret series get a Pin to the highest release', async () => {
  const f = await npm({ a: '^1.0.0', b: '^1.0.0' }, {
    'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b/node_modules/lodash': { version: '4.17.15' },
  });
  assert.equal(f.length, 2);
  assert.deepEqual(on(f, 'b')!.fixes.filter(noIgnore), [{ type: 'addOverride', section: 'overrides', name: 'lodash', range: '^4.17.21', title: 'Pin lodash to ^4.17.21 via overrides (one version for 2 copies)' }]);
});

test('0.21 and 0.25 are not caret-compatible, so no Pin is offered', async () => {
  const f = await npm({ x: '^1.0.0', y: '^1.0.0' }, {
    'node_modules/x': { version: '1.0.0', dependencies: { esbuild: '^0.21.0' } },
    'node_modules/y': { version: '1.0.0', dependencies: { esbuild: '^0.25.0' } },
    'node_modules/x/node_modules/esbuild': { version: '0.21.5' },
    'node_modules/y/node_modules/esbuild': { version: '0.25.0' },
  });
  assert.equal(f.length, 2);
  assert.equal(on(f, 'x')!.fixes.filter(noIgnore).length, 0);
  assert.match(on(f, 'x')!.message, /not caret-compatible \(0\.21\.5, 0\.25\.0\)/);
});

test('a version nested under two parents is not a duplicate when no second version is installed', async () => {
  const f = await npm({ x: '^1.0.0' }, {
    'node_modules/x': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/x/node_modules/b': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
  });
  assert.deepEqual(f, []);
});

test('a vulnerable copy is called out, and the level is the worst Severity of the vulnerable copies', async () => {
  const hits: Hit[] = [{ root: 'b', path: ['b', 'lodash'], vuln: vuln('lodash', '3.10.1', 'high') }];
  const f = await npm({ a: '^1.0.0', b: '^1.0.0' }, {
    'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b/node_modules/lodash': { version: '3.10.1' },
  }, hits);
  assert.equal(on(f, 'b')!.level, 'error');
  assert.match(on(f, 'b')!.message, /Vulnerable: lodash@3\.10\.1 \(1 known vulnerability\)\./);
  assert.equal(on(f, 'b')!.inline, '⧉ lodash ×2 (1 vulnerable)');
  assert.equal(on(f, 'a')!.level, 'info');
  assert.doesNotMatch(on(f, 'a')!.message, /Vulnerable/);
});

test('#89: a directly declared package keeps its Finding under duplicated parents, and its vulnerable copy is named on that line', async () => {
  // a is installed twice, each copy pulls lodash@3; lodash is also declared directly at 4.17.21, which is vulnerable
  const packages: Packages = {
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b': { version: '1.0.0', dependencies: { a: '^1.0.0' } },
    'node_modules/c': { version: '1.0.0', dependencies: { a: '^2.0.0' } },
    'node_modules/b/node_modules/a': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/c/node_modules/a': { version: '2.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/b/node_modules/a/node_modules/lodash': { version: '3.10.1' },
    'node_modules/c/node_modules/a/node_modules/lodash': { version: '3.10.1' },
  };
  const hits: Hit[] = [{ root: 'lodash', path: ['lodash'], vuln: vuln('lodash', '4.17.21', 'critical') }];
  const f = await npm({ lodash: '^4.0.0', b: '^1.0.0', c: '^1.0.0' }, packages, hits);
  const onLodash = on(f, 'lodash');
  assert.ok(onLodash, 'the direct dependency keeps its Finding');
  assert.equal(onLodash.level, 'error');
  assert.match(onLodash.message, /^lodash is installed in 2 versions \(3\.10\.1, 4\.17\.21\); lodash pulls in 4\.17\.21\./);
  assert.match(onLodash.message, /Vulnerable: lodash@4\.17\.21 \(1 known vulnerability\)\./);
  assert.match(onLodash.message, /No fix offered: its copies are not caret-compatible/);
  // the Finding on b (one per line) also carries the group of a, which b pulls in
  assert.match(on(f, 'b')!.message, /\na is installed in 2 versions \(1\.0\.0, 2\.0\.0\); b pulls in 1\.0\.0\./);
});

/**
 * #89 scenario: lodash is declared directly and its hoisted copy is also pulled by one version of a, while a second version of a pulls
 * the other copy. Both versions of a are duplicated parents, so without the declaration the whole group would be explained away.
 */
const declaredAndPulled = (vulnerable: boolean, hoisted = '4.17.21', nested = '3.10.1') => {
  const hits: Hit[] = vulnerable ? [{ root: 'lodash', path: ['lodash'], vuln: vuln('lodash', hoisted, 'critical') }] : [];
  return npm({ lodash: '^4.0.0', b: '^1.0.0', c: '^1.0.0' }, {
    'node_modules/lodash': { version: hoisted },
    'node_modules/b': { version: '1.0.0', dependencies: { a: '^1.0.0' } },
    'node_modules/c': { version: '1.0.0', dependencies: { a: '^2.0.0' } },
    'node_modules/b/node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/c/node_modules/a': { version: '2.0.0', dependencies: { lodash: `^${nested.split('.')[0]}.0.0` } },
    'node_modules/c/node_modules/a/node_modules/lodash': { version: nested },
  }, hits);
};

test('#89: a declared package also pulled by duplicated parents keeps its Duplicate versions Finding, naming the direct host', async () => {
  const f = await declaredAndPulled(false);
  const onLodash = on(f, 'lodash');
  assert.ok(onLodash, 'the direct dependency keeps its Finding');
  assert.equal(onLodash.message, 'lodash is installed in 2 versions (3.10.1, 4.17.21); lodash pulls in 4.17.21. No fix offered: its copies are not caret-compatible (3.10.1, 4.17.21).');
  assert.equal(onLodash.level, 'info');
  assert.equal(onLodash.inline, '⧉ lodash ×2');
  assert.ok(onLodash.fixes.some((x) => x.type === 'ignorePackage'), 'the Suppression is still offered');
});

test('#89: the vulnerable copy is named on the directly declared line when duplicated parents also pull it', async () => {
  const f = await declaredAndPulled(true);
  const onLodash = on(f, 'lodash')!;
  assert.equal(onLodash.level, 'error');
  assert.match(onLodash.message, /Vulnerable: lodash@4\.17\.21 \(1 known vulnerability\)\./);
  assert.equal(onLodash.inline, '⧉ lodash ×2 (1 vulnerable)');
});

test('#89: a retained declared Finding keeps its Update fix when the declared range can be raised to the highest copy', async () => {
  // lodash declared ^4.0.0 resolves to 4.17.15 (hoisted); the nested copy under c's a is the higher 4.17.21, both in one caret series
  const f = await declaredAndPulled(false, '4.17.15', '4.17.21');
  const onLodash = on(f, 'lodash')!;
  assert.deepEqual(onLodash.fixes.filter(noIgnore), [{ type: 'setVersion', range: '^4.17.21', title: 'Update lodash to ^4.17.21 (the highest copy; copies that accept it merge on install)' }]);
});

test('copies pulled only by duplicated parents, and not declared directly, are left out', async () => {
  const f = await npm({ b: '^1.0.0', c: '^1.0.0' }, {
    'node_modules/b': { version: '1.0.0', dependencies: { a: '^1.0.0' } },
    'node_modules/c': { version: '1.0.0', dependencies: { a: '^2.0.0' } },
    'node_modules/b/node_modules/a': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/c/node_modules/a': { version: '2.0.0', dependencies: { lodash: '^3.0.0' } },
    'node_modules/b/node_modules/a/node_modules/lodash': { version: '3.10.1' },
    'node_modules/c/node_modules/a/node_modules/lodash': { version: '3.10.1' },
  });
  assert.ok(!f.some((x) => x.message.includes('lodash is installed')), 'lodash is explained by the duplicated a');
  assert.deepEqual(f.map((x) => x.entry.name), ['b', 'c']);
  assert.ok(f.every((x) => x.message.startsWith('a is installed in 2 versions')));
});

test('duplicated platform binaries whose copies come from duplicated packages stay suppressed', async () => {
  const bin = (version: string) => ({ version, os: ['linux'], cpu: ['x64'] });
  const f = await npm({ x: '^1.0.0', y: '^1.0.0' }, {
    'node_modules/x': { version: '1.0.0', dependencies: { esbuild: '^0.21.0' } },
    'node_modules/y': { version: '1.0.0', dependencies: { esbuild: '^0.25.0' } },
    'node_modules/x/node_modules/esbuild': { version: '0.21.5', dependencies: { '@esbuild/linux-x64': '0.21.5' } },
    'node_modules/y/node_modules/esbuild': { version: '0.25.0', dependencies: { '@esbuild/linux-x64': '0.25.0' } },
    'node_modules/x/node_modules/@esbuild/linux-x64': bin('0.21.5'),
    'node_modules/y/node_modules/@esbuild/linux-x64': bin('0.25.0'),
  });
  assert.ok(!f.some((x) => x.message.includes('@esbuild/linux-x64 is installed')));
  assert.ok(f.some((x) => x.entry.name === 'x' && x.message.startsWith('esbuild is installed in 2 versions')));
});

test('platform binaries of a direct dependency are not copies, even when two versions are installed', async () => {
  const f = await npm({ 'sharp-x': '^1.0.0', 'sharp-y': '^1.0.0' }, {
    'node_modules/sharp-x': { version: '1.0.0', dependencies: { '@img/sharp-linux-x64': '1.0.0' } },
    'node_modules/sharp-y': { version: '1.0.0', dependencies: { '@img/sharp-linux-x64': '1.0.1' } },
    'node_modules/@img/sharp-linux-x64': { version: '1.0.0', os: ['linux'], cpu: ['x64'] },
    'node_modules/sharp-y/node_modules/@img/sharp-linux-x64': { version: '1.0.1', os: ['linux'], cpu: ['x64'] },
  });
  assert.deepEqual(f, []);
});

test('an alias root is no direct use of the package it installs', async () => {
  const f = await npm({ foo: 'npm:lodash@3.10.1', bar: '^1.0.0' }, {
    'node_modules/foo': { version: '3.10.1', name: 'lodash' },
    'node_modules/bar': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
  });
  assert.equal(f.length, 1);
  assert.equal(f[0].entry.name, 'bar');
  assert.equal(f[0].message, 'lodash is installed in 2 versions (3.10.1, 4.17.21); bar pulls in 4.17.21. No fix offered: its copies are not caret-compatible (3.10.1, 4.17.21).');
});

test('a package installed once gets no Duplicate versions Finding', async () => {
  const f = await npm({ a: '^1.0.0' }, { 'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } }, 'node_modules/lodash': { version: '4.17.21' } });
  assert.deepEqual(f, []);
});

test('yarn classic: two direct dependencies pulling different copies are each reported', async () => {
  const lock = [
    'a@^1.0.0:', '  version "1.0.0"', '  dependencies:', '    lodash "^4.0.0"', '',
    'b@^1.0.0:', '  version "1.0.0"', '  dependencies:', '    lodash "^3.0.0"', '',
    'lodash@^3.0.0:', '  version "3.10.1"', '',
    'lodash@^4.0.0:', '  version "4.17.21"', '',
  ].join('\n');
  const f = await duplicates({ a: '^1.0.0', b: '^1.0.0' }, 'yarn.lock', lock);
  assert.deepEqual(f.map((x) => x.entry.name), ['a', 'b']);
  assert.match(on(f, 'b')!.message, /^lodash is installed in 2 versions \(3\.10\.1, 4\.17\.21\); b pulls in 3\.10\.1\./);
});

test('pnpm v6: two direct dependencies pulling different copies are each reported, and platform binaries are skipped', async () => {
  const lock = [
    "lockfileVersion: '6.0'", '', 'importers:', '  .:', '    dependencies:',
    '      a:', '        specifier: ^1.0.0', '        version: 1.0.0',
    '      b:', '        specifier: ^1.0.0', '        version: 1.0.0', '',
    'packages:', '',
    '  /a@1.0.0:', '    resolution: {integrity: sha512-a}', '    dependencies:', '      lodash: 4.17.21', '    dev: false', '',
    '  /b@1.0.0:', '    resolution: {integrity: sha512-b}', '    dependencies:', '      lodash: 3.10.1', '    dev: false', '',
    '  /lodash@3.10.1:', '    resolution: {integrity: sha512-l3}', '    dev: false', '',
    '  /lodash@4.17.21:', '    resolution: {integrity: sha512-l4}', '    dev: false', '',
    '  /@img/sharp-linux-x64@1.0.0:', '    resolution: {integrity: sha512-s}', '    os: [linux]', '    cpu: [x64]', '    dev: false', '',
    '  /@img/sharp-linux-x64@1.0.1:', '    resolution: {integrity: sha512-s1}', '    os: [linux]', '    cpu: [x64]', '    dev: false', '',
  ].join('\n');
  const f = await duplicates({ a: '^1.0.0', b: '^1.0.0' }, 'pnpm-lock.yaml', lock);
  assert.deepEqual(f.map((x) => x.entry.name), ['a', 'b']);
  assert.match(on(f, 'a')!.message, /^lodash is installed in 2 versions \(3\.10\.1, 4\.17\.21\); a pulls in 4\.17\.21\./);
  assert.ok(!f.some((x) => x.message.includes('sharp-linux-x64')));
});

test('bun.lock: two direct dependencies pulling different copies are each reported, the copy nested under the second', async () => {
  const lock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "app",
      "dependencies": { "a": "^1.0.0", "b": "^1.0.0" },
    },
  },
  "packages": {
    "a": ["a@1.0.0", "", { "dependencies": { "lodash": "^4.0.0" } }, "sha512-a"],
    "b": ["b@1.0.0", "", { "dependencies": { "lodash": "^3.0.0" } }, "sha512-b"],
    "b/lodash": ["lodash@3.10.1", "", {}, "sha512-l3"],
    "lodash": ["lodash@4.17.21", "", {}, "sha512-l4"],
  }
}
`;
  const f = await duplicates({ a: '^1.0.0', b: '^1.0.0' }, 'bun.lock', lock);
  assert.deepEqual(f.map((x) => x.entry.name), ['a', 'b']);
  assert.match(on(f, 'b')!.message, /^lodash is installed in 2 versions \(3\.10\.1, 4\.17\.21\); b pulls in 3\.10\.1\./);
});

test('#89 pnpm v6: a declared package also pulled by duplicated parents keeps its Finding, with its vulnerable copy named', async () => {
  const lock = [
    "lockfileVersion: '6.0'", '', 'importers:', '  .:', '    dependencies:',
    '      lodash:', '        specifier: ^4.0.0', '        version: 4.17.21',
    '      b:', '        specifier: ^1.0.0', '        version: 1.0.0',
    '      c:', '        specifier: ^1.0.0', '        version: 1.0.0', '',
    'packages:', '',
    '  /b@1.0.0:', '    resolution: {integrity: sha512-b}', '    dependencies:', '      a: 1.0.0', '    dev: false', '',
    '  /c@1.0.0:', '    resolution: {integrity: sha512-c}', '    dependencies:', '      a: 2.0.0', '    dev: false', '',
    '  /a@1.0.0:', '    resolution: {integrity: sha512-a1}', '    dependencies:', '      lodash: 4.17.21', '    dev: false', '',
    '  /a@2.0.0:', '    resolution: {integrity: sha512-a2}', '    dependencies:', '      lodash: 3.10.1', '    dev: false', '',
    '  /lodash@3.10.1:', '    resolution: {integrity: sha512-l3}', '    dev: false', '',
    '  /lodash@4.17.21:', '    resolution: {integrity: sha512-l4}', '    dev: false', '',
  ].join('\n');
  const hits: Hit[] = [{ root: 'lodash', path: ['lodash'], vuln: vuln('lodash', '4.17.21', 'critical') }];
  const f = await duplicates({ lodash: '^4.0.0', b: '^1.0.0', c: '^1.0.0' }, 'pnpm-lock.yaml', lock, hits);
  const onLodash = on(f, 'lodash');
  assert.ok(onLodash, 'the direct dependency keeps its Finding');
  assert.equal(onLodash.level, 'error');
  assert.match(onLodash.message, /^lodash is installed in 2 versions \(3\.10\.1, 4\.17\.21\); lodash pulls in 4\.17\.21\. Vulnerable: lodash@4\.17\.21/);
});

/** lodash declared at `range`, installed at `root` (its own line) with b pulling `nested` under it: two versions, one caret series. */
const declared = (range: string, root: string, nested: string) =>
  npm({ lodash: range, b: '^1.0.0' }, {
    'node_modules/lodash': { version: root },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/b/node_modules/lodash': { version: nested },
  });

test('a declared package below the highest copy gets a range bump that keeps its operator', async () => {
  const cases: [string, string][] = [['^4.0.0', '^4.17.21'], ['~4.17.0', '~4.17.21'], ['>=4.0.0', '>=4.17.21'], ['4.17.15', '4.17.21']];
  for (const [range, bumped] of cases) {
    const f = await declared(range, '4.17.15', '4.17.21');
    const own = on(f, 'lodash')!;
    assert.deepEqual(own.fixes.filter(noIgnore), [{ type: 'setVersion', range: bumped, title: `Update lodash to ${bumped} (the highest copy; copies that accept it merge on install)` }], range);
    // the other line names the bump only because it is offered on the package's own line
    assert.match(on(f, 'b')!.message, /lodash is declared directly; its range is raised on its own line\./, range);
    assert.deepEqual(on(f, 'b')!.fixes.filter(noIgnore), [], range);
  }
});

test('no bump when the declared package already resolves to the highest copy', async () => {
  const f = await declared('^4.0.0', '4.17.21', '4.17.15');
  assert.deepEqual(on(f, 'lodash')!.fixes.filter(noIgnore), []);
  assert.match(on(f, 'lodash')!.message, /No fix offered: the declared range already resolves to the highest copy\./);
  // the other line does not promise a bump that is not offered
  assert.match(on(f, 'b')!.message, /No fix offered: the declared range already resolves to the highest copy\./);
  assert.doesNotMatch(on(f, 'b')!.message, /raised on its own line/);
});

test('an unparseable declared range gets no bump, and the reason says so', async () => {
  for (const range of ['^4.0.0 || ^4.17.0', 'latest', 'github:lodash/lodash']) {
    const f = await declared(range, '4.17.15', '4.17.21');
    assert.deepEqual(on(f, 'lodash')!.fixes.filter(noIgnore), [], range);
    assert.match(on(f, 'lodash')!.message, new RegExp(`No fix offered: the range ${range.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} cannot be raised automatically\\.`), range);
    assert.match(on(f, 'b')!.message, /No fix offered: the range .* cannot be raised automatically\./, range);
    assert.doesNotMatch(on(f, 'b')!.message, /raised on its own line/, range);
  }
});

test('the merged Finding concatenates every part: titles from all Pins, the worst level, one line per package', async () => {
  const f = await npm({ a: '^1.0.0', y: '^1.0.0' }, {
    'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0', esbuild: '^0.21.0', x: '^1.0.0', qs: '^6.5.0' } },
    'node_modules/y': { version: '1.0.0', dependencies: { esbuild: '^0.25.0' } },
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/qs': { version: '6.5.2' },
    'node_modules/a/node_modules/x': { version: '1.0.0', dependencies: { lodash: '^4.17.15', qs: '^6.5.0' } },
    'node_modules/a/node_modules/x/node_modules/lodash': { version: '4.17.15' },
    'node_modules/a/node_modules/x/node_modules/qs': { version: '6.5.0' },
    'node_modules/a/node_modules/esbuild': { version: '0.21.5' },
    'node_modules/y/node_modules/esbuild': { version: '0.25.0' },
  }, [{ root: 'a', path: ['a', 'esbuild'], vuln: vuln('esbuild', '0.21.5', 'high') }]);
  const onA = on(f, 'a')!;
  assert.equal(onA.level, 'error', 'the vulnerable esbuild part is an error, the Pin parts are info');
  assert.deepEqual(onA.fixes.filter(noIgnore).map((x) => x.title).sort(), ['Pin lodash to ^4.17.21 via overrides (one version for 2 copies)', 'Pin qs to ^6.5.2 via overrides (one version for 2 copies)'].sort());
  assert.equal(onA.message.split('\n').length, 3, 'one line per package on the dependency');
  assert.match(onA.message, /^lodash is installed in 2 versions/m);
  assert.match(onA.message, /^qs is installed in 2 versions/m);
  assert.match(onA.message, /^esbuild is installed in 2 versions \(0\.21\.5, 0\.25\.0\); a pulls in 0\.21\.5\. Vulnerable: esbuild@0\.21\.5 \(1 known vulnerability\)\./m);
  assert.match(onA.inline, /^⧉ .*esbuild ×2 \(1 vulnerable\)/);
});

test('the merged Finding is info when no part is vulnerable', async () => {
  const f = await npm({ a: '^1.0.0', b: '^1.0.0' }, {
    'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
    'node_modules/lodash': { version: '4.17.21' },
    'node_modules/b/node_modules/lodash': { version: '4.17.15' },
  });
  assert.equal(on(f, 'a')!.level, 'info');
});

const twoCopies: Packages = {
  'node_modules/a': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
  'node_modules/b': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
  'node_modules/lodash': { version: '4.17.21' },
  'node_modules/b/node_modules/lodash': { version: '3.10.1' },
};

test('ignoredPackages hides the duplicate versions of that package only', async () => {
  assert.equal((await npm({ a: '^1.0.0', b: '^1.0.0' }, twoCopies)).length, 2);
  assert.deepEqual(await npm({ a: '^1.0.0', b: '^1.0.0' }, twoCopies, [], { ...offline, ignoredPackages: ['lodash'] }), []);
  // ignoring another package leaves lodash reported
  const other = await npm({ a: '^1.0.0', b: '^1.0.0' }, twoCopies, [], { ...offline, ignoredPackages: ['react'] });
  assert.equal(other.length, 2);
});

test('each Duplicate versions part offers an ignore fix, which writes the ignoredPackages setting', async () => {
  const f = await npm({ a: '^1.0.0', b: '^1.0.0' }, twoCopies);
  const ignore = on(f, 'a')!.fixes.find((x) => x.type === 'ignorePackage');
  assert.deepEqual(ignore, { type: 'ignorePackage', name: 'lodash', title: 'Ignore lodash (hides its duplicate and update findings)' });
  assert.deepEqual(fixEffect('{}', on(f, 'a')!.entry, ignore!), { type: 'setting', key: 'ignoredPackages', value: 'lodash' });
});
