# 0006: The OpenIDEA host runs over the Node sidecar

Status: accepted

## Context

OpenIDEA runs neither IntelliJ Platform nor VS Code plugins. Its plugins are WebAssembly components written in Rust. They may start an
approved program and keep it running (`host::start`) under the `process:<program>` capability. See
`docs/specs/2026-12-openidea-plugin.md`.

## Decision

- **Reuse the sidecar, do not port the core into wasm.** The plugin is a third thin client of `src/server.ts`, next to VS Code and
  JetBrains. It embeds `server.js`, writes it to its data folder and runs it on the user's Node 24+.
- **Editor providers answer from the cached scan only.** They have a 50 ms soft limit and never call the sidecar.
- **Suppressions added in the editor are stored in plugin storage**, because plugin settings are read-only for code. They are merged with
  the `pkgGuard.suppressions` setting and the Policy file before each scan.
- **Restricted Mode does nothing.** OpenIDEA starts processes only in trusted projects, so there is one notice and no scan. VS Code
  still scans there with the project `.npmrc` ignored.

## Checked on OpenIDEA 0.1.62 (Linux x86_64, linked plugin)

- The plugin loads, asks for its permissions, and starts `node <data folder>/server-<version>.js`.
- A scan of `examples/demo-project` shows end-of-line decorations, diagnostics and the status bar counts.
- `process:node` resolves to the first `node` on the IDE's search path, not the shell's. With Node 22 there the plugin reports that it
  needs Node 24, and **Settings › Plugins › Choose executable** fixes it.
- The generated settings page renders, including the Suppressions table.
- Quick fixes, the tool window, the changelog tab, an install after a fix, a Pin written to the workspace root, a Suppression and import
  warnings work.
- In Restricted Mode the host does not run the plugin, so there is nothing for it to report.
- `Project::document` and `apply_document_edits` take project-relative paths only. An error returned from a code-action provider is
  not shown, so the plugin notifies the user itself. The SDK's mock host enforces neither.

Not checked: Windows, macOS and remote projects.

## Consequences

- No engine code is duplicated; every Finding comes from the sidecar.
- `process:node` is a High-risk capability in the permission dialog.
- A plugin instance idle for 5 minutes is reclaimed and its sidecar killed, so the next scan starts with cold caches. Scan results are
  kept in plugin storage to survive this.
