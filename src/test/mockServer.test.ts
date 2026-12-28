// Hermetic sidecar scans against the mock OSV and npm registry server (scripts/mock-server.js) and its recorded npm fixture,
// reached through the PKG_GUARD_OSV_URL / PKG_GUARD_REGISTRY_NPM endpoint overrides. Any request to another host fails the test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { MockServer, recordFixture, startMockServer, trimAdvisory } from '../../scripts/mock-server';
import { adapterForManifest } from '../ecosystems/registry';
import { handle } from '../server';
import { Finding, ScanResponse, Settings } from '../types';

const repo = path.resolve(__dirname, '../..');
const fixture = path.join(repo, 'src/test/fixtures/mock/npm');
const pkgFile = path.join(fixture, 'project/package.json');
const OVERRIDES = ['PKG_GUARD_OSV_URL', 'PKG_GUARD_REGISTRY_NPM'] as const;
// the developer's own .npmrc must not decide where the default registry is
process.env.NPM_CONFIG_USERCONFIG = path.join(fixture, 'no-such-npmrc');

// The host's registry setting stays the public one: the override, not the setting, sends lookups to the mock.
// Sync checks are off because the fixture has no node_modules and the repository's own node_modules sit in a parent folder.
const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: false,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [],
};

/** Runs `body` with `env` set (undefined unsets) and `fetch` replaced by `impl`, restoring both and the sidecar caches afterwards. */
async function withEnvAndFetch<T>(env: Partial<Record<(typeof OVERRIDES)[number], string | undefined>>, impl: (real: typeof fetch) => typeof fetch, body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(OVERRIDES.map((k) => [k, process.env[k]]));
  const real = globalThis.fetch;
  for (const k of OVERRIDES) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  globalThis.fetch = impl(real);
  await handle('{"id":0,"method":"clearCache"}');
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
    for (const k of OVERRIDES) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await handle('{"id":0,"method":"clearCache"}');
  }
}

async function scanFixture(): Promise<ScanResponse> {
  const r = JSON.parse(await handle(JSON.stringify({ id: 1, method: 'scan', params: { text: fs.readFileSync(pkgFile, 'utf8'), pkgFile, settings } })));
  assert.equal(r.error, undefined);
  return r.result;
}

/** Scans the fixture against a fresh mock server; every request that is not for the mock is refused and reported. */
async function scanAgainstMock(): Promise<{ res: ScanResponse; mock: MockServer; offMock: string[] }> {
  const mock = await startMockServer({ fixtureDir: fixture });
  const offMock: string[] = [];
  try {
    const guard = (real: typeof fetch): typeof fetch => async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(`${mock.url}/`)) {
        offMock.push(url);
        throw new Error(`request to a non-mock host: ${url}`);
      }
      return real(input, init);
    };
    const res = await withEnvAndFetch(mock.env, guard, scanFixture);
    return { res, mock, offMock };
  } finally {
    await mock.close();
  }
}

const of = (fs: Finding[], name: string, kind: Finding['kind']) => fs.filter((f) => f.entry.name === name && f.kind === kind);
const titles = (f: Finding | undefined) => (f?.fixes ?? []).map((x) => x.title);

test('mock: a scan of the recorded npm fixture shows its Findings without leaving the mock server', async () => {
  const { res, mock, offMock } = await scanAgainstMock();
  assert.deepEqual(offMock, []);
  assert.deepEqual(mock.misses, []);
  assert.ok(mock.requests.includes('POST /osv/v1/querybatch'));
  assert.deepEqual(res.notes, []);
  assert.equal(res.source, 'osv');
  assert.equal(res.lock, 'npm');

  // direct Vulnerability: one error Finding on lodash, with the Update that fixes every advisory first
  const [lodash, ...moreLodash] = of(res.findings, 'lodash', 'vuln');
  assert.equal(moreLodash.length, 0);
  assert.equal(lodash.level, 'error');
  assert.equal(lodash.code, 'GHSA-35jh-r3h4-6jhm');
  assert.deepEqual(titles(lodash), [
    'Update lodash to 4.18.1 (fixes 4 advisories)',
    'Ignore advisory GHSA-29mw-wpgm-hmr9',
    'Ignore advisory GHSA-35jh-r3h4-6jhm',
    'Ignore advisory GHSA-r5fr-rjxr-66jc',
    'Ignore advisory GHSA-xxjr-mmjv-4gpg',
  ]);

  // Transitive vulnerability: minimist 0.0.8 from the lockfile, shown on mkdirp, which pulls it in, with a Pin
  const [mkdirp] = of(res.findings, 'mkdirp', 'transitive');
  assert.equal(mkdirp.level, 'warning');
  assert.match(mkdirp.message, /minimist/);
  assert.deepEqual(titles(mkdirp), ['Pin minimist to ^0.2.4 via overrides (fixes 2 advisories)', 'Ignore advisory GHSA-vh95-rmgr-6w4m', 'Ignore advisory GHSA-xvch-5gv4-984h']);

  // available Update
  const [ms] = of(res.findings, 'ms', 'outdated');
  assert.equal(ms.level, 'info');
  assert.equal(titles(ms)[0], 'Update ms to ^2.1.3 (minor)');
  assert.deepEqual(of(res.findings, 'ms', 'vuln'), []);

  // deprecation
  const [querystring] = of(res.findings, 'querystring', 'deprecated');
  assert.equal(querystring.level, 'warning');
  assert.match(querystring.message, /deprecated/i);

  // the registry data the hosts show also came from the recordings
  assert.equal(res.installed.lodash, '4.17.20');
  assert.equal(res.info.ms.latest, '2.1.3');
});

test('mock: with the overrides unset, the scan asks the public OSV.dev and the configured registry', async () => {
  const urls: string[] = [];
  const refuse = (): typeof fetch => async (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    throw new Error('offline');
  };
  const res = await withEnvAndFetch({}, refuse, scanFixture);
  assert.ok(urls.includes('https://registry.npmjs.org/lodash'));
  assert.ok(urls.includes('https://api.osv.dev/v1/querybatch'));
  assert.ok(urls.every((u) => u.startsWith('https://registry.npmjs.org/') || u.startsWith('https://api.osv.dev/v1/')), urls.join('\n'));
  assert.match(res.notes.join('\n'), /vulnerability check failed/);
});

test('mock: an override that is not an http(s) URL is ignored', async () => {
  const urls: string[] = [];
  const refuse = (): typeof fetch => async (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    throw new Error('offline');
  };
  await withEnvAndFetch({ PKG_GUARD_OSV_URL: 'file:///etc', PKG_GUARD_REGISTRY_NPM: ' ' }, refuse, scanFixture);
  assert.ok(urls.length > 0);
  assert.ok(urls.every((u) => u.startsWith('https://registry.npmjs.org/') || u.startsWith('https://api.osv.dev/v1/')), urls.join('\n'));
});

test('mock: an override that is not on a loopback address is ignored', async () => {
  for (const url of ['https://mock.example.com/osv/v1', 'http://localhost.example.com', 'http://127.0.0.1@mock.example.com', 'http://10.0.0.5:4873']) {
    const urls: string[] = [];
    const refuse = (): typeof fetch => async (input) => {
      urls.push(input instanceof Request ? input.url : String(input));
      throw new Error('offline');
    };
    await withEnvAndFetch({ PKG_GUARD_OSV_URL: url, PKG_GUARD_REGISTRY_NPM: url }, refuse, scanFixture);
    assert.ok(urls.length > 0);
    assert.ok(urls.every((u) => u.startsWith('https://registry.npmjs.org/') || u.startsWith('https://api.osv.dev/v1/')), urls.join('\n'));
  }
});

test('mock: an OSV query with no recording is an error, not "no advisories"', async () => {
  const mock = await startMockServer({ fixtureDir: fixture });
  try {
    const body = JSON.stringify({ queries: [{ package: { name: 'not-recorded', ecosystem: 'npm' }, version: '1.0.0' }] });
    const res = await fetch(`${mock.env.PKG_GUARD_OSV_URL}/querybatch`, { method: 'POST', body });
    assert.equal(res.status, 404);
    assert.deepEqual(mock.misses, ['osv query npm:not-recorded@1.0.0']);
  } finally {
    await mock.close();
  }
});

test('mock: a failed re-recording leaves the old recordings as they were', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-record-'));
  const down = http.createServer((_, res) => res.writeHead(503).end());
  await new Promise<void>((resolve) => down.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(down.address() as AddressInfo).port}`;
  try {
    fs.cpSync(fixture, dir, { recursive: true });
    const queries = path.join(dir, 'recorded/osv/queries.json');
    const before = fs.readFileSync(queries, 'utf8');
    await assert.rejects(recordFixture(dir, { engine: { handle, adapterForManifest }, upstream: { osv: url, npm: url } }), /recording failed/);
    assert.equal(fs.readFileSync(queries, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['project', 'recorded']);
  } finally {
    down.closeAllConnections();
    down.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mock: re-recording a project with no manifest keeps the old recordings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-record-'));
  try {
    fs.cpSync(path.join(fixture, 'recorded'), path.join(dir, 'recorded'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'project'));
    await assert.rejects(recordFixture(dir, { engine: { handle, adapterForManifest } }), /no manifest found/);
    assert.ok(fs.existsSync(path.join(dir, 'recorded/osv/queries.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mock: the server starts from a node script given a fixture directory and prints its URL and environment', async () => {
  const child = spawn(process.execPath, [path.join(repo, 'scripts/mock-server.js'), fixture], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf8');
        if (out.includes('\n')) resolve(out.slice(0, out.indexOf('\n')));
      });
      child.once('exit', (code) => reject(new Error(`mock server exited with ${code}`)));
    });
    const { url, env } = JSON.parse(line);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(env, {
      PKG_GUARD_OSV_URL: `${url}/osv/v1`,
      PKG_GUARD_REGISTRY_NPM: `${url}/registry/npm`,
      PKG_GUARD_REGISTRY_PACKAGIST: `${url}/registry/packagist`,
      PKG_GUARD_EOL_URL: `${url}/eol`,
      PKG_GUARD_REGISTRY_CRATES_IO: `${url}/registry/crates`,
      PKG_GUARD_REGISTRY_DOCKER: `${url}/registry/docker`,
      PKG_GUARD_REGISTRY_GO: `${url}/registry/go`,
      PKG_GUARD_REGISTRY_PUB: `${url}/registry/pub`,
      PKG_GUARD_REGISTRY_PYPI: `${url}/registry/pypi`,
    });
    const packument: any = await (await fetch(`${env.PKG_GUARD_REGISTRY_NPM}/querystring`)).json();
    assert.match(packument.versions['0.2.0'].deprecated, /./);
    const advisory: any = await (await fetch(`${env.PKG_GUARD_OSV_URL}/vulns/GHSA-35jh-r3h4-6jhm`)).json();
    assert.equal(advisory.id, 'GHSA-35jh-r3h4-6jhm');
    assert.equal((await fetch(`${url}/registry/npm/not-recorded`)).status, 404);
  } finally {
    child.kill();
  }
});

test('mock: a recorded advisory keeps no `details` prose, only its first line when it has no summary', () => {
  const details = 'First line.\nhttp://user:example@host is quoted here.';
  assert.deepEqual(trimAdvisory({ id: 'A', summary: 'S', details }), { id: 'A', summary: 'S' });
  assert.deepEqual(trimAdvisory({ id: 'B', details }), { id: 'B', details: 'First line.' });
  assert.deepEqual(trimAdvisory({ id: 'C' }), { id: 'C' });
});
