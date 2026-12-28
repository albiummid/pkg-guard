// The pub registry of the mock server (see scripts/mock-server.js). A route is
// { pattern, file(match), url(upstream, match), trim(body), text? }: `pattern` matches the path below /registry/pub, `file` names the
// recording below recorded/registry/pub as path segments, and `text` marks a reply that is not JSON.
const pick = (value, keys) => Object.fromEntries(keys.filter((k) => value?.[k] !== undefined).map((k) => [k, value[k]]));
const pubspec = (p) => pick(p, ['environment', 'dependencies', 'repository', 'homepage']);

/** Only what the engine reads; a package's reply holds the whole pubspec of every version it ever had. */
const trim = (body) => ({
  ...pick(body, ['name', 'isDiscontinued', 'replacedBy']),
  latest: { version: body.latest?.version, pubspec: pubspec(body.latest?.pubspec) },
  versions: (body.versions ?? []).map((v) => ({ ...pick(v, ['version', 'retracted']), pubspec: pick(pubspec(v.pubspec), ['environment', 'dependencies']) })),
});

module.exports = {
  env: 'PKG_GUARD_REGISTRY_PUB',
  prefix: 'pub',
  upstream: 'https://pub.dev',
  routes: [
    { pattern: /^\/api\/packages\/([A-Za-z_]\w*)$/, file: (m) => [`${m[1]}.json`], url: (upstream, m) => `${upstream}/api/packages/${m[1]}`, trim },
  ],
};
