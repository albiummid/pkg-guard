// Forgets every cached network reply: OSV advisories and each Ecosystem adapter's registry data. Hosts call it before a re-scan.
import { clearOsvCache } from './osv';
import { ecosystems } from '../ecosystems';

export function clearCaches(): void {
  clearOsvCache();
  for (const e of ecosystems()) e.clearCache();
}
