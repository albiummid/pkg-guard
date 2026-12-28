// The npm wording of the upgrade report: the commands that apply its rows, and the notes only npm projects have.
import type { UpgradeReportSupport } from '../adapter';
import { baseVersion, compare, major } from './semver';
import { stripBom } from '../../text';
import { PackageManager, ReportRow, Section } from '../../types';

type NpmTool = Extract<PackageManager['name'], 'npm' | 'yarn' | 'pnpm' | 'bun'>;

const ADD: Record<NpmTool, { cmd: string; dev: string; optional: string }> = {
  npm: { cmd: 'npm install', dev: '-D', optional: '-O' },
  yarn: { cmd: 'yarn add', dev: '-D', optional: '-O' },
  pnpm: { cmd: 'pnpm add', dev: '-D', optional: '-O' },
  bun: { cmd: 'bun add', dev: '-d', optional: '--optional' },
};

function installCommands(pm: string, rows: ReportRow[]): string[] {
  const a = ADD[pm as NpmTool];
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

/** `@types/node` describing a newer Node than the lowest major `engines.node` allows: a non-major row moves to caution, a major row keeps its bucket. */
function checkNodeTypes(row: ReportRow, projectNode: string | undefined): void {
  if (row.name !== '@types/node' || !projectNode) return;
  const base = baseVersion(projectNode);
  const n = base ? major(base) : null;
  const target = major(row.target);
  if (n === null || target === null || target <= n) return;
  row.notes.push(`@types/node ${target} describes Node ${target}, but the project's engines.node is ${projectNode}`);
  if (row.kind !== 'major') row.bucket = 'caution';
}

export const npmReport: UpgradeReportSupport = {
  installCommands,
  noteRow: (row, r) => checkNodeTypes(row, r.projectNode),
  projectName(text) {
    try {
      return JSON.parse(stripBom(text)).name;
    } catch {
      return undefined;
    }
  },
};
