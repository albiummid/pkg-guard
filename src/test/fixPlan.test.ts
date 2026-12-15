// The bulk "Fix vulnerabilities" batch: a vulnerability Fix or a Transitive vulnerability Pin keeps its slot whatever the order of findings.
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixPlan } from '../analysis/fixPlan';
import { DepEntry, Finding, Section } from '../types';

function entry(name: string, section: Section = 'dependencies'): DepEntry {
  return { name, range: '^1.0.0', section, line: 0, nameStart: 0, end: 0, versionStart: 0, versionEnd: 0 };
}

const bump = (kind: Finding['kind'], e: DepEntry, range: string): Finding => ({ kind, entry: e, level: 'info', message: 'm', inline: 'i', fixes: [{ type: 'setVersion', range, title: 't' }] });
const pin = (kind: Finding['kind'], e: DepEntry, name: string, range: string): Finding => ({
  kind, entry: e, level: 'info', message: 'm', inline: 'i', fixes: [{ type: 'addOverride', section: 'overrides', name, range, title: 't' }],
});

test('a vulnerability bump keeps its line whether the Duplicate versions bump comes first or after', () => {
  const e = entry('lodash');
  const vuln = bump('vuln', e, '^4.17.21');
  const dup = bump('duplicate', e, '^4.17.22');
  for (const order of [[vuln, dup], [dup, vuln]]) {
    const plan = fixPlan(order);
    assert.deepEqual([...plan.updates.values()], [{ name: 'lodash', version: '4.17.21', section: 'dependencies' }], JSON.stringify(order.map((f) => f.kind)));
  }
});

test('a Duplicate versions bump fills its line when nothing else takes it, with the operator removed', () => {
  const plan = fixPlan([bump('duplicate', entry('lodash'), '~4.17.21')]);
  assert.deepEqual([...plan.updates.values()], [{ name: 'lodash', version: '4.17.21', section: 'dependencies' }]);
});

test('a bump on one section does not take the same package declared in another', () => {
  const plan = fixPlan([bump('vuln', entry('lodash', 'dependencies'), '^4.17.21'), bump('duplicate', entry('lodash', 'devDependencies'), '^4.17.21')]);
  assert.equal(plan.updates.size, 2);
});

test('a Transitive vulnerability Pin keeps its package whether the Duplicate versions Pin comes first or after', () => {
  const e = entry('qs');
  const transitive = pin('transitive', e, 'qs', '^6.5.3');
  const dup = pin('duplicate', e, 'qs', '^6.5.2');
  for (const order of [[transitive, dup], [dup, transitive]]) {
    const plan = fixPlan(order);
    assert.deepEqual([...plan.pins.values()], [{ section: 'overrides', name: 'qs', range: '^6.5.3' }], JSON.stringify(order.map((f) => f.kind)));
  }
});

test('a Duplicate versions Pin fills its package when no Transitive vulnerability Pin does', () => {
  const plan = fixPlan([pin('duplicate', entry('qs'), 'qs', '^6.5.2')]);
  assert.deepEqual([...plan.pins.values()], [{ section: 'overrides', name: 'qs', range: '^6.5.2' }]);
});
