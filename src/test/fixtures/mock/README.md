# Mock server fixtures

Recorded OSV.dev and registry replies that `scripts/mock-server.js` serves, so sidecar tests, IDE end-to-end runs and media capture work offline and give the same Findings every time.

Each folder here is one fixture:

```
npm/
  project/                      the project that is scanned (manifest and lockfile)
  recorded/osv/queries.json     advisory ids per OSV query: {"npm": {"<name>@<version>": [ids]}}; "<name>@" is a query with no version
  recorded/osv/vulns/<id>.json  each advisory, as https://api.osv.dev/v1/vulns/<id> returns it
  recorded/registry/npm/        npm packuments (abbreviated, trimmed to the fields the engine reads); a scoped name nests as @scope/name.json
```

The `npm` fixture has a direct Vulnerability (`lodash` 4.17.20), a Transitive vulnerability through the lockfile (`minimist` 0.0.8 under `mkdirp`), an available Update (`ms` 2.0.0) and a deprecation (`querystring`). `src/test/mockServer.test.ts` asserts the Findings a user sees for it.

The `npm-showcase` fixture is the project the README and Marketplace media are captured from (`pnpm cli media capture`, see [docs/media/README.md](../../../../docs/media/README.md)): one `package.json` with direct Vulnerabilities (`lodash`, `axios`), Transitive vulnerabilities (`express`, `request`), a deprecation (`request`) and a React 17 to 19 major update whose peers (`react-dom`, `@testing-library/react`) need companion updates. `src/test/showcase.test.ts` checks that its recordings answer a whole scan. Re-record it like the others: `node scripts/mock-server.js record src/test/fixtures/mock/npm-showcase`, then recapture the media.

## Re-recording

Re-record after changing a fixture project, or when you want fresher advisories:

```bash
pnpm cli core compile
node scripts/mock-server.js record src/test/fixtures/mock/npm
```

This deletes `recorded/`, starts the mock server in record mode (it forwards to the real OSV.dev and registry and saves each reply), and scans every manifest under `project/` with the compiled engine, all checks on. Only what the scan asked for is recorded. Then run `pnpm cli core test`: new advisories or versions can change the Fix titles the tests expect, so update the assertions to match and review the diff of `recorded/`.

## Using the mock server

```bash
node scripts/mock-server.js src/test/fixtures/mock/npm [more fixture dirs] [--port N] [--host H]
```

It prints one JSON line, `{"url":"http://127.0.0.1:<port>","env":{"PKG_GUARD_OSV_URL":...,"PKG_GUARD_REGISTRY_NPM":...}}`, and serves until it is stopped. Set those variables in the environment of the process that runs the engine (the sidecar, or the VS Code extension host). From node, `startMockServer({ fixtureDir })` in the same script resolves to the same `url` and `env`, plus `requests`, `misses` (requests no recording answered) and `close()`.
