# Demo recordings and example visuals

Referenced by the READMEs. Record real IDE captures at ~800px wide, under 5 MB each, and use these exact names:

| File | Shows |
|---|---|
| `vscode-package-json-with-sidebar.png` | Hero screenshot for the VS Code Marketplace listing and the root README |
| `jetbrains-package-json-with-sidebar.png` | Hero screenshot for the JetBrains listing |
| `openidea-inline-findings.png` | Inline findings screenshot for OpenIDEA |
| `vscode-inline.gif` | Opening a `package.json`: inline warnings, hover, quick fix to the fixed version |
| `vscode-sidebar.gif` | Activity bar → Pkg Guard: needs-attention list, update to latest, changelog, compatibility check |
| `jetbrains-inline.gif` | Opening a `package.json`: inline warnings, Alt+Enter fix |
| `jetbrains-toolwindow.gif` | **Pkg Guard** tool window: update, changelog, compatibility check |

## Generated environment examples

Complementary rendered mockups built from real `examples/demo-project` scan data (keep alongside the real IDE captures above):

| Environment | Hero PNG (1280×760) | Animated GIF (960×570, 4 steps) | Shows |
|---|---|---|---|
| VS Code | `vscode-example.png` | `vscode-example.gif` | Direct & transitive CVEs, hover advisories, `Ctrl+.` quick fix, sidebar & status bar |
| JetBrains IDEs | `jetbrains-example.png` | `jetbrains-example.gif` | `Alt+Enter` transitive `overrides` pin, peer compatibility check, tool window |
| OpenIDEA | `openidea-example.png` | `openidea-example.gif` | `package.json` findings, illustrative JS/TS import warning, `Alt+Enter` fix, tool window |
| CLI & CI | `cli-example.png` | `cli-example.gif` | `pnpm cli check --fail-on high`, exit codes, `--format markdown` PR comment & SARIF 2.1.0 |

The VS Code README links to these through `raw.githubusercontent.com/albiummid/pkg-guard/master/docs/media/`, so they must be pushed to `master` before they show in the Marketplace listing.

To record real IDE GIFs/videos, use the demo project in [`examples/demo-project/`](../../examples/demo-project): it has setup steps and a storyboard for each GIF.
