# Contributing to Pkg Guard

Thanks for helping out. This guide covers reporting issues and sending changes.

## Reporting issues

Search [existing issues](https://github.com/albiummid/pkg-guard/issues) first, then open a new one with the template that fits.

**Bug report** — include:
- Which IDE (VS Code or JetBrains), its version, and the Pkg Guard version (see `version.yml` or the installed extension).
- OS, Node.js version, and package manager (npm / yarn / pnpm / bun).
- Steps to reproduce, what you expected, and what happened. A minimal `package.json` (and the lockfile type) that reproduces it helps most.
- Logs: VS Code → *Output → Pkg Guard*; JetBrains → *Help → Show Log*.
- If you tried a release candidate or the `next` build, name that build (its version is in the file name) as [docs/tester-guide.md](docs/tester-guide.md) explains.

**Feature request** — describe the problem first, then the behaviour you want. Say whether it applies to one IDE or all.

**Security issues** (for example a way a malicious `package.json` could run code) — don't open a public issue. Use GitHub's private vulnerability reporting on the repository's *Security* tab; [SECURITY.md](SECURITY.md) says what is in scope and what to expect.

Incorrect or missing advisories come from [OSV.dev](https://osv.dev), so report those there. Report here only if Pkg Guard misreads OSV data or a lockfile.

## Project layout

| Folder | Contents |
|---|---|
| `src/` | Shared TypeScript logic and the JSON-RPC sidecar. Most features and fixes belong here so every IDE gets them. |
| `platforms/vscode/` | VS Code extension (UI only; calls into `src/`). |
| `platforms/jetbrains/` | JetBrains plugin in Kotlin (UI only; talks to the sidecar). |

Inside `src/`, the ecosystem-neutral core is `types/`, `analysis/`, `sources/` (OSV), `imports/`, `cli/` and `server.ts`; everything specific to one package ecosystem lives in `ecosystems/<id>/` behind the adapter interface in `ecosystems/adapter.ts` (today only `ecosystems/npm/`). Keep the dependency direction in mind: an adapter may import the core, but a core module never imports an adapter's modules; it asks the registry in `ecosystems/registry.ts` for the adapter and calls it. `src/test/ecosystemBoundary.test.ts` enforces this. See the layout section of [README.md](README.md) and [ADR-0005](docs/adr/0005-ecosystem-adapter-seam.md).

The TypeScript types in `src/types/` (replies the plugin reads are in `src/types/protocol.ts`) are the source of truth for the JSON the sidecar returns. If you add or change a sidecar method, change those types, then update the Kotlin mirror in `platforms/jetbrains/src/main/kotlin/dev/pkgguard/Model.kt` to match. `src/test/protocol.test.ts` (part of `pnpm cli core test`, so part of CI) parses both and fails with the differing fields when a name, type or optionality disagrees; a Kotlin class named differently from its TypeScript type, or a TypeScript field the plugin ignores on purpose, is listed at the top of that test.

## Setup

Requirements: Node.js 24, pnpm (Corepack: `corepack enable` picks the version pinned in `package.json`), and JDK 21 (JetBrains plugin only; the oldest supported IDE needs Java 21 to build against).

```bash
pnpm install                                         # root CLI and VS Code workspace tools
pnpm cli core test                                   # shared logic + tests
pnpm cli core lint                                   # lint the shared core and the VS Code extension (Biome)
pnpm cli vscode typecheck                           # VS Code extension
pnpm cli vscode test                                # in-editor tests (downloads VS Code, see below)
pnpm cli jetbrains run                              # sandbox IDE with the plugin
pnpm cli media capture vscode                       # VS Code screenshots and GIFs (docs/media/README.md)
```

Build artifacts land in `output/` (git-ignored):

```bash
pnpm cli vscode package                             # -> output/vscode/*.vsix
pnpm cli vscode install                             # package, then install into VS Code (--insiders, --editor <command>, --profile <name>)
pnpm cli jetbrains build                            # -> output/jetbrains/*.zip
pnpm cli build                                      # both (or: pnpm cli build vscode | jetbrains)
```

## Live smoke test

`pnpm cli core build:server && pnpm cli smoke [ecosystem]` scans each showcase project (`scripts/showcases.json`) through the sidecar against the real OSV.dev and registries. The [Live smoke test](.github/workflows/smoke.yml) workflow runs it every night and opens an issue, or comments on the open one, when it fails; it never gates a pull request or release. An ecosystem without a showcase has a small project in `SMOKE_ONLY` in `scripts/smoke.js`, and `pnpm cli core test` fails when an ecosystem has neither. Live data changes, so its assertions name no version, advisory or count.

## Making a change

1. Open or comment on an issue first for anything larger than a small fix, so we agree on the approach.
2. Branch from `master`: `feat/<short-name>` or `fix/<short-name>`.
3. Keep the change focused. Match the surrounding style and comment density.
4. Add or update tests in `src/test/` for logic changes. Run `pnpm cli core test` and `pnpm cli core lint`.
5. Run `pnpm cli vscode typecheck` if you touched TypeScript used by the extension, and `pnpm cli vscode test` if you touched `platforms/vscode/`.
6. If you touched the sidecar or `src/`, build the JetBrains plugin once to confirm it still bundles.
7. Update the READMEs when behaviour or settings change. New settings go in `platforms/vscode/package.json`, the JetBrains settings page, and the settings table in `platforms/vscode/README.md`.

### In-editor tests (VS Code)

`pnpm cli vscode test [scenario]` downloads the minimum supported VS Code (`engines.vscode`; set `PKG_GUARD_VSCODE_VERSION=stable` to try another) into `platforms/vscode/.vscode-test/` and runs the Mocha suites in `platforms/vscode/src/test/` inside it. Each scenario (`workspace`, `empty`, `lone`, `findings`) is its own VS Code window on a throwaway workspace, because the folder and the first activation event cannot change in a running window. VS Code treats every workspace as trusted while extension tests run, so the untrusted behaviour is checked at its seams: the restricted settings declared in the manifest and `settings(false)`. The scans stay offline: the first three turn vulnerability and update checks off, and `findings` turns them on against the mock server (see below) on a copy of the recorded npm fixture. After its in-editor tests, `findings` drives a second window with Playwright (`playwright-core` driving VS Code's Electron) for what the extension API cannot see: the status bar, the sidebar, and the hover and its Fix links. `platforms/vscode/scripts/e2e/harness.js` holds the shared launch code (`launchVSCode` opens VS Code on a fixture with the mock server and returns the Playwright page), for further UI checks and screenshots. On Linux without a display, wrap it in `xvfb-run -a`. `extension.ts` returns a `TestApi` from `activate` for the tests; the extension itself does not use it.

### Endpoint overrides and the mock server

For tests and media capture the engine's endpoints can be pointed at a local server through environment variables. They are read only from the process environment of the engine (the sidecar the JetBrains plugin spawns, or the VS Code extension host), never from workspace or IDE settings, so an untrusted workspace cannot set them. Unset, nothing changes.

| Variable | Replaces |
|---|---|
| `PKG_GUARD_OSV_URL` | the OSV API base URL, `https://api.osv.dev/v1` |
| `PKG_GUARD_REGISTRY_NPM` | the default npm registry: the host's registry setting and a `registry=` in `.npmrc` (scoped registries mapped in `.npmrc` still apply) |

Only a loopback address (`localhost`, `127.0.0.1` or `[::1]`) is accepted; any other value is ignored and the public endpoint is used.

Each new ecosystem adds its own `PKG_GUARD_REGISTRY_<ECOSYSTEM>`. `scripts/mock-server.js` is a dev-only server that answers these endpoints from recorded fixture files: `node scripts/mock-server.js src/test/fixtures/mock/npm` prints its URL and the variables to set. [src/test/fixtures/mock/README.md](src/test/fixtures/mock/README.md) describes the fixtures and how to re-record them.

### UI tests (JetBrains)

`./gradlew testUi` (in `platforms/jetbrains`, JDK 21, Node 24 on the `PATH`) builds the plugin, then [IDE Starter](https://github.com/JetBrains/intellij-ide-starter) downloads the oldest supported IDE (`pkgguard.ideaVersion`) into `out/` at the repository root, installs the plugin and drives it with the Driver framework. The suites in `platforms/jetbrains/src/testUi/` open a copy of a mock-server fixture project in that IDE, with the mock server's endpoint overrides in the IDE's environment, and check the annotations, an Alt+Enter Fix and the tool window. The IDE needs a display: on Linux without one (`DISPLAY` unset), IDE Starter runs it under `xvfb-run` itself, so install Xvfb but don't wrap the Gradle command in `xvfb-run`. On a desktop it takes over the keyboard while it runs, and Alt+Enter only arrives when the desktop is rendered: a locked screen or a minimised remote desktop session fails that step. `./gradlew testUi --tests 'dev.pkgguard.ui.harness.*'` runs only the harness checks, which start no IDE. CI runs the UI tests on `master` pushes and in the release workflow, not on pull requests.

### Versions

Never edit versions by hand in `package.json` or `gradle.properties`. Change [`version.yml`](version.yml) and run `pnpm cli version`. Check with `pnpm cli version --check`. Version bumps are done by maintainers at release time, so don't include one in a feature PR.

The CLI also accepts `pnpm cli version patch|minor|major` to bump from the current version, and `pnpm cli version --print` to show it.

### Releasing (maintainers)

From a clean `master`:

```bash
pnpm cli release patch --push    # or minor / major / x.y.z
```

To let testers try a build first, cut a release candidate with `pnpm cli release rc --push`: it tags the next minor's `-rc.N` (`0.1.3` → `0.2.0-rc.1` → `0.2.0-rc.2`), leaves `CHANGELOG.md` unchanged and publishes only a GitHub prerelease. `release patch|minor|major` from a candidate finishes it as `x.y.z` and moves Unreleased into the new section. See [docs/publishing.md](docs/publishing.md).

Every push to `master` that passes CI also replaces the rolling `next` prerelease with a build of both plugins (for example `0.1.4-next.57`). Testers get it from the [`next` release](https://github.com/albiummid/pkg-guard/releases/tag/next); you don't need to do anything for it. The version is stamped into that build only, so don't bump versions by hand for it.

`pnpm cli version patch|minor|major` only bump and stamp the version files, without committing or tagging.

First it requires a clean `master` that is up to date with `origin` and runs the core tests, the VS Code typecheck and the version and changelog checks (`--skip-checks` skips them; `--help` shows usage). If any check fails, nothing is changed. Then it bumps `version.yml`, stamps every platform, updates `CHANGELOG.md`, commits `chore: release vX.Y.Z`, tags it and pushes. The tag starts `.github/workflows/release.yml`, which checks the tag against `version.yml` and the changelog, runs the tests, builds the `.vsix` and the plugin zip, and attaches both to a GitHub release whose notes are that version's section of `CHANGELOG.md` (tags with a `-` suffix are marked as pre-releases).

**Changelog.** `CHANGELOG.md` follows [Keep a Changelog](https://keepachangelog.com): an `## [Unreleased]` section, then `## [x.y.z] - YYYY-MM-DD` sections with optional `### Added`, `### Improved`, and `### Fixed` groups. Write user-facing entries under Unreleased as changes land; `pnpm cli release` moves them under the new version. If Unreleased is empty, it builds the entries from Conventional Commit subjects since the last tag (`feat` → Added, `fix` → Fixed, `perf`/`refactor`/`revert` → Improved; `docs`, `chore`, `test` and `ci` are left out; `!` marks a breaking change). Curated entries read better, so prefer writing them. `pnpm cli changelog --check` validates the format and runs in CI. GitHub releases combine those curated notes (`## What's New`) with a collapsible `All changes` commit log, `SHA256SUMS.txt`, and download/install instructions. It then publishes to the VS Code Marketplace through Trusted Publishing (GitHub OIDC, no secret), and to the other stores only when their secret exists: `OVSX_PAT` (Open VSX), `JETBRAINS_PUBLISH_TOKEN` (JetBrains Marketplace, plus the `JETBRAINS_CERTIFICATE_CHAIN` / `JETBRAINS_PRIVATE_KEY` / `JETBRAINS_PRIVATE_KEY_PASSWORD` signing secrets). Registry setup and re-publishing are in [docs/publishing.md](docs/publishing.md). Lint rules are in `biome.json` (Biome's recommended set, minus a few style and `any` rules the existing code does not meet yet; warnings fail CI). Pull requests and pushes to `master` run `.github/workflows/ci.yml` (actionlint on the workflow files, version sync, core lint and tests, VS Code typecheck, package and in-editor tests, JetBrains build). Dependabot opens weekly update pull requests for the GitHub Actions and the Gradle build (`.github/dependabot.yml`), with `ci:` and `build:` commit prefixes. Pull requests build the JetBrains plugin only when they change something it is built from; `master` always builds it and is the only ref that writes the Gradle cache (the pnpm store cache comes from `actions/setup-node` on every ref; it is small, so pull requests cannot fill the cache quota). The Node version for CI comes from `.nvmrc`. A passing CI run on `master` then starts `.github/workflows/next.yml`, which rebuilds the `next` prerelease (see [docs/publishing.md](docs/publishing.md#next-builds)).

### Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org): `feat: ...`, `fix: ...`, `docs: ...`, `refactor: ...`, `test: ...`, `chore: ...`.
- One logical change per PR. Link the issue (`Closes #123`).
- Describe what changed and why, and how you tested it. Screenshots or GIFs help for UI changes.
- PRs need passing tests, a clean lint and a clean typecheck before review.

## Adding a new platform

Create `platforms/<name>/`, run the sidecar from `dist/sidecar/server.js` (see the layout section of [README.md](README.md) for the protocol), copy its final artifact to `output/<name>/`, and add it to the targets list in `scripts/cli.js`.

## License

By contributing, you agree your contributions are licensed under the [MIT License](LICENSE).
