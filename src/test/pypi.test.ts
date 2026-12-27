// The PyPI adapter through the sidecar handler: Python projects scanned against the mock server's recordings of OSV.dev and PyPI
// (src/test/fixtures/mock/pypi).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { MockServer, startMockServer } from '../../scripts/mock-server';
import { handle } from '../server';
import { CompatResponse, Finding, ImportFinding, ScanResponse, Settings, TextEdit, UpgradeReportResponse } from '../types';

const fixture = path.resolve(__dirname, '../../src/test/fixtures/mock/pypi');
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
function copy(change: (dir: string) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-pypi-'));
  temps.push(dir);
  fs.cpSync(project, dir, { recursive: true });
  change(dir);
  return dir;
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const textOf = (pkgFile: string) => fs.readFileSync(pkgFile, 'utf8');
const scan = (pkgFile: string, s: Partial<Settings> = {}) => call<ScanResponse>('scan', { text: textOf(pkgFile), pkgFile, settings: { ...settings, ...s } });
const at = (...p: string[]) => path.join(project, ...p);
const of = (r: ScanResponse, name: string, kind: Finding['kind']) => r.findings.filter((f) => f.entry.name === name && f.kind === kind);

function applied(text: string, edits: TextEdit[]): string {
  const lines = text.split('\n');
  const offset = (line: number, ch: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + ch;
  return [...edits].sort((a, b) => b.startLine - a.startLine || b.startChar - a.startChar).reduce((t, e) => t.slice(0, offset(e.startLine, e.startChar)) + e.newText + t.slice(offset(e.endLine, e.endChar)), text);
}

const update = (text: string, name: string, version: string) => call<TextEdit[]>('rangeEdits', { ecosystem: 'PyPI', text, updates: [{ name, version }] }).then((e) => applied(text, e));

/** A virtual environment with the metadata of some distributions. */
function venv(dir: string, distributions: { name: string; version: string; top?: string; record?: string; requires?: string[] }[], site = path.join('Lib', 'site-packages')): void {
  write(path.join(dir, '.venv', 'pyvenv.cfg'), 'version = 3.12.1\n');
  for (const d of distributions) {
    const info = path.join(dir, '.venv', site, `${d.name}-${d.version}.dist-info`);
    write(path.join(info, 'METADATA'), [`Name: ${d.name}`, `Version: ${d.version}`, ...(d.requires ?? []).map((r) => `Requires-Dist: ${r}`), '', 'Name: not-a-header'].join('\n'));
    if (d.top) write(path.join(info, 'top_level.txt'), `${d.top}\n`);
    if (d.record) write(path.join(info, 'RECORD'), d.record);
  }
}

test('pypi: a pyproject.toml is scanned with its uv.lock, names normalised', async () => {
  const r = await scan(at('pyproject.toml'));
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(offMock, []);
  assert.equal(r.ecosystem, 'PyPI');
  assert.equal(r.pm.name, 'uv');
  assert.equal(r.pm.installCmd, 'uv sync');
  assert.equal(r.lock, 'uv');
  assert.deepEqual(r.entries.map((e) => [e.name, e.section]), [
    ['flask', 'dependencies'], ['requests', 'dependencies'], ['pyyaml', 'dependencies'], ['idna', 'optionalDependencies'], ['certifi', 'devDependencies'],
  ]);
  assert.equal(r.installed.flask, '2.2.2');
  assert.ok(r.notes.some((n) => /in preview/.test(n)));
});

test('pypi: a direct Vulnerability, merged PYSEC and GHSA ids, and an Update that keeps the constraint style', async () => {
  const r = await scan(at('pyproject.toml'));
  const [yaml] = of(r, 'pyyaml', 'vuln');
  assert.equal(yaml.level, 'error');
  // OSV knows the flaw of 5.3.1 as a GHSA and as a PYSEC record: one vulnerability, not two
  assert.match(yaml.message, /pyyaml@5\.3\.1 has 1 known vulnerability/i);
  assert.match(yaml.fixes[0].title, /^Update pyyaml to ==\d/);
});

test('pypi: a Transitive vulnerability from uv.lock has no Pin, and a note says why', async () => {
  const r = await scan(at('pyproject.toml'));
  assert.ok(of(r, 'flask', 'transitive').some((f) => /werkzeug@2\.2\.2 \(via flask › werkzeug\)/.test(f.message)));
  assert.ok(!r.findings.some((f) => f.fixes.some((x) => x.type === 'addOverride')));
  assert.ok(r.notes.some((n) => /no Pin for Python/.test(n)));
});

test('pypi: a yanked release is deprecated and Updates are offered from an exact pin', async () => {
  const r = await scan(at('requirements.txt'));
  assert.equal(r.pm.installCmd, 'pip install -r requirements.txt');
  assert.match(of(r, 'requests', 'deprecated')[0].message, /yanked/);
  assert.ok(of(r, 'requests', 'outdated').length + of(r, 'requests', 'vuln').length);
});

test('pypi: poetry.lock, pdm.lock and Pipfile.lock are read', async () => {
  const poetry = await scan(at('poetry', 'pyproject.toml'));
  assert.deepEqual([poetry.pm.name, poetry.lock], ['poetry', 'poetry']);
  assert.deepEqual(poetry.entries.map((e) => [e.name, e.section, e.range]), [['requests', 'dependencies', '^2.31.0'], ['pyyaml', 'devDependencies', '5.3.1']]);
  assert.match(of(poetry, 'requests', 'transitive')[0].message, /urllib3@1\.26\.5/);
  const pdm = await scan(at('pdm', 'pyproject.toml'));
  assert.deepEqual([pdm.pm.name, pdm.lock], ['pdm', 'pdm']);
  assert.match(of(pdm, 'requests', 'transitive')[0].message, /urllib3@1\.26\.5/);
  const pipenv = await scan(at('pipenv', 'Pipfile'));
  assert.deepEqual([pipenv.pm.name, pipenv.lock], ['pipenv', 'pipenv']);
  assert.equal(pipenv.installed.pyyaml, '5.3.1');
  // Pipfile.lock records no edges, and no parent is guessed
  assert.equal(of(pipenv, 'requests', 'transitive').length, 0);
  assert.ok(pipenv.notes.some((n) => /does not record what requires what/.test(n)));
  assert.deepEqual(mock.misses, []);
});

test('pypi: with a virtual environment Pipfile.lock gets its edges from the installed metadata', async () => {
  const dir = copy((d) => venv(path.join(d, 'pipenv'), [{ name: 'requests', version: '2.31.0', requires: ['urllib3 (<3,>=1.21.1)', 'PySocks; extra == "socks"'] }, { name: 'urllib3', version: '1.26.5' }], path.join('lib', 'python3.12', 'site-packages')));
  const r = await scan(path.join(dir, 'pipenv', 'Pipfile'));
  assert.match(of(r, 'requests', 'transitive')[0].message, /urllib3@1\.26\.5/);
});

test('pypi: a project with only a virtual environment takes its versions from it and reports drift', async () => {
  const dir = copy((d) => {
    fs.rmSync(path.join(d, 'uv.lock'));
    venv(d, [{ name: 'Flask', version: '2.2.2' }, { name: 'requests', version: '2.31.0' }]);
  });
  const r = await scan(path.join(dir, 'pyproject.toml'), { enableOutdated: false, enableVulnerabilities: false });
  assert.equal(r.installed.requests, '2.31.0');
  assert.match(of(r, 'pyyaml', 'unsynced')[0].message, /is not installed in the virtual environment\. Run uv sync /);
  assert.equal(of(r, 'flask', 'unsynced').length, 0);
});

test('pypi: with nothing locked, the Floor version is checked against what the constraint allows', async () => {
  // no lockfile beside it
  const r = await scan(at('unlocked', 'pyproject.toml'), { checkTransitive: false });
  const [requests] = of(r, 'requests', 'vuln');
  assert.match(requests.message, /may be vulnerable/);
});

test('pypi: a lockfile that cannot be read is a note, not a clean result', async () => {
  const dir = copy((d) => write(path.join(d, 'uv.lock'), '[[package]\n'));
  const r = await scan(path.join(dir, 'pyproject.toml'), { enableOutdated: false, enableVulnerabilities: false });
  assert.equal(r.lock, 'none');
  assert.ok(r.notes.some((n) => /uv\.lock could not be read/.test(n)));
});

test('pypi: includes, URLs and editable requirements are named, not checked', async () => {
  const dir = copy((d) => write(path.join(d, 'requirements', 'dev.txt'), '-r ../requirements.txt\n-c ../../../etc/constraints.txt\n-e .\n-e ./libs/core\npkg @ https://example.com/pkg.tar.gz\n--index-url https://example.com/simple\n'));
  const r = await scan(path.join(dir, 'requirements', 'dev.txt'), { enableOutdated: false, enableVulnerabilities: false });
  assert.equal(r.ecosystem, 'PyPI');
  assert.equal(r.entries.length, 0);
  assert.ok(r.notes.some((n) => /includes \.\.\/requirements\.txt, \.\.\/\.\.\/\.\.\/etc\/constraints\.txt/.test(n)));
  assert.ok(r.notes.some((n) => /not checked: \.\/libs\/core, pkg$/.test(n)));
});

test('pypi: half-typed manifests give what can be read, and never throw', async () => {
  const dir = copy((d) => {
    write(path.join(d, 'pyproject.toml'), '[project]\ndependencies = [\n  "requests>=2",\n  "fla');
    write(path.join(d, 'requirements.txt'), 'requests==\nflask>=2\r\n???\n');
  });
  const broken = await scan(path.join(dir, 'pyproject.toml'));
  assert.ok(broken.notes.some((n) => /not valid TOML yet/.test(n)));
  const r = await scan(path.join(dir, 'requirements.txt'), { enableOutdated: false, enableVulnerabilities: false });
  assert.deepEqual(r.entries.map((e) => [e.name, e.range]), [['flask', '>=2']]);
});

test('pypi: rangeEdits keeps the way each requirement is written', async () => {
  const lines: [line: string, version: string, expected: string][] = [
    ['requests==2.0.0', '2.31.0', 'requests==2.31.0'],
    ['requests == 2.*', '3.1.0', 'requests == 3.*'],
    ['requests>=2.0', '2.31.0', 'requests>=2.31.0'],
    ['requests~=2.1', '2.31.0', 'requests~=2.31'],
    ['requests[socks] >= 2, < 3 ; python_version > "3.8"  # web', '3.1.0', 'requests[socks] >= 3.1.0, < 4 ; python_version > "3.8"  # web'],
    ['requests>=2,<3', '2.31.0', 'requests>=2.31.0,<3'],
    ['requests (>=2.0)', '2.31.0', 'requests (>=2.31.0)'],
    ['requests', '2.31.0', 'requests>=2.31.0'],
    ['requests ; sys_platform == "linux"', '2.31.0', 'requests>=2.31.0 ; sys_platform == "linux"'],
    ['Django_Rest.Framework==1.0', '1.1', 'Django_Rest.Framework==1.1'],
    ['requests==2.0.0 --hash=sha256:abc', '2.31.0', 'requests==2.0.0 --hash=sha256:abc'],
    ['requests==2.0.0 \\\r\n    --hash=sha256:abc', '2.31.0', 'requests==2.0.0 \\\r\n    --hash=sha256:abc'],
  ];
  for (const [line, version, expected] of lines) {
    const name = /^[\w.-]+/.exec(line)![0];
    assert.equal(await update(`${line}\r\n`, name, version), `${expected}\r\n`, `${line} to ${version}`);
  }
  const poetry = '[tool.poetry.dependencies]\npython = "^3.8"\na = "^1.2"\nb = { version = "~1.2", optional = true }\nc = "1.0.0"\nd = "*"\ne = ""\n';
  let text = poetry;
  for (const name of ['a', 'b', 'c', 'd', 'e']) text = await update(text, name, '2.0.0');
  assert.equal(text, '[tool.poetry.dependencies]\npython = "^3.8"\na = "^2.0.0"\nb = { version = "~2.0.0", optional = true }\nc = "2.0.0"\nd = ">=2.0.0"\ne = ">=2.0.0"\n');
});

test('pypi: versions order by PEP 440', async () => {
  const ordered = ['1.0.dev1', '1.0a1', '1.0a2.dev1', '1.0a2', '1.0b1', '1.0rc1', '1.0', '1.0+local.1', '1.0.post1', '1.1', '1!0.1'];
  const { compare } = (await import('../ecosystems/registry')).adapterById('PyPI')!.versions;
  assert.deepEqual([...ordered].reverse().sort(compare), ordered);
  assert.equal(compare('1.0', '1.0.0'), 0);
  assert.equal(compare('v1.0-alpha', '1.0a0'), 0);
});

test('pypi: add and remove a dependency', async () => {
  const add = async (text: string, section: string) => applied(text, await call<TextEdit[]>('addDependencyEdits', { ecosystem: 'PyPI', text, section, name: 'httpx', range: '^0.27.0' }));
  const remove = async (text: string, name: string) => applied(text, await call<TextEdit[]>('removeDependencyEdits', { ecosystem: 'PyPI', text, name }));
  assert.equal(await add('flask\n', 'dependencies'), 'flask\nhttpx>=0.27.0\n');
  assert.equal(await add('[project]\ndependencies = [\n    "flask",\n]\n', 'dependencies'), '[project]\ndependencies = [\n    "flask",\n    "httpx>=0.27.0",\n]\n');
  assert.equal(await add('[tool.poetry.dependencies]\nflask = "*"\n', 'dependencies'), '[tool.poetry.dependencies]\nhttpx = "^0.27.0"\nflask = "*"\n');
  assert.equal(await remove('a\nflask==1.0 \\\n  --hash=sha256:x\nb\n', 'flask'), 'a\nb\n');
  assert.equal(await remove('[project]\ndependencies = ["flask>=1", "b"]\n', 'flask'), '[project]\ndependencies = ["b"]\n');
  assert.equal(await remove('[project]\ndependencies = [\n    "flask>=1",\n    "b",\n]\n', 'flask'), '[project]\ndependencies = [\n    "b",\n]\n');
  assert.equal(await remove('[packages]\nflask = "*"\nb = "*"\n', 'flask'), '[packages]\nb = "*"\n');
});

test('pypi: Import warnings only through installed metadata', async () => {
  const source = 'import os, yaml\nfrom flask.views import View\n# import yaml\n"""\nimport yaml\n"""\n';
  const warnings = async (dir: string) => {
    const pkgFile = path.join(dir, 'pyproject.toml');
    const r = await scan(pkgFile);
    return call<ImportFinding[]>('importFindings', { ecosystem: 'PyPI', text: source, manifests: [{ entries: r.entries, findings: r.findings }] });
  };
  assert.deepEqual(await warnings(project), []);
  const dir = copy((d) => venv(d, [{ name: 'PyYAML', version: '5.3.1', top: 'yaml' }, { name: 'Flask', version: '2.2.2', record: 'flask/__init__.py,,\nflask/views.py,,\nFlask-2.2.2.dist-info/METADATA,,\n' }]));
  const found = await warnings(dir);
  assert.deepEqual(found.map((f) => [f.ref.name, f.ref.line, f.ref.start]), [['pyyaml', 0, 11], ['flask', 1, 5]]);
});

test('pypi: the Compatibility check warns when the target needs a newer Python', async () => {
  const pkgFile = at('pyproject.toml');
  const r = await scan(pkgFile);
  const target = of(r, 'flask', 'outdated').map((f) => f.target!).pop()!;
  const report = await call<CompatResponse>('compat', { ecosystem: 'PyPI', text: textOf(pkgFile), pkgFile, name: 'flask', target, installed: r.installed, settings });
  assert.ok(report.issues.some((i) => /requires Python .*allows >=3\.8/.test(i.text)), JSON.stringify(report.issues));
  assert.deepEqual(mock.misses, []);
});

test('pypi: the upgrade report gives the tool its commands', async () => {
  const pkgFile = at('pyproject.toml');
  const report = await call<UpgradeReportResponse>('upgradeReport', { text: textOf(pkgFile), pkgFile, settings });
  assert.match(JSON.stringify(report), /uv add /);
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(offMock, []);
});

test('pypi: the changelog of an Update comes from the repository PyPI names', async () => {
  const guard = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith('https://api.github.com/')) return guard(input, init);
    return new Response(JSON.stringify([{ tag_name: '3.0.0', body: 'Notes of 3.0.0' }]));
  };
  try {
    const log = await call<{ markdown?: string }>('changelog', { ecosystem: 'PyPI', name: 'flask', from: '2.2.2', to: '3.0.0' });
    assert.match(log.markdown ?? '', /Notes of 3\.0\.0/);
  } finally {
    globalThis.fetch = guard;
  }
});
