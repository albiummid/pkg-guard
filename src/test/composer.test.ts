// The Composer adapter and the Laravel framework pack, through the sidecar handler: a Laravel project scanned against the mock
// server's recordings of OSV.dev, Packagist and endoflife.date (src/test/fixtures/mock/composer).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { MockServer, startMockServer } from '../../scripts/mock-server';
import { handle } from '../server';
import { CompatResponse, Finding, FixEffect, ImportFinding, ScanResponse, Settings, TextEdit, UpgradeReportResponse } from '../types';

const fixture = path.resolve(__dirname, '../../src/test/fixtures/mock/composer');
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
function copy(change: (dir: string) => void = () => {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-composer-'));
  temps.push(dir);
  fs.cpSync(project, dir, { recursive: true });
  change(dir);
  return path.join(dir, 'composer.json');
}

const textOf = (pkgFile: string) => fs.readFileSync(pkgFile, 'utf8');
const scan = (pkgFile: string, s: Partial<Settings> = {}) => call<ScanResponse>('scan', { text: textOf(pkgFile), pkgFile, settings: { ...settings, ...s } });
const main = () => path.join(project, 'composer.json');

const of = (r: ScanResponse, name: string, kind: Finding['kind']) => r.findings.filter((f) => f.entry.name === name && f.kind === kind);
const titles = (f: Finding | undefined) => (f?.fixes ?? []).map((x) => x.title);

function applied(text: string, edits: TextEdit[]): string {
  const lines = text.split('\n');
  const offset = (line: number, ch: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + ch;
  return [...edits].sort((a, b) => b.startLine - a.startLine || b.startChar - a.startChar).reduce((t, e) => t.slice(0, offset(e.startLine, e.startChar)) + e.newText + t.slice(offset(e.endLine, e.endChar)), text);
}

test('composer: require and require-dev are scanned from the recordings, platform requirements are not packages', async () => {
  const r = await scan(main());
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(offMock, []);
  assert.equal(r.ecosystem, 'Packagist');
  assert.equal(r.pm.name, 'composer');
  assert.equal(r.pm.installCmd, 'composer install');
  assert.equal(r.lock, 'composer');
  assert.equal(r.source, 'osv');
  assert.deepEqual(r.entries.map((e) => [e.name, e.section]), [
    ['guzzlehttp/guzzle', 'dependencies'],
    ['laravel/framework', 'dependencies'],
    ['laravel/sanctum', 'dependencies'],
    ['laravel/tinker', 'dependencies'],
    ['swiftmailer/swiftmailer', 'dependencies'],
    ['phpunit/phpunit', 'devDependencies'],
  ]);
  // the `v` of a tag is not part of the version
  assert.equal(r.installed['laravel/framework'], '10.48.22');
  assert.ok(r.notes.some((n) => /in preview/.test(n)));
});

test('composer: a direct Vulnerability, and an Update that keeps an exact constraint exact', async () => {
  const r = await scan(main());
  const [guzzle] = of(r, 'guzzlehttp/guzzle', 'vuln');
  assert.equal(guzzle.level, 'error');
  const fix = guzzle.fixes[0];
  assert.match(fix.title, /^Update guzzlehttp\/guzzle to 7\.\d+\.\d+ /);
  const effect = await call<FixEffect>('fixEffect', { text: textOf(main()), pkgFile: main(), entry: guzzle.entry, fix });
  assert.equal(effect.type, 'edit');
  if (effect.type === 'edit') assert.match(applied(textOf(main()), effect.edits), /"guzzlehttp\/guzzle": "7\.\d+\.\d+",/);
});

test('composer: a Transitive vulnerability from composer.lock has no Pin, and a note says why', async () => {
  const r = await scan(main());
  const psysh = of(r, 'laravel/tinker', 'transitive')[0];
  assert.match(psysh.message, /psy\/psysh@0\.11\.22 \(via laravel\/tinker › psy\/psysh\)/);
  assert.ok(!r.findings.some((f) => f.fixes.some((x) => x.type === 'addOverride')));
  assert.ok(r.notes.some((n) => /Composer has no way to pin/.test(n)));
});

test('composer: an abandoned package is deprecated, with the replacement Packagist names', async () => {
  const [mailer] = of(await scan(main()), 'swiftmailer/swiftmailer', 'deprecated');
  assert.equal(mailer.level, 'warning');
  assert.match(mailer.message, /is abandoned; use symfony\/mailer instead/);
});

test('composer: available Updates keep the caret', async () => {
  const r = await scan(main());
  assert.ok(of(r, 'laravel/tinker', 'outdated').some((f) => /^Update laravel\/tinker to \^2\.\d+\.\d+ \(minor\)$/.test(f.fixes[0].title)));
  assert.ok(of(r, 'laravel/sanctum', 'outdated').some((f) => /\(MAJOR\)$/.test(f.fixes[0].title)));
});

test('composer: rangeEdits keeps the way each constraint is written', async () => {
  const cases: [range: string, version: string, expected: string][] = [
    ['^1.2', '2.3.4', '^2.3.4'],
    ['~1.2', '2.3.0', '~2.3'],
    ['~1.2.3', '2.3.4', '~2.3.4'],
    ['1.2.3', '1.4.0', '1.4.0'],
    ['1.*', '2.3.4', '2.*'],
    ['1.*', '1.4.0', '^1.4.0'],
    ['1.2.*', '1.2.9', '~1.2.9'],
    ['>=1.2', '2.0.0', '>=2.0.0'],
    ['>=1.0 <2.0', '1.5.0', '>=1.5.0 <2.0'],
    ['>=1.0,<2.0', '2.1.0', '>=2.1.0, <3.0'],
    ['1.0 - 2.0', '1.5.0', '1.5.0 - 2.0'],
    ['^1.0@beta', '1.3.0', '^1.3.0@beta'],
    ['^1.0 || ^2.0', '2.3.0', '^1.0 || ^2.3.0'],
    ['^1.0|^2.0', '3.1.0', '^1.0|^2.0|^3.1.0'],
  ];
  for (const [range, version, expected] of cases) {
    const text = `{\n  "require": {\n    "a/b": "${range}"\n  }\n}\n`;
    const edits = await call<TextEdit[]>('rangeEdits', { ecosystem: 'Packagist', text, updates: [{ name: 'a/b', version }] });
    assert.match(applied(text, edits), new RegExp(`"a/b": "${expected.replace(/[.*+^$|()[\]\\]/g, '\\$&')}"`), `${range} to ${version}`);
  }
});

test('composer: with nothing locked, the Floor version is checked against every version the constraint allows', async () => {
  const pkgFile = path.join(project, 'unlocked', 'composer.json');
  const r = await scan(pkgFile);
  assert.deepEqual(mock.misses, []);
  assert.equal(r.lock, 'none');
  assert.equal(r.installed['guzzlehttp/guzzle'], '7.4.0');
  const [guzzle] = of(r, 'guzzlehttp/guzzle', 'vuln');
  assert.match(guzzle.message, /^guzzlehttp\/guzzle may be vulnerable \(version guessed from \^7\.4, which allows affected 7\.4\.0, /);
  assert.match(guzzle.inline, /\(range floor\)$/);
  // nothing installed: no Update or deprecation is claimed for a guess
  assert.deepEqual(of(r, 'swiftmailer/swiftmailer', 'deprecated'), []);
});

test('composer: a composer.lock that cannot be read is a note, not a clean result', async () => {
  const pkgFile = copy((dir) => fs.writeFileSync(path.join(dir, 'composer.lock'), '{ not json'));
  const r = await scan(pkgFile, { enableVulnerabilities: false });
  assert.equal(r.lock, 'none');
  assert.ok(r.notes.some((n) => /^composer\.lock could not be read .*transitive vulnerability checks are off$/.test(n)));
  // with nothing confirmed installed, nothing is claimed about the framework's release
  assert.deepEqual(r.framework, { id: 'laravel' });
});

test('composer: a custom repository is named as unsupported', async () => {
  const pkgFile = copy((dir) => {
    const file = path.join(dir, 'composer.json');
    fs.writeFileSync(file, textOf(file).replace('"config"', '"repositories": [{ "type": "composer", "url": "https://satis.example.com" }],\n    "config"'));
  });
  const r = await scan(pkgFile, { enableVulnerabilities: false });
  assert.ok(r.notes.some((n) => /private and custom repositories are not supported/.test(n)));
});

test('composer: an installed copy that differs from the lock is out of sync', async () => {
  const pkgFile = copy((dir) => {
    fs.mkdirSync(path.join(dir, 'vendor', 'composer'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'vendor', 'composer', 'installed.json'), JSON.stringify({ packages: [{ name: 'laravel/tinker', version: 'v2.8.0' }], dev: false }));
  });
  const r = await scan(pkgFile, { enableVulnerabilities: false });
  const [tinker] = of(r, 'laravel/tinker', 'unsynced');
  assert.match(tinker.message, /has 2\.8\.0 in vendor but 2\.8\.2 in composer\.lock\. Run composer install/);
  assert.deepEqual(titles(tinker), ['Run `composer install`']);
  assert.equal(of(r, 'guzzlehttp/guzzle', 'unsynced').length, 1);
  // installed with --no-dev
  assert.deepEqual(of(r, 'phpunit/phpunit', 'unsynced'), []);
});

test('composer: Import warnings on use statements, through the namespaces composer.lock records', async () => {
  const r = await scan(main());
  const source = [
    '<?php',
    'namespace App\\Http;',
    '',
    '// use GuzzleHttp\\Ignored;',
    'use GuzzleHttp\\Client;',
    'use Illuminate\\Support\\Facades\\{Cache, DB};',
    'use App\\Models\\User;',
    '$x = "use GuzzleHttp\\Nope;";',
  ].join('\n');
  const found = await call<ImportFinding[]>('importFindings', { ecosystem: 'Packagist', text: source, manifests: [{ entries: r.entries, findings: r.findings }] });
  assert.deepEqual(found.map((f) => [f.ref.name, f.ref.line]), [['guzzlehttp/guzzle', 4], ['laravel/framework', 5]]);
  assert.equal(source.split('\n')[4].slice(found[0].ref.start, found[0].ref.end), 'GuzzleHttp\\Client');
  assert.match(found[0].message, /guzzlehttp\/guzzle@7\.4\.0 has/);
});

test('composer: adding and removing a dependency edits composer.json', async () => {
  const text = textOf(main());
  const added = applied(text, await call<TextEdit[]>('addDependencyEdits', { ecosystem: 'Packagist', text, section: 'devDependencies', name: 'laravel/pint', range: '^1.0' }));
  assert.deepEqual(Object.keys(JSON.parse(added)['require-dev']), ['laravel/pint', 'phpunit/phpunit']);
  assert.match(added, /^ {4}"name"/m);
  const removed = applied(text, await call<TextEdit[]>('removeDependencyEdits', { ecosystem: 'Packagist', text, name: 'phpunit/phpunit' }));
  assert.equal(JSON.parse(removed)['require-dev'], undefined);
});

test('composer: the changelog of an Update comes from the repository Packagist names', async () => {
  const guard = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith('https://api.github.com/')) return guard(input, init);
    asked.push(url);
    return new Response(JSON.stringify([{ tag_name: 'v2.9.0', body: 'Notes of 2.9.0' }, { tag_name: 'v2.8.2', body: 'old' }]));
  };
  try {
    const log = await call<{ markdown?: string; source?: string }>('changelog', { ecosystem: 'Packagist', name: 'laravel/tinker', from: '2.8.2', to: '2.9.0' });
    assert.equal(log.source, 'GitHub Releases');
    assert.match(log.markdown ?? '', /Notes of 2\.9\.0/);
    assert.doesNotMatch(log.markdown ?? '', /old/);
    assert.match(asked[0], /repos\/laravel\/tinker\/releases/);
  } finally {
    globalThis.fetch = guard;
  }
});

test('laravel: recognised from laravel/framework, and not otherwise', async () => {
  assert.deepEqual((await scan(main())).framework, { id: 'laravel', version: '10.48.22' });
  assert.equal((await scan(path.join(project, 'unlocked', 'composer.json'))).framework, undefined);
});

test('laravel: a release line past its end of security fixes is named on the framework line', async () => {
  const r = await scan(main());
  const ended = of(r, 'laravel/framework', 'deprecated');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].level, 'warning');
  assert.match(ended[0].message, /^Laravel 10 reached end of life on \d{4}-\d{2}-\d{2}: it gets no more security fixes/);
  assert.match(r.summaries.find((s) => s.name === 'laravel/framework')!.text, /end of life/);
});

test('laravel: with update checks off the end-of-life notice is skipped, and a note says so', async () => {
  const r = await scan(main(), { enableOutdated: false });
  assert.deepEqual(of(r, 'laravel/framework', 'deprecated'), []);
  assert.ok(r.notes.includes('Update checks are off, so Laravel end-of-life notices were skipped.'));
});

test('laravel: an Update of the framework needs newer PHP and takes the first-party packages with it', async () => {
  const r = await scan(main());
  const target = r.bumps['laravel/framework'].major!;
  const report = await call<CompatResponse>('compat', { text: textOf(main()), pkgFile: main(), name: 'laravel/framework', target, installed: r.installed });
  assert.ok(report.issues.some((i) => i.level === 'warning' && /^requires PHP \^8\.\d, but the project allows \^8\.1$/.test(i.text)));
  assert.deepEqual(report.companions.map((c) => [c.name, c.from]), [['laravel/sanctum', '3.3.3'], ['laravel/tinker', '2.8.2']]);
  // the companions apply as they are, each keeping its constraint style
  const text = textOf(main());
  const edits = await call<TextEdit[]>('rangeEdits', { ecosystem: 'Packagist', text, updates: report.companions.map((c) => ({ name: c.name, version: c.to })) });
  assert.match(applied(text, edits), /"laravel\/sanctum": "\^4\.\d+\.\d+",\r?\n\s*"laravel\/tinker": "\^3\.\d+\.\d+",/);
});

test('composer: the upgrade report gives composer commands', async () => {
  const { markdown } = await call<UpgradeReportResponse>('upgradeReport', { text: textOf(main()), pkgFile: main(), settings });
  assert.match(markdown, /^# Upgrade report: acme\/invoices/);
  assert.match(markdown, /composer require "guzzlehttp\/guzzle:7\.\d+\.\d+"/);
  assert.match(markdown, /composer require --dev "phpunit\/phpunit:\^10\./);
  assert.doesNotMatch(markdown, /Peer-dependency|Node-engine/);
  assert.deepEqual(mock.misses, []);
  assert.deepEqual(offMock, []);
});
