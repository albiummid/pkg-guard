// The Pin of Go: minimal version selection takes the highest version anything requires, so raising a requirement in go.mod, or
// adding one marked `// indirect`, forces the version of a transitive module.
import type { PinCapability } from '../adapter';
import { PinRequest, TextEdit } from '../../types';
import { addRequirement } from './gomod';
import { bare } from './version';

function apply(text: string, edits: TextEdit[]): string {
  const lines = text.split('\n');
  const offset = (line: number, ch: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + ch;
  return [...edits].sort((a, b) => b.startLine - a.startLine || b.startChar - a.startChar).reduce((t, e) => t.slice(0, offset(e.startLine, e.startChar)) + e.newText + t.slice(offset(e.endLine, e.endChar)), text);
}

export const goPin: PinCapability = {
  range: (version) => `v${bare(version)}`,
  target: () => undefined,
  effect: (text, fix) => ({ type: 'edit', edits: addRequirement(text, fix.name, fix.range, true) }),
  effects(text, pins: PinRequest[]) {
    const next = pins.reduce((t, p) => apply(t, addRequirement(t, p.name, p.range, true)), text);
    const lines = text.split('\n');
    return { type: 'edit', edits: [{ startLine: 0, startChar: 0, endLine: lines.length - 1, endChar: lines[lines.length - 1].length, newText: next }] };
  },
  audit: async () => undefined,
  hint: (_r, row) => (row.fixedIn ? `run go get ${row.name}@v${bare(row.fixedIn)}` : undefined),
};
