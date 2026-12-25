// The npm showcase project that the README and Marketplace media are captured from (pnpm cli media capture, see
// docs/media/README.md): its recordings must answer every request of a scan, and it must still show what the media story uses.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { startMockServer } from '../../scripts/mock-server';
import { handle } from '../server';
import { ScanResponse, Settings } from '../types';

const fixture = path.resolve(__dirname, '../../src/test/fixtures/mock/npm-showcase');
const pkgFile = path.join(fixture, 'project/package.json');

const settings: Settings = {
  enableVulnerabilities: true, checkTransitive: true, enableOutdated: true, showMajorUpdates: true, checkSync: false,
  minSeverity: 'low', auditFallback: false, registry: 'https://registry.npmjs.org', ignoredAdvisories: [], ignoredPackages: [],
};

test('showcase: the npm showcase scans from its recordings alone and shows what the media story uses', async () => {
  const mock = await startMockServer({ fixtureDir: fixture });
  const saved = { ...process.env };
  Object.assign(process.env, mock.env, { NPM_CONFIG_USERCONFIG: path.join(fixture, 'no-such-npmrc') });
  await handle('{"id":0,"method":"clearCache"}');
  try {
    const r = JSON.parse(await handle(JSON.stringify({ id: 1, method: 'scan', params: { text: fs.readFileSync(pkgFile, 'utf8'), pkgFile, settings } })));
    assert.equal(r.error, undefined);
    const res: ScanResponse = r.result;
    assert.deepEqual(mock.misses, []);
    assert.deepEqual(res.notes, []);
    const has = (name: string, kind: string, level?: string) =>
      res.findings.some((f) => f.entry.name === name && f.kind === kind && (!level || f.level === level));
    // the hover and quick fix shots: a direct Vulnerability with an Update as its preferred Fix
    const lodash = res.findings.find((f) => f.entry.name === 'lodash' && f.kind === 'vuln');
    assert.equal(lodash?.level, 'error');
    assert.match(lodash?.fixes[0]?.title ?? '', /^Update lodash to /);
    // the sidebar: Transitive vulnerabilities, a deprecation and major updates
    assert.ok(has('express', 'transitive'));
    assert.ok(has('request', 'deprecated', 'warning'));
    // the Compatibility check: a major update of react, which react-dom and @testing-library/react peer on
    assert.ok(has('react', 'outdated'));
    assert.equal(res.installed.react, '17.0.2');
  } finally {
    process.env = saved;
    await handle('{"id":0,"method":"clearCache"}');
    await mock.close();
  }
});
