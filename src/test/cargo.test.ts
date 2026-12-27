// The crates.io adapter through the sidecar handler: a Cargo project scanned against the mock server's recordings of OSV.dev and
// the crates.io index (src/test/fixtures/mock/cargo).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { MockServer, startMockServer } from '../../scripts/mock-server';
import { handle } from '../server';
import { CompatResponse, Finding, FixEffect, ImportFinding, ScanResponse, Settings, TextEdit, UpgradeReportResponse } from '../types';

const fixture = path.resolve(__dirname, '../../src/test/fixtures/mock/cargo');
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

before(async () => {
  // `manual` holds the web API reply, which a scan never asks for and so is not re-recorded
  mock = await startMockServer({ fixtureDirs: [fixture, path.join(fixture, 'manual')] });
  saved = { ...process.env };
  Object.assign(process.env, mock.env);
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(`${mock.url}/`)) return realFetch(input, init);
    // release notes come from GitHub
    if (url.startsWith('https://api.github.com/repos/chronotope/chrono/releases')) {
      return new Response(JSON.stringify([{ tag_name: 'v0.4.20', body: 'Fixes localtime_r' }]));
    }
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

/** A throwaway folder with the given files. */
function folder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cargo-'));
  temps.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const textOf = (pkgFile: string) => fs.readFileSync(pkgFile, 'utf8');
const scan = (pkgFile: string, s: Partial<Settings> = {}) => call<ScanResponse>('scan', { text: textOf(pkgFile), pkgFile, settings: { ...settings, ...s } });
const main = () => path.join(project, 'Cargo.toml');
const of = (r: ScanResponse, name: string, kind: Finding['kind']) => r.findings.filter((f) => f.entry.name === name && f.kind === kind);

function applied(text: string, edits: TextEdit[]): string {
  const lines = text.split('\n');
  const offset = (line: number, ch: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + ch;
  return [...edits].sort((a, b) => b.startLine - a.startLine || b.startChar - a.startChar).reduce((t, e) => t.slice(0, offset(e.startLine, e.startChar)) + e.newText + t.slice(offset(e.endLine, e.endChar)), text);
}

/** Entries only: nothing is looked up. */
const offline = { enableVulnerabilities: false, enableOutdated: false };
const lockOf = (packages: [name: string, version: string, deps?: string[]][]) =>
  `version = 3\n${packages.map(([n, v, deps]) => `\n[[package]]\nname = "${n}"\nversion = "${v}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n${deps ? `dependencies = ${JSON.stringify(deps)}\n` : ''}`).join('')}`;

test('cargo: a direct Vulnerability, a Transitive vulnerability and a yanked release, with no Pin', async () => {
  const r = await scan(main());
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(offMock, []);
  assert.equal(r.ecosystem, 'crates.io');
  assert.equal(r.pm.installCmd, 'cargo fetch');
  assert.equal(r.lock, 'cargo');
  // a renamed crate goes by its real name
  assert.deepEqual(r.entries.map((e) => [e.name, e.section]), [
    ['ansi_term', 'dependencies'], ['chrono', 'dependencies'], ['crossbeam-channel', 'dependencies'], ['serde_json', 'dependencies'],
    ['smallvec', 'dependencies'], ['tempfile', 'dependencies'], ['rand', 'devDependencies'],
  ]);
  assert.equal(of(r, 'smallvec', 'vuln')[0].level, 'error');
  assert.match(of(r, 'chrono', 'transitive')[0].message, /time@0\.1\.43 \(via chrono › time\)/);
  // GHSA and RUSTSEC ids of one flaw count once
  assert.match(of(r, 'chrono', 'transitive')[0].message, /has 1 known vulnerability/);
  assert.match(of(r, 'crossbeam-channel', 'deprecated')[0].message, /yanked/);
  assert.ok(!r.findings.some((f) => f.fixes.some((x) => x.type === 'addOverride')));
  assert.ok(r.notes.some((n) => /No Pin is offered/.test(n)));
});

test('cargo: an unmaintained crate with no fixed version claims none', async () => {
  const [found] = of(await scan(main()), 'ansi_term', 'vuln');
  assert.match(found.message, /No fixed version known/);
  assert.ok(!found.fixes.some((x) => x.type === 'setVersion'));
});

test('cargo: an Update keeps the way the requirement is written', async () => {
  const r = await scan(main());
  for (const [name, expected] of [['chrono', /^chrono = "0\.4\.\d+"\r?$/m], ['smallvec', /^smallvec = "=1\.\d+\.\d+"\r?$/m]] as const) {
    const [vuln] = of(r, name, 'vuln');
    const effect = await call<FixEffect>('fixEffect', { text: textOf(main()), pkgFile: main(), entry: vuln.entry, fix: vuln.fixes[0] });
    assert.equal(effect.type, 'edit');
    if (effect.type === 'edit') assert.match(applied(textOf(main()), effect.edits), expected);
  }
});

test('cargo: rangeEdits', async () => {
  const cases: [range: string, version: string, expected: string][] = [
    ['1.2', '1.5.3', '1.5.3'],
    ['^1.2.0', '2.0.0', '^2.0.0'],
    ['~1.2', '2.3.4', '~2.3'],
    ['~1.2.3', '1.2.9', '~1.2.9'],
    ['=1.2.3', '1.4.0', '=1.4.0'],
    ['1.*', '2.3.4', '2.*'],
    ['>=1.0, <2.0', '1.5.0', '>=1.5.0, <2.0'],
    ['>=1.0, <2.0', '2.1.0', '>=2.1.0, <3.0'],
  ];
  for (const [range, version, expected] of cases) {
    for (const eol of ['\n', '\r\n']) {
      const text = ['[dependencies]', `a = "${range}"`, ''].join(eol);
      const edits = await call<TextEdit[]>('rangeEdits', { ecosystem: 'crates.io', text, updates: [{ name: 'a', version }] });
      assert.equal(applied(text, edits), text.replace(range, expected), `${range} to ${version}`);
    }
  }
});

test('cargo: every dependency table and way of writing a dependency, with CRLF and a half-typed line', async () => {
  const text = [
    '[dependencies]',
    'plain = "1.0"',
    'inline = { version = "1.1", features = ["x"] }',
    'dotted.version = "1.2"',
    'dotted.features = ["y"]',
    'broken = "1.',
    'local = { path = "../local", version = "1" }',
    'remote = { git = "https://example.com/r" }',
    '',
    '[dependencies.table]',
    'features = ["z"]',
    'version = "1.3"',
    '',
    '[dev-dependencies]',
    'tested = "2"',
    '',
    '[build-dependencies]',
    'built = "3"',
    '',
    "[target.'cfg(windows)'.dependencies]",
    'windows-only = "4"',
    '',
    '[workspace.dependencies]',
    'shared = "5"',
    '',
  ].join('\r\n');
  const pkgFile = path.join(folder({ 'Cargo.toml': text }), 'Cargo.toml');
  const r = await scan(pkgFile, offline);
  assert.deepEqual(r.entries.map((e) => [e.name, e.range, e.section, e.line]), [
    ['plain', '1.0', 'dependencies', 1], ['inline', '1.1', 'dependencies', 2], ['dotted', '1.2', 'dependencies', 3],
    ['local', 'path:../local', 'dependencies', 6], ['remote', 'git:https://example.com/r', 'dependencies', 7],
    ['table', '1.3', 'dependencies', 11], ['tested', '2', 'devDependencies', 14], ['built', '3', 'optionalDependencies', 17],
    ['windows-only', '4', 'dependencies', 20], ['shared', '5', 'dependencies', 23],
  ]);
  const lines = text.split('\r\n');
  for (const e of r.entries) if (e.versionStart !== e.versionEnd) assert.equal(lines[e.line].slice(e.versionStart, e.versionEnd), e.range);
  assert.ok(r.notes.some((n) => /not valid TOML/.test(n)));
  assert.ok(r.notes.some((n) => /path, git or another registry.*local, remote/.test(n)));
});

test('cargo: a workspace member takes the requirement and the lockfile from the root, and no Update is offered there', async () => {
  const dir = folder({
    'Cargo.toml': '[workspace]\nmembers = ["member"]\n\n[workspace.dependencies]\ntime = "0.1.42"\n',
    'Cargo.lock': lockOf([['time', '0.1.43']]),
    'member/Cargo.toml': '[package]\nname = "member"\nversion = "0.1.0"\n\n[dependencies]\ntime = { workspace = true }\n',
  });
  const pkgFile = path.join(dir, 'member', 'Cargo.toml');
  const r = await scan(pkgFile, { enableOutdated: false });
  assert.equal(r.installed.time, '0.1.43');
  assert.equal(r.entries[0].range, '0.1.42');
  const [vuln] = of(r, 'time', 'vuln');
  assert.ok(vuln && !vuln.fixes.some((x) => x.type === 'setVersion'));
  assert.deepEqual(await call('rangeEdits', { text: textOf(pkgFile), pkgFile, updates: [{ name: 'time', version: '0.3.0' }] }), []);
});

test('cargo: two locked majors resolve to the one the requirement allows, and a stale lockfile is out of sync', async () => {
  const dir = folder({
    'Cargo.toml': '[dependencies]\nrand = "0.7"\nserde = "2"\n',
    'Cargo.lock': lockOf([['rand', '0.7.3'], ['rand', '0.8.8'], ['serde', '1.0.0']]),
  });
  const r = await scan(path.join(dir, 'Cargo.toml'), offline);
  assert.equal(r.installed.rand, '0.7.3');
  assert.match(of(r, 'serde', 'unsynced')[0].message, /locked at 1\.0\.0.*cargo fetch/);
});

test('cargo: nothing locked checks every Allowed version from the Floor version', async () => {
  const [vuln] = of(await scan(path.join(project, 'unlocked', 'Cargo.toml')), 'time', 'vuln');
  assert.match(vuln.message, /may be vulnerable/);
  assert.match(vuln.fixes[0].title, /^Update time to 0\.3\.\d+/);
});

test('cargo: an unreadable lockfile is a gap', async () => {
  const dir = folder({ 'Cargo.toml': '[dependencies]\na = "1"\n', 'Cargo.lock': 'not toml [' });
  const r = await scan(path.join(dir, 'Cargo.toml'), offline);
  assert.ok(r.notes.some((n) => /Cargo\.lock could not be read/.test(n)));
  assert.equal(r.lock, 'none');
});

test('cargo: the Compatibility check says when the target needs a newer Rust', async () => {
  const report = await call<CompatResponse>('compat', { text: textOf(main()), pkgFile: main(), name: 'chrono', target: '0.4.46', installed: { chrono: '0.4.19' } });
  assert.ok(report.issues.some((i) => i.level === 'error' && /requires Rust 1\.62\.0, but rust-version is 1\.60/.test(i.text)));
});

test('cargo: Import warnings on use paths, by the name the manifest declares', async () => {
  const r = await scan(main());
  const source = 'extern crate smallvec;\n// use chrono::Fake;\nuse chrono::Utc;\nuse {serde_json::json, crate::chrono, self::x};\n';
  const found = await call<ImportFinding[]>('importFindings', { ecosystem: 'crates.io', text: source, manifests: [{ entries: r.entries, findings: r.findings }] });
  assert.deepEqual(found.map((f) => [f.ref.name, f.ref.line, f.ref.start]), [['smallvec', 0, 13], ['chrono', 2, 4], ['serde_json', 3, 5]]);
});

test('cargo: add and remove a dependency', async () => {
  const text = '[dependencies]\na = "1"\n\n[dependencies.b]\nversion = "2"\n\n[features]\n';
  const edit = async (method: string, params: Record<string, unknown>) => applied(text, await call<TextEdit[]>(method, { ecosystem: 'crates.io', text, ...params }));
  assert.match(await edit('addDependencyEdits', { section: 'dependencies', name: 'c', range: '3' }), /a = "1"\nc = "3"\n/);
  assert.match(await edit('addDependencyEdits', { section: 'devDependencies', name: 'c', range: '3' }), /\[dev-dependencies\]\nc = "3"\n$/);
  assert.equal(await edit('removeDependencyEdits', { name: 'a' }), text.replace('a = "1"\n', ''));
  assert.equal(await edit('removeDependencyEdits', { name: 'b' }), text.replace('[dependencies.b]\nversion = "2"\n', ''));
});

test('cargo: changelog, repository URL and upgrade-report commands', async () => {
  const notes = await call<{ markdown?: string; url: string }>('changelog', { ecosystem: 'crates.io', name: 'chrono', from: '0.4.19', to: '0.4.20' });
  assert.match(notes.markdown ?? '', /Fixes localtime_r/);
  const repo = await call<{ url: string; npm: string }>('repoUrl', { ecosystem: 'crates.io', name: 'chrono' });
  assert.deepEqual(repo, { url: 'https://github.com/chronotope/chrono', npm: 'https://crates.io/crates/chrono' });
  const report = await call<UpgradeReportResponse>('upgradeReport', { text: textOf(main()), pkgFile: main(), settings });
  assert.match(report.markdown, /# Cargo\.toml: chrono = "0\.4\.\d+"/);
  assert.match(report.markdown, /cargo fetch/);
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(offMock, []);
});
