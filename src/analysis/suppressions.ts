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

/** The longest delay setTimeout accepts (about 24.8 days); a later expiry is reached by re-arming. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Milliseconds until the earliest Suppression that is still active expires, clamped to MAX_TIMER_DELAY_MS. Undefined when no active
 * Suppression has an expiry. Hosts arm one timer with it, re-scan when it fires, and arm again from the new settings.
 */
export function nextExpiryDelay(s: Settings, now: Date = new Date()): number | undefined {
  let earliest: number | undefined;
  for (const x of s.suppressions ?? []) {
    if (!x.expires || !isActive(x, now)) continue;
    const at = Date.parse(x.expires);
    if (earliest === undefined || at < earliest) earliest = at;
  }
  if (earliest === undefined) return undefined;
  return Math.min(Math.max(earliest - now.getTime(), 1), MAX_TIMER_DELAY_MS);
}
