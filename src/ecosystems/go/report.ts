// The Go wording of the upgrade report.
import type { UpgradeReportSupport } from '../adapter';
import { ReportRow } from '../../types';
import { parseGoMod } from './gomod';
import { order, written } from './version';

function installCommands(_tool: string, rows: ReportRow[]): string[] {
  const best = new Map<string, string>();
  for (const x of rows) if (!best.has(x.name) || order.compare(x.target, best.get(x.name)!) > 0) best.set(x.name, x.target);
  return best.size ? [`go get ${[...best].map(([name, v]) => `${name}@${written(name, v)}`).join(' ')}`, 'go mod tidy'] : [];
}

export const goReport: UpgradeReportSupport = {
  installCommands,
  noteRow: () => {},
  projectName: (text) => parseGoMod(text).module,
  wording: {
    unchecked: 'Go-version compatibility was not checked; "safe" only reflects the version numbers.',
    safe: 'Patch releases and minor releases of stable (v1.0.0+) modules. Semantic import versioning promises no breaking changes, and no Go-version problems were found.',
    caution: 'v0 minor releases (which may break) and upgrades that need a newer Go.',
  },
};
