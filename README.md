# Pkg Guard

Vulnerability warnings and update suggestions right inside your `package.json`, including **transitive** dependencies, with safe one-click fixes. Available for VS Code and the JetBrains IDEs (WebStorm, IntelliJ IDEA, …).

![Pkg Guard in VS Code](docs/media/vscode-npm-sidebar-light.png)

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

## Install

| IDE | Package | Guide |
|---|---|---|
| VS Code | `.vsix` | [platforms/vscode](platforms/vscode) |
| WebStorm / IntelliJ IDEA | plugin `.zip` | [platforms/jetbrains](platforms/jetbrains) |

Fixes only edit `package.json`; run your package manager afterwards to refresh the lockfile.

## Repository layout

| Folder | Contents |
|---|---|
| [`src/`](src) | Shared TypeScript logic and the JSON-RPC sidecar used by every platform |
| [`platforms/vscode/`](platforms/vscode) | VS Code extension |
| [`platforms/jetbrains/`](platforms/jetbrains) | WebStorm / IntelliJ plugin (Kotlin) |
| [`docs/media/`](docs/media) | Screenshots and GIFs used in the READMEs, captured with `pnpm cli media capture` |
| [`examples/demo-project/`](examples/demo-project) | Intentionally out-of-date monorepo for trying Pkg Guard by hand |
| `output/` | Build artifacts (git-ignored) |

A new IDE or language gets its own folder under `platforms/` and reuses `src/`.

### Shared engine (`src/`)

| Folder | Purpose |
|---|---|
| `types/` | Shared type definitions, one file per domain; the sidecar's protocol types |
| `core/` | Ecosystem-neutral logic: the scan pipeline, Findings and Levels, Suppressions, Needs attention, the upgrade report, the scan ledger, the OSV client and import warnings |
| `ecosystems/` | The Ecosystem adapter interface (`adapter.ts`) and the ecosystem registry (`index.ts`), which lists every adapter with its `preview` or `stable` status |
| `ecosystems/npm/` | The npm adapter: package.json parsing and editing, lockfiles, node_modules, the npm registry and `.npmrc`, semver, Pins, Syncs, compatibility rules and the JS/TS import locator |
| `test/` | Unit tests |

The core reaches an ecosystem only through the registry and the adapter interface; adapters may use the core.

- `src/server.ts` is a Node sidecar speaking line-delimited JSON-RPC over stdin/stdout (`scan`, `fixEffect`, `rangeEdits`, `importFindings`, `compat`, `changelog`, `repoUrl`, `clearCache`). A new IDE or language integration only needs to spawn it and speak this protocol.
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
