import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { countImportUsage, createUsageCache, formatUsageHover, isTestOrConfigFile, scanWorkspaceUsage } from '../ecosystems/npm/imports/usage';
import { handle } from '../server';

const p = (...parts: string[]) => path.resolve(...parts);

test('countImportUsage: counts unique files, scoped-package subpaths, and marks unused as "not imported"', () => {
  const pkg = p('/repo/package.json');
  const res = countImportUsage(
    [
      { file: p('/repo/src/a.ts'), text: "import _ from 'lodash';\nimport debounce from 'lodash/debounce';\nrequire('lodash');" },
      { file: p('/repo/src/b.ts'), text: "import { merge } from 'lodash';\nimport { z } from 'zod';" },
      { file: p('/repo/src/d.ts'), text: "import { Button } from '@acme/ui/components/button';\nimport '@acme/ui/styles.css';" },
      { file: p('/repo/src/c.ts'), text: "import './local';\nimport fs from 'node:fs';\n// import unused from 'unused';" },
    ],
    [{ pkgFile: pkg, declared: ['lodash', 'zod', '@acme/ui', 'unused'] }],
  );

  assert.deepEqual(res[pkg], {
    lodash: { files: 2, devOnly: false, tag: 'imported in 2 files' },
    zod: { files: 1, devOnly: false, tag: 'imported in 1 file' },
    '@acme/ui': { files: 1, devOnly: false, tag: 'imported in 1 file' },
    unused: { files: 0, devOnly: false, tag: 'not imported' },
  });
});

test('countImportUsage: classifies dev-only strictly (app.config.ts, auth.config.ts, api-spec.ts are NOT dev-only)', () => {
  const pkg = p('/tmp/my-test-workspace/package.json');
  const res = countImportUsage(
    [
      { file: p('/tmp/my-test-workspace/src/app.test.ts'), text: "import { expect } from 'vitest';" },
      { file: p('/tmp/my-test-workspace/vitest.config.ts'), text: "import { defineConfig } from 'vitest/config';\nimport react from '@vitejs/plugin-react';" },
      { file: p('/tmp/my-test-workspace/test/helpers.ts'), text: "import _ from 'lodash';" },
      { file: p('/tmp/my-test-workspace/src/index.ts'), text: "import _ from 'lodash';\nimport { z } from 'zod';" },
      { file: p('/tmp/my-test-workspace/src/app.config.ts'), text: "import cfg from 'convict';" },
      { file: p('/tmp/my-test-workspace/auth.config.ts'), text: "import auth from 'better-auth';" },
      { file: p('/tmp/my-test-workspace/src/api-spec.ts'), text: "import openapi from 'openapi-types';" },
      { file: p('/tmp/my-test-workspace/src/vite.config.ts'), text: "import v from 'vite';" },
      { file: p('/tmp/my-test-workspace/.eslintrc.cjs'), text: "require('eslint-plugin-import');" },
      { file: p('/tmp/my-test-workspace/.storybook/main.ts'), text: "import sb from '@storybook/react';" },
    ],
    [{ pkgFile: pkg, declared: ['vitest', '@vitejs/plugin-react', 'lodash', 'zod', 'convict', 'better-auth', 'openapi-types', 'vite', 'eslint-plugin-import', '@storybook/react'] }],
  );

  assert.deepEqual(res[pkg].vitest, { files: 2, devOnly: true, tag: 'dev-only' });
  assert.deepEqual(res[pkg]['@vitejs/plugin-react'], { files: 1, devOnly: true, tag: 'dev-only' });
  assert.deepEqual(res[pkg]['eslint-plugin-import'], { files: 1, devOnly: true, tag: 'dev-only' });
  assert.deepEqual(res[pkg]['@storybook/react'], { files: 1, devOnly: true, tag: 'dev-only' });
  // imported in both a test file and a regular source file -> not dev-only
  assert.deepEqual(res[pkg].lodash, { files: 2, devOnly: false, tag: 'imported in 2 files' });
  // parent folder named "my-test-workspace" does not turn src/index.ts into a test file
  assert.deepEqual(res[pkg].zod, { files: 1, devOnly: false, tag: 'imported in 1 file' });
  // arbitrary *.config.*, non-root tool configs, and api-spec.ts are NOT dev-only
  assert.deepEqual(res[pkg].convict, { files: 1, devOnly: false, tag: 'imported in 1 file' });
  assert.deepEqual(res[pkg]['better-auth'], { files: 1, devOnly: false, tag: 'imported in 1 file' });
  assert.deepEqual(res[pkg]['openapi-types'], { files: 1, devOnly: false, tag: 'imported in 1 file' });
  assert.deepEqual(res[pkg].vite, { files: 1, devOnly: false, tag: 'imported in 1 file' });
});

test('isTestOrConfigFile: recognizes test and known root tool-config patterns without false positives', () => {
  for (const rel of [
    'foo.test.ts',
    'foo.spec.jsx',
    'foo.test.d.ts',
    'test/setup.ts',
    'src/__tests__/a.ts',
    '__mocks__/fs.ts',
    'e2e/login.mjs',
    'vite.config.ts',
    'postcss.config.cjs',
    'karma.conf.js',
    '.prettierrc.mjs',
    '.storybook/preview.ts',
    'jest.setup.ts',
  ]) {
    assert.equal(isTestOrConfigFile(rel), true, `expected dev-only: ${rel}`);
  }
  for (const rel of ['src/index.ts', 'src/app.config.ts', 'auth.config.ts', 'auth.setup.ts', 'src/api-spec.ts', 'src/vite.config.ts', 'src/foo_test.ts', 'scripts/cli.js']) {
    assert.equal(isTestOrConfigFile(rel), false, `expected runtime source: ${rel}`);
  }
});

test('countImportUsage: monorepo imports resolve to the nearest declaring package.json', () => {
  const rootPkg = p('/mono/package.json');
  const webPkg = p('/mono/packages/web/package.json');
  const apiPkg = p('/mono/packages/api/package.json');

  const res = countImportUsage(
    [
      { file: p('/mono/packages/web/src/App.tsx'), text: "import _ from 'lodash';\nimport react from 'react';\nimport eslint from 'eslint';" },
      { file: p('/mono/packages/web/eslint.config.mjs'), text: "import eslint from 'eslint';" },
      { file: p('/mono/packages/api/src/server.ts'), text: "import _ from 'lodash';\nimport express from 'express';\nimport undeclared from 'ghost';" },
    ],
    [
      { pkgFile: rootPkg, declared: ['lodash', 'eslint'] },
      { pkgFile: webPkg, declared: ['lodash', 'react'] },
      { pkgFile: apiPkg, declared: ['express'] },
    ],
  );

  // web/src/App.tsx resolves lodash to webPkg (nearest), while api/src/server.ts falls through to rootPkg
  assert.deepEqual(res[webPkg].lodash, { files: 1, devOnly: false, tag: 'imported in 1 file' });
  assert.deepEqual(res[webPkg].react, { files: 1, devOnly: false, tag: 'imported in 1 file' });
  assert.deepEqual(res[apiPkg].express, { files: 1, devOnly: false, tag: 'imported in 1 file' });
  assert.deepEqual(res[rootPkg].lodash, { files: 1, devOnly: false, tag: 'imported in 1 file' });
  // eslint is imported from web/src/App.tsx (runtime) and web/eslint.config.mjs (root tool config), resolving up to rootPkg
  assert.deepEqual(res[rootPkg].eslint, { files: 2, devOnly: false, tag: 'imported in 2 files' });
});

test('formatUsageHover: handles unknown, not imported, dev-only, and imported counts', () => {
  assert.equal(formatUsageHover({ files: 0, devOnly: false, unknown: true, tag: 'usage unknown' }), 'usage unknown');
  assert.equal(formatUsageHover({ files: 0, devOnly: false, tag: 'not imported' }), 'not imported');
  assert.equal(formatUsageHover({ files: 1, devOnly: true, tag: 'dev-only' }), 'dev-only (1 file)');
  assert.equal(formatUsageHover({ files: 3, devOnly: true, tag: 'dev-only' }), 'dev-only (3 files)');
  assert.equal(formatUsageHover({ files: 2, devOnly: false, tag: 'imported in 2 files' }), 'imported in 2 files');
});

test('scanWorkspaceUsage: root-only build/dist skips vs src/build, and overrides honour ignore rules', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-usage-'));
  try {
    const write = (rel: string, content: string) => {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return full;
    };
    const rootPkg = write('package.json', '{}');
    const subPkg = write('packages/app/package.json', '{}');
    write('packages/app/src/index.ts', "import _ from 'lodash';");
    // build/out under src/ MUST be scanned, whereas dist/build at workspace or package root MUST be skipped
    write('packages/app/src/build/helper.ts', "import { z } from 'zod';");
    const dirtySrc = write('packages/app/src/extra.ts', '');
    const dirtyIgnoredDist = write('packages/app/dist/bundle.js', '');
    const dirtyIgnoredBuild = write('build/out.js', '');
    const dirtyIgnoredModules = write('node_modules/fake/index.ts', '');
    write('packages/app/src/index.test.ts', "import { it } from 'vitest';");
    write('node_modules/fake/index.ts', "import _ from 'lodash';\nimport u from 'unused';");
    write('dist/bundle.js', "require('unused');");

    const manifests = [
      { pkgFile: rootPkg, declared: ['lodash', 'unused'] },
      { pkgFile: subPkg, declared: ['lodash', 'zod', 'vitest'] },
    ];
    const overrides = new Map([
      [dirtySrc, "import _ from 'lodash';"],
      [dirtyIgnoredDist, "import _ from 'lodash';"],
      [dirtyIgnoredBuild, "import u from 'unused';"],
      [dirtyIgnoredModules, "import u from 'unused';"],
    ]);
    const res = await scanWorkspaceUsage([dir], manifests, overrides, { cache: createUsageCache() });
    assert.equal(res.incomplete, undefined);
    assert.deepEqual(res.usage[subPkg].lodash, { files: 2, devOnly: false, tag: 'imported in 2 files' });
    assert.deepEqual(res.usage[subPkg].zod, { files: 1, devOnly: false, tag: 'imported in 1 file' });
    assert.deepEqual(res.usage[subPkg].vitest, { files: 1, devOnly: true, tag: 'dev-only' });
    assert.deepEqual(res.usage[rootPkg].lodash, { files: 0, devOnly: false, tag: 'not imported' });
    assert.deepEqual(res.usage[rootPkg].unused, { files: 0, devOnly: false, tag: 'not imported' });

    const rpc = JSON.parse(
      await handle(
        JSON.stringify({
          id: 42,
          method: 'importUsage',
          params: {
            roots: [dir],
            manifests,
            overrides: { [dirtySrc]: "import _ from 'lodash';" },
          },
        }),
      ),
    );
    assert.equal(rpc.id, 42);
    assert.deepEqual(rpc.result.usage[subPkg].lodash, { files: 2, devOnly: false, tag: 'imported in 2 files' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scanWorkspaceUsage: truncation and oversized files mark zero/uncertain results as unknown, not "not imported"', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-trunc-'));
  try {
    const write = (rel: string, content: string) => {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return full;
    };
    const pkg = write('package.json', '{}');
    write('src/a.ts', "import _ from 'lodash';");
    write('src/b.ts', "import { z } from 'zod';");
    write('src/c.test.ts', "import { it } from 'vitest';");
    const manifests = [{ pkgFile: pkg, declared: ['lodash', 'zod', 'vitest', 'chalk'] }];

    // Hit maxFiles = 1 -> truncated
    const truncated = await scanWorkspaceUsage([dir], manifests, undefined, { maxFiles: 1, cache: createUsageCache() });
    assert.equal(truncated.incomplete, true);
    const hasUnknown = Object.values(truncated.usage[pkg]).some((u) => u.unknown && u.tag === 'usage unknown');
    assert.equal(hasUnknown, true);
    assert.deepEqual(truncated.usage[pkg].chalk, { files: 0, devOnly: false, unknown: true, tag: 'usage unknown' });
    assert.notEqual(truncated.usage[pkg].chalk.tag, 'not imported');

    // Hit maxBytes on a large file -> incomplete, so unconfirmed zero-import reads "usage unknown"
    write('src/huge.ts', "import c from 'chalk';\n" + '// '.repeat(200));
    const oversized = await scanWorkspaceUsage([dir], manifests, undefined, { maxBytes: 100, cache: createUsageCache() });
    assert.equal(oversized.incomplete, true);
    assert.deepEqual(oversized.usage[pkg].chalk, { files: 0, devOnly: false, unknown: true, tag: 'usage unknown' });
    // vitest was only seen in c.test.ts, but huge.ts was skipped, so dev-only is uncertain too
    assert.deepEqual(oversized.usage[pkg].vitest, { files: 1, devOnly: false, unknown: true, tag: 'usage unknown' });
    // lodash and zod were seen in runtime source files -> still report their found file count
    assert.equal(oversized.usage[pkg].lodash.tag, 'imported in 1 file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scanWorkspaceUsage: per-file mtime/size cache re-reads only the changed file on refresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-cache-'));
  try {
    const write = (rel: string, content: string) => {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return full;
    };
    const pkg = write('package.json', '{}');
    const a = write('src/a.ts', "import _ from 'lodash';");
    const b = write('src/b.ts', "import { z } from 'zod';");
    const manifests = [{ pkgFile: pkg, declared: ['lodash', 'zod'] }];
    const cache = createUsageCache();

    const read1: string[] = [];
    const r1 = await scanWorkspaceUsage([dir], manifests, undefined, { cache, onRead: (f) => read1.push(f) });
    assert.equal(read1.length, 2);
    assert.equal(r1.usage[pkg].lodash.files, 1);
    assert.equal(r1.usage[pkg].zod.files, 1);

    // Second run with no file changes -> 0 disk reads
    const read2: string[] = [];
    await scanWorkspaceUsage([dir], manifests, undefined, { cache, onRead: (f) => read2.push(f) });
    assert.deepEqual(read2, []);

    // Modify only b.ts (different content length and bump mtime so stat changes reliably)
    fs.writeFileSync(b, "import { z } from 'zod';\nimport _ from 'lodash';");
    const now = new Date(Date.now() + 5_000);
    fs.utimesSync(b, now, now);

    const read3: string[] = [];
    const r3 = await scanWorkspaceUsage([dir], manifests, undefined, { cache, onRead: (f) => read3.push(f) });
    assert.deepEqual(read3, [b]);
    assert.equal(read3.includes(a), false);
    assert.equal(r3.usage[pkg].lodash.files, 2);
    assert.equal(r3.usage[pkg].zod.files, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
