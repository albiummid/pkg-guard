import type { SyncProblem } from '../adapter';
import { satisfies } from './constraint';
import { isRegistryRange } from './resolve';
import { DepEntry, ScanResult } from '../../types';

/**
 * Why the installed copy or the lock entry of a dependency is out of step with composer.json, or undefined when it is not. Only
 * reported when vendor/ has an installed.json, and not for dev packages left out by `composer install --no-dev`.
 */
export function composerOutOfSync(e: DepEntry, r: ScanResult): SyncProblem | undefined {
  if (!r.hasNodeModules || !isRegistryRange(e.range) || !r.installed.has(e.name)) return undefined;
  const disk = r.onDisk?.get(e.name);
  const locked = r.installedFrom?.get(e.name) === 'lock' ? r.installed.get(e.name) : undefined;
  if (!disk && e.section === 'devDependencies' && !r.entries.some((x) => x.section === 'devDependencies' && r.onDisk?.has(x.name))) return undefined;
  // `composer install` installs what the lock says, so a lock that no longer fits composer.json needs `composer update`
  const why =
    locked && !satisfies(locked, e.range) ? `is locked at ${locked}, which doesn't satisfy ${e.range}. Run composer update ${e.name} to update composer.lock.`
    : !disk ? `is not installed. Run ${r.pm.installCmd} to sync vendor with composer.json.`
    : !satisfies(disk, e.range) ? `has ${disk} installed, which doesn't satisfy ${e.range}. Run ${r.pm.installCmd} to sync vendor with composer.json.`
    : locked && locked !== disk ? `has ${disk} in vendor but ${locked} in composer.lock. Run ${r.pm.installCmd} to sync vendor with composer.lock.`
    : undefined;
  return why ? { message: `${e.name} ${why}`, inline: disk ? `⟳ ${disk} installed` : '⟳ not installed' } : undefined;
}
