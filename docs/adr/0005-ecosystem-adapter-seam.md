# 0005: Core and Ecosystem adapter seam

Status: accepted (issue #74, part of #73)

## Context

The engine only understood npm, and npm assumptions ran through every layer: manifest parsing, lockfile graphs, registry lookups,
version ranges, Pins, Syncs, the Compatibility check and Import warnings. #73 adds Composer, Pub, Cargo, Go and PyPI, which cannot be
added to a tangled engine. This first deliverable moves npm behind a seam without changing what users see, so each later ecosystem is
an adapter plus fixtures.

## Decision

- **Two layers.** An ecosystem-neutral **core** (`types/`, `analysis/`, `sources/osv.ts`, `imports/findings.ts`, `cli/`, `server.ts`) owns the
  scan pipeline, Finding construction and grouping, Levels, Severity filtering, Suppressions, the Policy file, Needs attention, the
  upgrade report, the scan ledger, the OSV client and the protocol types. An **Ecosystem adapter** owns everything specific to one
  Ecosystem. npm is the first adapter and lives in `src/ecosystems/npm/`. **Framework packs** are a later third layer chosen by an
  adapter; none exist yet.
- **The seam is `EcosystemAdapter` (`src/ecosystems/adapter.ts`).** It is a set of capabilities the core calls, not a base class:
  - `versions` (a `VersionScheme`): compare, satisfies, Floor version, range operator, bump targets and the rest. **The core never
    compares version strings itself**, because the order differs per Ecosystem. Ecosystems without ranges will leave the range
    functions unused and the core will skip Floor version and Stale range logic for them (a follow-up; npm has ranges).
  - `registry` (a `RegistryClient`): package info, the suggested versions, the changelog and repository URL, and its cache.
  - `resolve`: reads the manifest, its lockfile and the installed copies, and returns the scan result so far plus the dependency graph.
    It never touches the network. The core then does the registry and OSV steps the same way for every Ecosystem, and builds
    Duplicate versions from the graph.
  - `outOfSync`, `rangeEdits`, `addDependencyEdits`, `removeDependencyEdits`, `locateDeps`, `isRegistryRange`.
  - Optional capabilities, absent when an Ecosystem lacks them: `pin`, `compat`, `imports`, `auditFallback`, `workspaces`.
  - `report`: the commands and notes of the upgrade report that depend on the Ecosystem's tools.
- **One registry, `src/ecosystems/registry.ts`.** It lists the adapters, and the `preview` or `stable` status of each lives there, not on
  the adapter, so it is flipped in one place. npm is `stable`. The list is a function, so an adapter that imports core modules does not
  load before them. Core code looks an adapter up with `resolveAdapter({ ecosystem, pkgFile })`.
- **Which adapter a request gets.** An ecosystem named in the request wins and must exist (an unknown name is an error, never a quiet
  npm scan). Otherwise the manifest's file name decides. A request that says neither, or names a file no adapter claims, gets the
  default ecosystem (npm), so hosts that send neither keep working.
- **The adapter's id is its OSV.dev ecosystem name** (`npm`, later `Packagist`, `Pub`, ...). The OSV client takes the ecosystem as a
  parameter (its id, and its version order for evaluating an Advisory's ranges) and no longer hard-codes `npm`. A caller that names
  none gets the default ecosystem, so existing callers are unchanged. The OSV id cache is keyed by ecosystem, so the same name in two
  Ecosystems is two packages.
- **The scan response carries `ecosystem`** (`"npm"`), required on both sides: `ScanResponse` in `src/types/protocol.ts` and `Model.kt`.
  `ScanResult.ecosystem` is optional inside the engine: absent means the default, which keeps a hand-built result valid.
- **The core must not import an adapter's modules.** `src/test/ecosystemBoundary.test.ts` reads every core source file and fails when
  one imports from `ecosystems/npm/`; only `ecosystems/registry.ts` may. It also fails if one adapter imports another. Platforms
  (the VS Code extension) are not core and still import the npm modules directly for npm-only features.
- **Tests stay on two seams, as #73 decided.** Seam 1 is the sidecar request handler and the public functions around it (`scan`,
  `buildFindings`, `fixEffect`, ...): every ecosystem is tested through it with fixture projects and stubbed network, and there is no
  separate adapter-level test interface, so an adapter can be restructured freely. Seam 2 is the real editor. The existing core,
  VS Code and JetBrains tests ran unchanged through this refactor; only their imports moved.

## Consequences

- Adding an ecosystem means writing one adapter and one registry entry, then fixtures; the sidecar tests pick it up.
- Behaviour is unchanged. Core tests pass with the same assertions; the only edits to test files are import paths, plus the
  `ecosystem` field in the two Kotlin test fixtures that build a `ScanResponse`.
- **npm assumptions that remain in the core, and the work that removes them.** They are in shared types and wording, not in imports:
  the `PackageManager` type and the `pm` and `lock` fields of the scan response (`lock` enumerates npm lockfile kinds), the
  `Section` type (`dependencies` / `devDependencies` / `optionalDependencies`), the `Manifest` per-version shape (`peerDependencies`,
  `engines.node`), the `RepoUrlResponse.npm` field, the `addOverride` Fix name, the `OverrideAudit` report section, the stale-range rule
  (`^` and `~` operators, `node_modules` as a source of the installed version), the word "package.json" in the `check` command's messages
  and its walk of workspace folders, and the PyPI pre-release rewrite in the OSV client (`ordered`, a workaround for comparing PyPI
  versions with semver). #73's Protocol decisions change the package-manager field into the ecosystem's tool and add a
  per-ecosystem section name to the Pin Fix; the other items move behind the adapter as the first non-npm adapter needs them.
- `check` still scans `package.json` projects only: it reads the default ecosystem's manifest and workspaces through the adapter.

## Update: Composer and the first framework pack (issue #81)

- **Framework packs** live in `src/frameworks/`, are listed in the ecosystem registry with their status, and are data the core acts on: the package that identifies the framework, the other names companion packages require it by, and where its end-of-life dates come from. A pack imports no adapter.
- **Seam additions**, all optional: `VersionScheme.rewriteRange` (an Update in the constraint's own style), `CompatCapability.accepts`, `EcosystemAdapter.noPinReason`, `UpgradeReportSupport.wording`, `DepEntry.importPrefixes` passed to `ImportSupport.locate`, and usage scanning that an import support may leave out.
- Code every adapter needs is in the core: `jsonManifest.ts`, `analysis/versionKit.ts`, `sources/jsonCache.ts` and `sources/changelog.ts`.

## Alternatives considered

- **Resolve the adapter from a global "current ecosystem".** Rejected: a polyglot repository scans manifests of several ecosystems at
  once, so the ecosystem belongs to the request, not to the process.
- **One large adapter method for the whole scan.** Rejected: the registry and OSV steps are the same for every Ecosystem, and keeping
  them in the core is what makes a new adapter small. The adapter reads local files; the core does the network.
- **Put `status` on the adapter.** Rejected: #73 wants one list from which the activation events, file registrations and marketplace
  keywords will be generated, so the status sits in that list.
- **Move the files and rewrite the core in one step.** Rejected: the first commit puts the core behind the interface while the npm
  modules stay where they were, and a second one moves them, so the history shows that the move changed no logic.
