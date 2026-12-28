// Release-cycle end-of-life dates from endoflife.date, for the framework packs.
import { eolBase } from './endpoints';
import { jsonCache } from './jsonCache';

export interface ReleaseCycle {
  /** the release line, such as "11" */
  name: string;
  /** the day its security support ends or ended (YYYY-MM-DD), when known */
  eolFrom?: string;
  isEol: boolean;
}

const cache = jsonCache<ReleaseCycle[]>((body) => {
  const releases = body?.result?.releases;
  if (!Array.isArray(releases)) return null;
  return releases.map((r: any) => ({ name: String(r.name), eolFrom: typeof r.eolFrom === 'string' ? r.eolFrom : undefined, isEol: r.isEol === true }));
});

export const clearEndOfLifeCache = (): void => cache.clear();

/** The release cycles of a product, or null when they cannot be read. */
export function releaseCycles(product: string): Promise<ReleaseCycle[] | null> {
  return cache.get(`${eolBase()}/products/${encodeURIComponent(product)}`);
}

/** Whether a cycle is past its end of life at `now`: by its date, or by the API's flag when it names none. */
export function isPastEol(c: ReleaseCycle, now: Date = new Date()): boolean {
  return c.eolFrom ? c.eolFrom < now.toISOString().slice(0, 10) : c.isEol;
}
