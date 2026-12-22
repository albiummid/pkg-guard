// `pnpm cli openidea ...` task wiring, run as a separate process against a fixture repository with a stub `openidea-plugin`
// on PATH (a POSIX shell script, so these tests are skipped on Windows). Building and packing need Rust and are covered in CI.
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { cliPath, createRepoFixture, type RepoFixture } from './repoFixture';

const skip = process.platform === 'win32';
let repo: RepoFixture;
let bin: string;
beforeEach(() => {
  repo = createRepoFixture();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-stub-'));
  const stub = path.join(bin, 'openidea-plugin');
  fs.writeFileSync(stub, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_LOG"\n');
  fs.chmodSync(stub, 0o755);
  repo.write('platforms/vscode/package.json', JSON.stringify({
    name: 'pkg-guard', version: '0.1.0', engines: { vscode: '^1.130.0' }, devDependencies: { '@types/vscode': '1.125.0' },
    contributes: { configuration: { properties: { 'pkgGuard.registry': { type: 'string', default: 'https://r', description: 'd' } } } },
  }));
});
afterEach(() => { repo.dispose(); fs.rmSync(bin, { recursive: true, force: true }); });

function openidea(task: string, env: Record<string, string> = {}) {
  const log = path.join(bin, 'calls.log');
  try {
    execFileSync(process.execPath, [cliPath, 'openidea', task], {
      cwd: repo.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PKG_GUARD_ROOT: repo.dir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, STUB_LOG: log, OPENIDEA_KEY: '', OPENIDEA_PUBLISHER: '', ...env },
    });
    return { status: 0, stderr: '', calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  } catch (error: any) {
    return { status: error.status as number, stderr: String(error.stderr), calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  }
}

test('openidea package: a half-set signing configuration fails before any build work', { skip }, () => {
  for (const env of [{ OPENIDEA_KEY: '/keys/me.key' }, { OPENIDEA_PUBLISHER: 'me' }] as Record<string, string>[]) {
    const result = openidea('package', env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Set both OPENIDEA_KEY .* and OPENIDEA_PUBLISHER/);
    assert.equal(result.calls, '', 'nothing was built or packed');
    assert.ok(!fs.existsSync(path.join(repo.dir, 'platforms/openidea/settings.schema.json')), 'no build step ran');
  }
});

test('openidea check: regenerates the settings schema, then asks for a build when dist/plugin.wasm is missing', { skip }, () => {
  const schema = path.join(repo.dir, 'platforms/openidea/settings.schema.json');
  assert.ok(!fs.existsSync(schema));
  const result = openidea('check');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /run `pnpm cli openidea build` first/);
  assert.ok(fs.existsSync(schema), 'schema regenerated on a fresh clone');
  assert.equal(result.calls, '', 'openidea-plugin check is not run without the wasm');
});

test('openidea check: runs openidea-plugin check once the schema and wasm exist', { skip }, () => {
  repo.write('platforms/openidea/dist/plugin.wasm', 'wasm');
  const result = openidea('check');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls, 'check\n');
});
