import type { SyncProblem } from '../adapter';
import { satisfies } from '../../versions/satisfies';
import { DepEntry, ScanResult } from '../../types';

/**
 * Why a dependency's node_modules copy or lockfile entry is out of step with its Declared range, or undefined when it is not. Only
 * reported when a node_modules folder exists, and never for optional dependencies.
 */
export function npmOutOfSync(e: DepEntry, r: ScanResult): SyncProblem | undefined {
  const installed = r.installed.get(e.name);
  const disk = r.onDisk?.get(e.name);
  const from = r.installedFrom?.get(e.name);
  const locked = from === 'lock' ? installed : undefined;
  const why =
    !r.hasNodeModules || e.section === 'optionalDependencies' ? undefined
    : !disk ? 'is not installed'
    : !satisfies(disk, e.range) ? `has ${disk} installed, which doesn't satisfy ${e.range}`
    : locked && !satisfies(locked, e.range) ? `is locked at ${locked}, which doesn't satisfy ${e.range}`
    : locked && locked !== disk ? `has ${disk} in node_modules but ${locked} in the lockfile`
    : undefined;
  if (!why) return undefined;
  return {
    message: `${e.name} ${why}. Run ${r.pm.installCmd} to sync node_modules with package.json.`,
    inline: disk ? `⟳ ${disk} installed` : '⟳ not installed',
  };
}
