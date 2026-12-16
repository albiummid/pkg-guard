// A lockfile or package.json in a folder above the project only counts when that folder is the project's workspace root:
// a stray ~/package-lock.json must not supply Installed versions, and a Pin must never be written to an unrelated manifest.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fixEffect, pinsEffect } from '../analysis/fixes';
import { pinTarget } from '../ecosystems/npm/pin';
import { scan } from '../analysis/scan';
import { findLock } from '../ecosystems/npm/resolve';
import { locateDeps } from '../ecosystems/npm/packageJson';
import { detectPm } from '../ecosystems/npm/packageManager';
import { coversFolder, matchesWorkspaces } from '../ecosystems/npm/workspace';
import { Fix, Settings } from '../types';

const offline: Settings = {
  enableVulnerabilities: false, checkTransitive: true, enableOutdated: false, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};
const PKG = '{\n  "name": "proj",\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
const PIN: Fix = { type: 'addOverride', section: 'overrides', name: 'q', range: '^2.0.0', title: 'Pin q' };

/** A temporary tree: `files` maps relative paths to contents. Returns its root. */
function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-b-'));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  return root;
}

const NPM_STRAY = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'home' }, 'node_modules/p': { version: '9.9.9' } } });

test('workspace globs: *, **, ./ prefix, trailing slash and ! exclusions', () => {
  assert.ok(matchesWorkspaces(['packages/*'], 'packages/api'));
  assert.ok(!matchesWorkspaces(['packages/*'], 'packages/api/nested'));
  assert.ok(matchesWorkspaces(['apps/**'], 'apps/web/site'));
  assert.ok(matchesWorkspaces(['./tools/cli/'], 'tools/cli'));
  assert.ok(!matchesWorkspaces(['packages/*', '!packages/legacy'], 'packages/legacy'));
  assert.ok(!matchesWorkspaces(['proj*'], 'other'));
});

test('scan: a stray lockfile in a parent folder is not the project lockfile', async () => {
  const home = tree({ 'package-lock.json': NPM_STRAY, 'package.json': '{ "name": "home" }', 'proj/.keep': '' });
  const proj = path.join(home, 'proj');
  const r = await scan(PKG, path.join(proj, 'package.json'), offline, { stopAt: home });
  assert.notEqual(r.installed.get('p'), '9.9.9');
  assert.equal(r.lock, 'none');
  assert.equal(r.pm.root, undefined);
  assert.ok(r.notes.some((n) => n.includes('package-lock.json') && /ignored/.test(n)), r.notes.join(' | '));
});

test('findLock: keeps walking past a stray lockfile to the real workspace root above it', async () => {
  const root = tree({
    'package.json': JSON.stringify({ workspaces: ['group/*'] }),
    'yarn.lock': '# yarn lockfile v1\n',
    'group/package-lock.json': NPM_STRAY, // not a root of group/proj: no entry, no workspaces
    'group/proj/.keep': '',
  });
  const skipped: string[] = [];
  const lock = await findLock(path.join(root, 'group', 'proj'), root, skipped);
  assert.equal(lock?.file, path.join(root, 'yarn.lock'));
  assert.deepEqual(skipped, [path.join(root, 'group', 'package-lock.json')]);
});

test('Pin: a stray parent lockfile and package.json never become the Pin target', () => {
  const home = tree({ 'package-lock.json': NPM_STRAY, 'package.json': '{\n  "name": "home"\n}\n', 'proj/.keep': '' });
  const pkgFile = path.join(home, 'proj', 'package.json');
  assert.equal(detectPm(path.join(home, 'proj')).root, undefined);
  assert.equal(pinTarget(pkgFile, PKG), undefined);
  const one = fixEffect(PKG, locateDeps(PKG)[0], PIN, pkgFile);
  assert.ok(one.type === 'edit' && one.file === undefined && one.edits[0].newText.includes('"proj"'));
  const many = pinsEffect(PKG, [{ section: 'overrides', name: 'q', range: '^2.0.0' }], pkgFile);
  assert.ok(many.type === 'edit' && many.file === undefined);
  assert.equal(fs.readFileSync(path.join(home, 'package.json'), 'utf8'), '{\n  "name": "home"\n}\n');
});

test('workspace root: npm lockfile entry for the member', () => {
  const root = tree({
    'package.json': '{ "name": "root" }',
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'packages/api': { name: 'api' } } }),
    'packages/api/.keep': '',
  });
  const member = path.join(root, 'packages', 'api');
  assert.equal(detectPm(member).root, root);
  assert.equal(pinTarget(path.join(member, 'package.json'), PKG), path.join(root, 'package.json'));
});

test('workspace root: declared package.json workspaces cover a yarn classic member', async () => {
  const root = tree({
    'package.json': JSON.stringify({ name: 'root', workspaces: { packages: ['packages/*'] } }),
    'yarn.lock': '# yarn lockfile v1\n\np@^1.0.0:\n  version "1.2.3"\n',
    'packages/api/.keep': '',
  });
  const member = path.join(root, 'packages', 'api');
  const r = await scan(PKG, path.join(member, 'package.json'), offline, { stopAt: root });
  assert.equal(r.lock, 'yarn');
  assert.equal(r.installed.get('p'), '1.2.3');
  assert.equal(r.pm.root, root);
});

test('workspace root: pnpm-workspace.yaml, pnpm importers, yarn berry and bun.lock entries each cover a member', () => {
  const cases: Record<string, string>[] = [
    { 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n", 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" },
    { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  packages/api:\n    dependencies: {}\n" },
    { 'yarn.lock': '__metadata:\n  version: 8\n\n"api@workspace:packages/api":\n  resolution: "api@workspace:packages/api"\n' },
    { 'bun.lock': '{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": {},\n    "packages/api": { "name": "api" },\n  },\n}\n' },
  ];
  for (const files of cases) {
    const root = tree({ ...files, 'package.json': '{ "name": "root" }', 'packages/api/.keep': '' });
    const lockFile = path.join(root, Object.keys(files).find((f) => f !== 'pnpm-workspace.yaml')!);
    assert.ok(coversFolder(root, lockFile, path.join(root, 'packages', 'api')), Object.keys(files).join(','));
    assert.ok(!coversFolder(root, lockFile, path.join(root, 'elsewhere')), Object.keys(files).join(','));
  }
});

test('workspace root: an excluded workspace pattern does not cover the folder', () => {
  const root = tree({ 'package.json': JSON.stringify({ workspaces: ['packages/*', '!packages/legacy'] }), 'yarn.lock': '' });
  assert.ok(!coversFolder(root, path.join(root, 'yarn.lock'), path.join(root, 'packages', 'legacy')));
  assert.ok(coversFolder(root, path.join(root, 'yarn.lock'), path.join(root, 'packages', 'api')));
});

test('Pin: a member that declares packageManager keeps its Pins, like the scan decides', async () => {
  const root = tree({
    'package.json': '{ "name": "root" }',
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'packages/api': { name: 'api' } } }),
    'packages/api/.keep': '',
  });
  const member = path.join(root, 'packages', 'api');
  const text = '{\n  "name": "api",\n  "packageManager": "pnpm@9.0.0"\n}\n';
  const r = await scan(text, path.join(member, 'package.json'), offline, { stopAt: root });
  assert.equal(r.pm.root, undefined);
  assert.equal(pinTarget(path.join(member, 'package.json'), text), undefined);
});
