import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pinsEffect, rangeEdits } from '../analysis/fixes';
import type { TextEdit } from '../types';

const apply = (text: string, edits: TextEdit[]) => {
  const at = (line: number, ch: number) => text.split('\n').slice(0, line).reduce((n, l) => n + l.length + 1, 0) + ch;
  return [...edits].sort((a, b) => at(b.startLine, b.startChar) - at(a.startLine, a.startChar)).reduce((t, e) => t.slice(0, at(e.startLine, e.startChar)) + e.newText + t.slice(at(e.endLine, e.endChar)), text);
};

test('Fix all on go.mod: the Updates and the Pins, computed one after the other, leave a go.mod', () => {
  const text = 'module example.com/app\n\ngo 1.22\n\nrequire (\n\tgolang.org/x/text v0.3.7\n)\n';
  const updated = apply(text, rangeEdits(text, [{ name: 'golang.org/x/text', version: '0.45.0' }], 'Go'));
  const effect = pinsEffect(updated, [{ section: 'require', name: 'golang.org/x/net', range: 'v0.33.0' }], '/app/go.mod', 'Go');
  assert.equal(effect.type, 'edit');
  const out = apply(updated, effect.type === 'edit' ? effect.edits : []);
  assert.match(out, /golang\.org\/x\/text v0\.45\.0/);
  assert.match(out, /golang\.org\/x\/net v0\.33\.0 \/\/ indirect/);
  assert.doesNotMatch(out, /overrides|[{}]/);
});
