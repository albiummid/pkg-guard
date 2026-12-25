// The nightly live smoke test (scripts/smoke.js) without the live services: it covers every ecosystem, accepts a good scan
// (the npm showcase's recordings) and reports one that lost its upstream data.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { startMockServer } from '../../scripts/mock-server';
import { listEcosystems } from '../ecosystems/registry';
import { handle } from '../server';
import { Settings } from '../types';

const root = path.resolve(__dirname, '../..');
const smoke = require(path.join(root, 'scripts/smoke.js'));

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: false,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [],
};

test('smoke: every ecosystem of the engine has a project to scan', () => {
  assert.deepEqual(Object.keys(smoke.projects()).sort(), listEcosystems().map((e) => e.adapter.id).sort());
});

test('smoke: a good scan of the npm showcase has no problems, and one with data missing has', async () => {
  const project = smoke.projects().npm;
  const fixture = path.dirname(project.dir);
  const pkgFile = path.join(project.dir, project.manifest);
  const mock = await startMockServer({ fixtureDir: fixture });
  const saved = { ...process.env };
  Object.assign(process.env, mock.env, { NPM_CONFIG_USERCONFIG: path.join(fixture, 'no-such-npmrc') });
  await handle('{"id":0,"method":"clearCache"}');
  try {
    const reply = JSON.parse(await handle(JSON.stringify({ id: 1, method: 'scan', params: { text: fs.readFileSync(pkgFile, 'utf8'), pkgFile, settings } })));
    assert.deepEqual(smoke.problemsOf('npm', project, reply), []);

    const broken = { result: { ...reply.result, info: {}, findings: [], notes: ['OSV.dev unreachable'] } };
    const problems: string[] = smoke.problemsOf('npm', project, broken);
    assert.ok(problems.includes('the scan noted: OSV.dev unreachable'));
    assert.ok(problems.includes(`no registry versions for ${project.outdated}`));
    assert.ok(problems.includes(`no vulnerability with a version Fix for ${project.vulnerable}`));
    assert.ok(problems.includes(`no Update for ${project.outdated}`));
    assert.ok(problems.includes('no "transitive" Finding'));
    assert.deepEqual(smoke.problemsOf('npm', project, { error: 'boom' }), ['the scan failed: boom']);
  } finally {
    process.env = saved;
    await handle('{"id":0,"method":"clearCache"}');
    await mock.close();
  }
});
