import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { attentionSummary, needsAttention } from '../analysis/findings';
import { DepEntry, Finding, Section } from '../types';

function entry(name: string, section: Section = 'dependencies'): DepEntry {
  return { name, range: '^1.0.0', section, line: 0, nameStart: 0, end: 0, versionStart: 0, versionEnd: 0 };
}

function finding(kind: Finding['kind'], e: DepEntry, level: Finding['level'] = 'warning'): Finding {
  return { kind, entry: e, level, message: 'm', inline: 'i', fixes: [] };
}

test('lists dependencies with a vulnerability, transitive vulnerability, deprecation or unsynced install', () => {
  const es = ['a', 'b', 'c', 'd', 'e'].map((name) => entry(name));
  const fs: Finding[] = [
    finding('vuln', es[0]),
    finding('transitive', es[1]),
    finding('deprecated', es[2]),
    finding('unsynced', es[3]),
  ];
  const res = needsAttention(es, fs);
  assert.deepEqual(res.entries, es.slice(0, 4));
  assert.deepEqual(res.counts, { vuln: 1, transitive: 1, deprecated: 1, unsynced: 1 });
});

test('updates and stale ranges alone do not need attention', () => {
  const es = [entry('a'), entry('b')];
  const res = needsAttention(es, [finding('outdated', es[0], 'info'), finding('stale', es[1], 'info')]);
  assert.deepEqual(res.entries, []);
  assert.deepEqual(res.counts, { vuln: 0, transitive: 0, deprecated: 0, unsynced: 0 });
});

test('no actionable findings gives an empty result', () => {
  const res = needsAttention([entry('a')], []);
  assert.deepEqual(res.entries, []);
  assert.deepEqual(res.counts, { vuln: 0, transitive: 0, deprecated: 0, unsynced: 0 });
});

test('sorts by finding kind then severity level, preserving declaration order on ties', () => {
  const outdated = entry('outdated');
  const stale = entry('stale');
  const unsynced = entry('unsynced');
  const deprecated = entry('deprecated');
  const vulnWarn1 = entry('vulnWarn1');
  const clean = entry('clean');
  const transitive = entry('transitive');
  const vulnErr = entry('vulnErr');
  const vulnWarn2 = entry('vulnWarn2');
  const vulnInfo = entry('vulnInfo');

  const es = [outdated, stale, unsynced, deprecated, vulnWarn1, clean, transitive, vulnErr, vulnWarn2, vulnInfo];
  const fs: Finding[] = [
    finding('outdated', outdated, 'info'),
    finding('stale', stale, 'info'),
    finding('unsynced', unsynced, 'warning'),
    finding('deprecated', deprecated, 'warning'),
    finding('vuln', vulnWarn1, 'warning'),
    finding('transitive', transitive, 'warning'),
    finding('vuln', vulnErr, 'error'),
    finding('vuln', vulnWarn2, 'warning'),
    finding('vuln', vulnInfo, 'info'),
  ];

  const res = needsAttention(es, fs);
  assert.deepEqual(
    res.entries.map((e) => e.name),
    ['vulnErr', 'vulnWarn1', 'vulnWarn2', 'vulnInfo', 'transitive', 'deprecated', 'unsynced'],
  );
  assert.deepEqual(res.counts, { vuln: 4, transitive: 1, deprecated: 1, unsynced: 1 });
  assert.equal(Object.values(res.counts).reduce((a, b) => a + b, 0), res.entries.length);
});

test('a dependency with several findings is listed once, placed and counted by its most serious finding', () => {
  const a = entry('a');
  const b = entry('b');
  const c = entry('c');
  const es = [a, b, c];
  const fs: Finding[] = [
    finding('deprecated', a, 'warning'),
    finding('outdated', a, 'info'),
    finding('unsynced', b, 'warning'),
    finding('vuln', b, 'error'),
    finding('unsynced', c, 'warning'),
    finding('transitive', c, 'warning'),
  ];
  const res = needsAttention(es, fs);
  assert.deepEqual(res.entries, [b, c, a]);
  assert.deepEqual(res.counts, { vuln: 1, transitive: 1, deprecated: 1, unsynced: 0 });
  assert.equal(Object.values(res.counts).reduce((a, b) => a + b, 0), res.entries.length);
});

test('same name in two sections is treated as two dependencies', () => {
  const a = entry('a', 'dependencies');
  const aDev = entry('a', 'devDependencies');
  const res = needsAttention([a, aDev], [
    finding('deprecated', a, 'warning'),
    finding('unsynced', aDev, 'warning'),
    finding('vuln', aDev, 'error'),
  ]);
  assert.deepEqual(
    res.entries.map((e) => `${e.section}:${e.name}`),
    ['devDependencies:a', 'dependencies:a'],
  );
  assert.deepEqual(res.counts, { vuln: 1, transitive: 0, deprecated: 1, unsynced: 0 });
  assert.equal(Object.values(res.counts).reduce((a, b) => a + b, 0), res.entries.length);
});

test('formats attention summary omitting zero kinds', () => {
  const es = ['v1', 'v2', 'd1', 'u1', 'u2'].map((name) => entry(name));
  const fs: Finding[] = [
    finding('vuln', es[0], 'error'),
    finding('vuln', es[1], 'warning'),
    finding('deprecated', es[2], 'warning'),
    finding('unsynced', es[3], 'warning'),
    finding('unsynced', es[4], 'warning'),
  ];
  assert.equal(attentionSummary(needsAttention(es, fs)), '5 · 2 vulnerable · 1 deprecated · 2 out of sync');
});
