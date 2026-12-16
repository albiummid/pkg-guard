import type { Settings } from '../types';

// Presets (issue #67): one choice that sets the four options that decide how many Findings show. The editors read the preset and
// the options a user set explicitly; the table below is the documented mapping (README, VS Code settings, GLOSSARY "Preset").

/** The presets, from the fewest Findings to the most. */
export const PRESETS = ['quiet', 'balanced', 'strict'] as const;
export type Preset = (typeof PRESETS)[number];

/** The options a preset sets. */
export type PresetSettings = Pick<Settings, 'minSeverity' | 'enableOutdated' | 'showMajorUpdates' | 'checkSync'>;

/**
 * Used when no preset is set or the value is not one of PRESETS. It is `strict`, the values that were the defaults before presets,
 * so an existing user sees the same Findings after the upgrade.
 */
export const DEFAULT_PRESET: Preset = 'strict';

/** The values each preset sets. Changing one changes what users see, so update the README and the CHANGELOG with it. */
export const PRESET_SETTINGS: Record<Preset, PresetSettings> = {
  quiet: { minSeverity: 'high', enableOutdated: false, showMajorUpdates: false, checkSync: false },
  balanced: { minSeverity: 'moderate', enableOutdated: true, showMajorUpdates: false, checkSync: true },
  strict: { minSeverity: 'low', enableOutdated: true, showMajorUpdates: true, checkSync: true },
};

/**
 * Options the user set explicitly. A key that is undefined takes the preset's value, so a setting the user chose always wins over the
 * preset. Vulnerability checks, the registry and the other options are not part of a preset.
 */
export type PresetOverrides = Partial<PresetSettings>;

export function isPreset(value: unknown): value is Preset {
  return typeof value === 'string' && (PRESETS as readonly string[]).includes(value);
}

/** The four preset options with the preset applied and the explicit overrides on top. An unknown preset means DEFAULT_PRESET. */
export function resolvePresetSettings(preset: unknown, overrides: PresetOverrides = {}): PresetSettings {
  const base = PRESET_SETTINGS[isPreset(preset) ? preset : DEFAULT_PRESET];
  return {
    minSeverity: overrides.minSeverity ?? base.minSeverity,
    enableOutdated: overrides.enableOutdated ?? base.enableOutdated,
    showMajorUpdates: overrides.showMajorUpdates ?? base.showMajorUpdates,
    checkSync: overrides.checkSync ?? base.checkSync,
  };
}
