#!/usr/bin/env node
// Generates OpenIDEA's settings schema (platforms/openidea/settings.schema.json) from VS Code's `contributes.configuration`,
// so the two hosts keep the same keys (pkgGuard.preset, ...) and cannot drift.
//
// OpenIDEA schema (plugins_lifecycle.md "Settings", plugins/README.md "Multiple pages, groups, lists and tables"):
//   { "properties": { "<key>": { type, title, description?, default, enum?, minimum?, maximum?, items? } } }
// Types: boolean, string (+enum), number, integer, array of strings (add/remove list) or of objects (table with scalar columns).
//
// Dropped on purpose: markdownDescription (description carries the plain text), scope / order / tags / deprecationMessage /
// editPresentation / patternErrorMessage (VS Code UI hints), `required` and nested descriptions' markdown, and enumDescriptions:
// OpenIDEA only has enumOptions from API 1.21 and the plugin declares ^1.21, so they are appended to the description instead.
const fs = require('node:fs');
const path = require('node:path');

const supportedTypes = new Set(['boolean', 'string', 'number', 'integer', 'array']);

/** "pkgGuard.minSeverity" -> "Min severity" */
function titleFromKey(key) {
  const words = key.split('.').pop().replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function describe(spec) {
  let text = spec.description ?? spec.markdownDescription ?? '';
  if (Array.isArray(spec.enum) && Array.isArray(spec.enumDescriptions)) {
    const lines = spec.enum.map((value, index) => (spec.enumDescriptions[index] ? `${value}: ${spec.enumDescriptions[index]}` : undefined)).filter(Boolean);
    if (lines.length) text = `${text}\n\n${lines.join('\n')}`.trim();
  }
  return text;
}

function scalar(key, spec, where) {
  if (!supportedTypes.has(spec.type) || spec.type === 'array') throw new Error(`${where}: unsupported type ${JSON.stringify(spec.type)} for "${key}"`);
  const out = { type: spec.type };
  out.title = spec.title ?? titleFromKey(key);
  const description = describe(spec);
  if (description) out.description = description;
  if (spec.enum) out.enum = spec.enum;
  if (spec.minimum !== undefined) out.minimum = spec.minimum;
  if (spec.maximum !== undefined) out.maximum = spec.maximum;
  if (spec.default !== undefined) out.default = spec.default;
  return out;
}

/**
 * A VS Code setting with no default is "unset" (pkgGuard.minSeverity, enableOutdated, ... then follow pkgGuard.preset). OpenIDEA
 * settings always have a default of their own type, so these become a string enum whose first value, `preset`, means unset;
 * booleans become `preset | on | off`. The plugin must map them back (src/settings.rs).
 */
const UNSET = 'preset';

function convertProperty(key, spec) {
  if (spec.type !== 'array') {
    if (spec.default === undefined && (spec.type === 'boolean' || spec.enum)) {
      const values = spec.type === 'boolean' ? ['on', 'off'] : spec.enum;
      return { ...scalar(key, { ...spec, type: 'string', enum: [UNSET, ...values], enumDescriptions: undefined }, key), default: UNSET };
    }
    const out = scalar(key, spec, key);
    if (out.default === undefined) {
      // Booleans and enums without a default were handled above; a free string or number has no honest default to invent.
      throw new Error(`${key}: a ${spec.type} setting without an enum needs a "default" in VS Code's package.json (OpenIDEA settings always have one)`);
    }
    return out;
  }
  const items = spec.items ?? { type: 'string' };
  const out = { type: 'array', title: spec.title ?? titleFromKey(key) };
  const description = describe(spec);
  if (description) out.description = description;
  if (items.type === 'object') {
    out.items = { type: 'object', properties: {} };
    for (const [column, columnSpec] of Object.entries(items.properties ?? {})) {
      const converted = scalar(column, columnSpec, `${key}.items`);
      // OpenIDEA settings always carry a default: an enum column starts on its first value unless VS Code names one.
      if (converted.default === undefined && Array.isArray(converted.enum) && converted.enum.length) converted.default = converted.enum[0];
      out.items.properties[column] = converted;
    }
  } else {
    out.items = scalar(key, { ...items, description: undefined }, `${key}.items`);
    delete out.items.title;
    delete out.items.description;
  }
  out.default = spec.default ?? [];
  return out;
}

/** `configuration` is an object or an array of objects, as in VS Code's package.json. */
function generateSettingsSchema(configuration) {
  const properties = {};
  for (const section of Array.isArray(configuration) ? configuration : [configuration]) {
    for (const [key, spec] of Object.entries(section?.properties ?? {})) {
      if (key in properties) throw new Error(`duplicate setting "${key}"`);
      properties[key] = convertProperty(key, spec);
    }
  }
  if (!Object.keys(properties).length) throw new Error('contributes.configuration has no properties');
  return { properties };
}

function writeSettingsSchema(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'platforms/vscode/package.json'), 'utf8'));
  const schema = generateSettingsSchema(manifest.contributes?.configuration);
  const target = path.join(root, 'platforms/openidea/settings.schema.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(schema, null, 2)}\n`);
  return target;
}

module.exports = { UNSET, generateSettingsSchema, writeSettingsSchema };

if (require.main === module) {
  console.log(`wrote ${writeSettingsSchema(path.resolve(process.argv[2] ?? path.join(__dirname, '..')))}`);
}
