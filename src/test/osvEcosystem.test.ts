import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearOsvCache, fixedFor, isAffected, osvQuery, OsvEcosystem } from '../sources/osv';

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

/** Replaces global fetch for one test. */
async function withFetch<T>(impl: (url: string, init?: any) => Promise<Response> | Response, body: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init?: any) => impl(String(url), init)) as typeof fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}

/** A made-up ecosystem whose versions are plain integers ("7"), to show nothing about semver is assumed. */
const integers: OsvEcosystem = { id: 'Integers', versions: { compare: (a, b) => Number(a) - Number(b) } };

test('the OSV client asks for the ecosystem it is given, and npm when it is given none', async () => {
  clearOsvCache();
  const asked: unknown[] = [];
  await withFetch(
    (url, init) => {
      if (url.endsWith('/querybatch')) asked.push(...JSON.parse(init.body).queries);
      return json({ results: [{}] });
    },
    async () => {
      await osvQuery([{ name: 'p', version: '1.0.0' }]);
      await osvQuery([{ name: 'p', version: '1.0.0' }], undefined, integers);
    },
  );
  assert.deepEqual(asked, [
    { package: { name: 'p', ecosystem: 'npm' }, version: '1.0.0' },
    { package: { name: 'p', ecosystem: 'Integers' }, version: '1.0.0' },
  ]);
  clearOsvCache();
});

test('the same name and version in two ecosystems are two packages: each gets its own query and its own cached answer', async () => {
  clearOsvCache();
  let batches = 0;
  const out = await withFetch(
    (url, init) => {
      if (url.endsWith('/querybatch')) {
        batches++;
        const eco = JSON.parse(init.body).queries[0].package.ecosystem;
        return json({ results: [{ vulns: eco === 'Integers' ? [{ id: 'GHSA-int' }] : [] }] });
      }
      return json({ id: 'GHSA-int', summary: 's', database_specific: { severity: 'HIGH' } });
    },
    async () => {
      const npm = await osvQuery([{ name: 'p', version: '3' }]);
      const other = await osvQuery([{ name: 'p', version: '3' }], undefined, integers);
      await osvQuery([{ name: 'p', version: '3' }], undefined, integers); // cached now
      return { npm, other };
    },
  );
  assert.equal(batches, 2);
  assert.equal(out.npm.get('p@3'), undefined);
  assert.equal(out.other.get('p@3')![0].id, 'GHSA-int');
  clearOsvCache();
});

test('the ranges of an Advisory are evaluated in the ecosystem\'s version order', () => {
  // "10" is above "9" as integers; as semver strings neither would parse, so they would compare equal
  const affected = [{ package: { name: 'p', ecosystem: 'Integers' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '10' }] }] }];
  assert.equal(isAffected(affected, 'p', '9', integers), true);
  assert.equal(isAffected(affected, 'p', '10', integers), false);
  assert.equal(fixedFor(affected, 'p', '9', integers), '10');
});
