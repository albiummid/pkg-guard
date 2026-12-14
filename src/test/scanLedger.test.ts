import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScanLedger, pruneMissing } from '../analysis/scanLedger';

test('scan ledger: an older scan never replaces a newer result', () => {
  const l = createScanLedger<string>();
  const a = l.begin('/p/package.json');
  const b = l.begin('/p/package.json');
  assert.equal(l.commit('/p/package.json', b, 'new'), true);
  assert.equal(l.commit('/p/package.json', a, 'old'), false);
  assert.equal(l.states.get('/p/package.json'), 'new');
});

test('scan ledger: retain forgets deleted manifests and keeps the others', () => {
  const l = createScanLedger<string>();
  for (const k of ['/a', '/b']) l.commit(k, l.begin(k), k);
  l.begin('/c'); // scan started, never finished
  const dropped = l.retain((k) => k === '/a');
  assert.deepEqual(dropped.sort(), ['/b', '/c']);
  assert.deepEqual([...l.states.keys()], ['/a']);
  assert.deepEqual(l.retain((k) => k === '/a'), []);
});

test('scan ledger: a file that comes back is scanned and stored afresh', () => {
  const l = createScanLedger<string>();
  l.commit('/a', l.begin('/a'), 'v1');
  l.commit('/a', l.begin('/a'), 'v2');
  assert.equal(l.forget('/a'), true);
  assert.equal(l.forget('/a'), false);
  const seq = l.begin('/a');
  assert.equal(l.commit('/a', seq, 'back'), true);
  assert.equal(l.states.get('/a'), 'back');
});

test('scan ledger: a scan that started before forget() cannot commit after it, even when a later scan has finished', () => {
  const l = createScanLedger<string>();
  const a = l.begin('/a'); // job A starts
  l.forget('/a');
  const b = l.begin('/a'); // job B starts after the forget
  assert.equal(l.commit('/a', b, 'B'), true);
  assert.equal(l.commit('/a', a, 'A'), false); // A is older than the forget: rejected
  assert.equal(l.states.get('/a'), 'B');
});

test('scan ledger: a scan that started before forget() is rejected even when nothing newer committed', () => {
  const l = createScanLedger<string>();
  const a = l.begin('/a');
  l.forget('/a');
  assert.equal(l.commit('/a', a, 'stale'), false);
  assert.equal(l.states.has('/a'), false);
});

test('scan ledger: retainOnly-style drops also reject scans that were running', () => {
  const l = createScanLedger<string>();
  const running = l.begin('/gone');
  assert.deepEqual(l.retain(() => false), ['/gone']);
  assert.equal(l.commit('/gone', running, 'late'), false);
  assert.equal(l.states.has('/gone'), false);
});

test('scan ledger: cancel drops running scans but keeps the stored result', () => {
  const l = createScanLedger<string>();
  l.commit('/a', l.begin('/a'), 'v1');
  const running = l.begin('/a');
  l.cancel('/a');
  assert.equal(l.commit('/a', running, 'late'), false);
  assert.equal(l.states.get('/a'), 'v1');
});

test('pruneMissing keeps manifests that exist or are open and drops the deleted ones', async () => {
  const l = createScanLedger<string>();
  for (const k of ['/present', '/open-but-unsaved', '/deleted']) l.commit(k, l.begin(k), k);
  const checked: string[] = [];
  const dropped = await pruneMissing(l, new Set(['/open-but-unsaved']), async (k) => { checked.push(k); return k === '/present'; });
  assert.deepEqual(dropped, ['/deleted']);
  assert.deepEqual([...l.states.keys()].sort(), ['/open-but-unsaved', '/present']);
  assert.deepEqual(checked.sort(), ['/deleted', '/present']);
});
