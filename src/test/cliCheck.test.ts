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
import { clearRegistryCache } from '../sources/registry';

type Advisory = { id: string; severity?: string };

interface Stub {
  /** Every URL fetched, in order. */
  calls: string[];
}

/**
 * Replaces fetch for one test. `advisories` maps a package name to the Advisories OSV reports for it; the registry lists 4.17.20 and
 * 4.17.21 for lodash, so an exact 4.17.20 pin also gets an available update.
 */
type Mode = 'ok' | 'outage' | 'detail-failure';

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
    assert.match(out(), /Vulnerabilities were not fully checked in 1 package\.json/);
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
