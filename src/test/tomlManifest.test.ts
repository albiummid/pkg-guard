import assert from 'node:assert/strict';
import { test } from 'node:test';
import { locateToml, parseToml, positionOf } from '../tomlManifest';

const TEXT = [
  '# manifest',
  '[package]',
  'name = "app"',
  '',
  '[dependencies]',
  'serde = { version = "1.0", features = ["derive"] } # comment',
  "log.version = '0.4'",
  '',
  '[target.\'cfg(unix)\'.dependencies]',
  'libc = "0.2"',
  '',
  '[[bin]]',
  'name = "a"',
  '[[bin]]',
  'name = """',
  'b"""',
  '[bin.meta]',
  'n = 1_000',
  'at = 2024-01-02T03:04:05Z',
  '',
].join('\r\n');

test('parseToml reads tables, arrays of tables, inline tables, dotted keys and strings, CRLF included', () => {
  assert.deepEqual(parseToml(TEXT), {
    package: { name: 'app' },
    dependencies: { serde: { version: '1.0', features: ['derive'] }, log: { version: '0.4' } },
    target: { 'cfg(unix)': { dependencies: { libc: '0.2' } } },
    bin: [{ name: 'a' }, { name: 'b', meta: { n: 1000, at: '2024-01-02T03:04:05Z' } }],
  });
  assert.throws(() => parseToml('a = 1\na = 2'), /duplicate key/);
  assert.throws(() => parseToml('a = "open'), /unterminated/);
  assert.throws(() => parseToml('[t]\n[t]'), /defined twice/);
  assert.deepEqual(Object.keys(parseToml('__proto__ = 1')), ['__proto__']);
});

test('locateToml gives positions for members and items, and reads past a half-typed line', () => {
  const nodes = locateToml(TEXT);
  const at = (p: string) => nodes.find((n) => n.path.join('/') === p)!;
  const version = at('dependencies/serde/version');
  assert.equal(TEXT.slice(version.valueStart, version.valueEnd), '"1.0"');
  assert.deepEqual(positionOf(TEXT, version.valueStart), { line: 5, col: 20 });
  assert.equal(at('dependencies/serde/features/0').value, 'derive');
  assert.equal(at('bin/1/meta').value !== undefined, true);
  assert.equal(at('bin/1/meta/n').value, 1000);

  const broken = locateToml('[dependencies]\na = "1"\nb = \nc = { version = "2"\nd = "3"\n');
  assert.deepEqual(broken.filter((n) => typeof n.value === 'string').map((n) => n.path.at(-1)), ['a', 'version', 'd']);
});
