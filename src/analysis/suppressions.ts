import { Settings, Suppression } from '../types';

/** The Advisory ids and package names that are hidden at a given time. */
export interface ActiveSuppressions {
  advisories: Set<string>;
  packages: Set<string>;
}

/** Whether a Suppression still applies at `now`. */
export function isActive(s: Suppression, now: Date = new Date()): boolean {
  if (!s.expires) return true;
  const at = Date.parse(s.expires);
  return !Number.isNaN(at) && now.getTime() < at;
}

/**
 * Merges the legacy ignore lists (`ignoredAdvisories`, `ignoredPackages`, which never expire) with the Suppressions that have not
 * expired yet. Expired Suppressions are left out, so their Findings reappear on the next build.
 */
export function activeSuppressions(s: Settings, now: Date = new Date()): ActiveSuppressions {
  const advisories = new Set(s.ignoredAdvisories);
  const packages = new Set(s.ignoredPackages);
  for (const x of s.suppressions ?? []) {
    if (isActive(x, now)) (x.kind === 'advisory' ? advisories : packages).add(x.id);
  }
  return { advisories, packages };
}
