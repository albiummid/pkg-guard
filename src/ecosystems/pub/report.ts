// The pub wording of the upgrade report.
import type { UpgradeReportSupport } from '../adapter';
import { compare, rewriteRange } from './version';
import { child, parseYaml } from './yaml';
import { stripBom } from '../../text';
import { ReportRow } from '../../types';

function installCommands(_tool: string, rows: ReportRow[]): string[] {
  const lines: string[] = [];
  for (const [section, prefix] of [['dependencies', ''], ['devDependencies', 'dev:']] as const) {
    const best = new Map<string, ReportRow>();
    for (const x of rows) if (x.section === section && (!best.has(x.name) || compare(x.target, best.get(x.name)!.target) > 0)) best.set(x.name, x);
    const specs = [...best.values()].map((x) => `"${prefix}${x.name}:${rewriteRange(x.range, x.target)}"`);
    if (specs.length) lines.push(`dart pub add ${specs.join(' ')}`);
  }
  return lines;
}

export const pubReport: UpgradeReportSupport = {
  installCommands,
  noteRow: () => {},
  projectName: (text) => child(parseYaml(stripBom(text)), 'name')?.value || undefined,
  wording: {
    unchecked: 'SDK and dependency compatibility was not checked; "safe" only reflects the version numbers.',
    safe: 'Patch releases and minor releases of stable (1.0.0+) packages. Semantic versioning promises no breaking changes, and no requirement conflicts were found.',
    caution: '0.x minor releases (which may break) and upgrades with SDK or requirement problems.',
  },
};
