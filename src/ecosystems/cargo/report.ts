// The Cargo wording of the upgrade report.
import type { UpgradeReportSupport } from '../adapter';
import { rewriteRequirement } from './version';
import { parseToml } from '../../tomlManifest';
import { stripBom } from '../../text';
import { ReportRow } from '../../types';

/**
 * The requirements to write, then the command that resolves them. No `cargo add` lines: it would not keep a dependency in its
 * target table or a workspace requirement in the root.
 */
function installCommands(_tool: string, rows: ReportRow[]): string[] {
  const lines = [...new Set(rows.map((r) => `# Cargo.toml: ${r.name} = "${rewriteRequirement(r.range, r.target)}"`))];
  return lines.length ? [...lines, 'cargo fetch'] : [];
}

export const cargoReport: UpgradeReportSupport = {
  installCommands,
  noteRow: () => {},
  projectName(text) {
    try {
      const name = (parseToml(stripBom(text)) as any).package?.name;
      return typeof name === 'string' ? name : undefined;
    } catch {
      return undefined;
    }
  },
  wording: {
    unchecked: 'The Rust version each upgrade needs was not checked; "safe" only reflects the version numbers.',
    safe: 'Patch releases and minor releases of stable (1.0.0+) crates. Semantic versioning promises no breaking changes, and no Rust-version problem was found.',
    caution: '0.x minor releases (which may break) and upgrades that need a newer Rust than the package declares.',
  },
};
