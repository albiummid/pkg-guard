// The OpenIDEA settings schema is generated from VS Code's contributes.configuration (scripts/openidea-settings-schema.js).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(__dirname, '../..');
const generator = require('../../scripts/openidea-settings-schema.js');
const vscodeManifest = JSON.parse(fs.readFileSync(path.join(root, 'platforms/vscode/package.json'), 'utf8'));
const schema = generator.generateSettingsSchema(vscodeManifest.contributes.configuration);
const props = schema.properties;

test('settings schema: has exactly the keys VS Code declares', () => {
  assert.deepEqual(Object.keys(props), Object.keys(vscodeManifest.contributes.configuration.properties));
  assert.ok(Object.keys(props).every((key) => key.startsWith('pkgGuard.')));
});

test('settings schema: types, defaults and bounds carry over', () => {
  assert.equal(props['pkgGuard.preset'].type, 'string');
  assert.deepEqual(props['pkgGuard.preset'].enum, ['quiet', 'balanced', 'strict']);
  assert.equal(props['pkgGuard.preset'].default, 'strict');
  assert.equal(props['pkgGuard.enableVulnerabilities'].type, 'boolean');
  assert.equal(props['pkgGuard.enableVulnerabilities'].default, true);
  assert.equal(props['pkgGuard.refreshIntervalHours'].type, 'number');
  assert.deepEqual([props['pkgGuard.refreshIntervalHours'].minimum, props['pkgGuard.refreshIntervalHours'].maximum, props['pkgGuard.refreshIntervalHours'].default], [0, 168, 6]);
  assert.equal(props['pkgGuard.registry'].default, 'https://registry.npmjs.org');
  assert.equal(props['pkgGuard.ignoredAdvisories'].type, 'array');
  assert.deepEqual(props['pkgGuard.ignoredAdvisories'].items, { type: 'string' });
  assert.deepEqual(props['pkgGuard.ignoredAdvisories'].default, []);
});

test('settings schema: suppressions is a table with scalar columns', () => {
  const table = props['pkgGuard.suppressions'];
  assert.equal(table.type, 'array');
  assert.deepEqual(Object.keys(table.items.properties), ['kind', 'id', 'reason', 'expires']);
  assert.deepEqual(table.items.properties.kind.enum, ['advisory', 'package']);
  assert.equal(table.items.required, undefined);
});

test('settings schema: unset-able VS Code settings become an explicit "preset" choice, since OpenIDEA settings always have a default', () => {
  assert.deepEqual(props['pkgGuard.minSeverity'].enum, [generator.UNSET, 'low', 'moderate', 'high', 'critical']);
  assert.equal(props['pkgGuard.minSeverity'].default, 'preset');
  for (const key of ['enableOutdated', 'showMajorUpdates', 'checkSync']) {
    assert.equal(props[`pkgGuard.${key}`].type, 'string', key);
    assert.deepEqual(props[`pkgGuard.${key}`].enum, ['preset', 'on', 'off'], key);
    assert.equal(props[`pkgGuard.${key}`].default, 'preset', key);
  }
});

test('settings schema: every property is titled, described, defaulted and free of VS Code-only keywords', () => {
  const allowed = new Set(['type', 'title', 'description', 'default', 'enum', 'minimum', 'maximum', 'items', 'properties']);
  const visit = (spec: any, where: string) => {
    for (const keyword of Object.keys(spec)) assert.ok(allowed.has(keyword), `${where}: unexpected keyword ${keyword}`);
    for (const [name, child] of Object.entries<any>(spec.properties ?? {})) visit(child, `${where}.${name}`);
    if (spec.items) visit(spec.items, `${where}[]`);
  };
  for (const [key, spec] of Object.entries<any>(props)) {
    assert.ok(spec.title, `${key} has a title`);
    assert.ok(spec.description, `${key} has a description`);
    assert.notEqual(spec.default, undefined, `${key} has a default`);
    visit(spec, key);
  }
  assert.ok(props['pkgGuard.preset'].description.includes('quiet: Fewest Findings'), 'enumDescriptions are folded into the description');
});

test('settings schema: accepts configuration as an object or an array of sections', () => {
  const section = { properties: { 'x.a': { type: 'boolean', default: true } } };
  const second = { properties: { 'x.b': { type: 'integer', default: 2, markdownDescription: 'md only' } } };
  const both = generator.generateSettingsSchema([section, second]);
  assert.deepEqual(Object.keys(both.properties), ['x.a', 'x.b']);
  assert.equal(both.properties['x.b'].description, 'md only');
  assert.deepEqual(generator.generateSettingsSchema(section).properties['x.a'], { type: 'boolean', title: 'A', default: true });
  assert.throws(() => generator.generateSettingsSchema([section, section]), /duplicate setting "x\.a"/);
  assert.throws(() => generator.generateSettingsSchema([]), /no properties/);
  assert.throws(() => generator.generateSettingsSchema({ properties: { k: { type: 'object' } } }), /unsupported type/);
});

test('settings schema: writeSettingsSchema writes platforms/openidea/settings.schema.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-oi-schema-'));
  try {
    fs.mkdirSync(path.join(dir, 'platforms/vscode'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'platforms/vscode/package.json'), JSON.stringify({ contributes: { configuration: { properties: { 'pkgGuard.x': { type: 'string', default: 'a' } } } } }));
    const target = generator.writeSettingsSchema(dir);
    assert.equal(target, path.join(dir, 'platforms/openidea/settings.schema.json'));
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(target, 'utf8')).properties), ['pkgGuard.x']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings schema: table enum columns default to their first value, or to the VS Code default when there is one', () => {
  const table = props['pkgGuard.suppressions'].items.properties;
  assert.equal(table.kind.default, 'advisory');
  const built = generator.generateSettingsSchema({ properties: { 'x.rows': { type: 'array', description: 'd', items: { type: 'object', properties: {
    mode: { type: 'string', enum: ['a', 'b'] },
    level: { type: 'string', enum: ['a', 'b'], default: 'b' },
    note: { type: 'string' },
  } } } } });
  const columns = built.properties['x.rows'].items.properties;
  assert.equal(columns.mode.default, 'a');
  assert.equal(columns.level.default, 'b');
  assert.equal(columns.note.default, undefined, 'only enum columns get a default');
});

test('settings schema: a free string or number setting without a VS Code default is an error naming the key', () => {
  for (const type of ['string', 'number', 'integer']) {
    assert.throws(() => generator.generateSettingsSchema({ properties: { 'x.noDefault': { type, description: 'd' } } }), /x\.noDefault.*needs a "default"/, type);
  }
  assert.doesNotThrow(() => generator.generateSettingsSchema({ properties: { 'x.ok': { type: 'string', description: 'd', default: '' } } }));
});
