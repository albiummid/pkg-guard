// The crates registry of the mock server (see scripts/mock-server.js). A route is
// { pattern, file(match), url(upstream, match), trim(body), text? }: `pattern` matches the path below /registry/crates, `file` names the
// recording below recorded/registry/crates as path segments, and `text` marks a reply that is not JSON.
module.exports = {
  env: 'PKG_GUARD_REGISTRY_CRATES_IO',
  prefix: 'crates',
  upstream: 'https://index.crates.io',
  routes: [],
};
