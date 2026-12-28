// The docker registry of the mock server (see scripts/mock-server.js): Docker Hub's tag list and the digest a tag points to.
// Docker Hub needs a token for both, so these recordings are written by hand and are not re-recorded.
module.exports = {
  env: 'PKG_GUARD_REGISTRY_DOCKER',
  prefix: 'docker',
  upstream: 'https://registry-1.docker.io',
  routes: [
    { pattern: /^\/v2\/([a-z0-9._-]+)\/([a-z0-9._-]+)\/tags\/list$/, file: (m) => [m[1], m[2], 'tags.json'], url: (upstream, m) => `${upstream}${m[0]}` },
    {
      pattern: /^\/v2\/([a-z0-9._-]+)\/([a-z0-9._-]+)\/manifests\/([\w.-]+)$/,
      file: (m) => [m[1], m[2], 'manifests', `${m[3]}.json`],
      url: (upstream, m) => `${upstream}${m[0]}`,
      headers: (body) => ({ 'docker-content-digest': body.digest }),
    },
  ],
};
