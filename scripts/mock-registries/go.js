// The go registry of the mock server (see scripts/mock-server.js): the Go module proxy. A recording sits at the module's escaped
// path: `<module>/@v/list`, `<module>/@v/<version>.mod` and `<module>/@latest.json`.
const rel = (module, ...rest) => [...module.split('/'), ...rest];
const url = (upstream, m) => `${upstream}${m[0]}`;

module.exports = {
  env: 'PKG_GUARD_REGISTRY_GO',
  prefix: 'go',
  upstream: 'https://proxy.golang.org',
  routes: [
    { pattern: /^\/(.+)\/@v\/list$/, file: (m) => rel(m[1], '@v', 'list'), url, text: true },
    { pattern: /^\/(.+)\/@v\/([^/]+)\.mod$/, file: (m) => rel(m[1], '@v', `${m[2]}.mod`), url, text: true },
    { pattern: /^\/(.+)\/@latest$/, file: (m) => rel(m[1], '@latest.json'), url, trim: ({ Version, Time, Origin }) => ({ Version, Time, Origin: Origin && { URL: Origin.URL } }) },
  ],
};
