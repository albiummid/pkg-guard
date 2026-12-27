// The Out-of-sync install problem of a Python dependency: only reported when there is a virtual environment to compare with.
import type { SyncProblem } from '../adapter';
import { DepEntry, ScanResult } from '../../types';
import { conditional, isRegistryRange } from './resolve';
import { matches } from './specifier';

export function pypiOutOfSync(e: DepEntry, r: ScanResult): SyncProblem | undefined {
  if (!r.hasNodeModules || !isRegistryRange(e.range) || !r.installed.has(e.name)) return undefined;
  const disk = r.onDisk?.get(e.name);
  const locked = r.lock !== 'none' && r.installedFrom?.get(e.name) === 'lock' ? r.installed.get(e.name) : undefined;
  // extras and dependency groups are installed only when asked for, and a marker can exclude this machine
  if (!disk && (e.section !== 'dependencies' || conditional.has(e))) return undefined;
  const run = r.pm.installCmd ? ` Run ${r.pm.installCmd} to sync the virtual environment.` : '';
  const why =
    locked && e.range && !matches(locked, e.range) ? `is locked at ${locked}, which doesn't satisfy ${e.range}.${run}`
    : !disk ? `is not installed in the virtual environment.${run}`
    : e.range && !matches(disk, e.range) ? `has ${disk} installed, which doesn't satisfy ${e.range}.${run}`
    : locked && locked !== disk ? `has ${disk} installed but ${locked} is locked.${run}`
    : undefined;
  return why ? { message: `${e.name} ${why}`, inline: disk ? `⟳ ${disk} installed` : '⟳ not installed' } : undefined;
}
