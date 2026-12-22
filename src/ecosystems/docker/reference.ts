// Image references: `[registry/]repository[:tag][@digest]`, normalised the way Docker reads them.

export const DOCKER_HUB = 'docker.io';
export const DEFAULT_TAG = 'latest';

export interface ImageRef {
  /** Registry host, `docker.io` when the reference names none. */
  registry: string;
  /** Repository path on the registry, with `library/` for Docker Hub's official images. */
  repo: string;
  tag?: string;
  digest?: string;
}

const HOST = /^(?:localhost|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;
const COMPONENT = /^[a-z0-9]+(?:(?:\.|_{1,2}|-+)[a-z0-9]+)*$/;
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/** Reads a reference; undefined when it is not a valid one. Every part is checked, so a parsed reference is safe in a URL or argument list. */
export function parseReference(text: string): ImageRef | undefined {
  const at = text.indexOf('@');
  const digest = at < 0 ? undefined : text.slice(at + 1);
  let name = at < 0 ? text : text.slice(0, at);
  const colon = name.indexOf(':', name.lastIndexOf('/') + 1);
  const tag = colon < 0 ? undefined : name.slice(colon + 1);
  if (colon >= 0) name = name.slice(0, colon);
  if ((digest !== undefined && !DIGEST.test(digest)) || (tag !== undefined && !TAG.test(tag))) return undefined;

  const parts = name.split('/');
  let registry = DOCKER_HUB;
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === 'localhost')) registry = parts.shift()!.toLowerCase();
  if (!HOST.test(registry) || !parts.every((p) => COMPONENT.test(p))) return undefined;
  if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') registry = DOCKER_HUB;
  if (registry === DOCKER_HUB && parts.length === 1) parts.unshift('library');
  return { registry, repo: parts.join('/'), tag, digest };
}

/** The repository as people write it: `node`, `org/app`, `ghcr.io/org/app`. */
export function repositoryName(ref: ImageRef): string {
  if (ref.registry !== DOCKER_HUB) return `${ref.registry}/${ref.repo}`;
  return ref.repo.replace(/^library\//, '');
}

/** The full reference, with its registry. A digest decides which image it is, so the tag is left out next to one. */
export function canonical(ref: ImageRef): string {
  return `${ref.registry}/${ref.repo}${ref.digest ? `@${ref.digest}` : `:${ref.tag ?? DEFAULT_TAG}`}`;
}

/** The repository a dependency name of this ecosystem stands for. The name may carry a tag and a shortened digest (see index.ts). */
export function repositoryOf(name: string): ImageRef | undefined {
  const ref = parseReference(name.split('@')[0]);
  return ref && { registry: ref.registry, repo: ref.repo };
}
