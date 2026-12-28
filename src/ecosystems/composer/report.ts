// The Composer wording of the upgrade report.
import type { UpgradeReportSupport } from '../adapter';
import { rewriteConstraint } from './rewrite';
import { compare } from './version';
import { stripBom } from '../../text';
import { ReportRow } from '../../types';

function installCommands(_tool: string, rows: ReportRow[]): string[] {
  const lines: string[] = [];
  for (const [section, flag] of [['dependencies', ''], ['devDependencies', ' --dev']] as const) {
    const best = new Map<string, ReportRow>();
    for (const x of rows) if (x.section === section && (!best.has(x.name) || compare(x.target, best.get(x.name)!.target) > 0)) best.set(x.name, x);
    const specs = [...best.values()].map((x) => `"${x.name}:${rewriteConstraint(x.range, x.target)}"`);
    if (specs.length) lines.push(`composer require${flag} ${specs.join(' ')} --with-all-dependencies`);
  }
  return lines;
}

export const composerReport: UpgradeReportSupport = {
  installCommands,
  noteRow: () => {},
  projectName(text) {
    try {
      return JSON.parse(stripBom(text)).name;
    } catch {
      return undefined;
    }
  },
  wording: {
    unchecked: 'PHP-version and dependency compatibility was not checked; "safe" only reflects the version numbers.',
    safe: 'Patch releases and minor releases of stable (1.0.0+) packages. Semantic versioning promises no breaking changes, and no requirement conflicts were found.',
    caution: '0.x minor releases (which may break) and upgrades with PHP-version or requirement problems.',
  },
};
