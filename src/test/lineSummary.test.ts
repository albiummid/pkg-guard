import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineSummaries } from '../analysis/lineSummary';
import { DepEntry, Finding } from '../types';

const entry = (name: string, line = 2): DepEntry => ({ name, range: '^1.0.0', section: 'dependencies', line, nameStart: 4, end: 20, versionStart: 11, versionEnd: 18 }) as DepEntry;
const f = (kind: Finding['kind'], extra: Partial<Finding> = {}): Finding => ({ kind, entry: entry('p'), level: 'info', message: `${kind} message\n• detail`, inline: kind, fixes: [], ...extra });
const vuln = (count: number, target?: string): Finding =>
  f('vuln', { level: 'error', target, unfixed: !target, vulnerable: { name: 'p', version: '1.0.0', count, fixedIn: target } });
const transitive = (name: string, count: number, fixedIn?: string): Finding =>
  f('transitive', { level: 'warning', unfixed: !fixedIn, vulnerable: { name, version: '1.0.0', count, fixedIn } });
const update = f('outdated', { target: '1.5.0', inline: '↑ 1.5.0' });
const major = f('outdated', { target: '2.0.0', inline: '⇡ 2.0.0 major' });
const deprecated = f('deprecated', { level: 'warning', inline: '⚠ deprecated' });
/** The editor text and the sidebar text. */
const texts = (...fs: Finding[]) => { const [s] = lineSummaries(fs); return [s.text, s.short]; };

test('a vulnerable line shows the total count and the version that fixes it, not the newest one', () => {
  assert.deepEqual(texts(vuln(20, '1.3.0'), transitive('qs', 4, '6.5.3'), update, major), ['⚠ 24 vulnerabilities, update to 1.3.0', '⚠ 24 → 1.3.0']);
});

test('without a fix of its own, a vulnerable line names the update, and marks it when only a major exists', () => {
  assert.deepEqual(texts(transitive('qs', 5, '6.5.3'), update, major), ['⚠ 5 vulnerabilities, update to 1.5.0', '⚠ 5 → 1.5.0']);
  assert.deepEqual(texts(transitive('qs', 5, '6.5.3'), major), ['⚠ 5 vulnerabilities, update to 2.0.0 (major)', '⚠ 5 → 2.0.0 (major)']);
});

test('a vulnerable line with nothing to move to says why', () => {
  assert.deepEqual(texts(vuln(1), transitive('qs', 9, '6.5.3'), deprecated), ['⚠ 10 vulnerabilities, deprecated', '⚠ 10 | deprecated']);
  assert.deepEqual(texts(vuln(1)), ['⚠ 1 vulnerability, no fix yet', '⚠ 1 | no fix']);
  assert.deepEqual(texts(transitive('qs', 2, '6.5.3')), ['⚠ 2 vulnerabilities', '⚠ 2']);
});

test('a line without vulnerabilities shows the update, or the single thing it has', () => {
  assert.deepEqual(texts(update, major), ['update available: 1.5.0', '↑ 1.5.0']);
  assert.deepEqual(texts(major), ['major update available: 2.0.0', '⇡ 2.0.0 major']);
  assert.deepEqual(texts(deprecated), ['⚠ deprecated', '⚠ deprecated']);
  assert.deepEqual(texts(f('stale', { inline: '≡ 1.2.0 installed' })), ['≡ 1.2.0 installed', '≡ 1.2.0 installed']);
});

test('the hover details list the packages, most vulnerabilities first, and the other Findings in one sentence', () => {
  const [s] = lineSummaries([vuln(1), transitive('uuid', 1, '9.0.0'), transitive('qs', 5, '6.5.3'), deprecated]);
  assert.equal(s.headline, '7 vulnerabilities (1 direct, 6 transitive)');
  assert.deepEqual(s.packages.map((p) => p.name), ['qs', 'p', 'uuid']);
  assert.deepEqual(s.notes, ['deprecated message']);
  assert.equal(s.level, 'error');
});

test('each dependency has its own summary, and one without Findings has none', () => {
  assert.deepEqual(lineSummaries([]), []);
  assert.deepEqual(lineSummaries([update, { ...update, entry: entry('q', 3) }]).map((s) => [s.name, s.line]), [['p', 2], ['q', 3]]);
});
