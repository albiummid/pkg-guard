#!/usr/bin/env node
// Dev-only mock of OSV.dev, the package registries and the end-of-life API, serving recorded fixture files. Used by the sidecar tests, the IDE
// end-to-end runs and media capture: point the sidecar at it through the environment variables in `env` (PKG_GUARD_OSV_URL,
// PKG_GUARD_REGISTRY_<ECOSYSTEM>, PKG_GUARD_EOL_URL), which a sidecar spawned by either IDE inherits from the IDE's process.
//
//   node scripts/mock-server.js <fixtureDir>... [--port N] [--host H] [--log-requests]
//       Serves the recordings and prints one JSON line, {"url":...,"env":{...}}, then runs until it is stopped.
//   node scripts/mock-server.js record <fixtureDir>
//       Re-records a fixture from the real OSV.dev and registries by scanning every manifest under <fixtureDir>/project with the
//       compiled engine (run `pnpm cli core compile` first). See src/test/fixtures/mock/README.md.
//
// A fixture directory holds the project and its recordings:
//   project/...                          the manifests and lockfiles that are scanned
//   record.json                          optional; {"report": true} also records what an upgrade report asks for
//   recorded/osv/queries.json            {"<ecosystem>": {"<name>@<version>": ["<advisory id>", ...]}}; "<name>@" is the query with no version
//   recorded/osv/vulns/<id>.json         an advisory, as GET /v1/vulns/<id> returns it, without its `details` prose
//   recorded/registry/npm/<name>.json    an abbreviated npm packument (only the fields the engine reads); scoped names nest: @scope/name.json
//   recorded/registry/packagist/<vendor>/<package>.json   a package's Packagist metadata, minified, only the fields the engine reads
//   recorded/registry/<prefix>/...       what the registries of scripts/mock-registries/ answer, as each file says
//   recorded/registry/docker/...         written by hand: Docker Hub's tag lists and digests
//   recorded/eol/<product>.json          a product's release cycles, as endoflife.date returns them, only the fields the engine reads
// Anything not recorded is answered with a 404 and listed in `misses`, so a test can fail on it. That includes an OSV query:
// it is never answered as "no advisories", which would read as a safe package.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

/** The registries with a file of their own, one per scripts/mock-registries/*.js. */
const REGISTRIES = fs.readdirSync(path.join(__dirname, 'mock-registries')).filter((f) => f.endsWith('.js')).sort().map((f) => require(`./mock-registries/${f}`));
const UPSTREAM = { osv: 'https://api.osv.dev/v1', npm: 'https://registry.npmjs.org', packagist: 'https://repo.packagist.org', eol: 'https://endoflife.date/api/v1', ...Object.fromEntries(REGISTRIES.map((r) => [r.prefix, r.upstream])) };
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

/** Fields of a Packagist version entry the engine reads; the rest (dist, authors, funding) is dropped when recording. */
const PACKAGIST_FIELDS = ['name', 'version', 'abandoned', 'require', 'replace', 'conflict', 'source', 'homepage'];

/**
 * A package's metadata as it is recorded: the fields above, still in Composer's minified form (each entry lists what differs
 * from the one before it, "__unset" removes a key). Branch builds are left out.
 */
function trimPackagist(j) {
  const [name, list] = Object.entries(j.packages ?? {})[0] ?? [];
  let full = {};
  let kept = {};
  const out = [];
  for (const diff of list ?? []) {
    full = { ...full, ...diff };
    for (const [k, v] of Object.entries(diff)) if (v === '__unset') delete full[k];
    if (/^dev-|-dev$/i.test(full.version)) continue;
    const entry = Object.fromEntries(PACKAGIST_FIELDS.filter((k) => full[k] !== undefined).map((k) => [k, k === 'source' ? { url: full.source.url } : full[k]]));
    const changed = Object.fromEntries(Object.entries(entry).filter(([k, v]) => JSON.stringify(kept[k]) !== JSON.stringify(v)));
    for (const k of Object.keys(kept)) if (entry[k] === undefined) changed[k] = '__unset';
    out.push(changed);
    kept = entry;
  }
  return { minified: 'composer/2.0', packages: { [name]: out } };
}

/** A product's release cycles, only the fields the engine reads. */
function trimEol(j) {
  const releases = (j.result?.releases ?? []).map(({ name, isEol, eolFrom }) => ({ name, isEol, eolFrom }));
  return { result: { name: j.result?.name, releases } };
}

/**
 * An advisory as it is recorded: without its `details` prose, which can quote example credentials that secret scanners flag.
 * The engine reads only its first line, and only for an advisory with no `summary`, so that line is all that is ever kept.
 */
function trimAdvisory(advisory) {
  const { details, ...rest } = advisory;
  return rest.summary || !details ? rest : { ...rest, details: details.split('\n')[0] };
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Starts the mock server. `fixtureDirs` are searched in order for each recording. With `record`, requests are forwarded to the
 * real endpoints (`upstream`) instead and their replies saved into the first fixture directory's recordings folder; every
 * upstream request that fails is listed in `failures`.
 * Resolves to { url, env, requests, misses, failures, close }.
 */
async function startMockServer({ fixtureDirs, fixtureDir, port = 0, host = '127.0.0.1', record = false, upstream = UPSTREAM, logRequests = false } = {}) {
  const dirs = (fixtureDirs ?? [fixtureDir]).filter(Boolean).map((d) => recordedDir(path.resolve(d)));
  if (!dirs.length) throw new Error('startMockServer needs a fixture directory');
  const requests = [];
  const misses = [];
  const failures = [];
  let active = 0;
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
  const send = (res, status, body, type = 'application/json', headers) => {
    res.writeHead(status, { 'content-type': type, ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  async function upstreamJson(url, init, text = false) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await (text ? r.text() : r.json());
    } catch (e) {
      failures.push(`${url}: ${e.message}`);
      throw e;
    }
  }

  async function querybatch(body) {
    const batch = JSON.parse(body).queries ?? [];
    if (!record) {
      let unrecorded = false;
      const results = batch.map((q) => {
        const eco = q?.package?.ecosystem;
        const ids = queries[eco]?.[queryKey(q)];
        if (!ids) {
          miss(`osv query ${eco}:${queryKey(q)}`);
          unrecorded = true;
        }
        return ids?.length ? { vulns: ids.map((id) => ({ id })) } : {};
      });
      return unrecorded ? undefined : { results };
    }
    // one upstream batch, then every further result page per query, so a recording never holds a page token
    const up = await upstreamJson(`${upstream.osv}/querybatch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ queries: batch }) });
    const results = [];
    for (const [k, q] of batch.entries()) {
      const ids = (up.results?.[k]?.vulns ?? []).map((v) => v.id);
      let token = up.results?.[k]?.next_page_token;
      while (token) {
        const next = await upstreamJson(`${upstream.osv}/querybatch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ queries: [{ ...q, page_token: token }] }) });
        ids.push(...(next.results?.[0]?.vulns ?? []).map((v) => v.id));
        token = next.results?.[0]?.next_page_token;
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
      const up = trimAdvisory(await upstreamJson(`${upstream.osv}/vulns/${encodeURIComponent(id)}`));
      writeJson(path.join(dirs[0], 'osv', 'vulns', `${id}.json`), up);
      return up;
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
      const url = `${upstream.npm}/${name.replace('/', '%2f')}${latest ? '/latest' : ''}`;
      const up = await upstreamJson(url, latest ? {} : { headers: { accept: 'application/vnd.npm.install-v1+json' } });
      const body = latest ? up : trimPackument(up);
      writeJson(path.join(dirs[0], ...rel), body);
      return body;
    }
    const file = find(...rel);
    if (!file) miss(`npm ${latest ? 'latest manifest' : 'packument'} ${name}`);
    return file ? readJson(file) : undefined;
  }

  /** A recording of one upstream document: read back, or fetched, trimmed and saved while recording. */
  async function document(rel, url, trim, what, text = false) {
    if (record) {
      const up = await upstreamJson(url(), undefined, text);
      const body = trim ? trim(up) : up;
      // one line each: they are data, and indented they would be several times as large
      fs.mkdirSync(path.dirname(path.join(dirs[0], ...rel)), { recursive: true });
      fs.writeFileSync(path.join(dirs[0], ...rel), text ? body : `${JSON.stringify(body)}\n`);
      return body;
    }
    const file = find(...rel);
    if (!file) miss(what);
    return file ? (text ? fs.readFileSync(file, 'utf8') : readJson(file)) : undefined;
  }

  /** A segment of a recording's path that cannot leave the recordings folder (Go escapes capitals with "!"). */
  const safeSegment = (s) => /^[\w.@!+~-]+$/.test(s) && s !== '.' && s !== '..';

  /** A request below /registry/<prefix> of a registry in mock-registries/. */
  async function registered(registry, rest) {
    for (const route of registry.routes) {
      const m = route.pattern.exec(rest);
      const rel = m && route.file(m);
      if (!rel || !rel.every(safeSegment)) continue;
      const body = await document(['registry', registry.prefix, ...rel], () => route.url(upstream[registry.prefix] ?? registry.upstream, m), route.trim, `${registry.prefix} ${rest}`, route.text);
      return { body, type: route.text ? 'text/plain; charset=utf-8' : 'application/json', headers: body && route.headers?.(body) };
    }
    miss(`${registry.prefix} ${rest}`);
    return { body: undefined };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    requests.push(`${req.method} ${url.pathname}`);
    active++;
    if (logRequests) process.stderr.write(`[mock-server] request: ${req.method} ${url.pathname}\n`);
    res.once('close', () => active--);
    try {
      let m;
      if (req.method === 'POST' && url.pathname === '/osv/v1/querybatch') {
        const d = await querybatch(await readBody(req));
        return d ? send(res, 200, d) : send(res, 404, { error: 'query not recorded' });
      }
      if (req.method === 'GET' && (m = /^\/osv\/v1\/vulns\/([^/]+)$/.exec(url.pathname))) {
        const d = await vuln(decodeURIComponent(m[1]));
        return d ? send(res, 200, d) : send(res, 404, { code: 5, message: 'Bug not found.' });
      }
      if (req.method === 'GET' && (m = /^\/registry\/npm\/(.+)$/.exec(url.pathname))) {
        const d = await npmRegistry(m[1]);
        return d ? send(res, 200, d) : send(res, 404, { error: 'Not found' });
      }
      if (req.method === 'GET' && (m = /^\/registry\/packagist\/p2\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\.json$/.exec(url.pathname)) && safeName(m[1]) && safeName(m[2])) {
        const [, vendor, name] = m;
        const d = await document(['registry', 'packagist', vendor, `${name}.json`], () => `${upstream.packagist}/p2/${vendor}/${name}.json`, trimPackagist, `Packagist package ${vendor}/${name}`);
        return d ? send(res, 200, d) : send(res, 404, { error: 'Not found' });
      }
      if (req.method === 'GET' && (m = /^\/eol\/products\/([\w-]+)$/.exec(url.pathname))) {
        const product = m[1];
        const d = await document(['eol', `${product}.json`], () => `${upstream.eol}/products/${product}`, trimEol, `end-of-life product ${product}`);
        return d ? send(res, 200, d) : send(res, 404, { error: 'Not found' });
      }
      const registry = req.method === 'GET' || req.method === 'HEAD' ? REGISTRIES.find((r) => url.pathname.startsWith(`/registry/${r.prefix}/`)) : undefined;
      if (registry) {
        const { body, type, headers } = await registered(registry, decodeURIComponent(url.pathname.slice(`/registry/${registry.prefix}`.length)));
        return body === undefined ? send(res, 404, { error: 'Not found' }) : send(res, 200, body, type, headers);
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
    env: {
      PKG_GUARD_OSV_URL: `${base}/osv/v1`,
      PKG_GUARD_REGISTRY_NPM: `${base}/registry/npm`,
      PKG_GUARD_REGISTRY_PACKAGIST: `${base}/registry/packagist`,
      PKG_GUARD_EOL_URL: `${base}/eol`,
      ...Object.fromEntries(REGISTRIES.map((r) => [r.env, `${base}/registry/${r.prefix}`])),
    },
    requests,
    misses,
    failures,
    pending: () => active,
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

/**
 * Re-records `fixtureDir`: scans every manifest under its project folder through the mock in record mode, into a temporary
 * folder that replaces `recorded/` only when every upstream request succeeded. A failed run leaves the old recordings as they
 * were. `engine` and `upstream` default to the compiled engine and the real endpoints.
 */
async function recordFixture(fixtureDir, { engine = compiledEngine(), upstream = UPSTREAM } = {}) {
  const { handle, adapterForManifest } = engine;
  const root = path.resolve(fixtureDir);
  const project = path.join(root, 'project');
  const manifests = fs.readdirSync(project, { recursive: true }).map(String).filter((f) => !/node_modules|vendor[\\/]/.test(f) && adapterForManifest(f));
  if (!manifests.length) throw new Error(`recording failed, no manifest found under ${project}`);
  const staging = fs.mkdtempSync(path.join(root, '.recording-'));
  let mock;
  let saved;
  try {
    mock = await startMockServer({ fixtureDir: staging, record: true, upstream });
    saved = Object.fromEntries(Object.keys(mock.env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, mock.env);
    const settings = { ...RECORD_SETTINGS, registry: upstream.npm };
    for (const rel of manifests) {
      const pkgFile = path.join(project, rel);
      await handle(JSON.stringify({ id: 0, method: 'clearCache' }));
      const r = JSON.parse(await handle(JSON.stringify({ id: 1, method: 'scan', params: { text: fs.readFileSync(pkgFile, 'utf8'), pkgFile, settings } })));
      if (r.error) throw new Error(`${rel}: ${r.error}`);
      if (mock.pending()) throw new Error('recording failed, the scan gave up on a request that was still running');
      if (mock.failures.length) throw new Error(`recording failed, the old recordings are unchanged:\n${mock.failures.join('\n')}`);
      process.stdout.write(`recorded ${rel}: ${r.result.findings.length} findings, notes: ${JSON.stringify(r.result.notes)}\n`);
      // the Compatibility check asks for more than a scan does
      if (readJson(path.join(root, 'record.json'))?.report) {
        const report = JSON.parse(await handle(JSON.stringify({ id: 2, method: 'upgradeReport', params: { text: fs.readFileSync(pkgFile, 'utf8'), pkgFile, settings } })));
        if (report.error) throw new Error(`${rel}: ${report.error}`);
        if (mock.pending() || mock.failures.length) throw new Error(`recording failed, the old recordings are unchanged:\n${mock.failures.join('\n')}`);
      }
    }
    const recorded = path.join(root, 'recorded');
    fs.rmSync(recorded, { recursive: true, force: true });
    fs.renameSync(staging, recorded);
  } finally {
    for (const [k, v] of Object.entries(saved ?? {})) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await mock?.close();
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The engine as built into dist/, which a recording scans with. */
function compiledEngine() {
  const dist = path.resolve(__dirname, '..', 'dist');
  if (!fs.existsSync(path.join(dist, 'server.js'))) throw new Error('dist/server.js is missing: run `pnpm cli core compile` first');
  return { handle: require(path.join(dist, 'server.js')).handle, adapterForManifest: require(path.join(dist, 'ecosystems', 'registry')).adapterForManifest };
}

module.exports = { startMockServer, recordFixture, trimAdvisory };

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
    const flag = args.indexOf('--log-requests');
    if (flag >= 0) args.splice(flag, 1);
    const port = Number(opt('--port') ?? 0);
    const host = opt('--host') ?? '127.0.0.1';
    if (!args.length || args.some((a) => a.startsWith('--'))) throw new Error(usage);
    const mock = await startMockServer({ fixtureDirs: args, port, host, logRequests: flag >= 0 });
    process.stdout.write(`${JSON.stringify({ url: mock.url, env: mock.env })}\n`);
    const stop = () => void mock.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  })().catch((e) => {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
    process.exit(1);
  });
}
