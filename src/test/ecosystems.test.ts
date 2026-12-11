import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { ecosystemById, ecosystemFor, ecosystemForFile, ecosystems } from '../ecosystems';
import type { EcosystemId } from '../types';

test('ecosystem registry: npm is the one stable adapter, picked by package.json and by default', () => {
  assert.deepEqual(ecosystems().map((e) => [e.id, e.status]), [['npm', 'stable']]);
  assert.equal(ecosystemForFile('/p/package.json')?.id, 'npm');
  assert.equal(ecosystemForFile('/p/Cargo.toml'), undefined);
  assert.equal(ecosystemFor(undefined).id, 'npm');
  assert.throws(() => ecosystemFor('/p/Cargo.toml'), /no ecosystem handles Cargo\.toml/);
  assert.throws(() => ecosystemById('nope' as EcosystemId), /unknown ecosystem/);
});

test('core modules reach ecosystems only through the registry and the adapter interface', () => {
  const coreDir = path.resolve(__dirname, '../../src/core');
  const offending: string[] = [];
  for (const file of fs.readdirSync(coreDir).filter((f) => f.endsWith('.ts'))) {
    const text = fs.readFileSync(path.join(coreDir, file), 'utf8');
    for (const m of text.matchAll(/from '(\.\.\/ecosystems[^']*)'/g)) if (m[1] !== '../ecosystems' && m[1] !== '../ecosystems/adapter') offending.push(`${file}: ${m[1]}`);
  }
  assert.deepEqual(offending, []);
});
