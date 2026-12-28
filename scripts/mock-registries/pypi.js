// The pypi registry of the mock server (see scripts/mock-server.js). A route is
// { pattern, file(match), url(upstream, match), trim(body), text? }: `pattern` matches the path below /registry/pypi, `file` names the
// recording below recorded/registry/pypi as path segments, and `text` marks a reply that is not JSON.

/** Only what the engine reads: a project's full document is megabytes. */
const trim = (body) => {
  const { requires_dist, requires_python, project_urls, home_page } = body.info ?? {};
  const releases = body.releases && Object.fromEntries(Object.entries(body.releases).map(([version, files]) => {
    // one file says all the engine needs, unless only some of them are yanked
    const kept = files.find((f) => !f.yanked) ?? files[0];
    return [version, kept ? [{ yanked: kept.yanked, yanked_reason: kept.yanked_reason ?? undefined, requires_python: kept.requires_python ?? files.find((f) => f.requires_python)?.requires_python }] : []];
  }));
  return { info: { requires_dist, requires_python, project_urls, home_page }, releases };
};

module.exports = {
  env: 'PKG_GUARD_REGISTRY_PYPI',
  prefix: 'pypi',
  upstream: 'https://pypi.org',
  routes: [
    {
      pattern: /^\/pypi\/([a-z0-9][a-z0-9.-]*)\/json$/,
      file: (m) => [`${m[1]}.json`],
      url: (upstream, m) => `${upstream}/pypi/${m[1]}/json`,
      trim,
    },
    {
      pattern: /^\/pypi\/([a-z0-9][a-z0-9.-]*)\/([A-Za-z0-9.!+_-]+)\/json$/,
      file: (m) => [m[1], `${m[2]}.json`],
      url: (upstream, m) => `${upstream}/pypi/${m[1]}/${encodeURIComponent(m[2])}/json`,
      // a release's document also lists its files, which are not read
      trim: (body) => trim({ info: body.info }),
    },
  ],
};
