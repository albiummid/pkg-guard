#!/usr/bin/env node
// Dev-only mock of OSV.dev and the package registries, serving recorded fixture files. Used by the sidecar tests, the IDE
// end-to-end runs and media capture: point the sidecar at it through the environment variables in `env` (PKG_GUARD_OSV_URL,
// PKG_GUARD_REGISTRY_<ECOSYSTEM>), which a sidecar spawned by either IDE inherits from the IDE's process.
//
//   node scripts/mock-server.js <fixtureDir>... [--port N] [--host H]
//       Serves the recordings and prints one JSON line, {"url":...,"env":{...}}, then runs until it is stopped.
//   node scripts/mock-server.js record <fixtureDir>
//       Re-records a fixture from the real OSV.dev and registries by scanning every manifest under <fixtureDir>/project with the
//       compiled engine (run `pnpm cli core compile` first). See src/test/fixtures/mock/README.md.
//
// A fixture directory holds the project and its recordings:
//   project/...                          the manifests and lockfiles that are scanned
//   recorded/osv/queries.json            {"<ecosystem>": {"<name>@<version>": ["<advisory id>", ...]}}; "<name>@" is the query with no version
//   recorded/osv/vulns/<id>.json         an advisory, as GET /v1/vulns/<id> returns it
//   recorded/registry/npm/<name>.json    an abbreviated npm packument (only the fields the engine reads); scoped names nest: @scope/name.json
// Anything not recorded is answered as unknown (no advisories, 404) and listed in `misses`, so a test can fail on it.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const UPSTREAM = { osv: 'https://api.osv.dev/v1', npm: 'https://registry.npmjs.org' };
/** Fields of an npm version manifest the engine reads; the rest (tarballs, integrity, scripts) is dropped when recording. */
const NPM_VERSION_FIELDS = ['name', 'version', 'deprecated', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'engines'];

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
/** The recordings folder of a fixture directory (its `recorded/` folder, or the directory itself). */
const recordedDir = (dir) => (fs.existsSync(path.join(dir, 'recorded')) ? path.join(dir, 'recorded') : dir);
/** A package name as a relative path under a recordings folder, or undefined when it could escape it. */
const safeName = (name) => (/^(@[\w.-]+\/)?[\w.-]+$/.test(name) && !name.split('/').some((p) => p === '..' || p === '.') ? name : undefined);
const queryKey = (q) => `${q?.package?.name}@${q?.version ?? ''}`;

function trimPackument(j) {
  const versions = {};
  for (const [v, m] of Object.entries(j.versions ?? {})) {
    versions[v] = Object.fromEntries(NPM_VERSION_FIELDS.filter((k) => m?.[k] !== undefined).map((k) => [k, m[k]]));
  }
  return { name: j.name, 'dist-tags': j['dist-tags'], modified: j.modified, versions };
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Starts the mock server. `fixtureDirs` are searched in order for each recording. With `record`, requests are forwarded to the
 * real endpoints instead and their replies saved into the first fixture directory's recordings folder.
 * Resolves to { url, env, requests, misses, close }.
 */
async function startMockServer({ fixtureDirs, fixtureDir, port = 0, host = '127.0.0.1', record = false } = {}) {
  const dirs = (fixtureDirs ?? [fixtureDir]).filter(Boolean).map((d) => recordedDir(path.resolve(d)));
  if (!dirs.length) throw new Error('startMockServer needs a fixture directory');
  const requests = [];
  const misses = [];
  /** recorded OSV query results per ecosystem, merged over the fixture directories (the first one wins) */
  const queries = {};
  for (const d of [...dirs].reverse()) {
    for (const [eco, byKey] of Object.entries(readJson(path.join(d, 'osv', 'queries.json')) ?? {})) queries[eco] = { ...queries[eco], ...byKey };
  }
  const find = (...rel) => dirs.map((d) => path.join(d, ...rel)).find((f) => fs.existsSync(f));
  const miss = (what) => {
    misses.push(what);
    process.stderr.write(`[mock-server] not recorded: ${what}\n`);
  };
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  async function upstreamJson(url, init) {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(60000) });
    return { status: r.status, json: r.ok ? await r.json() : undefined };
  }

  async function querybatch(body) {
    const batch = JSON.parse(body).queries ?? [];
    if (!record) {
      return {
        results: batch.map((q) => {
          const eco = q?.package?.ecosystem;
          const ids = queries[eco]?.[queryKey(q)];
          if (!ids) miss(`osv query ${eco}:${queryKey(q)}`);
          return ids?.length ? { vulns: ids.map((id) => ({ id })) } : {};
        }),
      };
    }
    // one upstream batch, then every further result page per query, so a recording never holds a page token
    const up = await upstreamJson(`${UPSTREAM.osv}/querybatch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ queries: batch }) });
    if (!up.json) throw new Error(`OSV ${up.status}`);
    const results = [];
    for (const [k, q] of batch.entries()) {
      const ids = (up.json.results?.[k]?.vulns ?? []).map((v) => v.id);
      let token = up.json.results?.[k]?.next_page_token;
      while (token) {
        const next = await upstreamJson(`${UPSTREAM.osv}/querybatch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ queries: [{ ...q, page_token: token }] }) });
        ids.push(...(next.json?.results?.[0]?.vulns ?? []).map((v) => v.id));
        token = next.json?.results?.[0]?.next_page_token;
      }
      const eco = q?.package?.ecosystem;
      queries[eco] = { ...queries[eco], [queryKey(q)]: ids };
      results.push(ids.length ? { vulns: ids.map((id) => ({ id })) } : {});
    }
    writeJson(path.join(dirs[0], 'osv', 'queries.json'), Object.fromEntries(Object.entries(queries).map(([e, byKey]) => [e, Object.fromEntries(Object.entries(byKey).sort(([a], [b]) => a.localeCompare(b)))])));
    return { results };
  }

  async function vuln(id) {
    if (!/^[\w.:-]+$/.test(id)) return undefined;
    if (record) {
      const up = await upstreamJson(`${UPSTREAM.osv}/vulns/${encodeURIComponent(id)}`);
      if (up.json) writeJson(path.join(dirs[0], 'osv', 'vulns', `${id}.json`), up.json);
      return up.json;
    }
    const file = find('osv', 'vulns', `${id}.json`);
    if (!file) miss(`osv advisory ${id}`);
    return file ? readJson(file) : undefined;
  }

  /** npm: GET /<name> (the packument) and GET /<name>/latest, with a scoped name's slash sent as %2f. */
  async function npmRegistry(rest) {
    const m = /^(.+?)(\/latest)?$/.exec(decodeURIComponent(rest));
    const name = m && safeName(m[1]);
    if (!name) return undefined;
    const latest = !!m[2];
    const rel = latest ? ['registry', 'npm', name, 'latest.json'] : ['registry', 'npm', `${name}.json`];
    if (record) {
      const url = `${UPSTREAM.npm}/${name.replace('/', '%2f')}${latest ? '/latest' : ''}`;
      const up = await upstreamJson(url, latest ? {} : { headers: { accept: 'application/vnd.npm.install-v1+json' } });
      if (!up.json) return undefined;
      const body = latest ? up.json : trimPackument(up.json);
      writeJson(path.join(dirs[0], ...rel), body);
      return body;
    }
    const file = find(...rel);
    if (!file) miss(`npm ${latest ? 'latest manifest' : 'packument'} ${name}`);
    return file ? readJson(file) : undefined;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    requests.push(`${req.method} ${url.pathname}`);
    try {
      let m;
      if (req.method === 'POST' && url.pathname === '/osv/v1/querybatch') return send(res, 200, await querybatch(await readBody(req)));
      if (req.method === 'GET' && (m = /^\/osv\/v1\/vulns\/([^/]+)$/.exec(url.pathname))) {
        const d = await vuln(decodeURIComponent(m[1]));
        return d ? send(res, 200, d) : send(res, 404, { code: 5, message: 'Bug not found.' });
      }
      if (req.method === 'GET' && (m = /^\/registry\/npm\/(.+)$/.exec(url.pathname))) {
        const d = await npmRegistry(m[1]);
        return d ? send(res, 200, d) : send(res, 404, { error: 'Not found' });
      }
      miss(`${req.method} ${url.pathname}`);
      send(res, 404, { error: 'not a mock endpoint' });
    } catch (e) {
      send(res, 502, { error: String(e) });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const base = `http://${host.includes(':') ? `[${host}]` : host}:${address.port}`;
  return {
    url: base,
    env: { PKG_GUARD_OSV_URL: `${base}/osv/v1`, PKG_GUARD_REGISTRY_NPM: `${base}/registry/npm` },
    requests,
    misses,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

/** Settings a recording scans with: every check on, so every lookup a test can make gets recorded. */
const RECORD_SETTINGS = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: false,
  minSeverity: 'low', auditFallback: false, registry: UPSTREAM.npm, ignoredAdvisories: [], ignoredPackages: [], trusted: false,
};

/** Re-records `fixtureDir`: clears its recordings, then scans every manifest under its project folder through the mock in record mode. */
async function recordFixture(fixtureDir) {
  const dist = path.resolve(__dirname, '..', 'dist');
  if (!fs.existsSync(path.join(dist, 'server.js'))) throw new Error('dist/server.js is missing: run `pnpm cli core compile` first');
  const { handle } = require(path.join(dist, 'server.js'));
  const { ecosystemForFile } = require(path.join(dist, 'ecosystems'));
  const root = path.resolve(fixtureDir);
  const project = path.join(root, 'project');
  fs.rmSync(path.join(root, 'recorded'), { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'recorded'), { recursive: true });
  const mock = await startMockServer({ fixtureDir: root, record: true });
  Object.assign(process.env, mock.env);
  try {
    const manifests = fs.readdirSync(project, { recursive: true }).map(String).filter((f) => !f.includes('node_modules') && ecosystemForFile(f));
    for (const rel of manifests) {
      const pkgFile = path.join(project, rel);
      await handle(JSON.stringify({ id: 0, method: 'clearCache' }));
      const r = JSON.parse(await handle(JSON.stringify({ id: 1, method: 'scan', params: { text: fs.readFileSync(pkgFile, 'utf8'), pkgFile, settings: RECORD_SETTINGS } })));
      if (r.error) throw new Error(`${rel}: ${r.error}`);
      process.stdout.write(`recorded ${rel}: ${r.result.findings.length} findings, notes: ${JSON.stringify(r.result.notes)}\n`);
    }
  } finally {
    await mock.close();
  }
}

module.exports = { startMockServer, recordFixture };

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args.splice(i, 2)[1];
  };
  const usage = 'Usage: node scripts/mock-server.js <fixtureDir>... [--port N] [--host H]\n       node scripts/mock-server.js record <fixtureDir>';
  (async () => {
    if (args[0] === 'record') {
      if (!args[1]) throw new Error(usage);
      await recordFixture(args[1]);
      return;
    }
    const port = Number(opt('--port') ?? 0);
    const host = opt('--host') ?? '127.0.0.1';
    if (!args.length || args.some((a) => a.startsWith('--'))) throw new Error(usage);
    const mock = await startMockServer({ fixtureDirs: args, port, host });
    process.stdout.write(`${JSON.stringify({ url: mock.url, env: mock.env })}\n`);
    const stop = () => void mock.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  })().catch((e) => {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
    process.exit(1);
  });
}
