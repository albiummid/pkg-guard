// Runs the in-editor tests (src/test) inside a real VS Code. Each scenario is its own VS Code launch, because trust,
// the folder and the first activation event cannot be changed from inside a running window.
// VS Code version: the minimum the extension supports (engines.vscode), or PKG_GUARD_VSCODE_VERSION (e.g. "stable").
// Usage: node scripts/test.js [scenario]
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const h = require('./e2e/harness');

const dist = path.join(h.pkgDir, 'dist');
const showcases = require('../../../scripts/showcases.json');

/** The path of an ecosystem's registry on the mock server. A showcase of a new ecosystem adds its own. */
const REGISTRY_PATHS = { npm: 'npm', Packagist: 'packagist', Pub: 'pub', 'crates.io': 'crates', Go: 'go', PyPI: 'pypi', docker: 'docker' };

/** One window for each showcase (src/test/showcase.test.ts), with its ecosystem turned on. */
const showcaseScenarios = Object.entries(showcases).map(([id, s]) => ({
  name: `showcase-${id}`,
  tests: 'showcase',
  env: { PKG_GUARD_SHOWCASE: id },
  mock: s.fixture,
  target: () => h.fixtureWorkspace(s.fixture, { ...h.mockWorkspaceSettings, [`pkgGuard.ecosystems.${s.ecosystem}.enabled`]: true }),
  // Docker's Vulnerabilities come from a local image scanner, not from OSV
  asks: [...(s.vulnerable ? ['POST /osv/v1/querybatch'] : []), `GET /registry/${REGISTRY_PATHS[s.ecosystem]}/`],
}));

const manifestJson = JSON.stringify({ name: 'pkg-guard-fixture', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } }, null, 2);

/** A throwaway workspace. node_modules exists but is empty, so the dependency is "not installed": a Finding with no network. */
function workspace(name, files) {
  const dir = h.workspace(name, files);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  return dir;
}

// registry and installAfterFix are restricted settings; the other two keep the scans offline
const workspaceSettings = JSON.stringify({
  'pkgGuard.enableVulnerabilities': false,
  'pkgGuard.enableOutdated': false,
  'pkgGuard.registry': 'http://workspace.invalid',
  'pkgGuard.installAfterFix': 'auto',
});

// A scenario's `target` is the folder or file VS Code opens. `mock` names the mock server fixture its scans are answered from
// (vulnerability and update checks on); `ui` runs Playwright checks on a second window after the in-editor tests pass.
const scenarios = [
  { name: 'workspace', target: () => workspace('workspace', { 'package.json': manifestJson, '.vscode/settings.json': workspaceSettings }) },
  { name: 'empty', target: () => workspace('empty', {}) },
  // a package.json opened on its own, with no folder
  { name: 'lone', target: () => path.join(workspace('lone', { 'package.json': JSON.stringify({ name: 'lone' }) }), 'package.json') },
  // the recorded npm fixture against the mock OSV and registry: Findings, hovers, Fixes, the sidebar and the status bar
  { name: 'findings', mock: 'npm', target: () => h.fixtureWorkspace('npm'), ui: () => require('./e2e/findings-ui').run() },
  ...showcaseScenarios,
];

/** How long one VS Code window may take before it is stopped, so that a hung window fails the run instead of blocking it. */
const LAUNCH_TIMEOUT = 5 * 60_000;

/** Stops a VS Code that did not exit, with its child processes on Windows, where killing the parent would leave them running. */
function kill(child) {
  if (process.platform === 'win32') cp.spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGKILL');
}

/** Runs VS Code to completion. Not spawnSync: the mock server answers from this process, so its event loop must keep running. */
function runVSCode(executable, args, env) {
  return new Promise((resolve) => {
    const child = cp.spawn(executable, args, { stdio: 'inherit', env });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`VS Code did not exit within ${LAUNCH_TIMEOUT / 1000} s; stopping it.`);
      kill(child);
    }, LAUNCH_TIMEOUT);
    const done = (ok) => {
      clearTimeout(timer);
      resolve(ok);
    };
    child.on('error', (e) => {
      console.error(e);
      done(false);
    });
    child.on('exit', (code) => done(code === 0 && !timedOut));
  });
}

async function launch(executable, scenario, work) {
  console.log(`\n== ${scenario.name} (VS Code ${h.vscodeVersion}) ==`);
  const mock = scenario.mock ? await h.startMock(scenario.mock) : undefined;
  try {
    const args = h.vscodeArgs({ target: scenario.target(), work, name: scenario.name, testsPath: path.join(dist, 'test', 'suite.js') });
    const passed = path.join(work, `${scenario.name}.passed`);
    let ok = await runVSCode(executable, args, h.vscodeEnv({ ...mock?.env, ...scenario.env, PKG_GUARD_SCENARIO: scenario.tests ?? scenario.name, PKG_GUARD_PASSED_FILE: passed }));
    // VS Code exits with code 0 too when its window closes in the middle of the tests
    if (ok && !fs.existsSync(passed)) {
      console.error('VS Code exited before the tests finished.');
      ok = false;
    }
    if (mock?.misses.length) {
      console.error(`The mock server had no recording for: ${mock.misses.join(', ')}`);
      h.keepLogs(work, scenario.name);
      return false;
    }
    // a scan that ignored the endpoint overrides would pass against the real services, and not be offline or deterministic
    const unused = ok && mock && (scenario.asks ?? ['POST /osv/v1/querybatch', 'GET /registry/npm/']).filter((r) => !mock.requests.some((q) => q.startsWith(r)));
    if (unused?.length) {
      console.error(`The mock server was never asked for: ${unused.join(', ')}`);
      h.keepLogs(work, scenario.name);
      return false;
    }
    if (!ok) h.keepLogs(work, scenario.name);
    if (!ok || !scenario.ui) return ok;
  } finally {
    await mock?.close();
  }
  console.log(`\n== ${scenario.name}: UI (Playwright) ==`);
  try {
    await scenario.ui();
    console.log('UI checks passed');
    return true;
  } catch (e) {
    console.error(e);
    return false;
  }
}

async function main() {
  const only = process.argv[2];
  if (only && !scenarios.some((s) => s.name === only)) throw new Error(`Unknown scenario "${only}". Scenarios: ${scenarios.map((s) => s.name).join(', ')}`);
  // the extension bundle, and the tests as one output file per source file (VS Code loads them with require)
  cp.execSync('pnpm compile', { cwd: h.pkgDir, stdio: 'inherit' });
  const tests = fs.readdirSync(path.join(h.pkgDir, 'src/test')).filter((f) => f.endsWith('.ts')).map((f) => path.join(h.pkgDir, 'src/test', f));
  esbuild.buildSync({ entryPoints: tests, outdir: path.join(dist, 'test'), platform: 'node', format: 'cjs', target: 'node24' });

  const executable = await h.vscodeExecutable();
  fs.rmSync(h.failuresDir, { recursive: true, force: true });
  const failed = [];
  try {
    const work = h.workDir();
    for (const s of scenarios.filter((s) => !only || s.name === only)) if (!(await launch(executable, s, work))) failed.push(s.name);
  } finally {
    h.removeTempDirs();
  }
  if (failed.length) {
    console.error(`\nFailed: ${failed.join(', ')}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
