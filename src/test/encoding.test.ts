// Manifests and lockfiles that start with a UTF-8 byte-order mark, and manifests with CRLF line endings: a BOM must not break
// parsing, and edits must keep the file's BOM and line endings.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fixEffect, pinsEffect } from '../analysis/fixes';
import { scan } from '../analysis/scan';
import { addSorted, removeDependency } from '../manifest/edit';
import { addToSection, locateDeps, stripBom } from '../manifest/packageJson';
import { Fix, Settings, TextEdit } from '../types';

const BOM = '\uFEFF';
const offline: Settings = {
  enableVulnerabilities: false, checkTransitive: true, enableOutdated: false, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.example', ignoredAdvisories: [], ignoredPackages: [],
};
const PKG = '{\n  "name": "proj",\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';
const PKG_CRLF = PKG.replace(/\n/g, '\r\n');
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

test('BOM: a manifest with a BOM has the same entries and scan result as one without', async () => {
  const root = tree({ 'package.json': PKG });
  const file = path.join(root, 'package.json');
  assert.deepEqual(locateDeps(BOM + PKG), locateDeps(PKG));
  const plain = await scan(PKG, file, offline, { stopAt: root });
  const bom = await scan(BOM + PKG, file, offline, { stopAt: root });
  assert.deepEqual(bom.entries, plain.entries);
  assert.deepEqual([...bom.installed], [...plain.installed]);
  assert.deepEqual(bom.notes, plain.notes);
  assert.ok(!bom.notes.some((n) => n.includes('not valid JSON')), bom.notes.join(' | '));
});

test('BOM: an npm lockfile with a BOM supplies the installed versions', async () => {
  const lock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/p': { version: '1.2.3' } } };
  const root = tree({ 'package.json': PKG, 'package-lock.json': BOM + JSON.stringify(lock) });
  const r = await scan(PKG, path.join(root, 'package.json'), offline, { stopAt: root });
  assert.equal(r.lock, 'npm');
  assert.equal(r.installed.get('p'), '1.2.3');
  assert.ok(!r.notes.some((n) => n.includes('could not read lockfile')), r.notes.join(' | '));
});

test('BOM: addToSection and the sorted and removal edits keep the BOM and parse', () => {
  const pinned = addToSection(BOM + PKG, PIN.section, PIN.name, PIN.range);
  assert.ok(pinned.startsWith(BOM));
  assert.equal(JSON.parse(pinned.slice(1)).overrides.q, '^2.0.0');
  assert.ok(addSorted(BOM + PKG, 'dependencies', 'a', '^1.0.0').startsWith(BOM));
  const removed = removeDependency(BOM + PKG, 'p');
  assert.ok(removed.startsWith(BOM));
  assert.equal(JSON.parse(removed.slice(1)).dependencies, undefined);
});

test('BOM + CRLF: a Pin on the scanned root manifest keeps the BOM and CRLF, and the edit hits the whole document', () => {
  const text = BOM + PKG_CRLF;
  const root = tree({ 'package.json': text });
  const eff = pinsEffect(text, [PIN], path.join(root, 'package.json'));
  assert.ok(eff.type === 'edit' && eff.file === undefined);
  const out = applyEdit(text, eff.edits[0]);
  assert.ok(out.startsWith(BOM));
  assert.equal(JSON.parse(out.slice(1)).overrides.q, '^2.0.0');
  assert.ok(!bareLf(out), 'no bare \\n in the output');
});

test('BOM + CRLF: a Pin from a workspace member is written to the root manifest on disk, keeping BOM and CRLF', () => {
  const rootText = BOM + '{\r\n  "name": "root"\r\n}\r\n';
  const root = tree({
    'package.json': rootText,
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'packages/api': { name: 'api' } } }),
    'packages/api/.keep': '',
  });
  const member = path.join(root, 'packages', 'api', 'package.json');
  const eff = pinsEffect(PKG, [PIN], member);
  assert.ok(eff.type === 'edit' && eff.file === path.join(root, 'package.json'), JSON.stringify(eff));
  const out = applyEdit(rootText, eff.edits[0]);
  assert.ok(out.startsWith(BOM));
  assert.equal(JSON.parse(out.slice(1)).overrides.q, '^2.0.0');
  assert.ok(!bareLf(out));
  // the single-Pin path shares the same writer
  const one = fixEffect(PKG, locateDeps(PKG)[0], PIN_FIX, member);
  assert.ok(one.type === 'edit' && one.file === path.join(root, 'package.json'));
  if (one.type === 'edit') assert.ok(applyEdit(rootText, one.edits[0]).startsWith(BOM));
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
