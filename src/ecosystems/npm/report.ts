// The npm parts of the upgrade report: install commands per package manager and the @types/node note.
import { baseVersion, compare, major } from './versions/semver';
import { PackageManager, ReportRow, ScanResult, Section } from '../../types';

/** `@types/node` describing a newer Node than the lowest major `engines.node` allows. */
export function upgradeNotes(name: string, target: string, r: ScanResult): string[] {
  const projectNode = r.projectNode;
  if (name !== '@types/node' || !projectNode) return [];
  const base = baseVersion(projectNode);
  const n = base ? major(base) : null;
  const t = major(target);
  if (n === null || t === null || t <= n) return [];
  return [`@types/node ${t} describes Node ${t}, but the project's engines.node is ${projectNode}`];
}

const ADD: Record<PackageManager['name'], { cmd: string; dev: string; optional: string }> = {
  npm: { cmd: 'npm install', dev: '-D', optional: '-O' },
  yarn: { cmd: 'yarn add', dev: '-D', optional: '-O' },
  pnpm: { cmd: 'pnpm add', dev: '-D', optional: '-O' },
  bun: { cmd: 'bun add', dev: '-d', optional: '--optional' },
};

export function installCommands(pm: PackageManager['name'], rows: ReportRow[]): string[] {
  const a = ADD[pm];
  const lines: string[] = [];
  for (const [section, flag] of [['dependencies', ''], ['devDependencies', ' ' + a.dev], ['optionalDependencies', ' ' + a.optional]] as [Section, string][]) {
    // a package can have several rows in one group (patch + minor); install the highest target once
    const best = new Map<string, string>();
    for (const x of rows) if (x.section === section && (!best.has(x.name) || compare(x.target, best.get(x.name)!) > 0)) best.set(x.name, x.target);
    const specs = [...best].map(([n, t]) => `${n}@${t}`);
    if (specs.length) lines.push(`${a.cmd}${flag} ${specs.join(' ')}`);
  }
  return lines;
}

/** A yarn resolution scoped to the parents that request the package, when no global Pin is offered. */
export function pinHint(name: string, fixed: string, requesters: string[], pm: PackageManager): string | undefined {
  if (pm.name !== 'yarn') return undefined;
  return `scope a resolution to the parent, e.g. ${requesters.map((p) => `"**/${p}/${name}": "^${fixed}"`).join(', ')}`;
}
