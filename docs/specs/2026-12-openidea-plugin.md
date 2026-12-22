# Spec: Pkg Guard for OpenIDEA

- **Status:** Implemented (phases 0 to 6), except the marketplace listing. Checked on OpenIDEA 0.1.62, Linux x86_64
- **Base:** `master` @ `85bb390`
- **Target:** [OpenIDEA](https://openidea.sh/en) 0.1.58+ (plugin API `^1.21`; latest release 0.1.62 / API 1.25)
- **Related:** ADR-0005 (Ecosystem adapter seam). A new ADR-0006 (below) records the host decision.

## Context

OpenIDEA is an open-source IDE written in Rust (Tauri shell, React UI) with IntelliJ's keymap and layout. It is **not** an
IntelliJ Platform fork and does not run VS Code extensions: neither existing Pkg Guard plugin loads in it. Its plugins are
WebAssembly components (WASI preview 2, wasmtime), written in Rust against the `openidea-plugin` SDK, declared in `plugin.toml`,
shipped as signed `.oiplugin` packages.

What makes a port practical: plugins may start an approved program and keep it running (`host::start` → `Child` with `write`,
`poll`, `wait`, `kill`) under the `process:<program>` capability. So OpenIDEA gets a **third thin client over the existing Node
sidecar** (`src/server.ts`), the same design as the JetBrains plugin. No engine code is duplicated.

## Goals

1. A native OpenIDEA plugin with the JetBrains/VS Code feature set: inline warnings, quick fixes, Compatibility check, status bar,
   tool window, import warnings, Suppressions, installs.
2. Zero engine forks: every Finding comes from the sidecar. Protocol changes stay in `src/types/protocol.ts`, now mirrored in three
   clients (TS, Kotlin, Rust).
3. Built, tested and packaged in CI like the other two platforms, from the one `version.yml`.

## Non-goals

- Running the core inside the wasm sandbox (compiling it with `jco componentize` and moving fs/https onto host calls). Revisit
  only if the `process:node` permission proves to be an adoption blocker.
- A generic LSP server. (Zed is out of scope.)
- Remote projects (`openidea-server`) beyond what works for free; tested manually, not guaranteed in v1.

## Platform constraints that shape the design

| Constraint (OpenIDEA docs) | Consequence |
|---|---|
| All 1.x calls are synchronous; commands/events get **5 s**, a call with an open `begin_task` gets **60 s**, renewed on each `report` | Every sidecar request runs inside a task; the client polls the child and reports progress while it waits. |
| Editor providers (code actions, hover, inlay hints) must answer in **50 ms** (killed at 500 ms) | Providers **never** call the sidecar. They answer from the cached scan result only. |
| An instance idle for **5 min** is reclaimed, and that **kills its children** and drops instance memory | The sidecar restarts on next use (cold OSV/registry caches). Scan results are persisted to `plugin_dir()` so diagnostics, decorations and quick fixes survive a reclaim. Decorations themselves survive reclaim. |
| `Child.poll` returns raw chunks; `wait(timeout)` blocks up to the timeout | The Rust client keeps a line buffer and uses `wait(50–100 ms)` as its blocking poll. |
| Processes run only in **trusted** projects | In Restricted Mode the plugin shows a single "Trust this project to scan dependencies" notice and does nothing else. This differs from VS Code, which still scans with the project `.npmrc` ignored; the README says so. |
| `process:<program>` is pinned to a path **and content hash** at grant time | A Node upgrade (nvm, Homebrew) asks the user to re-approve. The error text says so. The user picks a different Node in **Settings › Plugins** (replaces JetBrains' `nodePath` setting). |
| Environment variables can only be **added** | Proxy variables are passed only when absent, as `ProxyEnv.kt` does. |
| Plugin settings are **read-only** for code (`settings.get`) | Suppressions added from a quick fix go to `host::storage`, merged with the `pkgGuard.suppressions` setting before each scan. "Suppress in pkg-guard.json" is a later option (needs `project.write`, High risk). |
| At most 8 running children per plugin | One sidecar per window/project root, plus short-lived `node --version` and installs. |

### Capabilities

```toml
[capabilities]
required = ["project.read", "editor.read", "editor.write", "storage", "events", "process:node"]
optional = ["process:npm", "process:yarn", "process:pnpm", "process:bun", "clipboard"]

[capabilities.reasons]
"process:node" = "Runs Pkg Guard's scanner, bundled with the plugin, on Node.js 24+. It reads your lockfiles and .npmrc and queries OSV.dev and your npm registry."
"process:npm"  = "Installs dependencies after a fix, when you ask for it. Without it, run the install yourself."
```

`process:node` is High risk and makes the permission dialog warn that it is equivalent to running arbitrary code. That is honest:
the sidecar does all file and network access. It is the price of reusing the engine (see Non-goals).

## Repository layout

```
platforms/openidea/
  Cargo.toml                 # cdylib, openidea-plugin SDK, serde, serde_json
  plugin.toml                # id albiummid.pkg-guard, engines.openidea = "^1.21", activation, capabilities, contributions
  settings.schema.json       # generated from platforms/vscode/package.json contributes.configuration
  src/
    lib.rs                   # register_plugin!(PkgGuard, providers, views, inlay_hints, file_actions)
    sidecar.rs               # Transport trait, ChildTransport, line buffer, JSON-RPC ids, version + Node checks, restart
    protocol.rs              # serde mirror of src/types/protocol.ts
    store.rs                 # scan results per manifest, persisted to plugin_dir()
    scan.rs                  # scan scheduling (open/save/files-changed, interval), publish diagnostics + decorations
    fixes.rs                 # code actions from the store; apply via fixEffect / rangeEdits
    suppressions.rs          # storage-backed Suppressions merged with settings
    views.rs                 # tool window tree, status item
    imports.rs               # import warnings on JS/TS
  assets/server.js           # copied by `pnpm cli openidea build`, embedded with include_str!; never committed
  tests/                     # cargo tests: mock host + fake transport; native integration test against real node
```

`ScannerScript` equivalent: on activation, write the embedded `server.js` to `plugin_dir()/server-<version>.js` (atomic, no
capability needed) and start `node <path>`. The `version` handshake from `Sidecar.kt` is kept.

## Delivery plan

Each phase is one PR. Phase 0 gates everything else.

| Phase | PR | Outcome | Risk |
|---|---|---|---|
| 0 | Spike + ADR-0006 | Unknowns resolved on a real OpenIDEA build | High: API assumptions |
| 1 | Scaffold, sidecar client, CI | Plugin loads, starts the sidecar, logs `version` | Medium |
| 2 | Inline Findings | Diagnostics + end-of-line decorations + status bar + Rescan | Medium |
| 3 | Fixes | Quick fixes, Compatibility check, Suppressions | Medium |
| 4 | Tool window and project actions | Sidebar parity, import warnings, changelog | Low |
| 5 | Installs and scripts | `installAfterFix`, Install all, run script | Low |
| 6 | Packaging, release, docs | Signed `.oiplugin` in releases, marketplace listing | Low |

---

## Phase 0: Spike and ADR-0006

A throwaway linked plugin (`openidea-plugin link`) that proves each assumption below. Record results in the ADR.

- **S0.1** `host::start(Command::new("node").arg(<plugin_dir>/server.js))` works; `write` + line-buffered `wait(100)` round-trips
  `ping` and a real `scan` on `examples/demo-project` within a `begin_task`.
- **S0.2** What happens to a `Child` stored in `self` between calls (it should keep running until reclaim).
- **S0.3** `publish_diagnostics` and `set_decorations` with `after` text on `package.json` look right; a `code-actions` provider
  returning text edits applies them.
- **S0.4** A JSON-schema settings page with arrays of objects (`pkgGuard.suppressions`) renders and `settings.get` returns it.
- **S0.5** Windows: `process:node` resolves `node.exe` and the `plugin_dir()` path (spaces) is passed intact.
- **S0.6** Remote project: does `plugin_dir()` exist on the server, and does `process:node` resolve there?

**ADR-0006 "OpenIDEA host over the Node sidecar"** records: sidecar reuse over a wasm core; providers answer only from cache;
Suppressions in storage; Restricted Mode does nothing.

## Phase 1: Scaffold, sidecar client, CI

- **R1.1** `platforms/openidea` builds to `wasm32-wasip2`; `openidea-plugin check` passes.
- **R1.2** `pnpm cli openidea build | test | check | package`, following the `vscode`/`jetbrains` tasks in `scripts/cli.js`.
  `build` first runs `core build:server` and copies `server.js` into `assets/`.
- **R1.3** `version.yml` gains `openidea: { api: "^1.21", minIde: 0.1.58 }`. `pnpm cli version` writes `Cargo.toml` and
  `plugin.toml` versions; the CI "Versions in sync" step covers them.
- **R1.4** `sidecar.rs`:
  - `Transport` trait (`send_line`, `read_line(timeout)`, `kill`) so the client is unit-tested with a fake and never needs a
    mock child.
  - Request ids, out-of-order replies, `error` replies, stderr lines logged.
  - Node major check via `run_command("node", ["--version"])`. Same messages as `Sidecar.kt`, pointing to Settings › Plugins.
  - `version` check against the plugin version; a mismatch is a sticky error.
  - Restart after a child exit, and lazily after reclaim.
- **R1.5** `protocol.rs` mirrors `ScanResponse` (including the required `ecosystem`), `TextEdit`, `FixEffect`, `CompatResponse`.
  **Shared golden fixtures:** a core test writes `src/test/fixtures/protocol/*.json` from real sidecar replies, and the Kotlin
  and Rust tests both deserialize them. A protocol change then fails all three clients in one PR.
- **R1.6** CI: an `openidea` job (path-filtered like the JetBrains job) runs `cargo test`, the build, and `openidea-plugin check`,
  and uploads the unsigned package as an artifact.

## Phase 2: Inline Findings

- **R2.1** Activation: `on-event:file-opened` and `file-saved`, narrowed with `subscribe_paths` to `**/package.json` and
  lockfiles; `files-changed` on lockfiles and `pkg-guard.json` triggers a rescan of the owning manifest.
- **R2.2** Scans run in a cancellable `begin_task("Pkg Guard: scanning <dir>")`. Superseded scans of the same manifest are
  dropped (same rule as `ScanCoordinator.kt`).
- **R2.3** Results:
  - `publish_diagnostics(package.json)`, using the Level → Severity mapping from ADR-0001.
  - `set_decorations(path, "pkg-guard", …)` with `after` text in the same wording as VS Code ("⚠ 2 vulns · 1.4.2 → 1.5.0").
  - Scan notes as Info diagnostics on line 1.
- **R2.4** `store.rs` keeps the last `ScanResponse` per manifest in memory and in `plugin_dir()/scans/<hash>.json`. It is
  invalidated when the manifest text hash differs.
- **R2.5** A status bar item with the vulnerable/outdated counts; clicking it opens the tool window (Phase 4; until then, Problems).
- **R2.6** Commands `pkgGuard.rescanProject` and `pkgGuard.refresh` (`clearCache` + rescan).
- **R2.7** Settings: `settings.schema.json` is generated from the VS Code `contributes.configuration` by
  `pnpm cli openidea build`, so the two never drift. `forSidecar()` mirrors `Settings.kt`.
- **R2.8** Restricted Mode: no processes, no diagnostics. (Observed on 0.1.62: the host does not run the plugin there, and the tool window says the project is restricted, so the plugin's own notice never appears.)

## Phase 3: Fixes

- **R3.1** A `code-actions` provider reads the store only. It offers Update patch/minor/major/latest, Fix vulnerability, Pin
  transitive, and Suppress advisory/package.
- **R3.2** Choosing an action runs a plugin command (not a precomputed edit). The command calls `fixEffect` / `rangeEdits` /
  `pinsEffect` against the **current** text and applies the edits with `editor.write`. This avoids the stale-preview class of
  bug (#88).
- **R3.3** Compatibility check before major updates: `compat`, then a confirmation listing the Compatibility issues and Companion
  updates (`UpdateFlow.kt` semantics).
- **R3.4** Suppressions: stored in `host::storage` with `expires` and `reason`, merged with the setting and the Policy file the
  same way the other hosts merge them (ADR-0002). A "Remove suppression" command lists them.
- **R3.5** Fix all vulnerabilities (`fixPlan`) as one command with a confirmation.

## Phase 4: Tool window and project actions

- **R4.1** A tree view in a `Pkg Guard` tool window: Scripts first (matching `85bb390`), then Needs attention, then dependencies
  by section. Context menus mirror the VS Code tree commands.
- **R4.2** Add dependency (input box + `versions`), remove dependency, Update all patch/minor/major, upgrade report.
- **R4.3** Changelog between versions in a content tab (`open_content_tab`), falling back to opening the URL.
- **R4.4** Import warnings: a `diagnostics` publish on JS/TS files from `importFindings`, triggered on open/save. Usage tags come
  from `importUsage` in the tool window.

## Phase 5: Installs and scripts

- **R5.1** Optional `process:npm|yarn|pnpm|bun`. When granted: Install all, `installAfterFix`, and `npm audit` fallback.
  When refused: a notice with a "Grant" button (`settings.open-permissions`) and the command to run by hand.
- **R5.2** Run script opens a terminal (`open_terminal`) with the package manager the scan reported.

## Phase 6: Packaging, release, docs

- **R6.1** Publisher key in GitHub secrets; `release.yml` signs `.oiplugin` with `openidea-plugin pack`, attaches it to the
  release, and opens the listing PR to the community registry.
- **R6.2** README (Install section, Restricted Mode and `process:node` notes), CHANGELOG, `docs/publishing.md`,
  `docs/tester-guide.md` (manual seam-2 checklist), and a screenshot in `docs/media`.
- **R6.3** `GLOSSARY.md`: **Suppression** says Suppressions are "stored in host settings". Amend it to cover OpenIDEA's
  plugin storage.

## Testing

- **Seam 1 (unchanged):** the sidecar tests already cover every Finding; the OpenIDEA plugin adds no engine logic.
- **Rust unit tests** (`cargo test`, native target, SDK mock host):
  - the sidecar client against a fake transport (framing, ids, errors, restart, version mismatch);
  - store invalidation;
  - the action → request mapping;
  - Suppression merge and expiry;
  - golden protocol fixtures.
- **Native integration test:** `ChildTransport`'s line logic driven by a real `node server.js` on `examples/demo-project`, with
  OSV stubbed the way the core tests stub it.
- **Seam 2:** there is no OpenIDEA test harness, so this is a manual checklist in `docs/tester-guide.md`, run against the oldest
  supported and the latest OpenIDEA before each release.

## Open questions

1. Is a High-risk `process:node` acceptable for listing in the default marketplace? Read
   [Policy and security](https://openidea.sh/en/plugins/publishing/policy.md) and ask the maintainers before Phase 6.
2. Should Restricted Mode do an untrusted scan anyway (no project `.npmrc`) to match VS Code? The platform forbids processes
   there, so this needs the wasm-core route. Deferred.
3. Persisting the OSV and registry caches to disk in the sidecar would help all hosts after a reclaim or restart. Make it a
   separate issue if Phase 2 shows cold-start scans are slow.
