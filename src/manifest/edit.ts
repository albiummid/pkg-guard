import { countBraces, detectIndent } from './packageJson';
import { KeyLoc } from '../types';

function rewrite(text: string, obj: unknown): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let out = JSON.stringify(obj, null, detectIndent(text));
  if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  if (/\r?\n$/.test(text)) out += eol;
  return out;
}

/** Adds name to a dependency section keeping keys alphabetical (the order npm / yarn write). */
export function addSorted(text: string, section: string, name: string, range: string): string {
  const obj = JSON.parse(text);
  const merged: Record<string, string> = { ...(obj[section] ?? {}), [name]: range };
  obj[section] = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b, 'en')));
  return rewrite(text, obj);
}

/** Removes name from every dependency section (an emptied section is dropped). */
export function removeDependency(text: string, name: string): string {
  const obj = JSON.parse(text);
  for (const s of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    if (obj[s] && name in obj[s]) {
      delete obj[s][name];
      if (!Object.keys(obj[s]).length) delete obj[s];
    }
  }
  return rewrite(text, obj);
}

/** Raw keys directly inside the object that starts at `s[0]` (a `{`), when the object closes on the same line. */
function oneLineKeys(s: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      if (--depth === 0) break;
    } else if (c === '"') {
      // read the whole string literal; it is a key when a `:` follows it at the object's own level
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      const raw = s.slice(i + 1, j);
      i = j;
      if (depth === 1 && /^\s*:/.test(s.slice(j + 1))) keys.push(raw);
    }
  }
  return keys;
}

/** Lines of the top-level keys of an object section such as "scripts" (values may contain escaped quotes). */
export function locateKeys(text: string, section: string): KeyLoc[] {
  const out: KeyLoc[] = [];
  // the section key starts a line, or follows `{` or `,` on the same line (a one-line object or document)
  const open = new RegExp('(?:^|[{,])\\s*"' + section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"\\s*:\\s*\\{');
  let inside = false;
  let depth = 0;
  text.split(/\r?\n/).forEach((line, i) => {
    if (!inside) {
      const m = open.exec(line);
      if (m) {
        const from = m.index + m[0].length - 1;
        depth = countBraces(line.slice(from));
        if (depth > 0) inside = true;
        // opened and closed on this line: its keys are on this line
        else for (const key of oneLineKeys(line.slice(from))) out.push({ key, line: i });
      }
      return;
    }
    if (depth === 1) {
      const m = /^\s*"((?:[^"\\]|\\.)*)"\s*:/.exec(line);
      if (m) out.push({ key: m[1], line: i });
    }
    depth += countBraces(line);
    if (depth <= 0) inside = false;
  });
  return out;
}
