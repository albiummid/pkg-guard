#!/usr/bin/env node
// Live smoke test (pnpm cli smoke, run nightly by .github/workflows/smoke.yml): scans each showcase project through the built
// sidecar against the real OSV.dev and registries, to learn when an upstream API changes.
//
// Live data moves (new versions, new advisories), so nothing here names a version, an advisory or a count. A problem is a scan
// that reports it could not finish, or one that lost something old published data guarantees: registry versions for every
// dependency, a Vulnerability with a Fix for the old dependency, a newer version of the outdated one.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const showcases = require('./showcases.json');

const root = path.resolve(__dirname, '..');
const sidecarFile = path.join(root, 'dist', 'sidecar', 'server.js');
const RETRY_AFTER_MS = 90_000;
const SCAN_TIMEOUT_MS = 5 * 60_000;

const SETTINGS = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: false,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [],
};

/** What a showcase project guarantees beyond what scripts/showcases.json names (`vulnerable`, and `compat` which is outdated). */
const EXPECTED_KINDS = {
  npm: ['transitive', 'deprecated'],
};

/** Projects for ecosystems that have no showcase yet; a showcase entry of the same ecosystem takes over. */
const SMOKE_ONLY = {
  // The Laravel project the sidecar tests use. Not in showcases.json: the IDEs cannot open a composer.json yet.
  Packagist: {
    manifest: 'composer.json',
    dir: path.join(root, 'src', 'test', 'fixtures', 'mock', 'composer', 'project'),
    vulnerable: 'guzzlehttp/guzzle',
    outdated: 'guzzlehttp/guzzle',
    kinds: ['transitive', 'deprecated'],
    // said on every scan of a Composer project
    expectedNotes: [/in preview/, /no way to pin/],
  },
  Pub: {
    manifest: 'pubspec.yaml',
    dir: path.join(root, 'src', 'test', 'fixtures', 'mock', 'pub', 'project'),
    vulnerable: 'archive',
    outdated: 'oauth2',
    kinds: ['transitive', 'deprecated'],
    expectedNotes: [/in preview/],
  },
  'crates.io': {
    manifest: 'Cargo.toml',
    files: { 'Cargo.toml': '[package]\nname = "smoke"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1.0.100"\n', 'Cargo.lock': 'version = 3\n\n[[package]]\nname = "serde"\nversion = "1.0.100"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n' },
    outdated: 'serde',
    expectedNotes: [/in preview/],
  },
  Go: {
    manifest: 'go.mod',
    files: { 'go.mod': 'module example.com/smoke\n\ngo 1.21\n\nrequire (\n\tgithub.com/golang/protobuf v1.5.0\n\tgolang.org/x/text v0.3.0\n)\n' },
    vulnerable: 'golang.org/x/text',
    // another module: the Update of a vulnerable one is its Fix, not a separate suggestion
    outdated: 'github.com/golang/protobuf',
    // the workspace is not trusted and nothing is indirect, so only the preview note is expected
    expectedNotes: [/in preview/],
  },
  PyPI: {
    manifest: 'requirements.txt',
    files: { 'requirements.txt': 'requests==2.19.0\nsix==1.10.0\n' },
    vulnerable: 'requests',
    // another package: the Update of a vulnerable one is its Fix, not a separate suggestion
    outdated: 'six',
    expectedNotes: [/in preview/],
  },
  // No vulnerabilities: those come from a locally installed image scanner, not from an upstream API.
  // An old release line, so newer tags exist; its tag moves by design, so the scan looks up its digest.
  docker: {
    manifest: 'Dockerfile',
    files: { Dockerfile: 'FROM node:18-alpine\n' },
    outdated: 'node',
    digest: true,
    expectedNotes: [/in preview/],
    settings: { enableVulnerabilities: false },
  },
};

/** One project per ecosystem: the showcases, then the smoke-only ones. */
function projects() {
  const out = { ...SMOKE_ONLY };
  // the other showcases are end-to-end projects; SMOKE_ONLY holds what the live check of their ecosystems scans
  for (const [ecosystem, s] of Object.entries(showcases).filter(([, x]) => x.media === 'yes')) {
    out[ecosystem] = {
      manifest: s.manifest,
      dir: path.join(root, 'src', 'test', 'fixtures', 'mock', s.fixture, 'project'),
      vulnerable: s.vulnerable,
      outdated: s.compat,
      kinds: EXPECTED_KINDS[ecosystem],
    };
  }
  return out;
}

/** What is wrong with the sidecar's reply to the scan of `project`; empty when the upstream services answered as expected. */
function problemsOf(ecosystem, project, reply) {
  if (reply.error !== undefined) return [`the scan failed: ${reply.error}`];
  const r = reply.result;
  const problems = r.notes.filter((n) => !project.expectedNotes?.some((e) => e.test(n))).map((n) => `the scan noted: ${n}`);
  if (r.ecosystem !== ecosystem) problems.push(`read as ${r.ecosystem}, not ${ecosystem}`);
  if (!r.entries.length) problems.push('no dependencies were read from the manifest');
  // a registry lookup that fails leaves no note, only no data
  for (const { name } of r.entries) if (!r.info[name]?.versions.length) problems.push(`no registry versions for ${name}`);
  const finding = (name, kind) => r.findings.find((f) => f.entry.name === name && f.kind === kind);
  const fixable = (f) => f?.fixes.some((x) => x.type === 'setVersion');
  if (project.vulnerable) {
    if (r.source !== 'osv') problems.push(`advisories came from "${r.source}", not OSV.dev`);
    if (!fixable(finding(project.vulnerable, 'vuln'))) problems.push(`no vulnerability with a version Fix for ${project.vulnerable}`);
  }
  if (project.outdated && !(r.newer[project.outdated]?.length && fixable(finding(project.outdated, 'outdated')))) {
    problems.push(`no Update for ${project.outdated}`);
  }
  for (const kind of project.kinds ?? []) if (!r.findings.some((f) => f.kind === kind)) problems.push(`no "${kind}" Finding`);
  if (project.digest && !r.findings.some((f) => f.fixes.some((x) => /@sha256:[a-f0-9]{64}$/.test(x.range ?? '')))) {
    problems.push('no digest was read from the registry');
  }
  return problems;
}

/** The environment of the sidecar: the public endpoints, with no registry or credentials from the machine's own configuration. */
function sidecarEnv(home) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(PKG_GUARD_|npm_config_)/i.test(key)) delete env[key];
  return { ...env, NPM_CONFIG_USERCONFIG: path.join(home, 'npmrc'), DOCKER_CONFIG: path.join(home, 'docker') };
}

/** Scans a copy of `project` in a fresh sidecar process (so a retry starts with no cached failure) and resolves to its reply. */
async function scanLive(project) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-smoke-'));
  try {
    const dir = path.join(work, 'project');
    if (project.dir) fs.cpSync(project.dir, dir, { recursive: true });
    else fs.mkdirSync(dir);
    for (const [name, text] of Object.entries(project.files ?? {})) fs.writeFileSync(path.join(dir, name), text);
    const pkgFile = path.join(dir, project.manifest);
    const params = { text: fs.readFileSync(pkgFile, 'utf8'), pkgFile, settings: { ...SETTINGS, ...project.settings } };
    const child = spawn(process.execPath, [sidecarFile], { env: sidecarEnv(work), stdio: ['pipe', 'pipe', 'inherit'], timeout: SCAN_TIMEOUT_MS });
    const lines = [];
    readline.createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
    const closed = new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
    // stdin stays open until the reply arrives: once it closes, the sidecar only waits a few seconds
    child.stdout.on('data', (chunk) => { if (chunk.includes('\n')) child.stdin.end(); });
    child.stdin.write(`${JSON.stringify({ id: 1, method: 'scan', params })}\n`);
    const code = await closed;
    return lines.length ? JSON.parse(lines[0]) : { error: `the sidecar exited (${code ?? 'timed out'}) without a reply` };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Scans every project, or those of `ecosystems`. Returns the exit code: 1 when a project still has problems after one retry. */
async function main(ecosystems) {
  const all = projects();
  const unknown = ecosystems.filter((e) => !all[e]);
  if (unknown.length) throw new Error(`No smoke project for ${unknown.join(', ')}. Ecosystems: ${Object.keys(all).join(', ')}.`);
  if (!fs.existsSync(sidecarFile)) throw new Error('The sidecar is not built. Run "pnpm cli core build:server" first.');
  let failed = 0;
  for (const ecosystem of ecosystems.length ? ecosystems : Object.keys(all)) {
    const attempt = async () => problemsOf(ecosystem, all[ecosystem], await scanLive(all[ecosystem]));
    let problems = await attempt();
    if (problems.length) {
      console.log(`${ecosystem}: retrying in ${RETRY_AFTER_MS / 1000} s after:\n  ${problems.join('\n  ')}`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
      problems = await attempt();
    }
    console.log(problems.length ? `FAIL ${ecosystem}:\n  ${problems.join('\n  ')}` : `ok ${ecosystem}`);
    if (problems.length) failed++;
  }
  return failed ? 1 : 0;
}

module.exports = { main, projects, problemsOf };
