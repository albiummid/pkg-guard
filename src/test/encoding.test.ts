// Manifests and lockfiles that start with a UTF-8 byte-order mark, and manifests with CRLF line endings. A BOM is encoding metadata:
// the file on disk has it, an editor document does not. So the tests apply edits to the editor's text (disk text without the BOM) and
// check that the result has no stray U+FEFF, and that a BOM-prefixed file still scans and positions its entries like the editor does.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fixEffect, pinsEffect } from '../analysis/fixes';
import { scan } from '../analysis/scan';
import { addSorted, removeDependency } from '../ecosystems/npm/packageJsonEdit';
import { addToSection, locateDeps, stripBom } from '../ecosystems/npm/packageJson';
import { Fix, Settings, TextEdit } from '../types';

const BOM = '\uFEFF';
const offline: Settings = {
  enableVulnerabilities: false, checkTransitive: true, enableOutdated: false, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};
const PKG = '{\n  "name": "proj",\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
const PKG_CRLF = PKG.replace(/\n/g, '\r\n');
const ONE_LINE = '{"name":"proj","dependencies":{"p":"^1.0.0"}}\n';
const PIN = { section: 'overrides', name: 'q', range: '^2.0.0' };
const PIN_FIX: Fix = { type: 'addOverride', section: 'overrides', name: 'q', range: '^2.0.0', title: 'Pin q' };

/** A temporary tree: `files` maps relative paths to contents. Returns its root. */
function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-enc-'));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  return root;
}

/** What the editor holds for a file on disk: its text without the BOM. */
const editorText = (disk: string): string => stripBom(disk);

/** Applies one edit the way an editor does: line and character offsets, lines split on \n. */
function applyEdit(text: string, e: TextEdit): string {
  const lines = text.split('\n');
  const offset = (line: number, ch: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + ch;
  return text.slice(0, offset(e.startLine, e.startChar)) + e.newText + text.slice(offset(e.endLine, e.endChar));
}

const bareLf = (text: string) => /(^|[^\r])\n/.test(text);

test('BOM: stripBom removes one leading byte-order mark and nothing else', () => {
  assert.equal(stripBom(BOM + PKG), PKG);
  assert.equal(stripBom(PKG), PKG);
  assert.equal(stripBom(BOM + BOM + 'x'), BOM + 'x');
});

test('BOM: a manifest read from disk with a BOM has the same entries and scan result as the editor text', async () => {
  const root = tree({ 'package.json': BOM + PKG });
  const file = path.join(root, 'package.json');
  assert.deepEqual(locateDeps(BOM + PKG), locateDeps(PKG));
  const plain = await scan(PKG, file, offline, { stopAt: root });
  const disk = await scan(BOM + PKG, file, offline, { stopAt: root });
  assert.deepEqual(disk.entries, plain.entries);
  assert.deepEqual([...disk.installed], [...plain.installed]);
  assert.deepEqual(disk.notes, plain.notes);
  assert.ok(!disk.notes.some((n) => n.includes('not valid JSON')), disk.notes.join(' | '));
});

test('BOM: a one-line manifest read from disk positions its version on the editor columns', () => {
  const disk = BOM + ONE_LINE;
  const [fromDisk] = locateDeps(disk);
  const [fromEditor] = locateDeps(editorText(disk));
  assert.deepEqual(fromDisk, fromEditor, 'line 0 columns must not be off by one');
  const eff = fixEffect(editorText(disk), fromDisk, { type: 'setVersion', range: '^2.0.0', title: 'Update p' });
  assert.ok(eff.type === 'edit');
  if (eff.type === 'edit') assert.equal(applyEdit(editorText(disk), eff.edits[0]), ONE_LINE.replace('^1.0.0', '^2.0.0'));
});

test('BOM: an npm lockfile with a BOM supplies the installed versions', async () => {
  const lock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/p': { version: '1.2.3' } } };
  const root = tree({ 'package.json': PKG, 'package-lock.json': BOM + JSON.stringify(lock) });
  const r = await scan(PKG, path.join(root, 'package.json'), offline, { stopAt: root });
  assert.equal(r.lock, 'npm');
  assert.equal(r.installed.get('p'), '1.2.3');
  assert.ok(!r.notes.some((n) => n.includes('could not read lockfile')), r.notes.join(' | '));
});

test('BOM: edits from BOM-prefixed text never put a BOM into newText', () => {
  const pinned = addToSection(BOM + PKG, PIN.section, PIN.name, PIN.range);
  assert.ok(!pinned.includes(BOM));
  assert.equal(JSON.parse(pinned).overrides.q, '^2.0.0');
  assert.ok(!addSorted(BOM + PKG, 'dependencies', 'a', '^1.0.0').includes(BOM));
  const removed = removeDependency(BOM + PKG, 'p');
  assert.ok(!removed.includes(BOM));
  assert.equal(JSON.parse(removed).dependencies, undefined);
});

test('BOM + CRLF: a Pin on the scanned root manifest applied to the editor text has no BOM and keeps CRLF', () => {
  const disk = BOM + PKG_CRLF;
  const root = tree({ 'package.json': disk });
  const eff = pinsEffect(disk, [PIN], path.join(root, 'package.json'));
  assert.ok(eff.type === 'edit' && eff.file === undefined);
  if (eff.type !== 'edit') return;
  const out = applyEdit(editorText(disk), eff.edits[0]);
  assert.ok(!out.includes(BOM), 'no stray BOM in the editor document');
  assert.equal(JSON.parse(out).overrides.q, '^2.0.0');
  assert.ok(!bareLf(out), 'no bare \\n in the output');
});

test('BOM + CRLF: a Pin from a workspace member edits the root file on disk; the editor text gets no BOM', () => {
  const rootDisk = BOM + '{\r\n  "name": "root"\r\n}\r\n';
  const root = tree({
    'package.json': rootDisk,
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'packages/api': { name: 'api' } } }),
    'packages/api/.keep': '',
  });
  const member = path.join(root, 'packages', 'api', 'package.json');
  const eff = pinsEffect(PKG, [PIN], member);
  assert.ok(eff.type === 'edit' && eff.file === path.join(root, 'package.json'), JSON.stringify(eff));
  if (eff.type !== 'edit') return;
  const out = applyEdit(editorText(rootDisk), eff.edits[0]);
  assert.ok(!out.includes(BOM));
  assert.equal(JSON.parse(out).overrides.q, '^2.0.0');
  assert.ok(!bareLf(out));
  // the single-Pin path shares the same writer
  const one = fixEffect(PKG, locateDeps(PKG)[0], PIN_FIX, member);
  assert.ok(one.type === 'edit' && one.file === path.join(root, 'package.json'));
  if (one.type === 'edit') assert.ok(!applyEdit(editorText(rootDisk), one.edits[0]).includes(BOM));
});

test('BOM: a one-line root read from disk gets its Pin on the editor columns', () => {
  const rootDisk = BOM + ONE_LINE;
  const root = tree({
    'package.json': rootDisk,
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'packages/api': { name: 'api' } } }),
    'packages/api/.keep': '',
  });
  const eff = pinsEffect(PKG, [PIN], path.join(root, 'packages', 'api', 'package.json'));
  assert.ok(eff.type === 'edit');
  if (eff.type !== 'edit') return;
  const out = applyEdit(editorText(rootDisk), eff.edits[0]);
  assert.ok(!out.includes(BOM));
  assert.equal(JSON.parse(out).overrides.q, '^2.0.0');
  assert.equal(JSON.parse(out).name, 'proj'); // the root's own fields survive the whole-document rewrite
});

test('CRLF: edits to a CRLF manifest use CRLF throughout', () => {
  for (const out of [
    addToSection(PKG_CRLF, PIN.section, PIN.name, PIN.range),
    addSorted(PKG_CRLF, 'dependencies', 'a', '^1.0.0'),
    removeDependency(PKG_CRLF, 'p'),
  ]) {
    assert.ok(!bareLf(out), JSON.stringify(out));
    assert.ok(out.endsWith('\r\n'));
    JSON.parse(out);
  }
  assert.equal(JSON.parse(addToSection(PKG_CRLF, PIN.section, PIN.name, PIN.range)).overrides.q, '^2.0.0');
});
