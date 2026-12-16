// Edits to package.json: Declared ranges, dependency sections and the script entries.
import { addSorted, locateKeys, removeDependency } from '../../manifest/edit';
import { locateDeps } from '../../manifest/packageJson';
import { baseVersion, prefixOf } from '../../versions/semver';
import { replaceAll } from '../../text';
import { KeyLoc, RangeUpdate, Section, TextEdit } from '../../types';

/** Edits that rewrite dependency ranges in package.json (keeps the ^ / ~ style). Empty when nothing matched. */
export function npmRangeEdits(text: string, updates: RangeUpdate[]): TextEdit[] {
  const entries = locateDeps(text);
  const edits: TextEdit[] = [];
  for (const u of updates) {
    const matches = entries.filter((e) => e.name === u.name && (!u.section || e.section === u.section));
    for (const e of matches.slice(0, u.section ? 1 : matches.length)) {
      const prefix = baseVersion(e.range) ? prefixOf(e.range) : '^';
      edits.push({ startLine: e.line, startChar: e.versionStart, endLine: e.line, endChar: e.versionEnd, newText: prefix + u.version });
    }
  }
  return edits;
}

export const npmAddDependencyEdits = (text: string, section: string, name: string, range: string): TextEdit[] => [replaceAll(text, addSorted(text, section, name, range))];

export const npmRemoveDependencyEdits = (text: string, name: string, section?: Section): TextEdit[] => [replaceAll(text, removeDependency(text, name, section))];

export const npmScriptLocations = (text: string): KeyLoc[] => locateKeys(text, 'scripts');
