// The Pub adapter and the Flutter framework pack, through the sidecar handler: a Dart project and a Flutter project scanned against
// the mock server's recordings of OSV.dev and pub.dev (src/test/fixtures/mock/pub).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { MockServer, startMockServer } from '../../scripts/mock-server';
import { handle } from '../server';
import { ChangelogResponse, CompatResponse, Finding, FixEffect, ImportFinding, ScanResponse, Settings, TextEdit, UpgradeReportResponse } from '../types';

const fixture = path.resolve(__dirname, '../../src/test/fixtures/mock/pub');
const project = path.join(fixture, 'project');

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [],
};

let mock: MockServer;
let saved: NodeJS.ProcessEnv;
const realFetch = globalThis.fetch;
/** requests that were not for the mock server */
const offMock: string[] = [];
const temps: string[] = [];

const temp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-pub-'));
  temps.push(dir);
  return dir;
};

before(async () => {
  mock = await startMockServer({ fixtureDir: fixture });
  saved = { ...process.env };
  Object.assign(process.env, mock.env);
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
    offMock.push(url);
    throw new Error(`request to a non-mock host: ${url}`);
  };
  await handle('{"id":0,"method":"clearCache"}');
});

after(async () => {
  globalThis.fetch = realFetch;
  process.env = saved;
  await handle('{"id":0,"method":"clearCache"}');
  await mock.close();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

async function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
  const reply = JSON.parse(await handle(JSON.stringify({ id: 1, method, params })));
  assert.equal(reply.error, undefined);
  return reply.result as T;
}

/** A throwaway copy of the fixture project that a test may change. */
function copy(change: (dir: string) => void = () => {}): string {
  const dir = temp();
  fs.cpSync(project, dir, { recursive: true });
  change(dir);
  return path.join(dir, 'pubspec.yaml');
}

const textOf = (pkgFile: string) => fs.readFileSync(pkgFile, 'utf8');
const scan = (pkgFile: string, s: Partial<Settings> = {}) => call<ScanResponse>('scan', { text: textOf(pkgFile), pkgFile, settings: { ...settings, ...s } });
const main = () => path.join(project, 'pubspec.yaml');
const flutter = () => path.join(project, 'flutter', 'pubspec.yaml');
const of = (r: ScanResponse, name: string, kind: Finding['kind']) => r.findings.filter((f) => f.entry.name === name && f.kind === kind);

function applied(text: string, edits: TextEdit[]): string {
  const lines = text.split('\n');
  const offset = (line: number, ch: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + ch;
  return [...edits].sort((a, b) => b.startLine - a.startLine || b.startChar - a.startChar).reduce((t, e) => t.slice(0, offset(e.startLine, e.startChar)) + e.newText + t.slice(offset(e.endLine, e.endChar)), text);
}

async function fixed(pkgFile: string, finding: Finding, fix = finding.fixes[0]): Promise<string> {
  const effect = await call<FixEffect>('fixEffect', { text: textOf(pkgFile), pkgFile, entry: finding.entry, fix });
  assert.equal(effect.type, 'edit');
  return effect.type === 'edit' ? applied(textOf(pkgFile), effect.edits) : '';
}

test('pub: dependencies and dev_dependencies are scanned from the recordings', async () => {
  const r = await scan(main());
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(offMock, []);
  assert.equal(r.ecosystem, 'Pub');
  assert.equal(r.pm.installCmd, 'dart pub get');
  assert.equal(r.lock, 'pub');
  assert.deepEqual(r.entries.map((e) => [e.name, e.section]), [['archive', 'dependencies'], ['oauth2', 'dependencies'], ['pedantic', 'devDependencies']]);
  assert.equal(r.installed.archive, '3.3.0');
  assert.ok(r.notes.some((n) => /in preview/.test(n)));
});

test('pub: a direct Vulnerability, and an Update that keeps the caret and the comment', async () => {
  const [vuln] = of(await scan(main()), 'archive', 'vuln');
  assert.equal(vuln.level, 'error');
  assert.match(vuln.fixes[0].title, /^Update archive to \^3\.\d+\.\d+ /);
  assert.match(await fixed(main(), vuln), /archive: \^3\.6\.\d+ {3}# reads the exported statements/);
});

test('pub: a Transitive vulnerability through the package graph is pinned in dependency_overrides', async () => {
  const [t] = of(await scan(main()), 'oauth2', 'transitive');
  assert.match(t.message, /http@0\.13\.1 \(via oauth2 › http\)/);
  const pin = t.fixes.find((f) => f.type === 'addOverride')!;
  const text = await fixed(main(), t, pin);
  assert.match(text, /\ndependency_overrides:\r?\n {2}http: \^0\.13\.3\r?\n$/);
  // a Pin replaces an override that is already there
  const again = copy((dir) => fs.writeFileSync(path.join(dir, 'pubspec.yaml'), text.replace('http: ^0.13.3', 'http: 0.13.1')));
  assert.equal((await fixed(again, t, pin)).match(/http:/g)?.length, 1);
});

test('pub: package_config.json and cached pubspecs give the edges when there is no package graph', async () => {
  const pkgFile = copy((dir) => {
    const cached = path.join(dir, 'cache', 'oauth2');
    fs.mkdirSync(cached, { recursive: true });
    fs.writeFileSync(path.join(cached, 'pubspec.yaml'), 'name: oauth2\ndependencies:\n  http: ">=0.13.0 <2.0.0"\n');
    fs.rmSync(path.join(dir, '.dart_tool', 'package_graph.json'));
    fs.writeFileSync(path.join(dir, '.dart_tool', 'package_config.json'), JSON.stringify({ packages: [{ name: 'oauth2', rootUri: '../cache/oauth2' }, { name: 'far', rootUri: '//server/share' }] }));
  });
  assert.equal(of(await scan(pkgFile), 'oauth2', 'transitive').length, 1);
});

test('pub: without edges or with an unreadable lockfile the gap is said, and no parent is guessed', async () => {
  const bare = await scan(copy((dir) => fs.rmSync(path.join(dir, '.dart_tool'), { recursive: true })));
  assert.equal(of(bare, 'oauth2', 'transitive').length, 0);
  assert.ok(bare.notes.some((n) => /does not say which package needs which/.test(n)));
  const broken = await scan(copy((dir) => fs.writeFileSync(path.join(dir, 'pubspec.lock'), 'nothing here\n')));
  assert.ok(broken.notes.some((n) => /pubspec\.lock could not be read/.test(n)));
  // these copies ask OSV.dev for what the recording does not hold
  mock.misses.length = 0;
});

test('pub: a Floor version reads "may be vulnerable", SDK packages are skipped and the coverage note is there', async () => {
  const r = await scan(flutter());
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(r.entries.map((e) => e.name), ['http', 'shared_models']);
  assert.equal(r.framework?.id, 'flutter');
  assert.equal(r.pm.installCmd, 'flutter pub get');
  assert.match(of(r, 'http', 'vuln')[0].message, /may be vulnerable/);
  assert.ok(!r.findings.some((f) => ['flutter', 'flutter_test', 'shared_models'].includes(f.entry.name)));
  assert.ok(r.notes.some((n) => /advisory coverage is limited/.test(n)));
  assert.ok(r.notes.some((n) => /not checked: shared_models/.test(n)));
});

test('pub: a discontinued package is deprecated with its replacement, and a retracted version is reported', async () => {
  const [gone] = of(await scan(main()), 'pedantic', 'deprecated');
  assert.match(gone.message, /is discontinued; use lints instead/);
  const other = temp();
  fs.cpSync(path.join(fixture, 'recorded'), other, { recursive: true });
  const file = path.join(other, 'registry', 'pub', 'archive.json');
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  body.versions.find((v: any) => v.version === '3.3.0').retracted = true;
  fs.writeFileSync(file, JSON.stringify(body));
  const retracted = await startMockServer({ fixtureDir: other });
  try {
    process.env.PKG_GUARD_REGISTRY_PUB = retracted.env.PKG_GUARD_REGISTRY_PUB;
    await handle('{"id":0,"method":"clearCache"}');
    assert.match(of(await scan(main()), 'archive', 'deprecated')[0].message, /retracted/);
  } finally {
    process.env.PKG_GUARD_REGISTRY_PUB = mock.env.PKG_GUARD_REGISTRY_PUB;
    await handle('{"id":0,"method":"clearCache"}');
    await retracted.close();
  }
});

test('pub: a lock that no longer fits pubspec.yaml is out of sync', async () => {
  const pkgFile = copy((dir) => {
    const file = path.join(dir, 'pubspec.yaml');
    fs.writeFileSync(file, textOf(file).replace('oauth2: ^2.0.0', 'oauth2: ^2.0.4'));
  });
  const problem = (await scan(pkgFile)).findings.find((f) => f.entry.name === 'oauth2' && f.fixes.some((x) => x.type === 'install'));
  assert.match(problem!.message, /locked at 2\.0\.2.*Run dart pub get/);
});

test('pub: rangeEdits keeps the way each constraint is written, with CRLF and half-typed text', async () => {
  const cases: [written: string, version: string, expected: string][] = [
    ['a: ^1.2.0', '1.4.0', 'a: ^1.4.0'],
    ['a: 1.2.0', '1.4.0', 'a: 1.4.0'],
    ["a: '>=1.2.0 <2.0.0'", '1.4.0', "a: '>=1.4.0 <2.0.0'"],
    ["a: '>=1.2.0 <2.0.0'", '2.1.0', "a: '>=2.1.0 <3.0.0'"],
    ['a: ">=0.3.0"', '0.4.1', 'a: ">=0.4.1"'],
    ['a: any', '1.4.0', 'a: ^1.4.0'],
    ['a: "^1.2.0" # why', '1.4.0', 'a: "^1.4.0" # why'],
    ['a:\r\n    hosted: https://pub.dev\r\n    version: ^1.2.0', '1.4.0', 'a:\r\n    hosted: https://pub.dev\r\n    version: ^1.4.0'],
    ['a:\n    git: https://example.com/a.git', '1.4.0', 'a:\n    git: https://example.com/a.git'],
    ['a:\n    hosted: https://packages.example.com\n    version: ^1.0.0', '1.4.0', 'a:\n    hosted: https://packages.example.com\n    version: ^1.0.0'],
  ];
  for (const [written, version, expected] of cases) {
    const text = `name: x\ndependencies:\n  ${written}\n`;
    const edits = await call<TextEdit[]>('rangeEdits', { text, pkgFile: main(), updates: [{ name: 'a', version }] });
    assert.equal(applied(text, edits), `name: x\ndependencies:\n  ${expected}\n`, written);
  }
  for (const text of ['dependencies:\n  a', 'dependencies:\n  a: "^1', 'dependencies: [', ':', '']) {
    await call('rangeEdits', { text, pkgFile: main(), updates: [{ name: 'a', version: '1.0.0' }] });
  }
});

test('pub: add and remove a dependency', async () => {
  const text = 'name: x\r\ndependencies:\r\n  a: ^1.0.0\r\n';
  const add = async (section: string) => applied(text, await call<TextEdit[]>('addDependencyEdits', { text, pkgFile: main(), section, name: 'b', range: '^2.0.0' }));
  assert.equal(await add('dependencies'), 'name: x\r\ndependencies:\r\n  a: ^1.0.0\r\n  b: ^2.0.0\r\n');
  assert.equal(await add('devDependencies'), `${text}dev_dependencies:\r\n  b: ^2.0.0\r\n`);
  assert.equal(applied(text, await call<TextEdit[]>('removeDependencyEdits', { text, pkgFile: main(), name: 'a' })), 'name: x\r\n');
});

test('pub: a CRLF manifest is read like any other', async () => {
  const pkgFile = copy((dir) => {
    const file = path.join(dir, 'pubspec.yaml');
    fs.writeFileSync(file, textOf(file).replace(/\r?\n/g, '\r\n'));
  });
  assert.equal(of(await scan(pkgFile), 'archive', 'vuln').length, 1);
});

test('pub: Compatibility issues for the Dart and Flutter SDKs', async () => {
  const report = (text: string, name: string, target: string) => call<CompatResponse>('compat', { text, pkgFile: main(), name, target });
  const newest = JSON.parse(fs.readFileSync(path.join(fixture, 'recorded', 'registry', 'pub', 'archive.json'), 'utf8')).latest.version;
  const old = textOf(main()).replace('sdk: ^3.0.0', 'sdk: ">=2.19.0 <3.0.0"');
  assert.ok((await report(old, 'archive', newest)).issues.some((i) => /requires the Dart SDK/.test(i.text) && i.level === 'warning'));
  assert.ok((await report('name: x\ndependencies:\n  archive: ^3.3.0\n', 'archive', newest)).issues.some((i) => /names no Dart version/.test(i.text)));
  // Flutter's constraint comes from the registry, so it is changed in a recording
  const other = temp();
  fs.cpSync(path.join(fixture, 'recorded'), other, { recursive: true });
  const file = path.join(other, 'registry', 'pub', 'http.json');
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  body.versions.at(-1).pubspec.environment.flutter = '>=99.0.0';
  fs.writeFileSync(file, JSON.stringify(body));
  const newer = await startMockServer({ fixtureDir: other });
  try {
    process.env.PKG_GUARD_REGISTRY_PUB = newer.env.PKG_GUARD_REGISTRY_PUB;
    await handle('{"id":0,"method":"clearCache"}');
    const r = await call<CompatResponse>('compat', { text: textOf(flutter()), pkgFile: flutter(), name: 'http', target: body.versions.at(-1).version });
    assert.ok(r.issues.some((i) => /requires the Flutter SDK >=99\.0\.0/.test(i.text)));
  } finally {
    process.env.PKG_GUARD_REGISTRY_PUB = mock.env.PKG_GUARD_REGISTRY_PUB;
    await handle('{"id":0,"method":"clearCache"}');
    await newer.close();
  }
});

test('pub: Import warnings on package: imports, not on commented ones', async () => {
  const r = await scan(main());
  const file = path.join(project, 'lib', 'main.dart');
  const findings = await call<ImportFinding[]>('importFindings', { text: textOf(file), file, manifests: [{ pkgFile: main(), findings: r.findings, entries: r.entries }], pkgFile: main() });
  assert.ok(findings.length >= 1);
  assert.ok(findings.every((f) => f.ref.line === 0));
});

test('pub: the upgrade report gives dart pub commands', async () => {
  const r = await call<UpgradeReportResponse>('upgradeReport', { text: textOf(main()), pkgFile: main(), settings });
  assert.match(JSON.stringify(r), /dart pub add /);
});

test('pub: the changelog links to the repository', async () => {
  const reply = await handle(JSON.stringify({ id: 1, method: 'changelog', params: { name: 'archive', from: '3.3.0', to: '3.3.0', pkgFile: main() } }));
  assert.match((JSON.parse(reply).result as ChangelogResponse).url ?? '', /github\.com|pub\.dev/);
});
