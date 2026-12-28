// A read-only client of the OCI Distribution API (Docker Hub, GHCR, private registries): the tags of a repository and the digest a tag
// points to. Results are cached like the npm registry's.
import type { RegistryClient, RegistryContext } from '../adapter';
import type { RegistryInfo } from '../../types';
import { registryOverride } from '../../sources/endpoints';
import { mayContact, readDockerConfig } from './auth';
import { DOCKER_HUB, ImageRef, repositoryName, repositoryOf } from './reference';
import { dockerVersions, parseTag, suggest } from './tags';

const TTL = 60 * 60 * 1000;
/** A failure that may be temporary is only remembered briefly, or as long as the registry asks. */
const RETRY_TTL = 60 * 1000;
const MAX_PAGES = 50;
const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** The outcome of one lookup; `problem` completes "no update information for X: ...". */
type Lookup<T> = { value: T; problem?: undefined } | { value?: undefined; problem: string };

class LookupError extends Error {
  constructor(message: string, readonly ttl = RETRY_TTL) {
    super(message);
  }
}

const cache = new Map<string, { until: number; lookup: Lookup<any> }>();
const inflight = new Map<string, Promise<Lookup<any>>>();
const tokens = new Map<string, { until: number; token: string }>();

function cached<T>(key: string, load: () => Promise<T>): Promise<Lookup<T>> {
  const hit = cache.get(key);
  if (hit && Date.now() < hit.until) return Promise.resolve(hit.lookup);
  const running = inflight.get(key);
  if (running) return running;
  const job = load()
    .then<[Lookup<T>, number], [Lookup<T>, number]>(
      (value) => [{ value }, TTL],
      (e) => (e instanceof LookupError ? [{ problem: e.message }, e.ttl] : [{ problem: 'the registry could not be reached' }, RETRY_TTL]),
    )
    .then(([lookup, ttl]) => {
      cache.set(key, { until: Date.now() + ttl, lookup });
      inflight.delete(key);
      return lookup;
    });
  inflight.set(key, job);
  return job;
}

const isLocal = (registry: string): boolean => /^(?:localhost|127\.0\.0\.1)(?::|$)/.test(registry);
const baseUrl = (registry: string): string => (registry === DOCKER_HUB && registryOverride('docker')) || `${isLocal(registry) ? 'http' : 'https'}://${registry === DOCKER_HUB ? 'registry-1.docker.io' : registry}`;

/** The parameters of a `WWW-Authenticate: Bearer realm="...",service="..."` challenge. */
function challenge(header: string | null): Record<string, string> | undefined {
  if (!header || !/^bearer\s/i.test(header)) return undefined;
  return Object.fromEntries([...header.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1].toLowerCase(), m[2]]));
}

/**
 * Asks the token service a registry names for a pull token. The stored credentials of that registry, and only those, are sent along,
 * as `docker pull` does, and only over https (or to this machine).
 */
async function pullToken(ref: ImageRef, params: Record<string, string>, basic: string | undefined): Promise<string> {
  let url: URL;
  try {
    url = new URL(params.realm);
  } catch {
    throw new LookupError('the registry asked for a login it does not describe');
  }
  if (url.protocol !== 'https:' && !(isLocal(ref.registry) && isLocal(url.host))) throw new LookupError('the registry asked for a login over an unencrypted connection');
  if (params.service) url.searchParams.set('service', params.service);
  url.searchParams.set('scope', `repository:${ref.repo}:pull`);
  const res = await fetch(url, { headers: basic ? { authorization: `Basic ${basic}` } : {}, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw failure(res);
  const body: any = await res.json();
  const token = body?.token ?? body?.access_token;
  if (typeof token !== 'string') throw new LookupError('the registry gave no access token');
  tokens.set(`${ref.registry}/${ref.repo}`, { token, until: Date.now() + (Math.max(60, Number(body.expires_in) || 60) - 10) * 1000 });
  return token;
}

function failure(res: Response): LookupError {
  if (res.status === 429) {
    const after = Number(res.headers.get('retry-after'));
    return new LookupError('the registry limits how often it may be asked (HTTP 429)', Math.min(Math.max(after * 1000 || 0, RETRY_TTL), TTL));
  }
  // Docker Hub answers 401 for a repository that does not exist, as for a private one
  if (res.status === 401 || res.status === 403 || res.status === 404) return new LookupError('the registry does not have it, or asks for a login', TTL);
  return new LookupError(`the registry answered HTTP ${res.status}`);
}

async function request(ref: ImageRef, url: string, init: { method?: string; accept: string }): Promise<Response> {
  const basic = readDockerConfig().basic.get(ref.registry);
  const send = (authorization?: string) =>
    fetch(url, { method: init.method ?? 'GET', headers: { accept: init.accept, ...(authorization ? { authorization } : {}) }, signal: AbortSignal.timeout(30000) });
  const known = tokens.get(`${ref.registry}/${ref.repo}`);
  let res = await send(known && Date.now() < known.until ? `Bearer ${known.token}` : undefined);
  if (res.status === 401) {
    const header = res.headers.get('www-authenticate');
    const bearer = challenge(header);
    if (bearer?.realm) res = await send(`Bearer ${await pullToken(ref, bearer, basic)}`);
    else if (basic && /^basic\b/i.test(header ?? '') && (url.startsWith('https:') || isLocal(ref.registry))) res = await send(`Basic ${basic}`);
  }
  if (!res.ok) throw failure(res);
  return res;
}

async function loadTags(ref: ImageRef): Promise<string[]> {
  const base = baseUrl(ref.registry);
  const tags: string[] = [];
  let url: string | undefined = `${base}/v2/${ref.repo}/tags/list?n=1000`;
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const res: Response = await request(ref, url, { accept: 'application/json' });
    const body: any = await res.json();
    for (const t of body?.tags ?? []) if (typeof t === 'string') tags.push(t);
    const next: string | undefined = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(res.headers.get('link') ?? '')?.[1];
    const resolved: URL | undefined = next ? new URL(next, url) : undefined;
    // the next page is on the same registry, or it is not followed: the request carries a token
    url = resolved && resolved.origin === new URL(base).origin ? resolved.href : undefined;
  }
  return tags;
}

async function loadDigest(ref: ImageRef, tag: string): Promise<string> {
  const url = `${baseUrl(ref.registry)}/v2/${ref.repo}/manifests/${encodeURIComponent(tag)}`;
  for (const method of ['HEAD', 'GET']) {
    const digest = (await request(ref, url, { method, accept: MANIFEST_TYPES })).headers.get('docker-content-digest');
    if (digest && /^sha256:[a-f0-9]{64}$/.test(digest)) return digest;
  }
  throw new LookupError('the registry does not say which digest the tag has');
}

const REFUSED = 'its registry is not a well-known public one, and the workspace is not trusted';

/** Ubuntu's interim releases (22.10) are supported for nine months: only the long-term ones (even year, .04) are offered. */
const isInterimUbuntu = (ref: ImageRef, tag: string): boolean => {
  const n = parseTag(tag)?.numbers;
  return ref.registry === DOCKER_HUB && ref.repo === 'library/ubuntu' && !!n && n.length > 1 && (n[0] % 2 === 1 || n[1] !== 4);
};

export async function lookupTags(name: string, trusted: boolean | undefined): Promise<Lookup<RegistryInfo>> {
  const ref = repositoryOf(name);
  if (!ref) return { problem: 'it is not a valid image name' };
  if (!mayContact(ref.registry, trusted)) return { problem: REFUSED };
  return cached(`tags|${ref.registry}/${ref.repo}`, async () => ({ versions: (await loadTags(ref)).filter((t) => !isInterimUbuntu(ref, t)), deprecated: {}, manifests: {} }));
}

const digestKey = (ref: ImageRef, tag: string): string => `digest|${ref.registry}/${ref.repo}:${tag}`;

/** The digest a tag points to now. For an image with several platforms it is the digest of the list, which every platform can pull. */
export async function lookupDigest(name: string, tag: string, trusted: boolean | undefined): Promise<string | undefined> {
  const ref = repositoryOf(name);
  if (!ref || !mayContact(ref.registry, trusted)) return undefined;
  return (await cached(digestKey(ref, tag), () => loadDigest(ref, tag))).value;
}

/** The digest of a tag when a scan has already looked it up. */
export function knownDigest(name: string, tag: string): string | undefined {
  const ref = repositoryOf(name);
  return ref && cache.get(digestKey(ref, tag))?.lookup.value;
}

/** The page of a repository for people. */
function pageOf(name: string): string {
  const ref = repositoryOf(name);
  if (!ref) return 'https://hub.docker.com';
  if (ref.registry !== DOCKER_HUB) return `https://${ref.registry}/${ref.repo}`;
  return ref.repo.startsWith('library/') ? `https://hub.docker.com/_/${repositoryName(ref)}` : `https://hub.docker.com/r/${ref.repo}`;
}

export const dockerRegistry: RegistryClient = {
  fetchInfo: async (name: string, ctx: RegistryContext) => (await lookupTags(name, ctx.trusted)).value ?? null,
  suggest,
  // a fixed version of a package inside the image is no tag, so there is none to pick from
  pickAtLeast: (min) => min,
  latestStable: (info) => info.versions.filter(dockerVersions.isStable).sort((a, b) => dockerVersions.compare(b, a))[0],
  changelog: async (name) => ({ url: pageOf(name) }),
  repoUrl: async (name) => ({ url: pageOf(name), npm: pageOf(name) }),
  clearCache() {
    cache.clear();
    tokens.clear();
  },
};
