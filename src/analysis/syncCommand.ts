import type { PackageManager } from '../types';

// The command is typed into a shell and the names come from a manifest, so only plain package names are appended.
const SAFE_NAME = /^[A-Za-z0-9@][A-Za-z0-9._/@-]*$/;

/** What a Sync runs after `names` changed: empty when the ecosystem has nothing to install. */
export function syncCommand(pm: PackageManager, names: readonly string[] = []): string {
  const safe = names.filter((n) => SAFE_NAME.test(n));
  return pm.updateCmd && safe.length ? `${pm.updateCmd} ${safe.join(' ')}` : pm.installCmd;
}
