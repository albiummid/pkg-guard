// The user's Docker configuration, read only: which registries the user has logged in to, and the credentials stored in the file itself.
// Credential helpers are programs, so they are never run; a registry that uses one is asked anonymously.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DOCKER_HUB } from './reference';

export interface DockerConfig {
  /** Registry hosts the configuration mentions. */
  known: Set<string>;
  /** `user:password` in base64, by registry host. */
  basic: Map<string, string>;
}

/** `https://index.docker.io/v1/` -> `docker.io`, `ghcr.io` -> `ghcr.io`. */
function hostOf(key: string): string {
  const host = key.replace(/^https?:\/\//, '').split('/')[0].toLowerCase();
  return host === 'index.docker.io' || host === 'registry-1.docker.io' ? DOCKER_HUB : host;
}

export function readDockerConfig(): DockerConfig {
  const out: DockerConfig = { known: new Set(), basic: new Map() };
  try {
    const file = path.join(process.env.DOCKER_CONFIG || path.join(os.homedir(), '.docker'), 'config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of Object.keys(config?.credHelpers ?? {})) out.known.add(hostOf(key));
    for (const [key, value] of Object.entries<any>(config?.auths ?? {})) {
      const host = hostOf(key);
      out.known.add(host);
      if (typeof value?.auth === 'string' && value.auth) out.basic.set(host, value.auth);
      else if (typeof value?.username === 'string' && typeof value?.password === 'string') out.basic.set(host, Buffer.from(`${value.username}:${value.password}`).toString('base64'));
    }
  } catch {
    // no configuration, or one that cannot be read: anonymous
  }
  return out;
}

const PUBLIC = new Set([DOCKER_HUB, 'ghcr.io', 'quay.io', 'mcr.microsoft.com', 'public.ecr.aws', 'gcr.io', 'registry.k8s.io', 'registry.gitlab.com', 'lscr.io', 'docker.elastic.co', 'nvcr.io', 'cgr.dev', 'registry.access.redhat.com']);

/**
 * Whether a registry may be contacted. A Dockerfile chooses the hosts, so for an untrusted workspace only well-known public registries
 * and the ones in the user's own Docker configuration are, not an arbitrary (perhaps internal) address.
 */
export function mayContact(registry: string, trusted: boolean | undefined): boolean {
  return !!trusted || PUBLIC.has(registry) || readDockerConfig().known.has(registry);
}
