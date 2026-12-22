# Spec: Docker and Container Image Support

- **Status:** Proposed (draft)
- **Base:** `master` @ `208df90` (v0.3.0)
- **Related:**
  - [ADR-0001](../adr/0001-level-for-unfixed-findings.md) (Level for unfixed Findings)
  - [ADR-0002](../adr/0002-policy-file-precedence.md) (Policy file precedence)
  - [ADR-0003](../adr/0003-check-exit-codes.md) (`check` exit codes)
  - [ADR-0004](../adr/0004-check-output-formats.md) (`check` output formats)
  - [ADR-0005](../adr/0005-ecosystem-adapter-seam.md) (Ecosystem adapter seam)
  - Proposes **ADR-0007** (external scanner vulnerability source and OCI registry lookup)

## Context

Today `pkg-guard` only supports the `npm` ecosystem (`package.json`) behind the `EcosystemAdapter` seam (`src/ecosystems/adapter.ts`).
Most application repositories also ship a `Dockerfile` (or `Containerfile`) whose base images introduce two classes of risk that
lockfile scans cannot see:

1. **Outdated or unpinned base images:** floating tags (`node:20`, `alpine:latest`), older patch/minor releases, and missing
   `@sha256:...` digest pins.
2. **Base-image CVEs:** vulnerable OS packages (`apk`, `dpkg`, `rpm`) and bundled runtime binaries inside the image layers.

Because VS Code, JetBrains, OpenIDEA, and `pnpm cli check` all consume the same Node sidecar (`src/server.ts`) and core engine
(`src/`), implementing Docker support as an adapter under `src/ecosystems/docker/` delivers inline warnings, one-click fixes,
`pkg-guard.json` suppressions, and CI reports across every host.

## Goals

1. Parse base image references (`FROM` instructions) in `Dockerfile`, `Containerfile`, `Dockerfile.*`, `*.dockerfile`,
   `Containerfile.*`, and `*.containerfile` manifests, including multi-stage builds, `--platform`, `AS <stage>`, digest pins, and
   `ARG` substitution.
2. Check newer **variant-compatible** tags and manifest digests against OCI Distribution v2 registries (Docker Hub, GHCR, Quay, MCR,
   ECR Public, and private registries), flagging outdated and floating/unpinned tags.
3. Surface container image CVEs on each `FROM` line by wrapping an installed external scanner (**Trivy** first, **Grype** second).
   When neither scanner is installed, degrade cleanly to tag/digest checks with an explicit scan note and `vulnGaps` entry.
4. Offer safe one-click **Fixes** directly on `FROM` lines: update to a newer compatible tag (updating the digest when pinned),
   pin an unpinned tag to `@sha256:<digest>`, and suppress an advisory (`ignoreAdvisory`) or image (`ignorePackage`).
5. Preserve the core/adapter boundary (`src/test/ecosystemBoundary.test.ts`), existing `pkg-guard.json` policy behavior, and the
   CLI exit code contract (ADR-0003).

## Non-goals

- Native OCI layer extraction, tarball unpacking, or OS package database parsing (`apk`/`dpkg`/`rpm`) and OS-specific version
  comparators in TypeScript.
- Bundling `trivy` or `grype` binaries inside extension/plugin packages.
- Running `docker build` during scans or automatically rewriting `RUN apk add` / `RUN apt-get install` commands to patch individual
  OS packages.
- Scanning `docker-compose.yml` / `compose.yaml`, Kubernetes manifests, or Helm charts (planned follow-ups that reuse this adapter's
  image parser, registry client, and scanner wrapper).
- Import warnings (`importFindings` / `importUsage`) — absent on this adapter.
- Packaging `pkg-guard check` itself as a Docker image / GitHub Action for CI (a separate, small deliverable; see
  [Follow-ups](#follow-ups)).

## Constraints & design decisions

| Constraint | Consequence |
| --- | --- |
| OSV.dev does not index Docker image references (`node:20-alpine`) as packages | The adapter cannot rely on `osvQuery(...)`; vulnerabilities come from an optional `vulnerabilitySource` capability backed by Trivy or Grype. |
| `EcosystemAdapter.resolve()` is strictly local and offline (ADR-0005) | External scanner execution belongs in the core pipeline step after `resolve()`, not inside `resolve()`. |
| `Dockerfile` names follow patterns, not a single exact filename | Add optional `matchesManifest?(fileName: string): boolean` on `EcosystemAdapter` alongside `manifestNames`. |
| Docker tags encode both version and image variant (`20.18.0-alpine3.20`, `3.12-slim-bookworm`) | Tag comparison and update suggestions are variant-scoped: never suggest switching `alpine` to `debian`/`slim`/`windowsservercore`. |
| Individual CVEs report OS package fix versions (e.g. `openssl 3.0.14-r0`), not a Docker image tag | Never emit a `setVersion` Fix containing an OS package version on a `FROM` line. Show the OS package fix version in the message, and offer an image tag/digest Update only when the OCI registry provides a newer compatible tag. |
| Docker Hub enforces anonymous pull/manifest rate limits (HTTP 429) | Cache tag lists and digests with TTL + in-flight deduplication; handle 429 / `Retry-After` gracefully as a scan note. |
| Untrusted workspaces must not run repository-specified binaries or leak credentials | When `!s.trusted`, ignore workspace-configured scanner paths and custom registry config; execute only `trivy`/`grype` discovered on `PATH` (or user-scoped settings). Never pass credentials to unrelated registries. |
| Missing scanner must not silently look "clean" in CI | When `enableVulnerabilities` is true and no scanner is available (or a scan fails/times out), record a clear reason in `notes` **and** `vulnGaps` so `check --fail-on` exits `4` (ADR-0003). |
| No shell interpolation | Invoke `trivy` / `grype` via `execFile` with explicit argument arrays, timeouts, and bounded output buffers. |

## Architecture & seam changes

### Repository layout

```text
src/ecosystems/docker/
  index.ts         # dockerAdapter: EcosystemAdapter (id: 'docker')
  dockerfile.ts    # Dockerfile/Containerfile parser, ARG expansion, multi-stage graph, TextEdits
  tags.ts          # Tag parsing (prefix, version, variant suffix), VersionScheme, update matching
  registry.ts      # OCI Distribution v2 client (auth challenges, tags/list, digest HEAD/GET, cache)
  auth.ts          # Read-only ~/.docker/config.json / DOCKER_CONFIG credential lookup (host-scoped)
  scanner.ts       # Trivy & Grype wrapper (detection, execFile, JSON normalization, caching)
  report.ts        # UpgradeReportSupport (notes, docker pull/build hints)
```

Register in `src/ecosystems/registry.ts` as:

```ts
{ adapter: dockerAdapter, status: 'preview' }
```

Update `src/test/ecosystemBoundary.test.ts` so it dynamically excludes every adapter directory under `src/ecosystems/` instead of
hardcoding `ecosystems/npm`, preserving symmetric isolation between `core`, `npm`, and `docker`.

### Minimal core seam additions

1. **Manifest pattern matching (`src/ecosystems/adapter.ts`, `src/ecosystems/registry.ts`):**
   - Add optional `matchesManifest?(fileName: string): boolean` on `EcosystemAdapter`.
   - `adapterForManifest(file)` checks exact `manifestNames.includes(name)` first, then `matchesManifest?.(name)`.
   - `dockerAdapter.manifestNames` is `['Dockerfile', 'Containerfile']` (first is the canonical name). `matchesManifest` matches
     `Dockerfile.*`, `*.dockerfile`, `Containerfile.*`, and `*.containerfile` (case-insensitive for suffix/extension), excluding
     `*.dockerignore` / `*.containerignore`.
2. **Adapter vulnerability source (`src/ecosystems/adapter.ts`, `src/analysis/scan.ts`):**
   - Add optional `vulnerabilitySource` on `EcosystemAdapter`:
     ```ts
     export interface VulnerabilityScanOutput {
       hits: Hit[];
       source: ScanResult['source'];
       notes: string[];
       vulnGaps?: string[];
     }

     export interface VulnerabilitySource {
       /** Replaces OSV.dev when an ecosystem's advisories come from an external scanner or non-OSV database. */
       scan(resolved: ResolvedProject, s: Settings, opts: ScanOptions): Promise<VulnerabilityScanOutput>;
     }
     ```
   - In `src/analysis/scan.ts`, step 3 checks `adapter.vulnerabilitySource`: if present, call it instead of `osvQuery(...)`;
     otherwise run the existing OSV flow unchanged.
3. **Finding generation guard (`src/analysis/findings.ts`):**
   - When `result.ecosystem === 'docker'` (or via an adapter capability/flag such as `fixesArePackageIndependent` /
     `suggestsFixedTag: false`), vulnerability Findings do **not** construct a `setVersion` Fix from `Vuln.fixedIn` (because
     `fixedIn` is an OS package version, not an image tag).
   - Instead, `buildFindings` displays each CVE's affected package, installed version, and fixed package version in the message, and
     still attaches `ignoreAdvisory`. Available base-image tag/digest updates appear as Update Fixes on the same `FROM` line.
4. **Protocol & types (`src/types/scan.ts`, `src/types/protocol.ts`):**
   - Extend `ScanResult['source']` from `'osv' | 'audit' | 'none'` to `'osv' | 'audit' | 'scanner' | 'none'`.
   - Add optional `scanner?: string` on `ScanResult` and `ScanResponse` (e.g. `'trivy'`, `'grype'`).
   - Mirror the type additions in Kotlin (`platforms/jetbrains/src/main/kotlin/dev/pkgguard/Model.kt`) and Rust
     (`platforms/openidea/src/protocol.rs`) so `src/test/protocol.test.ts` and `platforms/openidea/tests/protocol_fixtures.rs` stay
     green.
   - Keep `Section` / `PackageManager` backwards-compatible in v1 (see [ADR-0005](../adr/0005-ecosystem-adapter-seam.md) for the
     planned multi-ecosystem protocol generalization): `docker` sets `lock: 'none'` and maps `FROM` entries cleanly without
     breaking existing host deserializers.

## Detailed behavior

### 1. Dockerfile parsing (`dockerfile.ts`)

- Handles `\r\n` and `\n`, backslash line continuations, `#` comments (excluding parser directives at the top such as
  `# syntax=...`), and heredocs (`<<EOF` ... `EOF` — contents are ignored so embedded text containing `FROM` is not parsed as an
  instruction).
- Tracks global `ARG` definitions declared before the first `FROM` and expands `$VAR`, `${VAR}`, and `${VAR:-default}` inside
  `FROM` references.
- For each `FROM [--platform=<platform>] <image> [AS <stage>]`:
  - Splits `<image>` into `{ registry, repo, tag?, digest? }`:
    - `alpine:3.20` → `registry: 'docker.io'`, `repo: 'library/alpine'`, `tag: '3.20'`
    - `myorg/app:1.2` → `registry: 'docker.io'`, `repo: 'myorg/app'`, `tag: '1.2'`
    - `ghcr.io/org/app:1.2@sha256:...` → preserves explicit registry host and digest.
    - Unqualified image with no tag and no digest implies `tag: 'latest'` (flagged as floating/unpinned).
  - Skips `FROM scratch` and any image reference that matches an earlier stage's `AS <stage>` alias.
  - Records unresolved `ARG` references (no default value) in `notes` and `vulnGaps` instead of querying a literal `${BASE_IMAGE}`.
  - Produces a `DepEntry` whose `line`, `versionStart`, and `versionEnd` point directly at the tag/digest portion (or end of the
    image name when untagged) so inline ghost text, diagnostics, and `TextEdit` replacements land precisely on the `FROM` line.

### 2. OCI registry lookups & tag updates (`registry.ts`, `tags.ts`, `auth.ts`)

- Speaks the OCI Distribution v2 HTTP API:
  1. `GET https://<host>/v2/<repo>/tags/list` (handles pagination via `Link` header with a bounded page cap, mirroring `osv.ts`).
  2. `HEAD https://<host>/v2/<repo>/manifests/<ref>` (fallback to `GET` if `HEAD` lacks `Docker-Content-Digest`) with multi-arch
     manifest list `Accept` headers to read the manifest digest.
  3. Handles `401 Unauthorized` `WWW-Authenticate: Bearer realm="...",service="...",scope="..."` token challenges.
- **Docker Hub mapping:** `docker.io` routes API requests to `https://registry-1.docker.io` (with `library/` prefix for official
  images).
- **Host-scoped credentials (`auth.ts`):**
  - Reads `DOCKER_CONFIG/config.json` or `~/.docker/config.json` (`auths` map only; never shells out to `credHelpers` when
    `!s.trusted`).
  - Matches credentials strictly by registry host; never forwards tokens to another host or to external services.
- **Variant-aware tag comparison (`tags.ts`):**
  - Parses tags into `{ prefix, major, minor?, patch?, prerelease?, suffix }`:
    - `20.18.0-alpine3.20` → version `20.18.0`, suffix `-alpine3.20`
    - `3.12-slim-bookworm` → version `3.12`, suffix `-slim-bookworm`
    - `20` → version `20`, suffix ``
  - Update candidates must match the same `prefix` and `suffix` family (e.g. `node:20-alpine` considers `20.x-alpine` and
    `22.x-alpine`, not `22-bullseye` or `22-alpine3.19` unless matching the base variant).
  - Non-version tags (`latest`, `stable`, `edge`, `lts`, `nightly`) are skipped for semver comparisons, and flagged as unpinned /
    floating tags (level: `info` or `warning`, never failing `--fail-on`).
  - When an image has both a tag and a digest (`:tag@sha256:...`), checks whether the remote tag now resolves to a newer digest and
    offers a digest-refresh Fix (`Update digest for <image>:<tag>`).
- **Fixes (`rangeEdits`):**
  - Tag update: replaces `:oldTag` with `:newTag`; if `@sha256:...` was present, fetches and updates it to the new tag's digest (or
    removes it only with an explicit note if digest lookup fails — never leave a stale digest pointing at the old image!).
  - Pin digest: appends `@sha256:<digest>` to an unpinned `FROM` reference.

### 3. External scanner wrapper (`scanner.ts`)

- **Scanner selection:**
  1. Explicit user-configured scanner (`pkgGuard.docker.scanner`: `'auto' | 'trivy' | 'grype' | 'none'`).
  2. When `'auto'`, probe `trivy` first, then `grype` (using `pkgGuard.docker.scannerPath` only when `s.trusted` or set in user
     settings).
  3. When `'none'`, skip CVE scanning cleanly (record a note; add a `vulnGap` when `enableVulnerabilities` is true).
- **Invocation (safe subprocess):**
  - **Trivy:**
    ```text
    trivy image --format json --quiet --scanners vuln [--ignore-unfixed] <imageRef>
    ```
    Maps `Results[].Vulnerabilities[]` → `Hit` with `root = imageKey`, `path = [imageKey, "${PkgName}@${InstalledVersion}"]`,
    `vuln = { id: VulnerabilityID, pkg: PkgName, version: InstalledVersion, severity, summary: Title, url: PrimaryURL, fixedIn: FixedVersion, aliases }`.
  - **Grype:**
    ```text
    grype <imageRef> -o json --quiet
    ```
    Maps `matches[]` → `Hit` with `root = imageKey`, `path = [imageKey, "${artifact.name}@${artifact.version}"]`,
    `vuln = { id: vulnerability.id, pkg: artifact.name, version: artifact.version, severity, summary: vulnerability.description, url: vulnerability.dataSource, fixedIn: fix.versions?.[0], aliases: vulnerability.relatedVulnerabilities?.map(r => r.id) }`.
  - Honors `--platform` from the `FROM` line when passed (`--platform <p>` on Trivy/Grype).
  - Applies `scanTimeoutMs` (default `60000`) and caps stdout buffer size. Kills the child process cleanly on timeout.
- **Caching:**
  - In-memory cache keyed by `(scanner, resolvedDigest ?? imageRef, ignoreUnfixed, hourBucket)` (6 h TTL, matching `osv.ts`), with
    in-flight deduplication so saving a multi-stage Dockerfile or refreshing a workspace doesn't re-run Trivy redundantly.
  - Exposes `clearCache()` through the existing `clearCache` sidecar method.
- **Graceful failure & incomplete checks:**
  - Missing scanner: note + `vulnGap` (`"container CVE scan skipped: neither trivy nor grype was found on PATH"`).
  - Scanner timeout / auth failure / offline DB error / unknown local image: note + `vulnGap` with concise stderr tail (truncated
    and stripped of credentials).
  - Never treats a failed or timed-out scanner run as "0 vulnerabilities".

### 4. Settings & workspace trust

| Setting | Type | Default | Untrusted workspace |
| --- | --- | --- | --- |
| `pkgGuard.docker.scanner` | `'auto' \| 'trivy' \| 'grype' \| 'none'` | `'auto'` | Allowed (user setting only) |
| `pkgGuard.docker.scannerPath` | `string` | `''` | Restricted (ignored in workspace settings) |
| `pkgGuard.docker.checkDigests` | `boolean` | `true` | Allowed |
| `pkgGuard.docker.scanTimeoutMs` | `number` | `60000` | Allowed (clamped) |
| `pkgGuard.docker.ignoreUnfixed` | `boolean` | `false` | Allowed |

- **VS Code:** add `pkgGuard.docker.scannerPath` to `capabilities.untrustedWorkspaces.restrictedConfigurations`; add activation events
  for `onLanguage:dockerfile` and `workspaceContains:**/{Dockerfile,Containerfile,*.dockerfile,*.containerfile}` (or gate via
  `preview` ecosystem list in #80).
- **OpenIDEA:** declare `process:trivy` and `process:grype` under `[capabilities].optional` (matching `process:npm` in
  `platforms/openidea/plugin.toml`).
- **JetBrains:** propagate proxy environment variables via `ProxyEnv.kt`; treat the Docker language plugin as optional so IDEs
  without it still load `pkg-guard`.

### 5. CLI (`src/cli/check.ts`) & policy file

- Passing an explicit Dockerfile path (`pnpm cli check ./Dockerfile`) selects `dockerAdapter` via `adapterForManifest`.
- Policy file lookup checks `pkg-guard.json` in the Dockerfile's folder (existing ADR-0002 logic). Both `minSeverity` and
  `suppressions` (by CVE/GHSA id or image repository name, with optional `reason` and `expires`) work unchanged.
- Output formats (`text`, `markdown`, `sarif`) work through `src/cli/findingRows.ts`:
  - Each Finding points to the exact `FROM` line in the Dockerfile.
  - Incomplete scanner runs appear under the existing "Incomplete checks" section.
  - Exit codes remain strictly ADR-0003 (`0`, `1`, `2`, `3`, `4`).

## Delivery plan

| Phase | Deliverable | Key files |
| --- | --- | --- |
| **0** | ADR-0007 + core seam additions (`matchesManifest?`, `vulnerabilitySource?`, `source: 'scanner'`, dynamic boundary test) + Kotlin/Rust protocol sync | `docs/adr/0007-*.md`, `src/ecosystems/adapter.ts`, `src/ecosystems/registry.ts`, `src/analysis/scan.ts`, `src/analysis/findings.ts`, `src/types/*`, `src/test/ecosystemBoundary.test.ts` |
| **1** | Dockerfile parser (`FROM`, multi-stage, `ARG`, heredocs, continuations, `--platform`, `DepEntry` spans) + fixture tests | `src/ecosystems/docker/dockerfile.ts`, `src/ecosystems/docker/index.ts` |
| **2** | OCI Distribution v2 client, host-scoped Docker config auth, variant-aware tag parser/matcher, digest lookup, `setVersion` / pin-digest edits | `src/ecosystems/docker/registry.ts`, `src/ecosystems/docker/auth.ts`, `src/ecosystems/docker/tags.ts` |
| **3** | Trivy & Grype wrapper, caching, timeout/error handling, `vulnGaps`, recorded JSON fixture tests | `src/ecosystems/docker/scanner.ts` |
| **4** | CLI `check` integration for explicit Dockerfile paths (+ optional directory discovery decision), Markdown/SARIF snapshot tests, policy suppression tests | `src/cli/check.ts`, `src/test/docker*.test.ts` |
| **5** | IDE activation, settings, optional capabilities (VS Code, JetBrains, OpenIDEA), README/CHANGELOG/tester-guide updates | `platforms/vscode/`, `platforms/jetbrains/`, `platforms/openidea/`, `README.md` |

## Testing strategy

Following ADR-0005, tests stay on the sidecar / public-API seam with zero live network or required container daemon:

- **Parser fixtures:** single-stage, multi-stage with stage alias reuse, `FROM scratch`, `ARG` with and without defaults,
  `${VAR:-default}`, line continuations, heredocs containing `FROM` text, `--platform`, Windows `\r\n`, implicit vs explicit
  `docker.io/library/`, digest-only (`@sha256:...`), tag+digest (`:tag@sha256:...`), Dockerfile variants (`Dockerfile.dev`,
  `app.dockerfile`, `Containerfile`).
- **Tag & registry fixtures:** stubbed `fetch` covering Bearer token challenge, `Link` pagination, `Docker-Content-Digest`, HTTP
  429 with `Retry-After`, variant suffix isolation (`-alpine` vs `-slim` vs `-bookworm`), floating tags (`latest`, `20`).
- **Scanner fixtures:** stubbed `execFile` runner with trimmed real JSON payloads from Trivy and Grype, covering:
  - mixed severities + unfixed CVEs + `ignoreUnfixed`,
  - missing scanner fallback (tag checks still succeed, `vulnGaps` populated),
  - timeout / non-zero exit / malformed JSON (never treated as 0 vulns),
  - OS package `fixedIn` never producing an invalid `setVersion` edit on a `FROM` line.
- **Policy & CLI:** `pkg-guard.json` suppressing a CVE id and expiring suppression; `check ./Dockerfile --format sarif` and
  `--fail-on high` exit codes `0`, `1`, and `4`.
- **Boundary & protocol:** `src/test/ecosystemBoundary.test.ts`, `src/test/protocol.test.ts`, and
  `platforms/openidea/tests/protocol_fixtures.rs`.

## Follow-ups

- **CI Docker image for `pkg-guard check`:** a small `node:24-alpine` `Dockerfile` (and optional GitHub Action) packaging the
  compiled CLI so CI workflows can run `pkg-guard check` without installing Node 24 or compiling the core.
- **Other container/infra manifests** reusing `src/ecosystems/docker/` helpers:
  - `docker-compose.yml` / `compose.yaml` (`services.*.image`)
  - Kubernetes manifests (`image:`)
  - GitHub Actions workflows (`.github/workflows/*.yml` `uses:` and `container:`)
- **Ecosystem adapters** tracked under issue #73: Composer (#81), Pub (#82), Cargo (#83), Go (#84), PyPI (#85).

## Open questions

1. **CLI directory discovery:** Should `pnpm cli check <folder>` automatically scan `Dockerfile`s found in the folder, or require
   an explicit Dockerfile path (or an opt-in `--include-docker` flag) so existing npm-only CI pipelines do not start exiting `4` on
   runners without Trivy/Grype?
   - *Recommendation:* Opt-in (`pnpm cli check ./Dockerfile` or `--include-docker`) while `docker` is `preview`; revisit when
     promoted to `stable`.
2. **Syft + OSV fallback:** Should v1 also support `syft` (SBOM generation) piped to OSV.dev batch queries for environments where
   Trivy/Grype are unavailable, or keep v1 strictly to Trivy + Grype?
   - *Recommendation:* Trivy + Grype only in v1; revisit Syft+OSV if demand warrants it.
3. **Dedicated `unpinned` Finding kind:** Should floating/unpinned tags (`:latest`, `:20`) use a new Finding kind `'unpinned'`
   (requiring updates to Kotlin/Rust/SARIF rules) or map to `'stale'` / `'outdated'` in v1?
   - *Recommendation:* Map floating/digest-pin recommendations to `'outdated'` (level `info`, no Severity so `--fail-on` is
     unaffected) in v1 to keep protocol churn minimal.
4. **Locally built images:** When a `FROM` image returns 404 from the remote registry (e.g. an internal/local tag), should the
   scanner still try inspecting the local Docker/Podman daemon if available?
   - *Recommendation:* Yes, pass the image ref straight through to Trivy/Grype (both check the local daemon automatically) and treat
     registry 404 simply as "no update info available".
