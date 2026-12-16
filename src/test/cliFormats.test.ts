// The Markdown and SARIF renderers, on a fixed CheckReport: snapshots, escaping, the comment-size cut, severity mapping and unrated
// Advisories. The snapshots live in src/test/snapshots; set PKG_GUARD_UPDATE_SNAPSHOTS=1 to rewrite them after a deliberate change.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { CHECK_SETTINGS, CheckFile, CheckReport, meetsFailOn, renderReport } from '../cli/check';
import { escapeMarkdown, GITHUB_COMMENT_LIMIT, renderMarkdown } from '../cli/markdown';
import { renderSarif, sarifLog } from '../cli/sarif';
import { DepEntry, Finding, Hit, ScanResult, Severity, Vuln } from '../types';
import { sarifProblems } from './sarifStructure';

const SNAPSHOTS = path.resolve(__dirname, '../../src/test/snapshots');

function dep(name: string, range: string, line: number): DepEntry {
  // the line is `    "name": "range",` and the offsets follow the DepEntry contract (0-based, end exclusive)
  const nameStart = 4;
  const versionStart = nameStart + name.length + 2 + 2 + 1;
  const versionEnd = versionStart + range.length;
  return { name, range, section: 'dependencies', line, nameStart, end: versionEnd + 1, versionStart, versionEnd };
}

function vuln(id: string, severity: Severity, pkg: string, version: string, fixedIn?: string, summary = `${id} summary`): Vuln {
  return { id, url: `https://osv.dev/vulnerability/${id}`, summary, severity, fixedIn, pkg, version };
}

/** A finding and the hits behind it, as scan() would produce them. */
function vulnFinding(entry: DepEntry, hits: Hit[], level: Finding['level'], kind: Finding['kind'] = 'vuln'): Finding {
  return { kind, entry, level, code: hits[0].vuln.id, url: hits[0].vuln.url, message: `${entry.name} has a known vulnerability`, inline: '', fixes: [] };
}

function fileOf(file: string, entries: DepEntry[], hits: Hit[], findings: Finding[], gaps?: string[]): CheckFile {
  const result = { entries, installed: new Map(), hits, notes: [], info: new Map(), lock: 'none', pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' }, source: 'osv', vulnGaps: gaps } as unknown as ScanResult;
  return { file, manifest: path.join(process.cwd(), file), result, settings: CHECK_SETTINGS, findings };
}

/** One fixed report with every kind of Finding, an unrated Advisory, a transitive one and an escaping case. */
function fixedReport(): CheckReport {
  const lodash = dep('lodash', '^4.17.20', 2);
  const express = dep('express', '^4.18.0', 3);
  const chalk = dep('chalk', '^4.0.0', 4);
  const minimist = dep('minimist', '^1.2.0', 5);
  const react = dep('react', '^18.2.0', 6);
  const debug = dep('debug', '^4.1.0', 7);
  const mine = dep('my_pkg', '^1.0.0', 8);

  const crit = vuln('GHSA-crit-0001', 'critical', 'lodash', '4.17.20', '4.17.21', 'Prototype *pollution* in lodash');
  const high = vuln('GHSA-high-0001', 'high', 'qs', '6.5.0', '6.5.3', 'qs denial of service via [crafted](http://x) input');
  const unrated = vuln('GHSA-none-0001', 'unknown', 'chalk', '4.0.0', undefined, 'Unrated <b>issue</b> @here | pipe');
  const mod = vuln('GHSA-mod-0001', 'moderate', 'minimist', '1.2.5', '1.2.6', 'Prototype pollution in minimist');
  const low = vuln('GHSA-low-0001', 'low', 'my_pkg', '1.0.0', '1.0.1', 'Minor leak in my_pkg');

  const hitsA: Hit[] = [
    { root: 'lodash', path: ['lodash'], vuln: crit },
    { root: 'express', path: ['express', 'qs'], vuln: high },
    { root: 'chalk', path: ['chalk'], vuln: unrated },
    { root: 'minimist', path: ['minimist'], vuln: mod },
    { root: 'my_pkg', path: ['my_pkg'], vuln: low },
  ];
  const outdated: Finding = { kind: 'outdated', entry: react, level: 'info', message: 'Update available: react 18.2.0 → 18.3.1', inline: '', fixes: [] };
  const duplicate: Finding = { kind: 'duplicate', entry: debug, level: 'warning', message: 'debug is installed in 2 versions (4.1.0, 4.3.4)', inline: '', fixes: [] };
  const findingsA: Finding[] = [
    vulnFinding(lodash, [hitsA[0]], 'error'),
    vulnFinding(express, [hitsA[1]], 'warning', 'transitive'),
    vulnFinding(chalk, [hitsA[2]], 'warning'),
    vulnFinding(minimist, [hitsA[3]], 'warning'),
    vulnFinding(mine, [hitsA[4]], 'info'),
    outdated,
    duplicate,
  ];
  const fileA = fileOf('package.json', [lodash, express, chalk, minimist, react, debug, mine], hitsA, findingsA);

  const semver = dep('semver', '^7.5.0', 3);
  const unsynced: Finding = { kind: 'unsynced', entry: semver, level: 'warning', message: 'semver: node_modules has 7.3.5, the range is ^7.5.0', inline: '', fixes: [] };
  const fileB = fileOf('apps/web/package.json', [semver], [], [unsynced], ['OSV.dev unreachable']);

  const files = [fileA, fileB];
  const failOn = 'high' as const;
  const failing = new Map<CheckFile, Finding[]>();
  for (const f of files) failing.set(f, f.findings.filter((x) => meetsFailOn(x, f.result.hits, failOn)));
  return { target: '.', files, failOn, failing, version: '0.2.1' };
}

/** A report of `count` direct vulnerabilities, each with a long summary, to force the size cut. */
function manyVulnerabilities(count: number): CheckReport {
  const entries: DepEntry[] = [];
  const hits: Hit[] = [];
  const findings: Finding[] = [];
  for (let i = 0; i < count; i++) {
    const entry = dep(`package-number-${i}`, '^1.0.0', i + 2);
    const v = vuln(`GHSA-many-${String(i).padStart(4, '0')}`, 'high', entry.name, '1.0.0', '1.0.1', `A long advisory summary for ${entry.name} `.repeat(6));
    entries.push(entry);
    hits.push({ root: entry.name, path: [entry.name], vuln: v });
    findings.push(vulnFinding(entry, [{ root: entry.name, path: [entry.name], vuln: v }], 'error'));
  }
  return { target: '.', files: [fileOf('package.json', entries, hits, findings)], failing: new Map(), version: '0.2.1' };
}

/** Reads a snapshot, or writes it when PKG_GUARD_UPDATE_SNAPSHOTS is set. Line endings are normalised so Windows checkouts compare equal. */
function snapshot(name: string, actual: string): string {
  const file = path.join(SNAPSHOTS, name);
  if (process.env.PKG_GUARD_UPDATE_SNAPSHOTS) fs.writeFileSync(file, actual);
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

test('Markdown matches the snapshot of the fixed report', () => {
  const actual = renderMarkdown(fixedReport());
  assert.equal(actual, snapshot('check-report.md', actual));
});

test('SARIF matches the snapshot of the fixed report', () => {
  const actual = renderSarif(fixedReport());
  assert.equal(actual, snapshot('check-report.sarif.json', actual));
});

test('the SARIF of the fixed report is structurally valid and every result names a rule', () => {
  const log = JSON.parse(renderSarif(fixedReport()));
  assert.deepEqual(sarifProblems(log), []);
  assert.equal(log.version, '2.1.0');
  assert.equal(log.runs[0].tool.driver.name, 'pkg-guard');
  assert.equal(log.runs[0].tool.driver.version, '0.2.1');
  assert.ok(log.runs[0].tool.driver.rules.every((r: { helpUri: string }) => r.helpUri.startsWith('https://')));
});

test('SARIF levels follow the severity of vulnerabilities and the level of the other Findings', () => {
  const results = sarifLog(fixedReport()) as { runs: { results: { ruleId: string; level: string; properties: Record<string, unknown> }[] }[] };
  const byPackage = new Map(results.runs[0].results.map((r) => [r.properties.package as string, r]));
  assert.equal(byPackage.get('lodash')?.level, 'error', 'critical is an error');
  assert.equal(byPackage.get('qs')?.level, 'error', 'high is an error');
  assert.equal(byPackage.get('minimist')?.level, 'warning', 'moderate is a warning');
  assert.equal(byPackage.get('my_pkg')?.level, 'note', 'low is a note');
  assert.equal(byPackage.get('chalk')?.level, 'warning', 'an unrated advisory is a warning, not hidden');
  assert.equal(byPackage.get('react')?.level, 'note', 'an update (info) is a note');
  assert.equal(byPackage.get('debug')?.level, 'warning', 'duplicate versions keep their warning');
  assert.equal(byPackage.get('qs')?.ruleId, 'pkg-guard/transitive-vulnerability');
  assert.equal(byPackage.get('react')?.ruleId, 'pkg-guard/update-available');
});

test('an unrated advisory is listed under Unrated in Markdown and keeps its severity unknown in SARIF', () => {
  const md = renderMarkdown(fixedReport());
  assert.match(md, /### Unrated\n\n\| Package/);
  const sarif = sarifLog(fixedReport()) as { runs: { results: { properties: Record<string, unknown> }[] }[] };
  const chalk = sarif.runs[0].results.find((r) => r.properties.package === 'chalk');
  assert.equal(chalk?.properties.severity, 'unknown');
  assert.deepEqual(chalk?.properties.fixedIn, []);
});

test('Markdown escapes package names and advisory text, and advisory ids link to their advisory', () => {
  const md = renderMarkdown(fixedReport());
  assert.ok(md.includes('my\\_pkg'), 'underscore in a package name is escaped');
  assert.ok(md.includes('\\[crafted\\]\\(http\\://x\\) input'), 'a link in advisory text is not a live link');
  assert.ok(md.includes('Unrated \\<b\\>issue\\</b\\> \\@here \\| pipe'), 'HTML, mentions and pipes are escaped');
  assert.ok(md.includes('Prototype \\*pollution\\* in lodash'), 'emphasis in advisory text is escaped');
  assert.ok(md.includes('[GHSA-crit-0001](https://osv.dev/vulnerability/GHSA-crit-0001)'), 'advisory ids link to OSV');
  assert.ok(!/(^|[^\\])\*pollution/.test(md), 'no unescaped emphasis remains');
});

test('escapeMarkdown flattens line breaks and escapes each punctuation character that formats text', () => {
  assert.equal(escapeMarkdown('a\nb\r\nc'), 'a b c');
  assert.equal(escapeMarkdown('@scope/pkg_1.0'), '\\@scope/pkg\\_1.0');
  // versions and advisory ids stay copyable: dots and hyphens are not escaped
  assert.equal(escapeMarkdown('lodash 4.17.20 GHSA-crit-0001'), 'lodash 4.17.20 GHSA-crit-0001');
  // a bare URL, an emoji shortcode and a www. host do not autolink or render
  assert.equal(escapeMarkdown('see https://evil.example/x'), 'see https\\://evil.example/x');
  assert.equal(escapeMarkdown(':smile: :+1:'), '\\:smile\\: \\:+1\\:');
  assert.equal(escapeMarkdown('www.example.com'), 'www\\.example.com');
  assert.equal(escapeMarkdown('`code` ~strike~ #head'), '\\`code\\` \\~strike\\~ \\#head');
});

test('a link target that is not http(s) is not made a link', () => {
  const report = fixedReport();
  const hit = report.files[0].result.hits[0];
  hit.vuln = { ...hit.vuln, url: 'javascript:alert(1)' };
  const md = renderMarkdown(report);
  assert.ok(!md.includes('](javascript'), 'no javascript link');
  assert.ok(md.includes('GHSA-crit-0001'), 'the id is still shown as text');
});

test('a long report is cut to GitHub\'s comment limit and says how many findings were left out', () => {
  const md = renderMarkdown(manyVulnerabilities(1500));
  assert.ok(Array.from(md).length <= GITHUB_COMMENT_LIMIT, `length ${Array.from(md).length}`);
  const shown = md.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| Package') && !line.startsWith('| ---')).length;
  const hidden = Number(/\*\*(\d+) more findings not shown\*\*/.exec(md)?.[1]);
  assert.ok(hidden > 0, 'some findings were left out');
  assert.equal(shown + hidden, 1500, 'every finding is either shown or counted');
  assert.match(md, /Run `pnpm cli check` for the full list/);
});

test('a report that fits is not cut', () => {
  const md = renderMarkdown(fixedReport());
  assert.doesNotMatch(md, /not shown/);
});

test('renderReport picks the renderer for the format', () => {
  const report = fixedReport();
  assert.match(renderReport(report, 'text'), /findings? \(/);
  assert.ok(renderReport(report, 'markdown').startsWith('<!-- pkg-guard-check -->'));
  assert.equal(JSON.parse(renderReport(report, 'sarif')).version, '2.1.0');
});

test('the SARIF fingerprint is stable across runs and different for different advisories', () => {
  const fingerprints = (report: CheckReport) => (sarifLog(report) as { runs: { results: { partialFingerprints: Record<string, string> }[] }[] })
    .runs[0].results.map((r) => r.partialFingerprints['pkgGuardFinding/v1']);
  const first = fingerprints(fixedReport());
  assert.deepEqual(fingerprints(fixedReport()), first);
  assert.equal(new Set(first).size, first.length, 'every result has its own fingerprint');
});

test('a result points at the dependency line of its package.json, with columns of the name and version', () => {
  const sarif = sarifLog(fixedReport()) as { runs: { results: { locations: { physicalLocation: { artifactLocation: { uri: string }; region: Record<string, number> } }[] }[] }[] };
  const lodash = sarif.runs[0].results[0].locations[0].physicalLocation;
  assert.equal(lodash.artifactLocation.uri, 'package.json');
  // startColumn is the opening quote of the name (column 5, 1-based); endColumn is the character after the version's closing quote
  assert.deepEqual(lodash.region, { startLine: 3, startColumn: 5, endColumn: 25 });
  const semverResult = sarif.runs[0].results.find((r) => r.locations[0].physicalLocation.artifactLocation.uri === 'apps/web/package.json');
  assert.ok(semverResult, 'a result in the workspace member points at its own package.json');
});

test('the SARIF invocation records an incomplete vulnerability check as a notification', () => {
  const log = sarifLog(fixedReport()) as { runs: { invocations: { executionSuccessful: boolean; toolExecutionNotifications: { message: { text: string } }[] }[] }[] };
  assert.equal(log.runs[0].invocations[0].executionSuccessful, true);
  assert.match(log.runs[0].invocations[0].toolExecutionNotifications[0].message.text, /apps\/web\/package\.json: vulnerability check incomplete: OSV\.dev unreachable\./);
});

test('a report with no findings still renders a valid SARIF log and a Markdown summary', () => {
  const empty: CheckReport = { target: '.', files: [fileOf('package.json', [], [], [])], failing: new Map(), version: '0.2.1' };
  assert.deepEqual(sarifProblems(JSON.parse(renderSarif(empty))), []);
  assert.match(renderMarkdown(empty), /No findings in 1 package\.json\./);
});

test('an incomplete vulnerability check is named in Markdown and in the SARIF run properties', () => {
  const md = renderMarkdown(fixedReport());
  assert.match(md, /### Vulnerability check incomplete\n\n[^\n]*\n\n- apps\/web\/package\.json: OSV\.dev unreachable\./);
  const log = sarifLog(fixedReport()) as { runs: { properties?: { vulnGaps: string[] } }[] };
  assert.deepEqual(log.runs[0].properties?.vulnGaps, ['apps/web/package.json: OSV.dev unreachable']);
  const complete = renderMarkdown(manyVulnerabilities(1));
  assert.doesNotMatch(complete, /check incomplete/);
});

type SarifResult = { ruleId: string; properties: Record<string, unknown>; partialFingerprints: Record<string, string>; locations?: unknown[] };
const sarifResults = (report: CheckReport): SarifResult[] => (sarifLog(report) as { runs: { results: SarifResult[] }[] }).runs[0].results;

test('the same package in dependencies and devDependencies gets two alerts', () => {
  const report = fixedReport();
  const lodash = report.files[0].findings[0];
  report.files[0].findings.push({ ...lodash, entry: { ...lodash.entry, section: 'devDependencies' } });
  const results = sarifResults(report).filter((r) => r.properties.package === 'lodash');
  assert.equal(results.length, 2);
  assert.notEqual(results[0].partialFingerprints['pkgGuardFinding/v1'], results[1].partialFingerprints['pkgGuardFinding/v1']);
  assert.deepEqual(results.map((r) => r.properties.section).sort(), ['dependencies', 'devDependencies']);
});

test('a changed advisory set on a package gives a new fingerprint (the old alert closes, a new one opens)', () => {
  const before = sarifResults(fixedReport()).find((r) => r.properties.package === 'lodash')!.partialFingerprints['pkgGuardFinding/v1'];
  const report = fixedReport();
  report.files[0].result.hits.push({ root: 'lodash', path: ['lodash'], vuln: vuln('GHSA-extra-0001', 'low', 'lodash', '4.17.20') });
  const after = sarifResults(report).find((r) => r.properties.package === 'lodash')!.partialFingerprints['pkgGuardFinding/v1'];
  assert.notEqual(after, before);
});

test('the fingerprint does not depend on the version, so an update of the same advisory keeps its alert', () => {
  const before = sarifResults(fixedReport()).find((r) => r.properties.package === 'lodash')!.partialFingerprints['pkgGuardFinding/v1'];
  const report = fixedReport();
  report.files[0].result.hits[0].vuln = { ...report.files[0].result.hits[0].vuln, version: '4.17.19' };
  const after = sarifResults(report).find((r) => r.properties.package === 'lodash')!.partialFingerprints['pkgGuardFinding/v1'];
  assert.equal(after, before);
});

test('security-severity is set per vulnerability result from its Severity, and not on the other kinds', () => {
  const byPackage = new Map(sarifResults(fixedReport()).map((r) => [r.properties.package as string, r]));
  assert.equal(byPackage.get('lodash')?.properties['security-severity'], '9.5');
  assert.equal(byPackage.get('qs')?.properties['security-severity'], '8.0');
  assert.equal(byPackage.get('minimist')?.properties['security-severity'], '5.5');
  assert.equal(byPackage.get('my_pkg')?.properties['security-severity'], '2.0');
  assert.equal(byPackage.get('chalk')?.properties['security-severity'], '5.0', 'an unrated advisory is in the middle');
  assert.equal(byPackage.get('react')?.properties['security-severity'], undefined);
});

test('rules carry Markdown help next to the plain text', () => {
  const log = sarifLog(fixedReport()) as { runs: { tool: { driver: { rules: { help: { text: string; markdown: string } }[] } } }[] };
  for (const rule of log.runs[0].tool.driver.rules) assert.equal(rule.help.markdown, rule.help.text);
});

test('results are located relative to the repository root, never with ".." or a file URI', () => {
  const report = fixedReport();
  report.repoRoot = path.resolve(process.cwd(), 'apps');
  const results = sarifResults(report);
  const web = results.find((r) => r.properties.package === 'semver') ?? results[0];
  assert.ok(web);
  const uris = results.flatMap((r) => (r.locations ?? []) as { physicalLocation: { artifactLocation: { uri: string; uriBaseId: string } } }[])
    .map((l) => l.physicalLocation.artifactLocation);
  for (const a of uris) {
    assert.equal(a.uriBaseId, '%SRCROOT%');
    assert.doesNotMatch(a.uri, /^\.\.|file:/);
  }
  // a manifest outside the base has no location rather than a "..": the other results keep theirs
  const outside = results.filter((r) => !r.locations);
  assert.equal(outside.length, results.length - uris.length);
  assert.ok(outside.length > 0, 'the root manifest is outside apps/ and is reported without a location');
});

test('the SARIF names its base without a file URI', () => {
  const log = sarifLog(fixedReport()) as { runs: { originalUriBaseIds: Record<string, object> }[] };
  assert.deepEqual(log.runs[0].originalUriBaseIds, { '%SRCROOT%': {} });
});
