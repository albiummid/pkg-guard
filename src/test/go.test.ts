// The Go adapter through the sidecar handler: a go.mod scanned against the mock server's recordings of OSV.dev and the Go module
// proxy (src/test/fixtures/mock/go). `go mod graph` is never really run: the program runner is replaced.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { MockServer, startMockServer } from '../../scripts/mock-server';
import { ProgramRunner, setProgramRunner } from '../programs';
import { handle } from '../server';
import { ChangelogResponse, CompatResponse, Finding, FixEffect, ImportFinding, ScanResponse, Settings, TextEdit, UpgradeReportResponse } from '../types';

const fixture = path.resolve(__dirname, '../../src/test/fixtures/mock/go');
const project = path.join(fixture, 'project');
const main = path.join(project, 'go.mod');

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: true,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [],
};

let mock: MockServer;
let saved: NodeJS.ProcessEnv;
const realFetch = globalThis.fetch;
const offMock: string[] = [];
const temps: string[] = [];
/** the programs a test ran */
const ran: string[] = [];

before(async () => {
  mock = await startMockServer({ fixtureDir: fixture });
  saved = { ...process.env };
  Object.assign(process.env, mock.env);
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(`${mock.url}/`)) return realFetch(input, init);
    offMock.push(url);
    throw new Error(`request to a non-mock host: ${url}`);
  };
  await handle('{"id":0,"method":"clearCache"}');
});

afterEach(() => setProgramRunner(undefined));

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

const textOf = (file: string) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const scanText = (text: string, pkgFile: string = main, s: Partial<Settings> = {}) => call<ScanResponse>('scan', { text, pkgFile, settings: { ...settings, ...s } });
const scan = (s: Partial<Settings> = {}) => scanText(textOf(main), main, s);
const of = (r: ScanResponse, name: string, kind: Finding['kind']) => r.findings.filter((f) => f.entry.name === name && f.kind === kind);

function applied(text: string, edits: TextEdit[]): string {
  const lines = text.split('\n');
  const offset = (line: number, ch: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + ch;
  return [...edits].sort((a, b) => b.startLine - a.startLine || b.startChar - a.startChar).reduce((t, e) => t.slice(0, offset(e.startLine, e.startChar)) + e.newText + t.slice(offset(e.endLine, e.endChar)), text);
}

/** A throwaway go.mod, for a case the fixture does not have. */
function temp(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-go-'));
  temps.push(dir);
  const file = path.join(dir, 'go.mod');
  fs.writeFileSync(file, text);
  return file;
}

const graph = (lines: string[]): ProgramRunner => async (name, args, { env }) => {
  ran.push(`${name} ${args.join(' ')} GOPROXY=${env?.GOPROXY} GOTOOLCHAIN=${env?.GOTOOLCHAIN}`);
  return { stdout: lines.join('\n') };
};

test('go: every requirement is scanned at its exact version, pseudo-versions and +incompatible included', async () => {
  const r = await scan();
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(offMock, []);
  assert.equal(r.ecosystem, 'Go');
  assert.equal(r.pm.installCmd, 'go mod download');
  assert.equal(r.entries.length, 6);
  assert.equal(r.installed['golang.org/x/crypto'], '0.0.0-20220314234659-1baeb1ce4c0b');
  assert.equal(r.installed['github.com/mattn/go-sqlite3'], '2.0.3+incompatible');
  assert.ok(r.notes.some((n) => /in preview/.test(n)));
  // exact versions: no range wording and no Stale range
  assert.ok(!r.findings.some((f) => f.kind === 'stale' || /may be vulnerable|range floor|allows/.test(f.message + f.inline)));
});

test('go: a direct Vulnerability is one advisory under both its ids, and the Update writes a v', async () => {
  const [gin] = of(await scan(), 'github.com/gin-gonic/gin', 'vuln');
  assert.match(gin.message, /has 1 known vulnerability.*Fixed in 1\.9\.1/);
  const effect = await call<FixEffect>('fixEffect', { text: textOf(main), pkgFile: main, entry: gin.entry, fix: gin.fixes[0] });
  assert.equal(effect.type, 'edit');
  if (effect.type === 'edit') assert.match(applied(textOf(main), effect.edits), /github\.com\/gin-gonic\/gin v1\.\d+\.\d+\n/);
});

test('go: a deprecated module and a retracted version are reported', async () => {
  const r = await scan();
  assert.match(of(r, 'github.com/golang/protobuf', 'deprecated')[0].message, /module is deprecated: Use the "google\.golang\.org\/protobuf"/);
  assert.match(of(r, 'github.com/mattn/go-sqlite3', 'deprecated')[0].message, /retracted.*Accidental/);
  assert.ok(of(r, 'github.com/golang/protobuf', 'outdated').some((f) => f.fixes[0].title.endsWith('(patch)')));
  // indirect modules move with what needs them
  assert.equal(of(r, 'golang.org/x/net', 'outdated').length, 0);
});

test('go: an untrusted workspace never runs a program, and indirect requirements are checked on their own lines', async () => {
  ran.length = 0;
  setProgramRunner(graph([]));
  const r = await scan();
  assert.deepEqual(ran, []);
  assert.equal(r.lock, 'none');
  assert.ok(of(r, 'golang.org/x/net', 'vuln').length);
  assert.ok(r.notes.some((n) => /go mod graph was not run.*own lines/.test(n)));
});

test('go: go mod graph attributes an indirect module to the requirement that pulls it in, at its selected version', async () => {
  ran.length = 0;
  setProgramRunner(graph([
    'example.com/shop github.com/gin-gonic/gin@v1.9.0',
    'example.com/shop go@1.21',
    'github.com/gin-gonic/gin@v1.9.0 golang.org/x/net@v0.5.0',
    'github.com/gin-gonic/gin@v1.9.0 golang.org/x/crypto@v0.5.0',
    'golang.org/x/net@v0.5.0 golang.org/x/text@v0.3.7',
  ]));
  const r = await scan({ trusted: true });
  assert.deepEqual(ran, ['go mod graph GOPROXY=off GOTOOLCHAIN=local']);
  assert.equal(r.lock, 'go');
  const net = of(r, 'github.com/gin-gonic/gin', 'transitive').find((f) => f.message.includes('golang.org/x/net@0.7.0'))!;
  assert.match(net.message, /via github\.com\/gin-gonic\/gin › golang\.org\/x\/net/);
  assert.equal(of(r, 'golang.org/x/net', 'vuln').length, 0);
  assert.ok(!r.findings.some((f) => f.kind === 'duplicate'));
  // the Pin raises the indirect line
  const pin = net.fixes.find((f) => f.type === 'addOverride')!;
  assert.match(pin.title, /^Pin golang\.org\/x\/net to v0\.\d+\.\d+ via require/);
  const effect = await call<FixEffect>('fixEffect', { text: textOf(main), pkgFile: main, entry: net.entry, fix: pin });
  if (effect.type !== 'edit') assert.fail('expected an edit');
  assert.match(applied(textOf(main), effect.edits), /golang\.org\/x\/net v0\.(?!7\.0)\d+\.\d+ \/\/ indirect/);
});

test('go: an indirect requirement the graph does not reach is still checked, and a failed command is said', async () => {
  setProgramRunner(graph(['example.com/shop github.com/gin-gonic/gin@v1.9.0']));
  assert.ok(of(await scan({ trusted: true }), 'golang.org/x/crypto', 'vuln').length);
  setProgramRunner(async () => ({ problem: 'go was not found on PATH' }));
  const r = await scan({ trusted: true });
  assert.ok(r.notes.some((n) => /go was not found on PATH/.test(n)));
  assert.ok(of(r, 'golang.org/x/net', 'vuln').length);
});

test('go: replace and exclude decide what is checked', async () => {
  const text = 'module m\n\ngo 1.21\n\nrequire (\n\tgolang.org/x/text v0.3.7\n\tgithub.com/gin-gonic/gin v1.9.0\n\tgithub.com/golang/protobuf v1.5.2\n)\n\nreplace golang.org/x/text => ../text\n\nreplace github.com/gin-gonic/gin v1.9.0 => github.com/fork/gin v1.0.0\n\nexclude github.com/golang/protobuf v1.5.2\n';
  const r = await scanText(text, temp(text));
  assert.deepEqual(r.findings, []);
  for (const why of [/local folder/, /another module/, /excludes/]) assert.ok(r.notes.some((n) => why.test(n)), String(why));
});

test('go: an old go directive or an unreadable line is said to leave the check incomplete', async () => {
  const text = 'module m\n\ngo 1.16\n\nrequire (\n\tgolang.org/x/text v0.3.7\n\tgithub.com/half\n';
  const r = await scanText(text, temp(text));
  assert.ok(r.notes.some((n) => /line 7 is not a requirement, the require block is not closed/.test(n)));
  assert.ok(r.notes.some((n) => /Go 1\.16.*does not list every indirect module/.test(n)));
  assert.ok(of(r, 'golang.org/x/text', 'vuln').length);
});

test('go: CRLF keeps its columns and line endings', async () => {
  const text = textOf(main).replace(/\n/g, '\r\n');
  const r = await scanText(text, main);
  const [gin] = of(r, 'github.com/gin-gonic/gin', 'vuln');
  assert.equal(text.split('\r\n')[gin.entry.line].slice(gin.entry.versionStart, gin.entry.versionEnd), 'v1.9.0');
});

test('go: rangeEdits, add and remove', async () => {
  const edit = async (text: string, method: string, params: Record<string, unknown>) => applied(text, await call<TextEdit[]>(method, { ecosystem: 'Go', text, ...params }));
  const cases: [line: string, name: string, version: string, expected: string][] = [
    ['require a.com/b v1.2.3', 'a.com/b', '1.4.0', 'require a.com/b v1.4.0'],
    ['require a.com/b v2.0.0+incompatible // indirect', 'a.com/b', '3.1.0', 'require a.com/b v3.1.0+incompatible // indirect'],
    ['require a.com/b/v2 v2.0.0', 'a.com/b/v2', 'v2.1.0', 'require a.com/b/v2 v2.1.0'],
    ['require "a.com/b" v0.1.0', 'a.com/b', '0.2.0', 'require "a.com/b" v0.2.0'],
  ];
  for (const [line, name, version, expected] of cases) assert.equal(await edit(`module m\n${line}\n`, 'rangeEdits', { updates: [{ name, version }] }), `module m\n${expected}\n`);
  const block = 'module m\n\nrequire (\n\ta.com/b v1.0.0\n)\n';
  assert.equal(await edit(block, 'addDependencyEdits', { section: 'dependencies', name: 'c.com/d', range: '^1.2.0' }), 'module m\n\nrequire (\n\ta.com/b v1.0.0\n\tc.com/d v1.2.0\n)\n');
  assert.equal(await edit('module m\n', 'addDependencyEdits', { section: 'dependencies', name: 'c.com/d', range: '1.2.0' }), 'module m\nrequire c.com/d v1.2.0\n');
  assert.equal(await edit(block, 'removeDependencyEdits', { name: 'a.com/b' }), 'module m\n\n');
});

test('go: the Compatibility check warns about a newer Go and lists what the update raises', async () => {
  const text = textOf(main).replace('go 1.21', 'go 1.17');
  const r = await call<CompatResponse>('compat', { text, pkgFile: main, name: 'golang.org/x/text', target: '0.45.0' });
  assert.ok(r.issues.some((i) => i.level === 'warning' && /requires Go 1\.\d+.*go\.mod declares 1\.17/.test(i.text)), r.text);
});

test('go: the upgrade report gives go get commands', async () => {
  const r = await call<UpgradeReportResponse>('upgradeReport', { text: textOf(main), pkgFile: main, settings });
  assert.match(JSON.stringify(r), /go get [^"]*github\.com\/golang\/protobuf@v1\.5\.4[^"]*/);
  assert.match(JSON.stringify(r), /go mod tidy/);
});

test('go: Import warnings match the longest module path', async () => {
  const r = await scan();
  const source = fs.readFileSync(path.join(project, 'main.go'), 'utf8');
  const found = await call<ImportFinding[]>('importFindings', { ecosystem: 'Go', text: source, manifests: [{ entries: r.entries, findings: r.findings }] });
  assert.deepEqual(found.map((f) => f.ref.name), ['github.com/gin-gonic/gin', 'golang.org/x/text']);
  const other = await call<ImportFinding[]>('importFindings', { ecosystem: 'Go', text: 'package p\nimport "golang.org/x/text/v2/x"\nvar s = `\nimport "github.com/gin-gonic/gin"\n`\n', manifests: [{ entries: r.entries, findings: r.findings }] });
  assert.deepEqual(other, []);
});

test('go: the changelog points at the repository', async () => {
  const r = await call<ChangelogResponse>('changelog', { ecosystem: 'Go', name: 'golang.org/x/text', from: '0.3.7', to: '0.3.8' });
  assert.equal(r.url, 'https://github.com/golang/text/releases');
  // release notes come from GitHub, which is not mocked
  assert.ok(offMock.every((u) => /^https:\/\/(api\.github\.com|raw\.githubusercontent\.com)\/.*golang\/text/.test(u)));
  offMock.length = 0;
});
