import { Finding, RangeUpdate } from '../types';

/** A Pin of the bulk fix: `name` forced to `range` in `section` (resolutions / overrides / pnpm.overrides). */
export interface PlannedPin {
  section: string;
  name: string;
  range: string;
}

/** What the bulk "Fix vulnerabilities" action writes: a range bump per declared line, and a Pin per package. */
export interface FixPlan {
  updates: Map<string, RangeUpdate>;
  pins: Map<string, PlannedPin>;
}

/**
 * The batch the bulk fix writes, built from the Fixes of `findings`. A slot (a declared line, or a package's Pin) is taken by a
 * vulnerability Fix or a Transitive vulnerability Pin, and a Duplicate versions Fix only fills a slot nothing else took. So the order of
 * the findings never decides a conflict in favour of a Duplicate versions Fix.
 */
/** The Pin a Fix writes: only its section, package and range, not the rest of the Fix. */
const pinOf = (fx: { section: string; name: string; range: string }): PlannedPin => ({ section: fx.section, name: fx.name, range: fx.range });

export function fixPlan(findings: Finding[]): FixPlan {
  const updates = new Map<string, RangeUpdate>();
  const pins = new Map<string, PlannedPin>();
  for (const f of findings) {
    for (const fx of f.fixes) {
      const slot = `${f.entry.section}|${f.entry.name}`;
      if (fx.type === 'setVersion' && (f.kind === 'vuln' || (f.kind === 'duplicate' && !updates.has(slot)))) {
        // the version itself where the Finding names it: a range can be more than an operator and a version
        const version = f.kind === 'vuln' && f.target ? f.target : fx.range.replace(/^(\^|~|>=)/, '');
        updates.set(slot, { name: f.entry.name, version, section: f.entry.section });
      }
      if (fx.type === 'addOverride' && f.kind === 'transitive') pins.set(fx.name, pinOf(fx));
      if (fx.type === 'addOverride' && f.kind === 'duplicate' && !pins.has(fx.name)) pins.set(fx.name, pinOf(fx));
    }
  }
  return { updates, pins };
}
