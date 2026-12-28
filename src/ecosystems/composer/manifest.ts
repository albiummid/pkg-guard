// composer.json: the dependencies it declares, where they are written, and edits of them. Platform requirements (`php`, `ext-*`,
// `lib-*`, `composer-runtime-api`) have no vendor in their name; they are not packages and are left to the Compatibility check.
import { rewriteConstraint } from './rewrite';
import { locateJsonDeps, rewriteJson } from '../../jsonManifest';
import { stripBom } from '../../text';
import { DepEntry, RangeUpdate, Section, TextEdit } from '../../types';

const SECTIONS: Record<string, Section> = { require: 'dependencies', 'require-dev': 'devDependencies' };

/** A package name (`vendor/package`), as opposed to a platform requirement. */
export const isPackageName = (name: string): boolean => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(name);

/** Package names are case-insensitive; the registry, the lock and OSV.dev write them in lower case. */
export function locateDeps(text: string): DepEntry[] {
  return locateJsonDeps(text, SECTIONS, isPackageName).map((e) => ({ ...e, name: e.name.toLowerCase() }));
}

export function rangeEdits(text: string, updates: RangeUpdate[]): TextEdit[] {
  return locateDeps(text).flatMap((e) => {
    const u = updates.find((x) => x.name === e.name && (!x.section || x.section === e.section));
    if (!u) return [];
    // a caller may hand over a constraint it has already built
    const newText = /^v?\d[\w.+-]*$/i.test(u.version) ? rewriteConstraint(e.range, u.version) : u.version;
    return [{ startLine: e.line, startChar: e.versionStart, endLine: e.line, endChar: e.versionEnd, newText }];
  });
}

/** The whole document as `change` left it, keeping indentation and line endings. */
function edit(source: string, change: (manifest: any) => void): TextEdit[] {
  const text = stripBom(source);
  const manifest = JSON.parse(text);
  change(manifest);
  const lines = text.split('\n');
  return [{ startLine: 0, startChar: 0, endLine: lines.length - 1, endChar: lines[lines.length - 1].length, newText: rewriteJson(text, manifest) }];
}

const keyOf = (section: string): string => (section === 'devDependencies' || section === 'require-dev' ? 'require-dev' : 'require');

export function addDependencyEdits(text: string, section: string, name: string, range: string): TextEdit[] {
  return edit(text, (m) => {
    const key = keyOf(section);
    m[key] = { ...(m[key] ?? {}), [name]: range };
    if (m.config?.['sort-packages']) m[key] = Object.fromEntries(Object.entries(m[key]).sort(([a], [b]) => a.localeCompare(b, 'en')));
  });
}

export function removeDependencyEdits(text: string, name: string, section?: Section): TextEdit[] {
  return edit(text, (m) => {
    for (const key of section ? [keyOf(section)] : Object.keys(SECTIONS)) {
      for (const declared of Object.keys(m[key] ?? {})) if (declared.toLowerCase() === name.toLowerCase()) delete m[key][declared];
      if (m[key] && !Object.keys(m[key]).length) delete m[key];
    }
  });
}
