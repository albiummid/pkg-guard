import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { parseNpmAudit, parseYarnAudit } from '../ecosystems/npm/sources/audit';
import { attribute } from '../core/attribute';
import { buildFindings } from '../core/findings';
import { buildBunGraph, buildNpmGraph, buildYarnGraph, lockRequests, npmLockRequests } from '../ecosystems/npm/sources/lockfile';
import { fixedFor } from '../core/osv';
import { addToSection, locateDeps } from '../ecosystems/npm/manifest/packageJson';
import { pickAtLeast, suggest } from '../ecosystems/npm/sources/registry';
import { baseVersion, compare, diffKind, prefixOf } from '../ecosystems/npm/versions/semver';
import { Vuln } from '../types/index';
import { ScanResult, Settings } from '../types';

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: true, registry: '', ignoredAdvisories: [], ignoredPackages: [],
};

test('semver compare / base / prefix / diff', () => {
  assert.ok(compare('4.18.1', '4.17.21') > 0);
  assert.ok(compare('1.0.0-beta.2', '1.0.0') < 0);
  assert.ok(compare('1.0.0-beta.10', '1.0.0-beta.2') > 0);
  assert.equal(baseVersion('^1.2.3'), '1.2.3');
  assert.equal(baseVersion('~1'), '1.0.0');
  assert.equal(baseVersion('latest'), null);
  assert.equal(baseVersion('workspace:*'), null);
  assert.equal(prefixOf('~2.0.0'), '~');
  assert.equal(prefixOf('2.0.0'), '');
  assert.equal(diffKind('1.2.3', '2.0.0'), 'major');
  assert.equal(diffKind('1.2.3', '1.3.0'), 'minor');
  assert.equal(diffKind('1.2.3', '1.2.4'), 'patch');
});

const PKG = `{
  "name": "x",
  "dependencies": {
    "lodash": "4.17.21",
    "@nestjs/core": "^11.0.0"
  },
  "scripts": { "a": "b" },
  "devDependencies": { "jest": "30.0.0" },
  "resolutions": {
    "uuid": "^11.1.1"
  }
}
`;

test('locateDeps finds entries with exact columns and ignores other sections', () => {
  const e = locateDeps(PKG);
  assert.deepEqual(e.map((x) => x.name), ['lodash', '@nestjs/core', 'jest']); // the one-line devDependencies section is located too
  assert.ok(!e.some((x) => x.name === 'uuid')); // resolutions is not a dependency section
  const lodash = e[0];
  const line = PKG.split('\n')[lodash.line];
  assert.equal(line.slice(lodash.versionStart, lodash.versionEnd), '4.17.21');
  assert.equal(line.slice(lodash.nameStart, lodash.end), '"lodash": "4.17.21"');
});

test('locateDeps handles a one-line section', () => {
  const t = '{\n  "devDependencies": { "jest": "30.0.0" }\n}\n';
  const [jest] = locateDeps(t);
  assert.equal(jest.name, 'jest');
  assert.equal(t.split('\n')[jest.line].slice(jest.versionStart, jest.versionEnd), '30.0.0');
});

test('addToSection keeps CRLF, indent and trailing newline', () => {
  const crlf = PKG.replace(/\n/g, '\r\n');
  const out = addToSection(crlf, 'resolutions', 'body-parser', '^2.4.0');
  assert.ok(out.includes('\r\n') && !/[^\r]\n/.test(out));
  assert.ok(out.endsWith('\r\n'));
  assert.ok(out.includes('    "body-parser": "^2.4.0"'));
  assert.equal(JSON.parse(out).resolutions.uuid, '^11.1.1');
  const fresh = addToSection('{\n  "name": "x"\n}', 'overrides', 'a', '^1.0.0');
  assert.deepEqual(JSON.parse(fresh).overrides, { a: '^1.0.0' });
  assert.ok(!fresh.endsWith('\n'));
});

const YARN = `# yarn lockfile v1


"@nestjs/platform-express@11.2.3":
  version "11.2.3"
  dependencies:
    express "5.1.0"
    multer "2.2.0"

express@5.1.0:
  version "5.1.0"
  dependencies:
    body-parser "^2.2.0"

body-parser@^2.2.0:
  version "2.3.0"

multer@2.2.0:
  version "2.2.0"

lodash@4.17.21:
  version "4.17.21"
`;

const V = (pkg: string, version: string, extra: Partial<Vuln> = {}): Vuln => ({
  id: `GHSA-${pkg}`, url: `https://x/${pkg}`, summary: `${pkg} bad`, severity: 'high', pkg, version, ...extra,
});

test('yarn graph + attribution of transitive vulns to the direct dependency', () => {
  const g = buildYarnGraph(YARN, { '@nestjs/platform-express': '11.2.3', lodash: '4.17.21', multer: '2.2.0' })!;
  assert.equal(g.roots.size, 3);
  const vulns = new Map<string, Vuln[]>([
    ['body-parser@2.3.0', [V('body-parser', '2.3.0', { fixedIn: '2.4.0' })]],
    ['multer@2.2.0', [V('multer', '2.2.0', { fixedIn: '2.5.0' })]],
  ]);
  const hits = attribute(g, vulns);
  const bp = hits.find((h) => h.vuln.pkg === 'body-parser')!;
  assert.equal(bp.root, '@nestjs/platform-express');
  assert.deepEqual(bp.path, ['@nestjs/platform-express', 'express', 'body-parser']);
  // multer is itself a direct dependency, so it is reported once on its own line, not again under platform-express
  assert.deepEqual(hits.filter((h) => h.vuln.pkg === 'multer').map((h) => h.root), ['multer']);
});

test('yarn classic lockfile: the ranges each package requests, and the keys of the project', () => {
  const reqs = lockRequests(YARN)!;
  const of = (name: string) => reqs.filter((q) => q.name === name).map((q) => `${q.range} by ${q.by || '(project)'}`).sort();
  assert.deepEqual(of('multer'), ['2.2.0 by @nestjs/platform-express']);
  assert.deepEqual(of('body-parser'), ['^2.2.0 by express']);
  assert.deepEqual(of('express'), ['5.1.0 by @nestjs/platform-express']);
  // keys nothing in the lockfile asks for are the project's own requests (dependencies, or a resolution's range)
  assert.deepEqual(of('lodash'), ['4.17.21 by (project)']);
  assert.deepEqual(of('@nestjs/platform-express'), ['11.2.3 by (project)']);
});

test('npm lockfile: the ranges each package and the project request', () => {
  const lock = {
    packages: {
      '': { dependencies: { a: '^1' }, devDependencies: { c: '~3.1.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { b: '^1' } },
      'node_modules/b': { version: '1.0.0' },
      'node_modules/c': { version: '3.1.2', dependencies: { b: '^2.0.0' } },
      'node_modules/c/node_modules/b': { version: '2.0.0' },
    },
  };
  const reqs = npmLockRequests(lock)!;
  assert.deepEqual(reqs.filter((q) => q.name === 'b').map((q) => `${q.range} by ${q.by}`).sort(), ['^1 by a', '^2.0.0 by c']);
  assert.deepEqual(reqs.filter((q) => q.name === 'c'), [{ name: 'c', range: '~3.1.0', by: '' }]);
});

test('npm lock v3 graph resolves nested node_modules', () => {
  const lock = {
    packages: {
      '': {},
      'node_modules/a': { version: '1.0.0', dependencies: { b: '^1' } },
      'node_modules/b': { version: '1.0.0' },
      'node_modules/a/node_modules/b': { version: '2.0.0' },
    },
  };
  const g = buildNpmGraph(lock, { a: '^1' })!;
  assert.deepEqual(g.nodes.get('node_modules/a')!.deps, ['node_modules/a/node_modules/b']);
});

test('npm lock graph skips workspace members instead of producing nameless packages', () => {
  const lock = {
    packages: {
      '': { workspaces: ['packages/*'] },
      'node_modules/@demo/api': { resolved: 'packages/api', link: true },
      'packages/api': { name: '@demo/api', version: '1.0.0', dependencies: { a: '^1' } },
      'node_modules/a': { version: '1.0.0' },
    },
  };
  const g = buildNpmGraph(lock, { a: '^1' })!;
  assert.deepEqual([...g.nodes.keys()], ['node_modules/a']);
  assert.ok([...g.nodes.values()].every((n) => n.name));
});

test('fixedFor picks the fix of the range containing the version', () => {
  const affected = [{ package: { name: 'm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.5.0' }, { introduced: '2.0.0' }, { fixed: '2.3.0' }] }] }];
  assert.equal(fixedFor(affected, 'm', '1.2.0', compare), '1.5.0');
  assert.equal(fixedFor(affected, 'm', '2.1.0', compare), '2.3.0');
  assert.equal(fixedFor(affected, 'm', '3.0.0', compare), undefined);
});

test('registry suggestions stay in major, flag next major, and pick fixes in the right major', () => {
  const info = { latest: '5.0.0', versions: ['4.17.21', '4.18.0', '4.18.1', '5.0.0', '5.1.0-beta.1'], deprecated: {}, manifests: {} };
  assert.deepEqual(suggest('4.17.21', info), { inMajor: '4.18.1', nextMajor: '5.0.0' });
  assert.equal(pickAtLeast('4.18.0', '4.17.21', info), '4.18.1');
  assert.equal(pickAtLeast('4.18.0', '4.17.21', null), '4.18.0');
});

test('yarn/npm audit output parsing', () => {
  const line = JSON.stringify({ type: 'auditAdvisory', data: { resolution: { path: '@nestjs/platform-express>express>body-parser' }, advisory: { id: 1, github_advisory_id: 'GHSA-1', url: 'u', title: 't', severity: 'high', module_name: 'body-parser', patched_versions: '>=2.4.0', findings: [{ version: '2.3.0' }] } } });
  const h = parseYarnAudit(line + '\n{"type":"auditSummary"}')[0];
  assert.equal(h.root, '@nestjs/platform-express');
  assert.equal(h.vuln.fixedIn, '2.4.0');
  const npm = parseNpmAudit(JSON.stringify({ vulnerabilities: { express: { isDirect: true, via: ['body-parser'], effects: [] }, 'body-parser': { isDirect: false, via: [{ title: 't', url: 'https://github.com/advisories/GHSA-2', severity: 'high' }], effects: ['express'] } } }));
  assert.equal(npm[0].root, 'express');
  assert.equal(npm[0].vuln.id, 'GHSA-2');
});

test('buildFindings: direct vuln gets an update fix, transitive gets an override, outdated is informational', () => {
  const entries = locateDeps(PKG);
  const result: ScanResult = {
    ecosystem: 'npm',
    entries,
    installed: new Map([['lodash', '4.17.21'], ['@nestjs/core', '11.0.0']]),
    hits: [
      { root: 'lodash', path: ['lodash'], vuln: V('lodash', '4.17.21', { fixedIn: '4.18.0' }) },
      { root: '@nestjs/core', path: ['@nestjs/core', 'path-to-regexp'], vuln: V('path-to-regexp', '8.0.0', { fixedIn: '8.2.0', severity: 'moderate' }) },
    ],
    info: new Map([['lodash', { latest: '4.18.1', versions: ['4.17.21', '4.18.0', '4.18.1'], deprecated: {}, manifests: {} }]]),
    lock: "yarn", pm: { name: "yarn", installCmd: "yarn install", overrideSection: "resolutions" },
    source: 'osv',
    notes: [],
  };
  const f = buildFindings(result, settings);
  const lodashVuln = f.find((x) => x.kind === 'vuln')!;
  assert.equal(lodashVuln.level, 'error');
  assert.deepEqual(lodashVuln.fixes[0], { type: 'setVersion', range: '4.18.1', title: 'Update lodash to 4.18.1 (fixes 1 advisory)' });
  assert.match(lodashVuln.inline, /4\.18\.1/);
  const tr = f.find((x) => x.kind === 'transitive')!;
  assert.equal(tr.fixes[0].type, 'addOverride');
  assert.equal((tr.fixes[0] as any).section, 'resolutions');
  assert.equal(f.filter((x) => x.kind === 'outdated').length, 0); // the vuln fix already covers the in-major update
  const filtered = buildFindings({ ...result, hits: result.hits }, { ...settings, minSeverity: 'high', ignoredAdvisories: [] });
  assert.equal(filtered.filter((x) => x.kind === 'transitive').length, 0);
});

test('detectPm: lockfile, packageManager field, fallback; override section per manager', () => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const { detectPm } = require('../ecosystems/npm/manifest/packageManager') as typeof import('../ecosystems/npm/manifest/packageManager');
  const mk = (file?: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-'));
    if (file) fs.writeFileSync(path.join(d, file), '');
    return d;
  };
  assert.equal(detectPm(mk('pnpm-lock.yaml')).overrideSection, 'pnpm.overrides');
  assert.equal(detectPm(mk('yarn.lock')).installCmd, 'yarn install');
  assert.equal(detectPm(mk('bun.lockb')).name, 'bun');
  assert.equal(detectPm(mk('package-lock.json')).overrideSection, 'overrides');
  assert.equal(detectPm(mk(), { packageManager: 'pnpm@9.1.0' }).name, 'pnpm');
  const nested = addToSection('{\n  "name": "x"\n}\n', 'pnpm.overrides', 'a', '^1.0.0');
  assert.deepEqual(JSON.parse(nested).pnpm, { overrides: { a: '^1.0.0' } });
});

const SYNC_PKG = `{
  "dependencies": {
    "lodash": "^4.17.15",
    "exact": "4.17.15",
    "same": "^1.0.0",
    "guessed": "^2.1.0",
    "missing": "^1.0.0",
    "old": "^4.0.0",
    "drift": "^1.0.0"
  },
  "optionalDependencies": { "fsevents": "^2.0.0" }
}`;

function syncScan(over: Partial<ScanResult> = {}): ScanResult {
  return {
    ecosystem: 'npm',
    entries: locateDeps(SYNC_PKG),
    installed: new Map([['lodash', '4.17.21'], ['exact', '4.17.15'], ['same', '1.0.0'], ['guessed', '2.1.0'], ['missing', '1.0.0'], ['old', '4.1.0'], ['drift', '1.2.0']]),
    installedFrom: new Map([['lodash', 'lock'], ['exact', 'lock'], ['same', 'installFolder'], ['guessed', 'floor'], ['missing', 'lock'], ['old', 'lock'], ['drift', 'lock']]),
    onDisk: new Map([['lodash', '4.17.21'], ['exact', '4.17.15'], ['same', '1.0.0'], ['guessed', '2.1.0'], ['old', '3.0.0'], ['drift', '1.1.0']]),
    hasInstallFolder: true,
    hits: [], info: new Map(), lock: 'yarn',
    pm: { name: 'yarn', installCmd: 'yarn install', overrideSection: 'resolutions' },
    source: 'none', notes: [],
    ...over,
  };
}

test('buildFindings: stale range offers to raise the range to the confirmed installed version', () => {
  const f = buildFindings(syncScan(), settings).filter((x) => x.kind === 'stale');
  assert.deepEqual(f.map((x) => x.entry.name), ['lodash']); // not exact, not equal to floor, not a floor guess
  assert.deepEqual(f[0].fixes[0], { type: 'setVersion', range: '^4.17.21', title: 'Set lodash range to ^4.17.21 (matches installed)' });
  assert.equal(buildFindings(syncScan(), { ...settings, checkSync: false }).filter((x) => x.kind === 'stale').length, 0);
});

test('buildFindings: out-of-sync install offers to run the package manager', () => {
  const f = buildFindings(syncScan(), settings).filter((x) => x.kind === 'unsynced');
  const by = new Map(f.map((x) => [x.entry.name, x]));
  assert.deepEqual([...by.keys()], ['missing', 'old', 'drift']); // optional fsevents is skipped
  assert.match(by.get('missing')!.message, /is not installed/);
  assert.match(by.get('old')!.message, /has 3\.0\.0 installed, which doesn't satisfy \^4\.0\.0/);
  assert.match(by.get('drift')!.message, /1\.1\.0 in node_modules but 1\.2\.0 in the lockfile/);
  assert.deepEqual(by.get('missing')!.fixes, [{ type: 'install', title: 'Run `yarn install`' }]);
  assert.equal(buildFindings(syncScan({ hasInstallFolder: false }), settings).filter((x) => x.kind === 'unsynced').length, 0);
});

test('fixEffect: install fix maps to an install effect', () => {
  const { fixEffect } = require('../ecosystems/npm/fixes') as typeof import('../ecosystems/npm/fixes');
  const e = locateDeps(SYNC_PKG)[0];
  assert.deepEqual(fixEffect(SYNC_PKG, e, { type: 'install', title: 'x' }), { type: 'install' });
});

test('scan: records node_modules versions and where each installed version came from', async () => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const { scan } = require('../core/scan') as typeof import('../core/scan');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-'));
  fs.mkdirSync(path.join(d, 'node_modules', 'a'), { recursive: true });
  fs.writeFileSync(path.join(d, 'node_modules', 'a', 'package.json'), '{"version":"1.3.0"}');
  const text = '{\n  "dependencies": {\n    "a": "^1.0.0",\n    "b": "^2.0.0"\n  }\n}';
  const r = await scan(text, path.join(d, 'package.json'), { ...settings, enableVulnerabilities: false, enableOutdated: false });
  assert.equal(r.hasInstallFolder, true);
  assert.equal(r.onDisk!.get('a'), '1.3.0');
  assert.equal(r.installedFrom!.get('a'), 'installFolder');
  assert.equal(r.installedFrom!.get('b'), 'floor');
  const kinds = buildFindings(r, settings).map((x) => `${x.entry.name}:${x.kind}`);
  assert.deepEqual(kinds, ['a:stale', 'b:unsynced']);
});

test('bun.lock graph reads nested copies and attributes a transitive vulnerability to the direct dependency', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'bun.lock'), 'utf8');
  const g = buildBunGraph(text, { express: '^4.18.0', '@scope/tool': '^1.0.0' })!;
  assert.equal(g.kind, 'bun');
  assert.equal(g.roots.get('express'), 'express');
  assert.deepEqual(g.nodes.get('@scope/tool')!.deps, ['@scope/tool/qs']);
  assert.deepEqual(g.nodes.get('body-parser')!.deps, ['body-parser/qs']);
  assert.deepEqual(g.nodes.get('express')!.deps, ['qs', 'body-parser']);
  const vulns = new Map<string, Vuln[]>([['qs@6.0.1', [V('qs', '6.0.1', { fixedIn: '6.0.4' })]]]);
  const hits = attribute(g, vulns);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].root, '@scope/tool');
  assert.deepEqual(hits[0].path, ['@scope/tool', 'qs']);
});

test('bun.lock that cannot be read gives no graph', () => {
  assert.equal(buildBunGraph('not json', {}), null);
  assert.equal(buildBunGraph('{ "lockfileVersion": 1 }', {}), null);
});
