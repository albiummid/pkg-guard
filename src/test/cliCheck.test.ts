// The `check` command: exit codes for findings at and below --fail-on, no findings, an invalid policy file and a missing project.
// Advisory and registry responses are stubbed through fetch, so these run offline.
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { CheckIo, EXIT, runCheck } from '../cli/check';
import { clearOsvCache } from '../sources/osv';
import { clearRegistryCache } from '../ecosystems/npm/registry';
import { sarifProblems } from './sarifStructure';

type Advisory = { id: string; severity?: string };

interface Stub {
  /** Every URL fetched, in order. */
  calls: string[];
}

/**
 * Replaces fetch for one test. `advisories` maps a package name to the Advisories OSV reports for it; the registry lists 4.17.20 and
 * 4.17.21 for lodash, so an exact 4.17.20 pin also gets an available update.
 */
type Mode = 'ok' | 'outage' | 'detail-failure' | 'paging' | 'registry-outage';

async function withStubbedNetwork<T>(advisories: Record<string, Advisory[]>, body: (stub: Stub) => Promise<T>, mode: Mode = 'ok'): Promise<T> {
  const real = globalThis.fetch;
  const stub: Stub = { calls: [] };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    stub.calls.push(url);
    if (url.endsWith('/querybatch')) {
      if (mode === 'outage') throw new TypeError('fetch failed');
      const queries: { package: { name: string } }[] = JSON.parse(init.body).queries;
      // paging: every page promises another, so the scan stops at its page limit with advisories still outstanding
      if (mode === 'paging') return json({ results: queries.map(() => ({ vulns: [], next_page_token: 'more' })) });
      return json({ results: queries.map((q) => ({ vulns: (advisories[q.package.name] ?? []).map((a) => ({ id: a.id })) })) });
    }
    const detail = /\/vulns\/(.+)$/.exec(url);
    if (detail) {
      const id = decodeURIComponent(detail[1]);
      // detail-failure: only Advisories whose id contains "broken" fail to load
      if (mode === 'detail-failure' && id.includes('broken')) return json({ error: 'unavailable' }, 500);
      const owner = Object.entries(advisories).find(([, list]) => list.some((a) => a.id === id))?.[0] ?? 'lodash';
      const advisory = Object.values(advisories).flat().find((a) => a.id === id);
      return json({
        id,
        summary: `${id} summary`,
        database_specific: advisory?.severity ? { severity: advisory.severity } : undefined,
        affected: [{ package: { name: owner, ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }] }],
      });
    }
    if (url === 'https://registry.npmjs.org/lodash') {
      if (mode === 'registry-outage') throw new TypeError('fetch failed');
      return json({ name: 'lodash', 'dist-tags': { latest: '4.17.21' }, versions: { '4.17.20': {}, '4.17.21': {} } });
    }
    return json({ error: 'not found' }, 404);
  }) as typeof fetch;
  try {
    return await body(stub);
  } finally {
    globalThis.fetch = real;
  }
}

const CRITICAL = [{ id: 'GHSA-crit-0001', severity: 'CRITICAL' }];
const HIGH = [{ id: 'GHSA-high-0001', severity: 'HIGH' }];
const MODERATE = [{ id: 'GHSA-mod-0001', severity: 'MODERATE' }];
const UNRATED = [{ id: 'GHSA-none-0001' }];

let dirs: string[] = [];
function project(dependencies: Record<string, string>, policy?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-check-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies }, null, 2));
  if (policy !== undefined) fs.writeFileSync(path.join(dir, 'pkg-guard.json'), typeof policy === 'string' ? policy : JSON.stringify(policy));
  return dir;
}

function capture(): { io: CheckIo; out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (t) => out.push(t), err: (t) => err.push(t) }, out: () => out.join('\n'), err: () => err.join('\n') };
}

const LODASH = { lodash: '4.17.20' };

beforeEach(() => {
  clearOsvCache();
  clearRegistryCache();
});
afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

test('no findings: exit 0 and says so', async () => {
  const dir = project({});
  const { io, out } = capture();
  const code = await runCheck([dir, '--fail-on', 'low'], io);
  assert.equal(code, EXIT.ok);
  assert.match(out(), /No findings in 1 package\.json\./);
});

test('a critical vulnerability at --fail-on high: exit 1 and the Finding is printed', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, out } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.findings);
    assert.match(out(), /package\.json:\d+: error vuln: lodash may be vulnerable \(version guessed from 4\.17\.20/);
    assert.match(out(), /1 finding meets --fail-on high\./);
  });
});

test('a vulnerability exactly at the threshold fails', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: HIGH }, async () => {
    assert.equal(await runCheck([dir, '--fail-on', 'high'], capture().io), EXIT.findings);
  });
});

test('a vulnerability below the threshold: exit 0, but the Finding is still printed', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: MODERATE }, async () => {
    const { io, out } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.ok);
    assert.match(out(), /warning vuln: lodash may be vulnerable/);
    assert.match(out(), /No finding meets --fail-on high\./);
  });
});

test('an unrated advisory meets every threshold, since it is never hidden for lacking a rating', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: UNRATED }, async () => {
    assert.equal(await runCheck([dir, '--fail-on', 'critical'], capture().io), EXIT.findings);
  });
});

test('without --fail-on the Findings do not change the exit code', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, out } = capture();
    assert.equal(await runCheck([dir], io), EXIT.ok);
    assert.match(out(), /error vuln/);
  });
});

test('updates and deprecations never meet --fail-on', async () => {
  const dir = project(LODASH);
  // an installed copy (node_modules) is needed for an update: a Floor version is only a guess
  fs.mkdirSync(path.join(dir, 'node_modules', 'lodash'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'lodash', 'package.json'), JSON.stringify({ name: 'lodash', version: '4.17.20' }));
  await withStubbedNetwork({}, async () => {
    const { io, out } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'low'], io), EXIT.ok);
    assert.match(out(), /info outdated: lodash: patch update available 4\.17\.20 → 4\.17\.21/);
  });
});

test('a policy file is honoured: its suppression hides the Finding, so nothing meets --fail-on', async () => {
  const dir = project(LODASH, { suppressions: [{ kind: 'advisory', id: 'GHSA-crit-0001', reason: 'not reachable' }] });
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, out } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.ok);
    assert.match(out(), /pkg-guard\.json applied/);
    assert.doesNotMatch(out(), /error vuln/);
  });
});

test('a policy minSeverity replaces the default, so a lower-severity advisory is not reported', async () => {
  const dir = project(LODASH, { minSeverity: 'critical' });
  await withStubbedNetwork({ lodash: MODERATE }, async () => {
    assert.equal(await runCheck([dir, '--fail-on', 'low'], capture().io), EXIT.ok);
  });
});

test('an invalid policy file exits 3 before anything is scanned', async () => {
  const dir = project(LODASH, { minSeverity: 'loud' });
  await withStubbedNetwork({ lodash: CRITICAL }, async (stub) => {
    const { io, err, out } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.policy);
    assert.match(err(), /pkg-guard\.json: minSeverity must be one of low, moderate, high, critical\. Nothing was checked\./);
    assert.equal(out(), '');
    assert.equal(stub.calls.length, 0, 'no advisory or registry request was made');
  });
});

test('an unreadable JSON policy file also exits 3', async () => {
  const dir = project(LODASH, '{ "minSeverity": ');
  const { io, err } = capture();
  assert.equal(await runCheck([dir], io), EXIT.policy);
  assert.match(err(), /is not valid JSON/);
});

test('a missing project exits 2', async () => {
  const dir = path.join(os.tmpdir(), `pg-check-missing-${process.pid}-${Date.now()}`);
  const { io, err } = capture();
  assert.equal(await runCheck([dir], io), EXIT.usage);
  assert.match(err(), /does not exist/);
});

test('a folder without a package.json exits 2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-check-empty-'));
  dirs.push(dir);
  const { io, err } = capture();
  assert.equal(await runCheck([dir], io), EXIT.usage);
  assert.match(err(), /No package\.json in/);
});

test('bad arguments exit 2', async () => {
  const dir = project({});
  for (const args of [[dir, '--fail-on', 'loud'], [dir, '--fail-on'], [dir, '--bogus'], [dir, dir]]) {
    assert.equal(await runCheck(args, capture().io), EXIT.usage, args.join(' '));
  }
});

// --- vulnerability checks that could not run to completion: exit 4, never a pass

const BROKEN = [{ id: 'GHSA-broken-0001' }];

test('an OSV outage with --fail-on exits 4 and says why on stderr', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, err, out } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
    assert.match(err(), /vulnerability check incomplete: OSV\.dev unreachable/);
    assert.match(err(), /Cannot pass with --fail-on high/);
    assert.match(err(), /Vulnerabilities were not fully checked in 1 package\.json/);
    assert.match(out(), /No findings were reported, but the vulnerability check is incomplete/);
  }, 'outage');
});

test('an OSV outage without --fail-on stays 0 but prints the warning', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, err } = capture();
    assert.equal(await runCheck([dir], io), EXIT.ok);
    assert.match(err(), /vulnerability check incomplete: OSV\.dev unreachable/);
  }, 'outage');
});

test('advisories whose details did not load exit 4 under --fail-on', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: BROKEN }, async () => {
    const { io, err } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'low'], io), EXIT.unchecked);
    assert.match(err(), /1 advisory could not be loaded/);
  }, 'detail-failure');
});

test('a Finding over the threshold still exits 1 when other advisories did not load', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: [...CRITICAL, ...BROKEN] }, async () => {
    const { io, err, out } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.findings);
    assert.match(out(), /error vuln/);
    assert.match(err(), /could not be loaded/);
  }, 'detail-failure');
});

test('advisories that did not load without --fail-on stay 0 with a warning', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: BROKEN }, async () => {
    const { io, err } = capture();
    assert.equal(await runCheck([dir], io), EXIT.ok);
    assert.match(err(), /could not be loaded/);
  }, 'detail-failure');
});

test('scripts/cli.js check maps the same codes to the process exit status', () => {
  const cli = path.resolve(__dirname, '../../scripts/cli.js');
  const run = (...args: string[]) => {
    try {
      execFileSync(process.execPath, [cli, 'check', ...args], { stdio: 'pipe', encoding: 'utf8' });
      return 0;
    } catch (e) {
      return (e as { status: number }).status;
    }
  };
  assert.equal(run(project({})), EXIT.ok);
  assert.equal(run(project({}, { minSeverity: 'loud' })), EXIT.policy);
  assert.equal(run(path.join(os.tmpdir(), `pg-check-missing-${process.pid}-${Date.now()}`)), EXIT.usage);
});

// --- every way a vulnerability check can be incomplete is a gap: exit 4 under --fail-on, a warning without it

/** A folder with the given files (relative path -> content), and the folder itself. */
function tree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-check-tree-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

test('a malformed package.json is a gap: exit 4 under --fail-on, with the reason on stderr', async () => {
  const dir = tree({ 'package.json': '{ "dependencies": ' });
  const { io, err } = capture();
  assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
  assert.match(err(), /package\.json is not valid JSON, so none of its dependencies were checked/);
});

test('a malformed workspace member is a gap, even when the root is fine', async () => {
  const dir = tree({ 'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'] }), 'packages/a/package.json': '{ "name": ' });
  const { io, err } = capture();
  assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
  assert.match(err(), /packages\/a\/package\.json: vulnerability check incomplete/);
});

test('a dependency not on one line of package.json is a gap (no network needed)', async () => {
  const dir = tree({ 'package.json': '{ "dependencies": { "lodash":\n "4.17.20" } }' });
  const { io, err } = capture();
  assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
  assert.match(err(), /could not be located on a line of package\.json/);
});

test('a dependency with no known version (a tag such as latest) is a gap', async () => {
  const dir = project({ x: 'latest' });
  const { io, err } = capture();
  assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
  assert.match(err(), /no version is known for 1 dependency \(x\)/);
});

test('an unsupported lockfile turns transitive checks off: a gap', async () => {
  const dir = project(LODASH);
  fs.writeFileSync(path.join(dir, 'bun.lockb'), Buffer.from([0, 1, 2, 3]));
  await withStubbedNetwork({}, async () => {
    const { io, err } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
    assert.match(err(), /transitive dependencies were not checked/);
  });
});

test('an unreadable package-lock.json is a gap', async () => {
  const dir = project(LODASH);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{ not json');
  await withStubbedNetwork({}, async () => {
    const { io, err } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
    assert.match(err(), /the lockfile could not be read or its format is not supported/);
  });
});

test('a registry outage leaves later versions unchecked: a gap', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({}, async () => {
    const { io, err } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
    assert.match(err(), /later versions of lodash were not checked \(no registry data\)/);
  }, 'registry-outage');
});

test('advisory lists cut off at the page limit are a gap', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({}, async () => {
    const { io, err } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high'], io), EXIT.unchecked);
    assert.match(err(), /1 package has more advisories than were fetched/);
  }, 'paging');
});

test('a registry that lists no version the range allows is not a gap', async () => {
  const dir = project({ lodash: '^9.0.0' });
  await withStubbedNetwork({}, async () => {
    assert.equal(await runCheck([dir, '--fail-on', 'high'], capture().io), EXIT.ok);
  });
});

test('the incomplete check is reported on stderr, not stdout', async () => {
  const dir = tree({ 'package.json': '{ "dependencies": ' });
  const { io, out, err } = capture();
  await runCheck([dir], io);
  assert.doesNotMatch(out(), /not fully checked|incomplete: /);
  assert.match(err(), /Vulnerabilities were not fully checked in 1 package\.json/);
  assert.match(out(), /see stderr/);
});

test('parity: a gap changes only vulnGaps, not the scan notes that editors show', async () => {
  const { scan } = await import('../analysis/scan');
  const { CHECK_SETTINGS } = await import('../cli/check');
  const dir = tree({ 'package.json': '{ "dependencies": ' });
  const result = await scan('{ "dependencies": ', path.join(dir, 'package.json'), CHECK_SETTINGS);
  assert.deepEqual(result.notes, ['package.json is not valid JSON yet']);
  assert.equal(result.vulnGaps?.length, 1);
});

test('a stray lockfile and node_modules above the project are never read', async () => {
  const parent = tree({
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/lodash': { version: '1.0.0' } } }),
    'node_modules/lodash/package.json': JSON.stringify({ name: 'lodash', version: '1.0.0' }),
    'app/package.json': JSON.stringify({ name: 'app', dependencies: LODASH }),
  });
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, out } = capture();
    await runCheck([path.join(parent, 'app')], io);
    // the floor version is used (guessed), not the 1.0.0 copies above the project
    assert.match(out(), /lodash may be vulnerable \(version guessed from 4\.17\.20/);
    assert.doesNotMatch(out(), /package-lock|was ignored/);
  });
});

test('declared workspaces that match no package.json exit 2 instead of checking only the root', async () => {
  const dir = tree({ 'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'] }) });
  const { io, err } = capture();
  assert.equal(await runCheck([dir], io), EXIT.usage);
  assert.match(err(), /declares workspaces, but no package\.json matches them/);
});

test('workspace members are found through their declared pattern, nested ones too', async () => {
  const dir = tree({
    'package.json': JSON.stringify({ name: 'root', workspaces: ['apps/*/web', 'libs/**'] }),
    'apps/x/web/package.json': JSON.stringify({ name: 'web' }),
    'libs/deep/er/package.json': JSON.stringify({ name: 'er' }),
    'other/package.json': JSON.stringify({ name: 'other' }),
  });
  const { io, out } = capture();
  assert.equal(await runCheck([dir], io), EXIT.ok);
  assert.match(out(), /3 package\.json files/);
});

test('the policy of a member folder applies to that member only', async () => {
  const dir = tree({
    'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    'packages/a/package.json': JSON.stringify({ name: 'a' }),
    'pkg-guard.json': JSON.stringify({ minSeverity: 'critical' }),
  });
  const { io, out } = capture();
  await runCheck([dir], io);
  assert.match(out(), /pkg-guard\.json applied/);
  assert.equal((out().match(/pkg-guard\.json applied/g) ?? []).length, 1);
});

/** Runs scripts/cli.js check in a child process, optionally with a preload that stubs fetch (the child's network is replaced). */
function runCli(args: string[], options: { env?: Record<string, string>; preload?: string } = {}): { status: number; stdout: string; stderr: string } {
  const cli = path.resolve(__dirname, '../../scripts/cli.js');
  const execArgv = options.preload ? ['-r', options.preload] : [];
  try {
    const stdout = execFileSync(process.execPath, [...execArgv, cli, 'check', ...args], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ...options.env } });
    return { status: 0, stdout, stderr: '' };
  } catch (error: any) {
    return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
  }
}

/** A preload that answers OSV like the tests above; STUB_MODE=outage makes OSV unreachable. */
function stubPreload(): string {
  const file = path.join(tree({}), 'stub-fetch.cjs');
  fs.writeFileSync(file, `
const real = globalThis.fetch;
const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith('/querybatch')) {
    if (process.env.STUB_MODE === 'outage') throw new TypeError('fetch failed');
    const queries = JSON.parse(init.body).queries;
    return json({ results: queries.map((q) => ({ vulns: q.package.name === 'lodash' ? [{ id: 'GHSA-crit-0001' }] : [] })) });
  }
  if (url.includes('/vulns/')) return json({ id: 'GHSA-crit-0001', database_specific: { severity: 'CRITICAL' }, affected: [{ package: { name: 'lodash', ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }] }] });
  return new Response('{}', { status: 404 });
};
`);
  return file;
}

test('child process: a critical Finding over the threshold exits 1', () => {
  const result = runCli([project(LODASH), '--fail-on', 'high'], { preload: stubPreload() });
  assert.equal(result.status, EXIT.findings, result.stderr);
  assert.match(result.stdout, /error vuln/);
});

test('child process: an OSV outage with --fail-on exits 4 with the reason on stderr', () => {
  const result = runCli([project(LODASH), '--fail-on', 'high'], { preload: stubPreload(), env: { STUB_MODE: 'outage' } });
  assert.equal(result.status, EXIT.unchecked);
  assert.match(result.stderr, /vulnerability check incomplete: OSV\.dev unreachable/);
});

test('child process: a missing build (core not compiled) exits 2, not 1', () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-check-root-'));
  dirs.push(emptyRoot);
  const result = runCli([project({})], { env: { PKG_GUARD_ROOT: emptyRoot } });
  assert.equal(result.status, EXIT.usage);
  assert.match(result.stderr, /The core is not compiled/);
});

// --- output formats: the exit code is the same for every format, and --output keeps stdout to nothing

test('--format does not change the exit code, and --output keeps stdout empty', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    for (const format of ['text', 'markdown', 'sarif']) {
      const { io, out } = capture();
      assert.equal(await runCheck([dir, '--fail-on', 'high', '--format', format], io), EXIT.findings, format);
      assert.notEqual(out(), '', format);
    }
    const file = path.join(dir, 'report.sarif');
    const quiet = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high', '--format=sarif', `--output=${file}`], quiet.io), EXIT.findings);
    assert.equal(quiet.out(), '');
    const log = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(sarifProblems(log), []);
    assert.equal(log.runs[0].results[0].ruleId, 'pkg-guard/vulnerability');
  });
});

test('an OSV outage in Markdown still names the incomplete check and exits 4 under --fail-on', async () => {
  const dir = project(LODASH);
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, out } = capture();
    assert.equal(await runCheck([dir, '--fail-on', 'high', '--format', 'markdown'], io), EXIT.unchecked);
    assert.match(out(), /### Vulnerability check incomplete/);
    assert.match(out(), /OSV\.dev unreachable/);
  }, 'outage');
});

test('an unknown format, or --output without a path, exits 2', async () => {
  const dir = project(LODASH);
  for (const args of [[dir, '--format', 'html'], [dir, '--output']]) {
    const { io, err } = capture();
    assert.equal(await runCheck(args, io), EXIT.usage, args.join(' '));
    assert.match(err(), /--format must be one of|--output needs a file path/);
  }
});

test('an --output file that cannot be written exits 2, not a pass', async () => {
  const dir = project({});
  // a file where a folder should be: the parent cannot be created
  fs.writeFileSync(path.join(dir, 'blocker'), 'x');
  const { io, err, out } = capture();
  assert.equal(await runCheck([dir, '--output', path.join(dir, 'blocker', 'report.md')], io), EXIT.usage);
  assert.match(err(), /Cannot write/);
  assert.equal(out(), '');
});

// --- where the output goes: repository-relative locations, parent folders, atomic writes, and early exits leave the file alone

test('SARIF locations are relative to the git top-level when the project is a subfolder, and a folder outside git uses itself', async () => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-git-')));
  dirs.push(top);
  execFileSync('git', ['init', '-q'], { cwd: top });
  const web = path.join(top, 'apps', 'web');
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, 'package.json'), JSON.stringify({ name: 'web', version: '1.0.0', dependencies: LODASH }, null, 2));
  const out = path.join(top, 'reports', 'deep', 'pkg-guard.sarif');
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, out: stdout } = capture();
    assert.equal(await runCheck([web, '--format', 'sarif', '--output', out], io), EXIT.ok);
    assert.equal(stdout(), '');
  });
  const log = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(sarifProblems(log), []);
  const location = log.runs[0].results[0].locations[0].physicalLocation.artifactLocation;
  assert.deepEqual(location, { uri: 'apps/web/package.json', uriBaseId: '%SRCROOT%' });
  assert.doesNotMatch(JSON.stringify(log), /file:|\.\.\//);

  // outside a git repository the checked folder is the base
  const plain = project(LODASH);
  await withStubbedNetwork({ lodash: CRITICAL }, async () => {
    const { io, out: stdout } = capture();
    assert.equal(await runCheck([plain, '--format', 'sarif'], io), EXIT.ok);
    const sarif = JSON.parse(stdout());
    assert.deepEqual(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation, { uri: 'package.json', uriBaseId: '%SRCROOT%' });
  });
});

test('--output creates its parent folders, leaves no temporary file, and an early exit leaves an earlier report as it was', async () => {
  const dir = project(LODASH);
  const out = path.join(dir, 'nested', 'out', 'report.md');
  await withStubbedNetwork({}, async () => {
    assert.equal(await runCheck([dir, '--format', 'markdown', '--output', out], capture().io), EXIT.ok);
  });
  assert.match(fs.readFileSync(out, 'utf8'), /Pkg Guard check/);
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['report.md']);
  const before = fs.readFileSync(out, 'utf8');
  // an invalid policy stops the run before anything is scanned or written, so the earlier report is not replaced
  fs.writeFileSync(path.join(dir, 'pkg-guard.json'), '{ "minSeverity": "loud" }');
  const { io, out: stdout } = capture();
  assert.equal(await runCheck([dir, '--format', 'markdown', '--output', out], io), EXIT.policy);
  assert.equal(stdout(), '');
  assert.equal(fs.readFileSync(out, 'utf8'), before);
});

test('a failed --output write exits 2, leaves no temporary file and does not touch the target folder', async () => {
  const dir = project({});
  const target = path.join(dir, 'isadir');
  fs.mkdirSync(target);
  const { io, err } = capture();
  assert.equal(await runCheck([dir, '--output', target], io), EXIT.usage);
  assert.match(err(), /Cannot write/);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
  assert.ok(fs.statSync(target).isDirectory());
});
