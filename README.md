# Pkg Guard

Vulnerability warnings and update suggestions right inside your `package.json`, including **transitive** dependencies, with safe one-click fixes. Available for VS Code, the JetBrains IDEs (WebStorm, IntelliJ IDEA, …) and [OpenIDEA](platforms/openidea/README.md) (new, not yet on its marketplace).

![Pkg Guard in VS Code](docs/media/vscode-package-json-with-sidebar.png)

## Showcase

| VS Code | JetBrains IDEs |
| :---: | :---: |
| ![Pkg Guard in VS Code](docs/media/vscode-example.png) | ![Pkg Guard in JetBrains IDEs](docs/media/jetbrains-example.gif) |
| Real capture: inline warnings & sidebar · [Full PNG](docs/media/vscode-package-json-with-sidebar.png) · [Guide](platforms/vscode/README.md) | 3 real captures: inline, tool window & menu · [Still](docs/media/jetbrains-example.png) · [Guide](platforms/jetbrains/README.md) |

| OpenIDEA | CLI & CI |
| :---: | :---: |
| ![Pkg Guard in OpenIDEA](docs/media/openidea-example.png) | ![Pkg Guard CLI & CI](docs/media/cli-example.gif) |
| Real capture: inline findings in OpenIDEA · [Full PNG](docs/media/openidea-inline-findings.png) · [Guide](platforms/openidea/README.md) | Real CLI runs: `--fail-on`, Markdown & SARIF · [Still](docs/media/cli-example.png) · [Docs](#check-in-ci) |

*All framed visuals wrap unmodified real IDE screenshots and verbatim `node scripts/cli.js check` output on `examples/demo-project`.*

## Features

- **Inline warnings** next to each dependency: known vulnerabilities, newer patch / minor / major versions.
- **Import warnings**: the same vulnerability warnings on the `import` / `require` lines of vulnerable packages in JS and TS files.
- **Transitive vulnerabilities** from `yarn.lock` (classic or berry), `package-lock.json`, `pnpm-lock.yaml` or `bun.lock`, shown on the direct dependency that pulls them in.
- **Nothing installed yet** (no lockfile entry, no `node_modules` copy): every published version the declared range allows is checked, not only its lowest, so an advisory that hits a later allowed release (a malicious publish, for example) is still reported. The warning says the package "may be vulnerable" and names the affected versions; its fix raises the range past them. The allowed versions come from the registry data fetched for update suggestions, so with update checks off, or no registry data, only the lowest version is checked and a scan note says so.
- **One-click fixes**: update to the fixed version, pin a transitive package via `resolutions` / `overrides`, ignore an advisory.
- **Compatibility check** before an update: peer dependencies, `engines.node`, and companion updates for packages that would break.
- **Changelog** between your installed version and the target.
- **Project actions** (tool window / sidebar): add or remove a dependency, fix every vulnerability at once, re-scan; plus a status bar summary of vulnerable and outdated dependencies and a "Needs attention" list.
- Installs and Pins work with npm, yarn, pnpm and bun. Transitive vulnerability checks need `yarn.lock` (classic or berry), `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` (workspace members are read from their own importer) or the text `bun.lock` (not the binary `bun.lockb`); with a `bun.lockb` only the direct dependencies are checked, and the scan notes say so. Advisories come from [OSV.dev](https://osv.dev), versions from the npm registry.

Private registries: versions are looked up on the registry a package's scope maps to in `.npmrc` (`@scope:registry=`), and `registry=` replaces the default when the registry setting is left at the public npm registry. Credentials (`//host/path/:_authToken`, `:_auth`, `:username` with `:_password`, with `${VAR}` expansion) come from your user `.npmrc` (or `NPM_CONFIG_USERCONFIG`) and from `.npmrc` files in the project folder and its parents, are sent only to the registry whose key they match and never to OSV.dev, and a scoped package is never retried on the public registry. In an untrusted VS Code workspace the project `.npmrc` is ignored. Not supported: global `_auth` without a host key, client certificates, proxies and `npmrc` settings from `package.json`. The JetBrains plugin reads the user `.npmrc` only.

## Policy file

Commit a `pkg-guard.json` next to the `package.json` it covers, and the editors and CI read the same rules:

```json
{
  "minSeverity": "moderate",
  "suppressions": [
    { "kind": "advisory", "id": "GHSA-xxxx-xxxx-xxxx", "reason": "Only reached from the test suite", "expires": "2027-06-30" },
    { "kind": "package", "id": "left-pad", "reason": "Pinned on purpose until the migration" }
  ]
}
```

- `minSeverity` (optional): `low`, `moderate`, `high` or `critical`. When set, it replaces the host's minimum Severity.
- `suppressions` (optional): each entry has `kind` (`advisory` to hide an Advisory by id, or `package` to hide a package's update suggestions and Duplicate versions), `id` (the Advisory id or the package name), and optional `reason` and `expires` (an ISO 8601 date or instant; after it the Finding returns). Suppressions from the file add to the ones in your editor settings; each keeps its own expiry.

Any other key, a wrong type, or a date that is not ISO 8601 makes the whole file invalid: none of its rules apply and the scan shows a note with the reason. Host settings still apply. See [ADR-0002](docs/adr/0002-policy-file-precedence.md) for the precedence.

## Check in CI

`pnpm cli check` runs the same scan as the editors on a project or workspace, applies its `pkg-guard.json`, and prints the Findings. It runs the compiled core, so run `pnpm cli core compile` first.

```sh
pnpm cli core compile                                  # once, so the compiled core exists
pnpm cli check                                         # the folder you are in
pnpm cli check ./apps/web --fail-on high               # one project, or a package.json path
```

- **Workspaces.** A folder whose `package.json` declares `workspaces` (or has a `pnpm-workspace.yaml`) is checked together with its members. Members are found through the declared patterns; folders are searched to depth 8, `node_modules` and dot folders are skipped, and symlinked folders are not followed. Declared workspaces that match no `package.json` exit `2` instead of checking only the root.
- **Policy files.** Each `package.json` reads the `pkg-guard.json` in its own folder. A root policy does not cover workspace members; give each member its own file.
- **Lockfiles and node_modules** are looked for only in the project folder, or in the workspace root for a member. A lockfile in a parent folder is not used. To check against a monorepo's lockfile, run `check` on the monorepo root.
- **Trust.** The CLI treats the project as untrusted: a project's `.npmrc` is not read, so its registry and credentials are not used. Your user `.npmrc` is still read. Registry lookups use the default registry unless your user `.npmrc` sets another.
- **Severity.** Without `--fail-on` the Findings are printed and the exit code stays `0`. With `--fail-on`, the command exits `1` when a vulnerability Finding's Advisory is at or above that Severity (`low`, `moderate`, `high` or `critical`). Unrated advisories count as meeting any threshold. Updates, deprecations, stale ranges, duplicate versions and out-of-sync installs have no Severity, so they never fail the run.

| Exit code | Meaning |
|---|---|
| `0` | No Finding meets `--fail-on` (or `--fail-on` was not given). |
| `1` | A Finding meets `--fail-on`. |
| `2` | Bad arguments, no `package.json` at the path, workspaces that match no `package.json`, or an internal failure (for example the core is not compiled). |
| `3` | A `pkg-guard.json` is invalid or unreadable. Nothing is checked. |
| `4` | `--fail-on` was given, the vulnerability check is incomplete, and no Finding met the threshold. The reasons are on stderr. |

**Incomplete checks.** Some vulnerabilities cannot be checked, and a gate must not pass on them. The check reports each reason on stderr (`vulnerability check incomplete: …`) and, with `--fail-on`, exits `4` unless a Finding already met the threshold (then `1`). These cases are incomplete:

- the advisory service (OSV.dev) is unreachable, or some advisory details did not load;
- an advisory list was longer than the page limit;
- a dependency is not on one line of `package.json`, or has no known version (a tag such as `latest`, or a union range) while nothing is installed;
- a lockfile belongs to another package manager, is unsupported, or cannot be read, so transitive dependencies are not checked;
- the registry could not be read, so later versions of a range were not checked.

A project with no lockfile is not incomplete: its direct dependencies are checked at the installed or lowest version of their range. Without `--fail-on` these cases still print the warning and exit `0`. See [ADR-0003](docs/adr/0003-check-exit-codes.md).

**Output formats.** `--format text` (the default) prints the Findings as above. `--format markdown` writes a summary for a PR comment: the Findings grouped by the worst severity of their advisories, a table with the package, version, advisory ids (linked to OSV.dev), the fixed version and the file line, and a section for any incomplete check. A comment over GitHub's 65,536-character limit is cut and says how many findings were left out. `--format sarif` writes a SARIF 2.1.0 log for code scanning: one rule per kind of Finding, one result per Finding with its package.json line (relative to the repository root, so code scanning places it), a `security-severity` for each vulnerability, and a stable `partialFingerprints` entry. `--output <file>` writes the report to that file (parent folders are created, and the file is replaced in one step) and leaves stdout empty. The exit code is the same for every format. When the run exits early (bad arguments, no `package.json`, or an invalid `pkg-guard.json`), nothing is written and a report from an earlier run stays on disk as it was; delete the file before the step if a stale report would be a problem. Example for a workflow step:

```sh
pnpm cli check --format sarif --output pkg-guard.sarif --fail-on high
```

## Install

| IDE | Package | Guide |
|---|---|---|
| VS Code | `.vsix` | [platforms/vscode](platforms/vscode) |
| WebStorm / IntelliJ IDEA | plugin `.zip` | [platforms/jetbrains](platforms/jetbrains) |

Fixes only edit `package.json`; run your package manager afterwards to refresh the lockfile.

**Testing a build that is not on a store?** The [tester guide](docs/tester-guide.md) explains how to install the `.vsix` (VS Code and its forks) and the JetBrains `.zip` (which needs Node.js 24 or newer), how to check files against `SHA256SUMS.txt`, and how to report a bug. The newest `master` build is on the [`next` prerelease](https://github.com/albiummid/pkg-guard/releases/tag/next). That prerelease is created by the first successful `next` build after this change is merged to `master`, so it does not exist yet.

## Repository layout

| Folder | Contents |
|---|---|
| [`src/`](src) | Shared TypeScript logic and the JSON-RPC sidecar used by every platform |
| [`platforms/vscode/`](platforms/vscode) | VS Code extension |
| [`platforms/jetbrains/`](platforms/jetbrains) | WebStorm / IntelliJ plugin (Kotlin) |
| [`platforms/openidea/`](platforms/openidea) | OpenIDEA plugin (Rust, WebAssembly) |
| [`docs/media/`](docs/media) | Demo GIFs used in the READMEs |
| [`examples/demo-project/`](examples/demo-project) | Intentionally out-of-date monorepo used to record those GIFs |
| `output/` | Build artifacts (git-ignored) |

A new IDE or language gets its own folder under `platforms/` and reuses `src/`.

### Shared engine (`src/`)

The engine is an ecosystem-neutral **core** plus one **Ecosystem adapter** per package ecosystem (see [`GLOSSARY.md`](GLOSSARY.md) and [ADR-0005](docs/adr/0005-ecosystem-adapter-seam.md)). npm is the only adapter so far.

| Folder | Purpose |
|---|---|
| `types/` | Shared type definitions and the protocol replies, one file per domain |
| `analysis/` | The core: scan pipeline, Findings, Levels, Suppressions, policy file, Needs attention, upgrade report, scan ledger |
| `sources/` | The OSV client |
| `imports/` | Import warnings: matching a source file's imports to Findings (the import locator itself is the adapter's) |
| `cli/` | The `check` command and its Markdown and SARIF renderers |
| `ecosystems/` | The adapter interface (`adapter.ts`) and the ecosystem registry (`registry.ts`), which lists every adapter with its `preview` or `stable` status |
| `ecosystems/npm/` | The npm adapter: `package.json` parsing and editing, package-manager and workspace detection, npm / yarn / pnpm / bun lockfiles, `node_modules`, the npm registry and `.npmrc`, semver and ranges, Pins, the Compatibility check, audit fallback, and the JS/TS import locator and usage scan |
| `test/` | Unit tests |

Core modules reach an ecosystem only through the registry and the adapter interface; `src/test/ecosystemBoundary.test.ts` fails when one imports an adapter's modules. To add an ecosystem, write an adapter under `ecosystems/<id>/` and add one entry to `listEcosystems` in `ecosystems/registry.ts`.

- `src/server.ts` is a Node sidecar speaking line-delimited JSON-RPC over stdin/stdout (`scan`, `fixEffect`, `rangeEdits`, `importFindings`, `compat`, `changelog`, `repoUrl`, `clearCache`). A new IDE or language integration only needs to spawn it and speak this protocol. A request picks its ecosystem with an optional `ecosystem` param, or by the manifest named in `pkgFile`; the scan reply says which one it was in `ecosystem` (`"npm"`).
- `pnpm cli core build:server` writes the bundled sidecar to `dist/sidecar/server.js`; `pnpm cli core test` runs the unit tests.

## Development

```bash
# install all root and VS Code workspace tools once
pnpm install

# shared logic + tests
pnpm cli core test

# VS Code extension -> output/vscode/*.vsix
pnpm cli vscode package

# build the extension and install it into VS Code (replaces the installed copy)
pnpm cli vscode install

# JetBrains plugin -> output/jetbrains/*.zip
pnpm cli jetbrains build

# both packages at once (or: pnpm cli build vscode | jetbrains)
pnpm cli build

# OpenIDEA plugin -> output/openidea/*.oiplugin (needs Rust and openidea-plugin on PATH)
pnpm cli openidea package

# try the JetBrains plugin in a sandbox IDE
pnpm cli jetbrains run
```

`pnpm cli vscode install` installs into VS Code (`code`), or VS Code Insiders (`code-insiders`) when that is the only one on PATH, and prints which one it targets. Pass `--insiders` to pick Insiders when both are installed (the interactive `pnpm cli` asks), `--editor <command>` for another editor, or `--profile <name>` to install into a specific profile. Reload the window afterwards (*Developer: Reload Window*). To try unreleased code without installing, open `platforms/vscode` in VS Code and press F5.

### Versions

All versions live in [`version.yml`](version.yml): the product version, minimum VS Code, Node bundle target, and the JetBrains `sinceBuild`, IDE version and JVM.

```bash
pnpm cli                         # choose a repository task interactively
pnpm cli version 0.2.0           # set the product version and stamp every platform
pnpm cli version                 # re-sync after editing version.yml
pnpm cli version --check         # fail if a file is out of sync
```

When adding a platform, add it to the targets list in `scripts/cli.js`. The Kotlin and IntelliJ Gradle plugin versions stay in `platforms/jetbrains/build.gradle.kts` because the `plugins {}` block can't read properties.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first for how to report bugs, set up the project and submit changes. To report a security problem, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
