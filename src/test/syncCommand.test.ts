import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncCommand } from '../analysis/syncCommand';

const composer = { name: 'composer' as const, installCmd: 'composer install', updateCmd: 'composer update --with-dependencies', overrideSection: '' };

test('syncCommand updates the named packages, and never passes an unsafe name to the shell', () => {
  assert.equal(syncCommand(composer, ['laravel/framework']), 'composer update --with-dependencies laravel/framework');
  assert.equal(syncCommand(composer, ['a/b; rm -rf .', '--no-plugins']), 'composer install');
  assert.equal(syncCommand(composer), 'composer install');
  assert.equal(syncCommand({ name: 'npm', installCmd: 'npm install', overrideSection: '' }, ['zod']), 'npm install');
  assert.equal(syncCommand({ name: 'docker', installCmd: '', overrideSection: '' }, ['node']), '');
});
