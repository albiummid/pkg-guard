// Behaviour tests for issue #67: the Quiet, Balanced and Strict presets and how explicit settings override them.
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFindings } from '../analysis/findings';
import { DEFAULT_PRESET, isPreset, PRESET_SETTINGS, PRESETS, PresetOverrides, resolvePresetSettings } from '../analysis/presets';
import { locateDeps } from '../ecosystems/npm/packageJson';
import { ScanResult, Settings, Vuln } from '../types';

const PKG = '{\n  "dependencies": {\n    "p": "^1.0.0"\n  }\n}\n';

test('the three presets are Quiet, Balanced and Strict, and Strict is the default', () => {
  assert.deepEqual([...PRESETS], ['quiet', 'balanced', 'strict']);
  assert.equal(DEFAULT_PRESET, 'strict');
});

test('each preset maps to its documented values', () => {
  assert.deepEqual(PRESET_SETTINGS.quiet, { minSeverity: 'high', enableOutdated: false, showMajorUpdates: false, checkSync: false });
  assert.deepEqual(PRESET_SETTINGS.balanced, { minSeverity: 'moderate', enableOutdated: true, showMajorUpdates: false, checkSync: true });
  assert.deepEqual(PRESET_SETTINGS.strict, { minSeverity: 'low', enableOutdated: true, showMajorUpdates: true, checkSync: true });
});

test('Strict, the default, keeps the settings that were the defaults before presets', () => {
  assert.deepEqual(resolvePresetSettings(undefined), {
    minSeverity: 'low', enableOutdated: true, showMajorUpdates: true, checkSync: true,
  });
  assert.deepEqual(resolvePresetSettings('strict'), resolvePresetSettings(undefined));
});

test('an unknown or non-string preset falls back to the default', () => {
  for (const bad of ['loud', '', 'Quiet', 42, null, {}]) {
    assert.deepEqual(resolvePresetSettings(bad), PRESET_SETTINGS.strict, `preset ${JSON.stringify(bad)}`);
  }
  assert.equal(isPreset('loud'), false);
  assert.equal(isPreset('balanced'), true);
});

test('with no overrides every option comes from the chosen preset', () => {
  assert.deepEqual(resolvePresetSettings('quiet'), PRESET_SETTINGS.quiet);
  assert.deepEqual(resolvePresetSettings('balanced', {}), PRESET_SETTINGS.balanced);
});

test('an explicit setting overrides the preset for that option only', () => {
  assert.deepEqual(resolvePresetSettings('quiet', { minSeverity: 'low' }), {
    minSeverity: 'low', enableOutdated: false, showMajorUpdates: false, checkSync: false,
  });
  assert.deepEqual(resolvePresetSettings('balanced', { showMajorUpdates: true }), {
    minSeverity: 'moderate', enableOutdated: true, showMajorUpdates: true, checkSync: true,
  });
});

test('an explicit false value still overrides the preset', () => {
  assert.equal(resolvePresetSettings('strict', { checkSync: false }).checkSync, false);
  assert.equal(resolvePresetSettings('quiet', { enableOutdated: true }).enableOutdated, true);
});

test('an undefined override does not count as explicit', () => {
  assert.deepEqual(resolvePresetSettings('balanced', { minSeverity: undefined, checkSync: undefined }), PRESET_SETTINGS.balanced);
});

// A preset changes the Findings the editors show, not only the numbers it resolves to.
const vuln = (severity: Vuln['severity']): Vuln => ({ id: `GHSA-${severity}`, url: 'https://x', summary: 's', severity, pkg: 'p', version: '1.0.0', aliases: [] });

function result(v: Vuln): ScanResult {
  return {
    entries: locateDeps(PKG), installed: new Map([['p', '1.0.0']]), installedFrom: new Map([['p', 'lock']]),
    hits: [{ root: 'p', path: ['p'], vuln: v }], info: new Map(), lock: 'npm',
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv', notes: [],
  };
}

function settingsFor(preset: string, overrides: PresetOverrides = {}): Settings {
  return {
    enableVulnerabilities: true, checkTransitive: true, auditFallback: false, registry: 'https://registry.example',
    ignoredAdvisories: [], ignoredPackages: [], ...resolvePresetSettings(preset, overrides),
  };
}

const vulnCount = (preset: string, v: Vuln, overrides: PresetOverrides = {}) => buildFindings(result(v), settingsFor(preset, overrides)).filter((f) => f.kind === 'vuln').length;

test('a moderate vulnerability shows under Strict and Balanced but not Quiet', () => {
  const moderate = vuln('moderate');
  assert.equal(vulnCount('strict', moderate), 1);
  assert.equal(vulnCount('balanced', moderate), 1);
  assert.equal(vulnCount('quiet', moderate), 0);
});

test('an explicit minSeverity under Quiet shows the low vulnerability again', () => {
  assert.equal(vulnCount('quiet', vuln('low')), 0);
  assert.equal(vulnCount('quiet', vuln('low'), { minSeverity: 'low' }), 1);
});
