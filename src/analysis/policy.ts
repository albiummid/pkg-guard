import * as fs from 'fs';
import * as path from 'path';
import { stripBom } from '../manifest/packageJson';
import { Policy, Settings, Suppression } from '../types';

// The shared policy file and how it combines with host settings. The precedence is recorded in docs/adr/0002-policy-file-precedence.md.

/** The name of the policy file, read from the folder of the scanned package.json. */
export const POLICY_FILE = 'pkg-guard.json';

const SEVERITIES: Settings['minSeverity'][] = ['low', 'moderate', 'high', 'critical'];
const TOP_KEYS = ['minSeverity', 'suppressions'];
const SUPPRESSION_KEYS = ['kind', 'id', 'reason', 'expires'];

export type PolicyResult = { ok: true; policy: Policy } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An ISO 8601 date or instant, as Suppression.expires takes it. */
const isIsoDate = (v: string): boolean => /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v));

/**
 * Reads the text of a policy file. Returns the first problem as a message that completes "pkg-guard.json ...". Unknown keys are
 * rejected, so a misspelt key never silently drops a rule.
 */
export function parsePolicy(text: string): PolicyResult {
  const fail = (error: string): PolicyResult => ({ ok: false, error });
  let data: unknown;
  try {
    data = JSON.parse(stripBom(text));
  } catch {
    return fail('is not valid JSON');
  }
  if (!isObject(data)) return fail('must be a JSON object');
  const unknownTop = Object.keys(data).filter((k) => !TOP_KEYS.includes(k));
  if (unknownTop.length) return fail(`has unknown key ${unknownTop.join(', ')}`);

  const policy: Policy = { suppressions: [] };
  if (data.minSeverity !== undefined) {
    if (typeof data.minSeverity !== 'string' || !SEVERITIES.includes(data.minSeverity as Settings['minSeverity'])) {
      return fail(`minSeverity must be one of ${SEVERITIES.join(', ')}`);
    }
    policy.minSeverity = data.minSeverity as Settings['minSeverity'];
  }
  if (data.suppressions !== undefined) {
    if (!Array.isArray(data.suppressions)) return fail('suppressions must be an array');
    for (const [i, raw] of data.suppressions.entries()) {
      const at = `suppressions[${i}]`;
      if (!isObject(raw)) return fail(`${at} must be an object`);
      const unknown = Object.keys(raw).filter((k) => !SUPPRESSION_KEYS.includes(k));
      if (unknown.length) return fail(`${at} has unknown key ${unknown.join(', ')}`);
      if (raw.kind !== 'advisory' && raw.kind !== 'package') return fail(`${at}.kind must be "advisory" or "package"`);
      if (typeof raw.id !== 'string' || !raw.id.trim()) return fail(`${at}.id must be a non-empty string`);
      if (raw.reason !== undefined && typeof raw.reason !== 'string') return fail(`${at}.reason must be a string`);
      if (raw.expires !== undefined && (typeof raw.expires !== 'string' || !isIsoDate(raw.expires))) {
        return fail(`${at}.expires must be an ISO 8601 date or instant`);
      }
      const s: Suppression = { kind: raw.kind, id: raw.id };
      if (raw.reason !== undefined) s.reason = raw.reason as string;
      if (raw.expires !== undefined) s.expires = raw.expires as string;
      policy.suppressions.push(s);
    }
  }
  return { ok: true, policy };
}

/** What reading the policy file of one folder found. `note` is set when a file exists but is not used. */
export interface PolicyLoad {
  policy?: Policy;
  note?: string;
}

/** Reads `pkg-guard.json` from `dir`. A missing file is no policy; an unreadable or invalid one is a note and no policy. */
export async function readPolicy(dir: string): Promise<PolicyLoad> {
  let text: string;
  try {
    text = await fs.promises.readFile(path.join(dir, POLICY_FILE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    return { note: `${POLICY_FILE} could not be read (${(e as Error).message}); its settings are not applied.` };
  }
  const parsed = parsePolicy(text);
  return parsed.ok ? { policy: parsed.policy } : { note: `${POLICY_FILE} ${parsed.error}; its settings are not applied.` };
}

/**
 * The settings a scan uses once the policy file is applied: the policy's minimum Severity replaces the host's when it sets one, and
 * its Suppressions are added to the host's (each keeps its own expiry). Everything else stays the host's.
 */
export function applyPolicy(s: Settings, p: Policy): Settings {
  return {
    ...s,
    minSeverity: p.minSeverity ?? s.minSeverity,
    suppressions: [...(s.suppressions ?? []), ...p.suppressions],
  };
}

/**
 * Host settings with the policy file of the scanned package.json's folder applied. `notes` holds the problem with the file, if any,
 * for the host to show next to the scan's notes. Never throws: a broken policy file only costs its own rules.
 */
export async function effectiveSettings(s: Settings, pkgFile?: string): Promise<{ settings: Settings; notes: string[] }> {
  if (!pkgFile) return { settings: s, notes: [] };
  const loaded = await readPolicy(path.dirname(pkgFile));
  if (loaded.policy) return { settings: applyPolicy(s, loaded.policy), notes: [] };
  return { settings: s, notes: loaded.note ? [loaded.note] : [] };
}
