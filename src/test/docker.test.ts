// Dockerfile support through the public seams: scan / buildFindings / fixEffect, the sidecar and the check command. The registry is a
// stubbed fetch and the scanner is a small script, run like the real one, so nothing here needs a network, Docker, Trivy or Grype.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { buildFindings } from '../analysis/findings';
import { fixEffect, rangeEdits } from '../analysis/fixes';
import { scan } from '../analysis/scan';
import { CHECK_SETTINGS, CheckIo, EXIT, runCheck } from '../cli/check';
import { adapterForManifest } from '../ecosystems/registry';
import { handle } from '../server';
import { Finding, ScanResult, Settings, TextEdit } from '../types';

const digest = (c: string): string => `sha256:${c.repeat(64)}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-docker-'));
const realHome = process.env.DOCKER_CONFIG;
process.env.DOCKER_CONFIG = path.join(root, 'docker-config');
after(() => {
  if (realHome === undefined) delete process.env.DOCKER_CONFIG;
  else process.env.DOCKER_CONFIG = realHome;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await handle(JSON.stringify({ id: 1, method: 'clearCache' }));
  fs.rmSync(process.env.DOCKER_CONFIG!, { recursive: true, force: true });
});

interface Registry {
  tags?: Record<string, string[]>;
  digests?: Record<string, string>;
  /** Replaces the answer for a URL. */
  answer?: (url: URL, headers: Headers) => Response | undefined;
}

/** A registry behind token login, like Docker Hub's. Records every request. */
async function withRegistry<T>(reg: Registry, body: (calls: { url: string; auth: string | null }[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const calls: { url: string; auth: string | null }[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.href, auth: headers.get('authorization') });
    const custom = reg.answer?.(url, headers);
    if (custom) return custom;
    if (url.host === 'auth.docker.io') return Response.json({ token: `token-for-${url.searchParams.get('scope')}` });
    if (!headers.get('authorization')?.startsWith('Bearer token-for-')) {
      return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' } });
    }
    const tags = /^\/v2\/(.+)\/tags\/list$/.exec(url.pathname);
    if (tags) return reg.tags?.[tags[1]] ? Response.json({ tags: reg.tags[tags[1]] }) : new Response('', { status: 404 });
    const manifest = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(url.pathname);
    const found = manifest && reg.digests?.[`${manifest[1]}:${manifest[2]}`];
    return found ? new Response(null, { headers: { 'docker-content-digest': found } }) : new Response('', { status: 404 });
  }) as typeof fetch;
  try {
    return await body(calls);
  } finally {
    globalThis.fetch = real;
  }
}

let count = 0;
/** A program that answers like a scanner and logs its arguments and working folder. */
function fakeScanner(kind: 'trivy' | 'grype', script: string): { file: string; runs: () => { args: string[]; cwd: string }[] } {
  const dir = path.join(root, `scanner-${++count}`);
  fs.mkdirSync(dir);
  const file = path.join(dir, kind);
  const log = path.join(dir, 'log');
  fs.writeFileSync(file, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');\n${script}\n`, { mode: 0o755 });
  return { file, runs: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}
const printing = (report: unknown): string => `process.stdout.write(${JSON.stringify(JSON.stringify(report))});`;

const TRIVY = {
  SchemaVersion: 2,
  Results: [{ Vulnerabilities: [
    { VulnerabilityID: 'CVE-1', PkgName: 'libssl3', InstalledVersion: '3.1.0-r4', FixedVersion: '3.1.4-r0', Severity: 'HIGH', Title: 'openssl: bad' },
    { VulnerabilityID: 'CVE-1', PkgName: 'libcrypto3', InstalledVersion: '3.1.0-r4', FixedVersion: '3.1.4-r0', Severity: 'HIGH', Title: 'openssl: bad' },
    { VulnerabilityID: 'CVE-2', PkgName: 'zlib', InstalledVersion: '1.2', Severity: 'LOW', Title: 'zlib: minor' },
  ] }, { Target: 'nothing found here' }],
};

const settings = (over: Partial<Settings> = {}): Settings => ({ ...CHECK_SETTINGS, showMajorUpdates: true, enableVulnerabilities: false, ...over });
const scanning = (scannerPath: string, docker: Settings['docker'] = {}): Partial<Settings> => ({ enableVulnerabilities: true, enableOutdated: false, docker: { scannerPath, ...docker } });

async function find(text: string, s: Settings): Promise<{ result: ScanResult; findings: Finding[] }> {
  const result = await scan(text, '/work/Dockerfile', s);
  return { result, findings: buildFindings(result, s) };
}

function apply(text: string, edits: TextEdit[]): string {
  const lines = text.split('\n');
  for (const e of edits) lines[e.startLine] = lines[e.startLine].slice(0, e.startChar) + e.newText + lines[e.endLine].slice(e.endChar);
  return lines.join('\n');
}
function applyFix(text: string, f: Finding, index = 0): string {
  const effect = fixEffect(text, f.entry, f.fixes[index], '/work/Dockerfile');
  assert.equal(effect.type, 'edit');
  return apply(text, effect.type === 'edit' ? effect.edits : []);
}

const offline = settings({ enableOutdated: false });
const images = async (text: string) => (await scan(text, '/work/Dockerfile', offline)).entries.map((e) => `${e.line}:${e.name}|${e.range}`);

test('Dockerfile names choose the docker adapter', () => {
  for (const n of ['Dockerfile', 'Containerfile', 'Dockerfile.dev', 'dockerfile', 'api.dockerfile', 'web.Containerfile']) assert.equal(adapterForManifest(`/x/${n}`)?.id, 'docker', n);
  for (const n of ['Dockerfile.dockerignore', '.dockerignore', 'dockerfile-notes.md', '.dockerfile', 'mydockerfile']) assert.equal(adapterForManifest(`/x/${n}`), undefined, n);
  assert.equal(adapterForManifest('/x/package.json')?.id, 'npm');
});

test('FROM lines are read around stages, comments, continuations, heredocs and CRLF', async () => {
  const text = [
    '# syntax=docker/dockerfile:1', 'FROM --platform=$BUILDPLATFORM node:20-alpine AS Build', 'RUN <<EOF cat', 'FROM not:this', 'EOF',
    'RUN echo a \\', '# FROM a:comment', '  FROM neither:this', 'FROM scratch', 'FROM build AS test', 'from \\', '  ghcr.io/org/app:1.2', 'FROM localhost:5000/x', 'RUN cat <<NEVER', 'FROM python:3.12',
  ].join('\r\n');
  assert.deepEqual(await images(text), ['1:node|20-alpine', '11:ghcr.io/org/app|1.2', '12:localhost:5000/x|', '14:python|3.12']);
});

test('names are normalised, and carry the tag when a file uses several tags of one image', async () => {
  assert.deepEqual(await images('FROM docker.io/library/node:20\nFROM index.docker.io/org/app:1'), ['0:node|20', '1:org/app|1']);
  assert.deepEqual(await images('FROM node:20\nFROM node:22\nFROM node\nFROM redis:7'), ['0:node:20|20', '1:node:22|22', '2:node:latest|', '3:redis|7']);
});

test('build arguments are expanded; a tag that comes from one is not edited', async () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Dockerfile syntax
  const text = 'ARG V=20 BASE="alpine"\nARG NONE\nFROM node:${V}-alpine\nFROM $BASE:3.18\nFROM redis:${NONE:-7.0}\nFROM app:${NONE:+x}1\nFROM img:${NONE}\nFROM app-$TARGETOS:1';
  const result = await scan(text, '/work/Dockerfile', settings({ enableOutdated: false, enableVulnerabilities: true, docker: { scanner: 'none' } }));
  assert.deepEqual(result.entries.map((e) => `${e.name}|${e.range}`), ['node|20-alpine', 'alpine|3.18', 'redis|7.0', 'app|1', 'app-linux|1']);
  assert.match(result.vulnGaps!.join(), /line 7 \(img:\$\{NONE\}\) was not checked: NONE has no default value/);
  assert.deepEqual(rangeEdits(text, [{ name: 'node', version: '22-alpine' }], 'docker'), []);
  assert.match(apply(text, rangeEdits(text, [{ name: 'alpine', version: '3.20' }], 'docker')), /FROM \$BASE:3\.20\n/);
});

test('an invalid reference is reported, never passed on', async () => {
  const result = await scan('FROM --rm\nFROM UPPER/Case:1\nFROM a:b:c', '/work/Dockerfile', offline);
  assert.equal(result.entries.length, 0);
  assert.equal(result.notes.length, 2);
});

test('updates stay in the variant and precision of the tag', async () => {
  const tags = { 'library/node': ['20.1.0-alpine', '20.9.0-alpine', '20.10.0-slim', '20-alpine', '22.1.0-alpine', '23.0.0-rc.1-alpine', '22.1-alpine', '20240101-alpine', 'latest'] };
  await withRegistry({ tags }, async () => {
    const text = 'FROM node:20.1.0-alpine AS a';
    const { findings } = await find(text, settings());
    assert.deepEqual(findings.map((f) => f.message.split(' (')[0]), ['node: minor update available 20.1.0-alpine → 20.9.0-alpine', 'node: major update available 20.1.0-alpine → 22.1.0-alpine']);
    assert.equal(applyFix(text, findings[0]), 'FROM node:20.9.0-alpine AS a');
    const quiet = await find(text, settings({ ignoredPackages: ['node'] }));
    assert.deepEqual(quiet.findings, []);
  });
});

test('ubuntu is only offered long-term releases', async () => {
  await withRegistry({ tags: { 'library/ubuntu': ['20.04', '22.04', '22.10', '23.10', '24.04', '25.10'] } }, async () => {
    const { findings } = await find('FROM ubuntu:22.04', settings());
    assert.deepEqual(findings.map((f) => f.inline), ['⇡ 24.04 major']);
  });
});

test('an update of a pinned image moves the digest, and drops it when the new one is unknown', async () => {
  const tags = { 'library/redis': ['7.0.0', '7.0.1', '7.2.0'] };
  const text = `FROM redis:7.0.0@${digest('a')}`;
  await withRegistry({ tags, digests: { 'library/redis:7.0.0': digest('b'), 'library/redis:7.2.0': digest('c') } }, async () => {
    const { findings } = await find(text, settings());
    assert.deepEqual(findings.map((f) => f.inline), ['↻ newer digest', '↑ 7.2.0']);
    assert.equal(applyFix(text, findings[0]), `FROM redis:7.0.0@${digest('b')}`);
    assert.equal(applyFix(text, findings[1]), `FROM redis:7.2.0@${digest('c')}`);
    assert.equal(apply(text, rangeEdits(text, [{ name: 'redis', version: '7.2.0' }], 'docker')), `FROM redis:7.2.0@${digest('c')}`);
    assert.equal(apply(text, rangeEdits(text, [{ name: 'redis', version: '7.0.1' }], 'docker')), 'FROM redis:7.0.1');
  });
  await handle(JSON.stringify({ id: 1, method: 'clearCache' }));
  await withRegistry({ tags }, async () => {
    const { findings } = await find(text, settings());
    assert.match(findings[0].message, /removes the digest pin/);
    assert.equal(applyFix(text, findings[0]), 'FROM redis:7.2.0');
  });
});

test('moving tags are offered a digest pin', async () => {
  const text = 'FROM nginx AS web\nFROM node:20\nFROM python:3.12\nFROM mine:dev';
  const reg = { tags: { 'library/nginx': ['latest'], 'library/node': ['20'], 'library/python': ['3.12'] }, digests: { 'library/nginx:latest': digest('1'), 'library/node:20': digest('2'), 'library/python:3.12': digest('3') } };
  await withRegistry(reg, async () => {
    const { result, findings } = await find(text, settings());
    assert.deepEqual(findings.map((f) => f.entry.name), ['nginx', 'node']);
    assert.equal(applyFix(text, findings[0]).split('\n')[0], `FROM nginx:latest@${digest('1')} AS web`);
    assert.equal(applyFix(text, findings[1]).split('\n')[1], `FROM node:20@${digest('2')}`);
    assert.match(result.notes.join(), /no update information for mine: /);
    assert.deepEqual((await find(text, settings({ docker: { checkDigests: false } }))).findings, []);
  });
});

test('stored credentials go only to the registry they belong to', async () => {
  fs.mkdirSync(process.env.DOCKER_CONFIG!, { recursive: true });
  fs.writeFileSync(path.join(process.env.DOCKER_CONFIG!, 'config.json'), JSON.stringify({ auths: { 'https://index.docker.io/v1/': { auth: 'aHViOnB3' }, 'corp.example:5000': { auth: 'Y29ycDpwdw==' } } }));
  const answer = (url: URL, h: Headers) => {
    if (url.host === 'corp.example:5000') return h.get('authorization') ? Response.json({ tags: ['1.0', '1.1'] }) : new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="x"' } });
    return url.host === 'evil.example' ? Response.json({ tags: [] }) : undefined;
  };
  await withRegistry({ tags: { 'library/node': ['20.1'] }, answer }, async (calls) => {
    const { result } = await find('FROM node:20.1\nFROM corp.example:5000/app:1.0\nFROM evil.example/x:1.0', settings());
    assert.equal(result.info.get('corp.example:5000/app')?.versions.length, 2);
    assert.deepEqual(calls.filter((c) => c.auth?.startsWith('Basic')).map((c) => [new URL(c.url).host, c.auth]).sort(), [['auth.docker.io', 'Basic aHViOnB3'], ['corp.example:5000', 'Basic Y29ycDpwdw==']]);
    // an unknown host is not contacted at all until the workspace is trusted
    assert.ok(!calls.some((c) => c.url.includes('evil.example')));
    assert.match(result.notes.join(), /evil\.example\/x: its registry is not a well-known public one/);
    await find('FROM evil.example/x:1.0', settings({ trusted: true }));
    assert.deepEqual(calls.filter((c) => c.url.includes('evil.example')).map((c) => c.auth), [null]);
  });
});

test('tag pages are followed on the same registry only, and a rate limit is reported', async () => {
  const pages = (next: string) => (url: URL) => {
    if (url.host !== 'quay.io') return undefined;
    return url.searchParams.has('last') ? Response.json({ tags: ['1.2'] }) : Response.json({ tags: ['1.1'] }, { headers: { link: `<${next}>; rel="next"` } });
  };
  await withRegistry({ answer: pages('/v2/o/a/tags/list?last=1.1') }, async () => {
    assert.deepEqual((await find('FROM quay.io/o/a:1.1', settings())).result.info.get('quay.io/o/a')?.versions, ['1.1', '1.2']);
  });
  await withRegistry({ answer: pages('https://other.example/?last=1.1') }, async (calls) => {
    await find('FROM quay.io/o/b:1.1', settings());
    assert.ok(calls.every((c) => c.url.startsWith('https://quay.io/')));
  });
  await withRegistry({ answer: () => new Response('', { status: 429, headers: { 'retry-after': '120' } }) }, async () => {
    assert.match((await find('FROM quay.io/o/c:1.1', settings())).result.notes.join(), /HTTP 429/);
  });
});

test('trivy: one Finding per image, with no update to a package version', async () => {
  const trivy = fakeScanner('trivy', printing(TRIVY));
  const { result, findings } = await find('FROM --platform=linux/s390x alpine:3.18.0\nFROM --platform=linux/s390x alpine:3.18.0 AS b', settings(scanning(trivy.file)));
  assert.deepEqual([result.source, result.scanner, result.vulnGaps], ['scanner', 'trivy', undefined]);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].level, 'error');
  assert.match(findings[0].message, /^alpine:3\.18\.0 has 2 known vulnerabilities \(1 high, 1 low\) in 3 packages\. 1 is fixed in newer package versions/);
  assert.match(findings[0].message, /CVE-1: libssl3@3\.1\.0-r4 and 1 more package \(fixed in 3\.1\.4-r0\)/);
  assert.deepEqual(findings[0].fixes.map((f) => f.type), ['ignoreAdvisory', 'ignoreAdvisory']);
  const runs = trivy.runs();
  assert.equal(runs.length, 1, 'the same image is scanned once');
  assert.deepEqual(runs[0].args.slice(-3), ['--platform', 'linux/s390x', 'docker.io/library/alpine:3.18.0']);
  assert.equal(fs.realpathSync(runs[0].cwd), fs.realpathSync(os.homedir()));
  const quiet = buildFindings(result, settings({ ignoredAdvisories: ['CVE-1'], minSeverity: 'moderate' }));
  assert.deepEqual(quiet, []);
});

test('grype: aliases, negligible ratings and only-fixed', async () => {
  const grype = fakeScanner('grype', printing({ matches: [
    { vulnerability: { id: 'GHSA-x', severity: 'Medium', dataSource: 'https://example.com/x', description: 'first\nsecond', fix: { versions: ['2.0'] } }, relatedVulnerabilities: [{ id: 'CVE-9' }], artifact: { name: 'lib', version: '1.0' } },
    { vulnerability: { id: 'CVE-8', severity: 'Negligible', fix: { versions: [] } }, artifact: { name: 'tar', version: '1.3' } },
  ] }));
  const { result, findings } = await find('FROM debian:12.1', settings(scanning(grype.file, { ignoreUnfixed: true })));
  assert.equal(result.scanner, 'grype');
  assert.deepEqual(result.hits.map((h) => [h.vuln.id, h.vuln.severity, h.vuln.fixedIn, h.vuln.summary]), [['GHSA-x', 'moderate', '2.0', 'first'], ['CVE-8', 'low', undefined, 'CVE-8']]);
  assert.equal(findings[0].level, 'warning');
  assert.ok(grype.runs()[0].args.includes('--only-fixed'));
  assert.deepEqual(buildFindings(result, settings({ ignoredAdvisories: ['CVE-9', 'CVE-8'] })), []);
});

test('a scanner that fails, hangs or prints no report is a gap, never a clean image', async () => {
  const cases: [string, RegExp][] = [
    [`process.stderr.write('info\\n\\x1b[31mFATAL pull https://me:secret@reg.example/x denied\\x1b[0m\\n'); ${printing(TRIVY)} process.exitCode = 1;`, /trivy failed: FATAL pull https:\/\/reg\.example\/x denied$/],
    ['process.stdout.write("{}");', /did not return a report/],
    ['process.stdout.write("oops");', /did not return a report/],
    ['setTimeout(() => {}, 60000);', /did not finish within 5 seconds/],
  ];
  await Promise.all(cases.map(async ([script, expected]) => {
    const { result, findings } = await find('FROM alpine:3.18.0', settings(scanning(fakeScanner('trivy', script).file, { scanTimeoutMs: 1 })));
    assert.deepEqual([result.source, result.hits.length, findings.length], ['none', 0, 0]);
    assert.match(result.vulnGaps![0], expected);
  }));
});

test('without a scanner the check is incomplete, and an untrusted workspace does not reach unknown registries', async () => {
  const realPath = process.env.PATH;
  process.env.PATH = `.${path.delimiter}${root}`;
  try {
    const none = await find('FROM alpine:3.18.0', settings({ enableVulnerabilities: true, enableOutdated: false }));
    assert.match(none.result.vulnGaps!.join(), /neither trivy nor grype was found on PATH/);
  } finally {
    process.env.PATH = realPath;
  }
  const trivy = fakeScanner('trivy', printing(TRIVY));
  const blocked = await find('FROM intranet.example/app:1.0', settings(scanning(trivy.file)));
  assert.match(blocked.result.vulnGaps!.join(), /not a well-known public one/);
  assert.equal(trivy.runs().length, 0);
});

test('the sidecar answers for a Dockerfile', async () => {
  const trivy = fakeScanner('trivy', printing(TRIVY));
  await withRegistry({ tags: { 'library/node': ['20.1-alpine', '20.2-alpine', '20.3-slim'] } }, async () => {
    const call = async (method: string, params: object) => JSON.parse(await handle(JSON.stringify({ id: 1, method, params: { pkgFile: '/work/app.dockerfile', ...params } })));
    const text = 'FROM node:20.1-alpine\n';
    const { result } = await call('scan', { text, settings: settings({ enableVulnerabilities: true, docker: { scannerPath: trivy.file } }) });
    assert.deepEqual([result.ecosystem, result.scanner, result.pm.name, result.pm.installCmd], ['docker', 'trivy', 'docker', '']);
    assert.deepEqual([result.newer.node, result.bumps.node, result.info.node.versions], [['20.2-alpine'], { minor: '20.2-alpine' }, ['20.2-alpine']]);
    const edits = await call('rangeEdits', { text, updates: [{ name: 'node', version: '20.2-alpine' }] });
    assert.equal(apply(text, edits.result), 'FROM node:20.2-alpine\n');
    const report = await call('upgradeReport', { text, settings: settings({ enableVulnerabilities: true, docker: { scannerPath: trivy.file } }) });
    assert.match(report.result.markdown, /docker pull node:20\.2-alpine/);
    assert.match(report.result.markdown, /inside the image/);
  });
});

test('check: a named Dockerfile, --include-docker, the policy file and the exit codes', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'check-'));
  fs.mkdirSync(path.join(dir, 'svc'));
  fs.mkdirSync(path.join(dir, 'node_modules'));
  for (const f of ['Dockerfile', 'svc/api.dockerfile', 'node_modules/Dockerfile']) fs.writeFileSync(path.join(dir, f), 'FROM alpine:3.18.0\n');
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CheckIo = { out: (t) => out.push(t), err: (t) => err.push(t) };
    return { code: await runCheck(args, io), out: out.join('\n'), err: err.join('\n') };
  };
  const realPath = process.env.PATH;
  const trivy = fakeScanner('trivy', printing(TRIVY));
  await withRegistry({ tags: { 'library/alpine': ['3.18.0'] } }, async () => {
    try {
      process.env.PATH = path.dirname(trivy.file);
      const file = path.join(dir, 'Dockerfile');
      const failing = await run(file, '--fail-on', 'high');
      assert.deepEqual([failing.code, failing.err], [EXIT.findings, '']);
      assert.match(failing.out, /1 finding \(1 error, 0 warning, 0 info\) in 1 Dockerfile\./);
      const sarif = JSON.parse((await run(file, '--format', 'sarif')).out).runs[0].results[0];
      assert.deepEqual([sarif.ruleId, sarif.level, sarif.properties.package, sarif.properties.version, sarif.properties.advisories], ['pkg-guard/vulnerability', 'error', 'alpine', '3.18.0', ['CVE-1', 'CVE-2']]);
      assert.match((await run(file, '--format', 'markdown')).out, /\| alpine \| 3\.18\.0 \| .*CVE-1.* \| 1 of 2 in newer packages \|/);
      assert.equal((await run(dir)).code, EXIT.usage, 'a folder without package.json needs the option');
      assert.match((await run(dir, '--include-docker')).out, /in 2 Dockerfiles\./);
      fs.writeFileSync(path.join(dir, 'pkg-guard.json'), JSON.stringify({ suppressions: [{ kind: 'advisory', id: 'CVE-1' }] }));
      assert.equal((await run(file, '--fail-on', 'high')).code, EXIT.ok);
      process.env.PATH = root;
      const unchecked = await run(file, '--fail-on', 'high');
      assert.equal(unchecked.code, EXIT.unchecked);
      assert.match(unchecked.err, /neither trivy nor grype/);
    } finally {
      process.env.PATH = realPath;
    }
  });
});
