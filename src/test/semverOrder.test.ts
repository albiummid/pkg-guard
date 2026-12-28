import assert from 'node:assert/strict';
import { test } from 'node:test';
import { semverOrder } from '../analysis/semverOrder';

test('semverOrder: prereleases come before their release, and build metadata counts only where asked', () => {
  const plain = semverOrder();
  const sorted = ['1.0.0', '1.0.0-rc.1', '1.0.0-alpha', '0.9.0', '1.0.0-rc.10', 'v1.0.1'].sort(plain.compare);
  assert.deepEqual(sorted, ['0.9.0', '1.0.0-alpha', '1.0.0-rc.1', '1.0.0-rc.10', '1.0.0', 'v1.0.1']);
  assert.equal(plain.compare('1.0.0+a', '1.0.0+b'), 0);
  assert.ok(semverOrder({ build: 'order' }).compare('1.0.0+2', '1.0.0+1') > 0);
  assert.ok(semverOrder({ build: 'order' }).compare('1.0.0+1', '1.0.0') > 0);
  assert.equal(plain.isStable('2.0.0+incompatible'), true);
  assert.equal(plain.isStable('0.0.0-20200101000000-abcdefabcdef'), false);
  assert.ok(plain.compare('nonsense', '0.0.1') < 0);
});
