// Rewrites a Composer constraint for an Update, keeping the way it is written: its operator, wildcards and alternatives.
import { satisfies } from './constraint';
import { compare, parseVersion } from './version';

const ALTERNATIVE = /(\s*\|\|?\s*)/;

/** The operator a constraint of one term keeps (`^`, `~`, `>=`); empty for anything else. */
export function rangePrefix(constraint: string): string {
  return /^\s*(\^|~|>=)\s*v?[\d.]+[\w.-]*(@\w+)?\s*$/.exec(constraint)?.[1] ?? '';
}

function rewriteOne(text: string, version: string): string {
  const flag = /@\w+\s*$/.exec(text)?.[0].trim() ?? '';
  const body = text.replace(/@\w+\s*$/, '').trim();
  const numbers = version.replace(/-.*$/, '').split('.');
  let m: RegExpExecArray | null;
  if (body.startsWith('^')) return `^${version}${flag}`;
  if ((m = /^~\s*v?([\d.]+)$/.exec(body))) {
    // `~1.2` allows less than `~1.2.0`: keep the written precision while the numbers it drops are zero
    const written = m[1].split('.').length;
    const short = numbers.slice(written).every((n) => Number(n) === 0) && !version.includes('-');
    return `~${short ? numbers.slice(0, written).join('.') : version}${flag}`;
  }
  if ((m = /^v?(\d+(?:\.\d+)?)\.\*$/i.exec(body))) {
    const written = m[1].split('.').length;
    const wildcard = `${numbers.slice(0, written).join('.')}.*`;
    if (wildcard !== `${m[1]}.*`) return wildcard + flag;
    // the same wildcard would change nothing: the operator with the same upper bound raises the lower one
    return `${written === 1 ? '^' : '~'}${version}${flag}`;
  }
  if ((m = /^(\S+)\s+-\s+(\S+)$/.exec(body))) return `${version} - ${compare(version, m[2]) <= 0 ? m[2] : version}${flag}`;
  const terms = [...body.matchAll(/(>=|<=|!=|<>|==|=|>|<)\s*(v?[\d][\w.-]*)/g)];
  if (terms.length) {
    const lowerBound = terms.find((t) => t[1] === '>=' || t[1] === '>');
    if (terms.length === 1) {
      const op = terms[0][1];
      return `${op === '>' ? '>=' : op === '!=' || op === '<>' ? '^' : op === '<' ? '<=' : op}${version}${flag}`;
    }
    const separator = body.includes(',') ? ', ' : ' ';
    const upper = terms.find((t) => t[1] === '<' || t[1] === '<=');
    const out = [lowerBound || !upper ? `>=${version}` : `<=${version}`];
    if (upper && lowerBound) out.push(satisfies(version, upper[1] + upper[2]) ? upper[1] + upper[2] : `<${Number(numbers[0]) + 1}.0`);
    return out.join(separator) + flag;
  }
  if (parseVersion(body)) return version + flag;
  return `^${version}${flag}`;
}

/**
 * The constraint that asks for `version` in the style of `constraint`. Of several alternatives, the one that allows the version
 * (or shares its major) is rewritten; when none does, a rewritten one is added, so the versions allowed before stay allowed.
 */
export function rewriteConstraint(constraint: string, version: string): string {
  const pieces = constraint.trim().split(ALTERNATIVE);
  if (pieces.length === 1) return rewriteOne(pieces[0], version);
  const major = parseVersion(version)?.nums[0];
  let at = -1;
  for (let i = 0; i < pieces.length; i += 2) {
    if (satisfies(version, pieces[i]) || parseVersion(pieces[i].replace(/^[^\d]*/, '').replace(/(\.\*)+$/, ''))?.nums[0] === major) at = i;
  }
  if (at < 0) return pieces.join('') + pieces[pieces.length - 2] + rewriteOne(pieces[pieces.length - 1], version);
  pieces[at] = rewriteOne(pieces[at], version);
  return pieces.join('');
}
