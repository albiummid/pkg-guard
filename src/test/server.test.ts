import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixEffect, rangeEdits, replaceAll } from '../analysis/fixes';
import { locateDeps } from '../ecosystems/npm/packageJson';
import { PassThrough, Writable } from 'node:stream';
import { removeDependency } from '../ecosystems/npm/packageJsonEdit';
import { handle, serveStdio } from '../server';

const PKG = '{\n  "dependencies": {\n    "left-pad": "^1.0.0",\n    "zod": "3.1.0"\n  }\n}\n';

test('rangeEdits keeps the range prefix and skips unknown packages', () => {
  const edits = rangeEdits(PKG, [
    { name: 'left-pad', version: '1.3.0' },
    { name: 'zod', version: '3.2.0' },
    { name: 'missing', version: '1.0.0' },
  ]);
  assert.equal(edits.length, 2);
  assert.deepEqual(edits[0], { startLine: 2, startChar: 17, endLine: 2, endChar: 23, newText: '^1.3.0' });
  assert.equal(edits[1].newText, '3.2.0'); // exact pins stay exact
});

test('fixEffect: setVersion edits the version string, ignore fixes become settings', () => {
  const entry = locateDeps(PKG)[0];
  const set = fixEffect(PKG, entry, { type: 'setVersion', title: 't', range: '^1.3.0' });
  assert.equal(set.type, 'edit');
  assert.deepEqual(fixEffect(PKG, entry, { type: 'ignoreAdvisory', title: 't', id: 'GHSA-1' }), { type: 'setting', key: 'ignoredAdvisories', value: 'GHSA-1' });
  assert.deepEqual(fixEffect(PKG, entry, { type: 'ignorePackage', title: 't', name: 'x' }), { type: 'setting', key: 'ignoredPackages', value: 'x' });
});

test('fixEffect: addOverride rewrites the whole document', () => {
  const entry = locateDeps(PKG)[0];
  const r = fixEffect(PKG, entry, { type: 'addOverride', title: 't', section: 'overrides', name: 'qs', range: '^6.0.0' });
  assert.equal(r.type, 'edit');
  if (r.type !== 'edit') return;
  const [e] = r.edits;
  assert.deepEqual(e, { ...replaceAll(PKG, e.newText) });
  assert.equal(e.startLine, 0);
  assert.equal(e.endLine, 6);
  assert.deepEqual(JSON.parse(e.newText).overrides, { qs: '^6.0.0' });
});

test('server: ping, rangeEdits, errors keep the request id', async () => {
  assert.deepEqual(JSON.parse(await handle('{"id":1,"method":"ping"}')), { id: 1, result: 'pong' });
  const r = JSON.parse(await handle(JSON.stringify({ id: 2, method: 'rangeEdits', params: { text: PKG, updates: [{ name: 'zod', version: '3.2.0' }] } })));
  assert.equal(r.id, 2);
  assert.equal(r.result[0].newText, '3.2.0');
  assert.deepEqual(JSON.parse(await handle('{"id":3,"method":"nope"}')), { id: 3, error: 'unknown method: nope' });
  assert.equal(JSON.parse(await handle('not json')).id, null);
});

test('server: upgradeReport offline returns a report and markdown', async () => {
  const settings = { enableVulnerabilities: false, checkTransitive: false, enableOutdated: false, showMajorUpdates: false, minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [] };
  const r = JSON.parse(await handle(JSON.stringify({ id: 5, method: 'upgradeReport', params: { text: PKG, pkgFile: 'D:/nowhere/package.json', settings } })));
  assert.equal(r.id, 5);
  assert.deepEqual(r.result.report.rows, []);
  assert.match(r.result.markdown, /^# Upgrade report/);
});

test('server: scan offline returns findings, installed versions and pm', async () => {
  const settings = { enableVulnerabilities: false, checkTransitive: false, enableOutdated: false, showMajorUpdates: false, minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [] };
  // a declared packageManager decides before any lockfile in a parent folder (the repo, and some home folders, have a yarn.lock)
  const text = PKG.replace('{\n', '{\n  "packageManager": "npm@10.0.0",\n');
  const r = JSON.parse(await handle(JSON.stringify({ id: 4, method: 'scan', params: { text, pkgFile: 'D:/nowhere/package.json', settings } })));
  assert.equal(r.result.entries.length, 2);
  assert.equal(r.result.installed['left-pad'], '1.0.0');
  assert.deepEqual(r.result.findings, []);
  assert.equal(r.result.pm.name, 'npm');
});

const call = async (method: string, params: unknown) => JSON.parse(await handle(JSON.stringify({ id: 9, method, params })));
const apply = (text: string, e: { startLine: number; startChar: number; endLine: number; endChar: number; newText: string }) => {
  const lines = text.split('\n');
  const off = (l: number, c: number) => lines.slice(0, l).reduce((n, s) => n + s.length + 1, 0) + c;
  return text.slice(0, off(e.startLine, e.startChar)) + e.newText + text.slice(off(e.endLine, e.endChar));
};
const CRLF = '{\r\n  "dependencies": {\r\n    "b": "1.0.0"\r\n  },\r\n  "scripts": {\r\n    "build": "tsc",\r\n    "dev": "x"\r\n  }\r\n}\r\n';
const TAB = '{\n\t"devDependencies": {\n\t\t"b": "1.0.0"\n\t}\n}\n';

test('server: addDependencyEdits inserts sorted into the chosen section (CRLF, tab indent)', async () => {
  const r = await call('addDependencyEdits', { text: CRLF, section: 'dependencies', name: 'a', range: '^2.0.0' });
  assert.equal(r.id, 9);
  assert.equal(r.result.length, 1);
  const out = apply(CRLF, r.result[0]);
  assert.deepEqual(Object.keys(JSON.parse(out).dependencies), ['a', 'b']);
  assert.ok(out.includes('\r\n  "dependencies": {\r\n    "a": "^2.0.0",\r\n'));
  assert.ok(!/[^\r]\n/.test(out));
  const t = await call('addDependencyEdits', { text: TAB, section: 'devDependencies', name: 'a', range: '^1.0.0' });
  assert.equal(apply(TAB, t.result[0]), '{\n\t"devDependencies": {\n\t\t"a": "^1.0.0",\n\t\t"b": "1.0.0"\n\t}\n}\n');
});

test('server: removeDependencyEdits removes from every section and drops an emptied one', async () => {
  const r = await call('removeDependencyEdits', { text: CRLF, name: 'b' });
  const out = apply(CRLF, r.result[0]);
  assert.equal(JSON.parse(out).dependencies, undefined);
  assert.ok(out.startsWith('{\r\n  "scripts"'));
  const t = await call('removeDependencyEdits', { text: TAB, name: 'b' });
  assert.equal(apply(TAB, t.result[0]), '{}\n');
});

test('removeDependency with a section removes only from that section (the package stays in the other one)', async () => {
  const BOTH = '{\n  "dependencies": {\n    "x": "1.0.0"\n  },\n  "devDependencies": {\n    "x": "1.0.0"\n  }\n}\n';
  const out = JSON.parse(removeDependency(BOTH, 'x', 'devDependencies'));
  assert.deepEqual(out.dependencies, { x: '1.0.0' });
  assert.equal(out.devDependencies, undefined);
  const r = await call('removeDependencyEdits', { text: BOTH, name: 'x', section: 'devDependencies' });
  assert.deepEqual(JSON.parse(apply(BOTH, r.result[0])).dependencies, { x: '1.0.0' });
  // without a section the old behaviour holds: every dependency section
  assert.deepEqual(JSON.parse(removeDependency(BOTH, 'x')), {});
});

test('serveStdio: a request still running when stdin closes gets its reply before serving ends', async () => {
  const settings = { enableVulnerabilities: false, checkTransitive: false, enableOutdated: false, showMajorUpdates: false, minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [] };
  const input = new PassThrough();
  const written: string[] = [];
  const output = new Writable({ write(chunk, _enc, cb) { written.push(chunk.toString()); cb(); } });
  const done = serveStdio(input, output, 5_000);
  input.write(JSON.stringify({ id: 7, method: 'scan', params: { text: PKG, pkgFile: 'D:/nowhere/package.json', settings } }) + '\n');
  input.end(); // stdin closes straight after the request
  await done;
  const replies = written.join('').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 7);
  assert.equal(replies[0].result.entries.length, 2);
});

test('serveStdio: a request that never finishes does not keep the sidecar alive past the shutdown timeout', async () => {
  const input = new PassThrough();
  const written: string[] = [];
  const output = new Writable({ write(chunk, _enc, cb) { written.push(chunk.toString()); cb(); } });
  const hung = () => new Promise<string>(() => {}); // never settles
  const started = Date.now();
  const done = serveStdio(input, output, 100, hung);
  input.write('{"id":1,"method":"ping"}\n');
  input.end(); // stdin closes while the request is still running
  await done;
  assert.ok(Date.now() - started < 2_000, 'gave up after the timeout instead of waiting forever');
  assert.equal(written.join(''), ''); // nothing was written: the hung request never replied
});

test('server: version reports the sidecar version ("dev" outside a build)', async () => {
  assert.deepEqual(JSON.parse(await handle('{"id":11,"method":"version"}')), { id: 11, result: 'dev' });
});

test('server: scriptLocations returns the line of each script', async () => {
  assert.deepEqual((await call('scriptLocations', { text: CRLF })).result, [{ key: 'build', line: 5 }, { key: 'dev', line: 6 }]);
  assert.deepEqual((await call('scriptLocations', { text: TAB })).result, []);
});

test('server: scriptLocations handles 4-space and odd indentation', async () => {
  const four = '{\n    "scripts": {\n        "build": "tsc",\n        "dev": "x"\n    }\n}\n';
  assert.deepEqual((await call('scriptLocations', { text: four })).result, [{ key: 'build', line: 2 }, { key: 'dev', line: 3 }]);
  const odd = '{\n   "scripts": {\n     "build": "tsc",\n      "dev": "x"\n   }\n}\n';
  assert.deepEqual((await call('scriptLocations', { text: odd })).result, [{ key: 'build', line: 2 }, { key: 'dev', line: 3 }]);
});

test('server: pinsEffect writes every pin into the manifest in one whole-document edit', async () => {
  const text = '{\n  "name": "app"\n}\n';
  const pins = [{ section: 'overrides', name: 'qs', range: '^6.0.4' }, { section: 'overrides', name: 'ms', range: '^2.1.3' }];
  const r = await call('pinsEffect', { text, pins });
  assert.equal(r.result.type, 'edit');
  assert.equal(r.result.file, undefined); // no pkgFile: the scanned manifest itself
  assert.equal(r.result.edits.length, 1);
  assert.deepEqual(JSON.parse(apply(text, r.result.edits[0])).overrides, { ms: '^2.1.3', qs: '^6.0.4' });
});
