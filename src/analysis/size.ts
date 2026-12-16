import type { ScanResult } from '../types';

/** Formats a byte count into a compact human-readable unpacked size (B, KB, MB, GB). */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const formatted = value < 10 ? value.toFixed(1).replace(/\.0$/, '') : Math.round(value).toString();
  return `${formatted} ${units[idx]}`;
}

export interface PackageSizeInfo {
  bytes: number;
  inline: string;
  hover: string;
}

/**
 * Returns the installed version's unpacked size (and optional target version delta) for `name`,
 * or `undefined` when the registry metadata did not include `dist.unpackedSize`.
 */
export function packageSizeInfo(result: ScanResult, name: string, targetVersion?: string): PackageSizeInfo | undefined {
  const installed = result.installed.get(name);
  const info = result.info.get(name);
  if (!installed || !info) return undefined;
  const bytes = info.manifests[installed]?.unpackedSize;
  if (bytes === undefined) return undefined;

  const inline = formatSize(bytes);
  let hover = `Unpacked size: ${inline}`;
  if (targetVersion && targetVersion !== installed) {
    const targetBytes = info.manifests[targetVersion]?.unpackedSize;
    if (targetBytes !== undefined && targetBytes !== bytes) {
      hover += ` (→ ${formatSize(targetBytes)} in ${targetVersion})`;
    }
  }
  return { bytes, inline, hover };
}
