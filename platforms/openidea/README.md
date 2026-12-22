# Pkg Guard for OpenIDEA

Vulnerability warnings and update suggestions in `package.json`, inside [OpenIDEA](https://openidea.sh/en).

![Findings in OpenIDEA](../../docs/media/openidea-inline-findings.png)

![Pkg Guard workflow in OpenIDEA](../../docs/media/openidea-example.gif)

*Rendered workflow mockup (the JS/TS import-warning pane is illustrative) · [High-res still](../../docs/media/openidea-example.png)*

## Requirements

- OpenIDEA 0.1.58 or newer (plugin API 1.21).
- Node.js 24 or newer. OpenIDEA runs the first `node` on its own search path, which may not be your shell's. If it reports an older
  version, choose the right one in **Settings › Plugins › Pkg Guard › Choose executable**.
- A trusted project. In Restricted Mode OpenIDEA does not run the plugin at all.

## Install

The plugin is not on the OpenIDEA marketplace yet. Build it (`pnpm cli openidea package`) or take the `.oiplugin` from a GitHub
release, and install it from disk in **Settings › Plugins**. A package built without a publisher key is unsigned, and the IDE warns.

## Permissions

| Permission | Why |
|---|---|
| `process:node` (required) | Runs the bundled scanner. It reads your lockfiles and `.npmrc` and queries OSV.dev and your npm registry. OpenIDEA rates this High: it is as powerful as running any program. |
| `process:npm`, `process:yarn`, `process:pnpm`, `process:bun` (optional) | Install dependencies after a fix or on request. The `npm audit` fallback runs only when both npm and yarn are allowed. |
| `project.read`, `editor.read`, `editor.write`, `storage`, `events` | Read the project, apply fixes, keep results and Suppressions. |
| `clipboard` (optional) | **Copy Package Name**. |

## Using it

- Findings appear at the end of each dependency line, in Problems, and as counts in the status bar.
- **Alt+Enter** on a dependency offers updates, fixes, Pins and Suppressions.
- The **Pkg Guard** tool window lists scripts, dependencies and Suppressions; right-click a row for its actions.
- Settings are under **Settings › Plugins › Pkg Guard**.

## Differences from the VS Code and JetBrains plugins

- Suppressions added in the editor live in the plugin's storage, because plugin settings are read-only to plugins.
- An install after a fix waits until `package.json` is saved.
- A command that writes a file you are not currently editing (for example Fix All, or a Pin in the workspace root's `package.json`)
  cannot be undone with Ctrl+Z. Fixes to the file in front of you can.
- The upgrade report opens as a read-only tab, without **Save as**.
- Results are rescanned on the refresh interval only after the window has had an event or a command.

## Development

```bash
pnpm cli openidea build   # build the wasm component and check it
pnpm cli openidea test    # Rust tests
openidea-plugin link platforms/openidea   # load it in your IDE from this folder
```
