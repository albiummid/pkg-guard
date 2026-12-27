export type Section = 'dependencies' | 'devDependencies' | 'optionalDependencies';

export interface DepEntry {
  name: string;
  range: string;
  section: Section;
  line: number;
  /** column of the opening quote of the name */
  nameStart: number;
  /** column just after the closing quote of the version */
  end: number;
  /**
   * column of the first char inside the version quotes, and just past the last. Equal while `range` is not empty: the version is not
   * written on this line (a Dockerfile build argument), so it cannot be edited here
   */
  versionStart: number;
  versionEnd: number;
  /** The prefixes by which source files import the package (PHP namespaces), when the ecosystem maps imports by them. */
  importPrefixes?: string[];
}

export interface KeyLoc {
  key: string;
  line: number;
}

export interface PackageManager {
  name: 'npm' | 'yarn' | 'pnpm' | 'bun' | 'docker' | 'composer' | 'pub' | 'cargo' | 'go' | 'uv' | 'poetry' | 'pipenv' | 'pdm' | 'pip';
  /** Empty when the ecosystem has nothing to install (a Dockerfile). */
  installCmd: string;
  /** The command that brings named packages in line with an edited manifest, where `installCmd` only installs what the lock says. The names are appended. */
  updateCmd?: string;
  /** where a transitive pin goes in package.json (dotted path) */
  overrideSection: string;
  /** directory that holds the lockfile (where install must run), if one was found */
  root?: string;
}

/** A text replacement; 0-based line / column, end exclusive. */
export interface TextEdit {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
  newText: string;
}
