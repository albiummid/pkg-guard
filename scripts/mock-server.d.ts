// Types of scripts/mock-server.js for the TypeScript tests in src/test.

export interface Upstream {
  osv: string;
  npm: string;
  packagist?: string;
  eol?: string;
  [registry: string]: string | undefined;
}

export interface MockServerOptions {
  /** fixture directories searched in order for each recording (a fixture's `recorded/` folder, or the recordings folder itself) */
  fixtureDirs?: string[];
  /** a single fixture directory, when `fixtureDirs` is not given */
  fixtureDir?: string;
  /** 0 (the default) picks a free port */
  port?: number;
  host?: string;
  /** forward to the real OSV.dev and registries and save their replies into the first fixture directory */
  record?: boolean;
  /** the real endpoints a recording forwards to */
  upstream?: Upstream;
}

export interface MockServer {
  /** base URL, such as http://127.0.0.1:53124 */
  url: string;
  /** the environment variables that point the sidecar at this server */
  env: { PKG_GUARD_OSV_URL: string; PKG_GUARD_REGISTRY_NPM: string; PKG_GUARD_REGISTRY_PACKAGIST: string; PKG_GUARD_EOL_URL: string; [name: string]: string };
  /** every request served, as "METHOD /path" */
  requests: string[];
  /** every request no recording answered */
  misses: string[];
  /** upstream requests that failed while recording */
  failures: string[];
  /** requests still being answered */
  pending(): number;
  close(): Promise<void>;
}

export function startMockServer(options: MockServerOptions): Promise<MockServer>;
export function recordFixture(
  fixtureDir: string,
  options?: {
    engine?: { handle(line: string): Promise<string>; adapterForManifest(file: string): unknown };
    upstream?: Upstream;
  },
): Promise<void>;
export function trimAdvisory<T extends object>(advisory: T): Partial<T>;
