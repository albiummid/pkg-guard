import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPrivateModule } from '../ecosystems/go/private';

test('isPrivateModule follows GONOPROXY, else GOPRIVATE, on whole path elements', () => {
  const env = { GOPRIVATE: '*.corp.example.com, github.com/acme' };
  assert.equal(isPrivateModule('git.corp.example.com/team/lib', env), true);
  assert.equal(isPrivateModule('github.com/acme/secret', env), true);
  assert.equal(isPrivateModule('github.com/acme-public/lib', env), false);
  assert.equal(isPrivateModule('github.com/acme/secret', { ...env, GONOPROXY: 'example.org' }), false);
  assert.equal(isPrivateModule('github.com/acme/secret', {}), false);
});
