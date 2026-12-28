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

const showcases: Record<string, Record<string, string>> = require(path.resolve(__dirname, '../../scripts/showcases.json'));

for (const [id, s] of Object.entries(showcases)) {
  test(`showcase: ${id} scans from its recordings alone and shows what its end-to-end scenario uses`, async () => {
    const dir = path.resolve(__dirname, '../../src/test/fixtures/mock', s.fixture);
    const file = path.join(dir, 'project', s.manifest);
    const mock = await startMockServer({ fixtureDir: dir });
    const saved = { ...process.env };
    const realFetch = globalThis.fetch;
    const offMock: string[] = [];
    globalThis.fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(mock.url)) return realFetch(input, init);
      offMock.push(url);
      return Promise.reject(new Error('off the mock'));
    };
    Object.assign(process.env, mock.env, { NPM_CONFIG_USERCONFIG: path.join(dir, 'no-such-npmrc') });
    await handle('{"id":0,"method":"clearCache"}');
    try {
      // a showcase with no vulnerable dependency (Docker) needs a local image scanner for Vulnerabilities, so none is asked for
      const params = { text: fs.readFileSync(file, 'utf8'), pkgFile: file, settings: { ...settings, enableVulnerabilities: !!s.vulnerable } };
      const r = JSON.parse(await handle(JSON.stringify({ id: 1, method: 'scan', params })));
      assert.equal(r.error, undefined);
      const res: ScanResponse = r.result;
      assert.deepEqual([mock.misses, offMock], [[], []]);
      assert.equal(res.ecosystem, s.ecosystem);
      assert.deepEqual(res.notes.filter((n) => !s.notes || !new RegExp(s.notes).test(n)), []);
      const find = (name: string, kind: string) => res.findings.find((f) => f.entry.name === name && f.kind === kind);
      const update = (name: string, kind: string) => find(name, kind)?.fixes.some((x) => x.type === 'setVersion');
      if (s.vulnerable) assert.ok(update(s.vulnerable, 'vuln'), 'a Vulnerability with a version Fix');
      assert.ok(update(s.compat, 'outdated'), 'an Update');
      if (s.transitive) assert.ok(find(s.transitive, 'transitive'), 'a Transitive vulnerability');
      if (s.deprecated) assert.ok(find(s.deprecated, 'deprecated'), 'a deprecation');
    } finally {
      globalThis.fetch = realFetch;
      process.env = saved;
      await handle('{"id":0,"method":"clearCache"}');
      await mock.close();
    }
  });
}
