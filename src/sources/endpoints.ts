// Endpoint overrides for tests and media capture: the OSV base URL and each ecosystem's public registry base URL can be pointed
// at a local mock server through the sidecar's process environment. They are read on every request (so a test can set them) and
// never from workspace or IDE settings, so an untrusted workspace cannot redirect lookups. Only a loopback address is accepted,
// so a stray or planted variable cannot send lookups to a remote server that answers "no vulnerabilities".

/** The public OSV API. */
export const OSV_DEFAULT = 'https://api.osv.dev/v1';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A loopback http(s) URL from the environment variable `name` without its trailing slashes; undefined when unset, empty or anything else. */
function urlFromEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (!raw || !/^https?:\/\/[^/]/i.test(raw) || !URL.canParse(raw) || !LOOPBACK.has(new URL(raw).hostname)) return undefined;
  return raw.replace(/\/+$/, '');
}

/** OSV base URL: `PKG_GUARD_OSV_URL`, or the public OSV API. */
export function osvBase(): string {
  return urlFromEnv('PKG_GUARD_OSV_URL') ?? OSV_DEFAULT;
}

/** The ecosystem's public registry override, `PKG_GUARD_REGISTRY_<ID>` (for example `PKG_GUARD_REGISTRY_NPM`), when set. */
export function registryOverride(ecosystemId: string): string | undefined {
  return urlFromEnv(`PKG_GUARD_REGISTRY_${ecosystemId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`);
}

/** The public end-of-life API. */
const EOL_DEFAULT = 'https://endoflife.date/api/v1';

/** End-of-life API base URL: `PKG_GUARD_EOL_URL`, or the public API. */
export function eolBase(): string {
  return urlFromEnv('PKG_GUARD_EOL_URL') ?? EOL_DEFAULT;
}
