// Cached JSON lookups of public APIs (registries, end-of-life data): one request per URL at a time, answers kept for an hour.

const TTL = 60 * 60 * 1000;
/** A failure that may be temporary (rate limit, timeout, 5xx) is only remembered briefly. */
const RETRY_TTL = 60 * 1000;

export interface JsonCache<T> {
  /** The parsed reply of `url`, or null when it is unknown, unreachable or not in the expected shape. */
  get(url: string): Promise<T | null>;
  clear(): void;
}

/** `parse` turns a reply into what is kept (large replies are not held whole); it may return null or throw. */
export function jsonCache<T>(parse: (body: any) => T | null): JsonCache<T> {
  return cacheOf('application/json', async (res) => parse(await res.json()));
}

/** The same for a reply that is not one JSON document (crates.io's index, the Go module proxy). */
export function textCache<T>(parse: (body: string) => T | null): JsonCache<T> {
  return cacheOf('*/*', async (res) => parse(await res.text()));
}

function cacheOf<T>(accept: string, read: (res: Response) => Promise<T | null>): JsonCache<T> {
  const cache = new Map<string, { t: number; ttl: number; value: T | null }>();
  const inflight = new Map<string, Promise<T | null>>();

  /** A timeout, network error or 5xx is retried once. */
  async function request(url: string): Promise<Response> {
    const get = () => fetch(url, { headers: { accept, 'user-agent': 'pkg-guard' }, signal: AbortSignal.timeout(30000) });
    try {
      const res = await get();
      if (res.status < 500) return res;
    } catch {
      /* retried below */
    }
    return get();
  }

  async function load(url: string): Promise<T | null> {
    let value: T | null = null;
    let ttl = TTL;
    try {
      const res = await request(url);
      if (res.ok) value = await read(res);
      else if (res.status !== 404) ttl = RETRY_TTL;
    } catch {
      ttl = RETRY_TTL;
    }
    cache.set(url, { t: Date.now(), ttl, value });
    return value;
  }

  return {
    get(url) {
      const hit = cache.get(url);
      if (hit && Date.now() - hit.t < hit.ttl) return Promise.resolve(hit.value);
      const running = inflight.get(url);
      if (running) return running;
      const p = load(url);
      inflight.set(url, p);
      void p.then(() => inflight.delete(url));
      return p;
    },
    clear: () => cache.clear(),
  };
}
