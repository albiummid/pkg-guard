import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

// compiled to dist/test, so the sources are read from the source tree
const SRC = path.join(__dirname, '..', '..', 'src');
const SPECIFIER = /(?:from\s+|import\s+|import\(\s*|require\(\s*)(['"])([^'"\n]+)\1/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : e.name.endsWith('.ts') ? [full] : [];
  });
}

/** The modules a source file imports by a relative path, as paths under src without an extension. */
function importsOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  return [...text.matchAll(SPECIFIER)].map((m) => m[2]).filter((s) => s.startsWith('.')).map((s) => path.relative(SRC, path.resolve(path.dirname(file), s)).split(path.sep).join('/'));
}

const rel = (file: string): string => path.relative(SRC, file).split(path.sep).join('/');
const inside = (p: string, folder: string): boolean => p === folder || p.startsWith(`${folder}/`);

// The seam of the engine: the core reaches an ecosystem only through the registry (src/ecosystems/registry.ts) and the adapter
// interface (src/ecosystems/adapter.ts). Only the registry may name an adapter's modules.
const ADAPTERS = fs.readdirSync(path.join(SRC, 'ecosystems'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => `ecosystems/${e.name}`);
const inAdapter = (p: string): boolean => ADAPTERS.some((a) => inside(p, a));
const CORE = sourceFiles(SRC).filter((f) => !inside(rel(f), 'test') && !inAdapter(rel(f)) && rel(f) !== 'ecosystems/registry.ts');

/** What a set of files imports from inside an ecosystem adapter's folder. */
const adapterImports = (files: string[]): string[] => files.flatMap((f) => importsOf(f).filter(inAdapter).map((target) => `${rel(f)} imports ${target}`));

test('core modules do not import the modules of an ecosystem adapter', () => {
  assert.ok(CORE.length > 20, 'the core sources were found');
  assert.deepEqual(adapterImports(CORE), []);
});

test('an ecosystem adapter does not reach into another ecosystem', () => {
  const adapters = fs.readdirSync(path.join(SRC, 'ecosystems'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const name of adapters) {
    for (const f of sourceFiles(path.join(SRC, 'ecosystems', name))) {
      const others = adapters.filter((o) => o !== name);
      const offenders = importsOf(f).filter((target) => others.some((o) => inside(target, `ecosystems/${o}`)));
      assert.deepEqual(offenders, [], `${rel(f)} imports another ecosystem`);
    }
  }
});

test('only the ecosystem registry names a framework pack', () => {
  const named = CORE.filter((f) => rel(f) !== 'frameworks/pack.ts').flatMap((f) => importsOf(f).filter((t) => inside(t, 'frameworks') && t !== 'frameworks/pack').map((t) => `${rel(f)} imports ${t}`));
  assert.deepEqual(named, []);
});

test('the boundary check finds a core file that imports an adapter module', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-boundary-'));
  try {
    const file = path.join(dir, 'leak.ts');
    const toSemver = path.relative(dir, path.join(SRC, 'ecosystems', 'npm', 'semver')).split(path.sep).join('/');
    fs.writeFileSync(file, `import { compare } from '${toSemver}';\nexport const x = compare;\n`);
    assert.equal(adapterImports([file]).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
