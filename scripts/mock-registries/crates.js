// The crates registry of the mock server (see scripts/mock-server.js). A route is
// { pattern, file(match), url(upstream, match), trim(body), text? }: `pattern` matches the path below /registry/crates, `file` names the
// recording below recorded/registry/crates as path segments, and `text` marks a reply that is not JSON.

/** An index file as it is recorded: only the fields the engine reads of each version. */
const trimIndex = (body) =>
  body
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      const { name, vers, yanked, rust_version } = JSON.parse(l);
      return `${JSON.stringify({ name, vers, yanked, rust_version })}\n`;
    })
    .join('');

module.exports = {
  env: 'PKG_GUARD_REGISTRY_CRATES_IO',
  prefix: 'crates',
  upstream: 'https://index.crates.io',
  routes: [
    {
      pattern: /^\/api\/v1\/crates\/([\w-]+)$/,
      file: (m) => ['api', `${m[1]}.json`],
      url: (_upstream, m) => `https://crates.io/api/v1/crates/${m[1]}`,
      trim: (j) => ({ crate: { name: j.crate?.name, repository: j.crate?.repository, homepage: j.crate?.homepage } }),
    },
    {
      pattern: /^\/(1|2|3\/[a-z0-9_-]|[a-z0-9_-]{2}\/[a-z0-9_-]{2})\/([a-z0-9_-]+)$/,
      file: (m) => ['index', m[2]],
      url: (upstream, m) => `${upstream}/${m[1]}/${m[2]}`,
      trim: trimIndex,
      text: true,
    },
  ],
};
