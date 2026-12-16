import type { DepEntry } from './manifest';
import type { Finding } from './findings';

/** A bare package specifier in an import / require / export-from of a source file. */
export interface ImportRef {
  /** package name: first path segment, or `@scope/pkg` */
  name: string;
  line: number;
  /** column of the opening quote of the specifier */
  start: number;
  /** column just after the closing quote */
  end: number;
}

/** What one package.json contributes to the import warnings of a source file below it. */
export interface ManifestFindings {
  entries: DepEntry[];
  findings: Finding[];
}

/** The vulnerability Findings of the package an import refers to. */
export interface ImportFinding {
  ref: ImportRef;
  level: Finding['level'];
  message: string;
  inline: string;
  code?: string;
  url?: string;
}

/** How much and where a declared dependency is imported across source files. */
export interface DepUsage {
  /** Number of scanned source files importing this package that resolve to this manifest. */
  files: number;
  /** True when at least one file imports it and every importing file is a test or config file. */
  devOnly: boolean;
  /** True when the workspace scan hit its file or size limit, so zero or dev-only counts cannot be confirmed. */
  unknown?: boolean;
  /** Concise usage tag: "imported in N file(s)", "not imported", "dev-only", or "usage unknown". */
  tag: string;
}
