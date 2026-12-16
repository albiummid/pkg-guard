import { detectIndent, stripBom } from './packageJson';
import { KeyLoc, Section } from '../../types';

function rewrite(text: string, obj: unknown): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let out = JSON.stringify(obj, null, detectIndent(text));
  if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  if (/\r?\n$/.test(text)) out += eol;
  return out;
}

/** Adds name to a dependency section keeping keys alphabetical (the order npm / yarn write). */
export function addSorted(source: string, section: string, name: string, range: string): string {
  const text = stripBom(source);
  const obj = JSON.parse(text);
  const merged: Record<string, string> = { ...(obj[section] ?? {}), [name]: range };
  obj[section] = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b, 'en')));
  return rewrite(text, obj);
}

/**
 * Removes name from a dependency section (an emptied section is dropped). Without `section`, from every dependency section: the old
 * behaviour, for callers that do not know which section the user picked. A caller that knows the section should pass it, so a package
 * declared in two sections keeps the one the user did not pick.
 */
export function removeDependency(source: string, name: string, section?: Section): string {
  const text = stripBom(source);
  const obj = JSON.parse(text);
  const sections: string[] = section ? [section] : ['dependencies', 'devDependencies', 'optionalDependencies'];
  for (const s of sections) {
    if (obj[s] && name in obj[s]) {
      delete obj[s][name];
      if (!Object.keys(obj[s]).length) delete obj[s];
    }
  }
  return rewrite(text, obj);
}

/** Index of the first non-whitespace character at or after `k`. */
function nextNonWs(text: string, k: number): number {
  while (k < text.length && /\s/.test(text[k])) k++;
  return k;
}

/**
 * Lines of the keys of the top-level object section `section` (such as "scripts"). Scans the whole document with string
 * literals skipped, so a nested key of the same name, or a comma or brace inside a string value, does not match.
 * Works for multi-line and one-line layouts alike.
 */
export function locateKeys(text: string, section: string): KeyLoc[] {
  const out: KeyLoc[] = [];
  let depth = 0;
  let line = 0;
  let sectionAt = -1; // index of the `{` that opens the section object
  let inside = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') line++;
    else if (c === '"') {
      const startLine = line;
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') j++;
        else if (text[j] === '\n') line++;
        j++;
      }
      const raw = text.slice(i + 1, j);
      const colon = nextNonWs(text, j + 1);
      if (text[colon] === ':') {
        if (inside && depth === 2) out.push({ key: raw, line: startLine });
        else if (!inside && sectionAt < 0 && depth === 1 && raw === section) {
          const open = nextNonWs(text, colon + 1);
          if (text[open] === '{') sectionAt = open;
        }
      }
      i = j;
    } else if (c === '{' || c === '[') {
      depth++;
      if (i === sectionAt) inside = true;
    } else if (c === '}' || c === ']') {
      depth--;
      if (inside && depth === 1) inside = false;
    }
  }
  return out;
}
