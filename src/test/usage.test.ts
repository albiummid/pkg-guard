import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { countImportUsage, formatUsageHover, isTestOrConfigFile, scanWorkspaceUsage } from '../imports/usage';
import { handle } from '../server';

const p = (...parts: string[]) => path.resolve(...parts);

test('countImportUsage: counts unique files per dependency and marks unused as "not imported"', () => {
  const pkg = p('/repo/package.json');
  const res = countImportUsage(
    [
      { file: p('/repo/src/a.ts'), text: "import _ from 'lodash';\nimport debounce from 'lodash/debounce';\nrequire('lodash');" },
      { file: p('/repo/src/b.ts'), text: "import { merge } from 'lodash';\nimport { z } from 'zod';" },
      { file: p('/repo/src/c.ts'), text: "import './local';\nimport fs from 'node:fs';\n// import unused from 'unused';" },
    ],
    [{ pkgFile: pkg, declared: ['lodash', 'zod', 'unused'] }],
  );

  assert.deepEqual(res[pkg], {
    lodash: { files: 2, devOnly: false, tag: 'imported in 2 files' },
    zod: { files: 1, devOnly: false, tag: 'imported in 1 file' },
    unused: { files: 0, devOnly: false, tag: 'not imported' },
  });
});

test('countImportUsage: classifies dependencies imported only from test or config files as "dev-only"', () => {
  const pkg = p('/tmp/my-test-workspace/package.json');
  const res = countImportUsage(
    [
      { file: p('/tmp/my-test-workspace/src/app.test.ts'), text: "import { expect } from 'vitest';" },
      { file: p('/tmp/my-test-workspace/vitest.config.ts'), text: "import { defineConfig } from 'vitest/config';\nimport react from '@vitejs/plugin-react';" },
      { file: p('/tmp/my-test-workspace/test/helpers.ts'), text: "import _ from 'lodash';" },
      { file: p('/tmp/my-test-workspace/src/index.ts'), text: "import _ from 'lodash';\nimport { z } from 'zod';" },
      { file: p('/tmp/my-test-workspace/src/config/db.ts'), text: "import pg from 'pg';" },
      { file: p('/tmp/my-test-workspace/.eslintrc.cjs'), text: "require('eslint-plugin-import');" },
      { file: p('/tmp/my-test-workspace/.storybook/main.ts'), text: "import sb from '@storybook/react';" },
    ],
    [{ pkgFile: pkg, declared: ['vitest', '@vitejs/plugin-react', 'lodash', 'zod', 'pg', 'eslint-plugin-import', '@storybook/react'] }],
  );

  assert.deepEqual(res[pkg].vitest, { files: 2, devOnly: true, tag: 'dev-only' });
  assert.deepEqual(res[pkg]['@vitejs/plugin-react'], { files: 1, devOnly: true, tag: 'dev-only' });
  assert.deepEqual(res[pkg]['eslint-plugin-import'], { files: 1, devOnly: true, tag: 'dev-only' });
  assert.deepEqual(res[pkg]['@storybook/react'], { files: 1, devOnly: true, tag: 'dev-only' });
  // imported in both a test file and a regular source file -> not dev-only
  assert.deepEqual(res[pkg].lodash, { files: 2, devOnly: false, tag: 'imported in 2 files' });
  // parent folder named "my-test-workspace" does not turn src/index.ts into a test file
  assert.deepEqual(res[pkg].zod, { files: 1, devOnly: false, tag: 'imported in 1 file' });
  // src/config/db.ts is runtime config, not a tool config file
  assert.deepEqual(res[pkg].pg, { files: 1, devOnly: false, tag: 'imported in 1 file' });
});

test('isTestOrConfigFile: recognizes test and tool-config patterns without false positives', () => {
  for (const rel of [
    'foo.test.ts',
    'foo.spec.jsx',
    'foo_test.js',
    'foo.test.d.ts',
    'test/setup.ts',
    'src/__tests__/a.ts',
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
  for (const rel of ['src/index.ts', 'src/config/env.ts', 'src/attest.ts', 'src/test-utils-helper.ts', 'scripts/cli.js']) {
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
      { file: p('/mono/packages/web/vite.config.ts'), text: "import eslint from 'eslint';" },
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
  // eslint is imported from web/src/App.tsx (runtime) and web/vite.config.ts (config), resolving up to rootPkg
  assert.deepEqual(res[rootPkg].eslint, { files: 2, devOnly: false, tag: 'imported in 2 files' });
});

test('formatUsageHover: keeps file count visible for dev-only dependencies', () => {
  assert.equal(formatUsageHover({ files: 0, devOnly: false, tag: 'not imported' }), 'not imported');
  assert.equal(formatUsageHover({ files: 1, devOnly: true, tag: 'dev-only' }), 'dev-only (1 file)');
  assert.equal(formatUsageHover({ files: 3, devOnly: true, tag: 'dev-only' }), 'dev-only (3 files)');
  assert.equal(formatUsageHover({ files: 2, devOnly: false, tag: 'imported in 2 files' }), 'imported in 2 files');
});

test('scanWorkspaceUsage and server importUsage: walks workspace, skips node_modules/dist, applies overrides', async () => {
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
    const dirtyFile = write('packages/app/src/extra.ts', '');
    write('packages/app/src/index.test.ts', "import { it } from 'vitest';");
    write('node_modules/fake/index.ts', "import _ from 'lodash';\nimport u from 'unused';");
    write('dist/bundle.js', "require('unused');");

    const manifests = [
      { pkgFile: rootPkg, declared: ['lodash', 'unused'] },
      { pkgFile: subPkg, declared: ['lodash', 'vitest'] },
    ];
    const overrides = new Map([[dirtyFile, "import _ from 'lodash';"]]);
    const res = await scanWorkspaceUsage([dir], manifests, overrides);
    assert.deepEqual(res[subPkg].lodash, { files: 2, devOnly: false, tag: 'imported in 2 files' });
    assert.deepEqual(res[subPkg].vitest, { files: 1, devOnly: true, tag: 'dev-only' });
    assert.deepEqual(res[rootPkg].lodash, { files: 0, devOnly: false, tag: 'not imported' });
    assert.deepEqual(res[rootPkg].unused, { files: 0, devOnly: false, tag: 'not imported' });

    const rpc = JSON.parse(
      await handle(
        JSON.stringify({
          id: 42,
          method: 'importUsage',
          params: {
            roots: [dir],
            manifests,
            overrides: { [dirtyFile]: "import _ from 'lodash';" },
          },
        }),
      ),
    );
    assert.equal(rpc.id, 42);
    assert.deepEqual(rpc.result[subPkg].lodash, { files: 2, devOnly: false, tag: 'imported in 2 files' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
