# Demo recordings and example visuals

Referenced by the READMEs. Record real IDE captures at ~800px wide, under 5 MB each, and use these exact names:

| File | Shows |
|---|---|
| `vscode-package-json-with-sidebar.png` | Hero screenshot for the VS Code Marketplace listing and the root README |
| `jetbrains-package-json-with-sidebar.png` | Hero screenshot for the JetBrains listing |
| `jetbrains-inline-highlighting.png` | Real JetBrains inline vulnerability & update annotations |
| `jetbrains-package-context-menu.png` | Real JetBrains package context menu in the tool window |
| `openidea-inline-findings.png` | Real inline findings screenshot for OpenIDEA |
| `vscode-inline.gif` | Opening a `package.json`: inline warnings, hover, quick fix to the fixed version |
| `vscode-sidebar.gif` | Activity bar → Pkg Guard: needs-attention list, update to latest, changelog, compatibility check |
| `jetbrains-inline.gif` | Opening a `package.json`: inline warnings, Alt+Enter fix |
| `jetbrains-toolwindow.gif` | **Pkg Guard** tool window: update, changelog, compatibility check |

## Framed environment examples

Built directly from the unmodified real screenshots above and verbatim `node scripts/cli.js check` output (no UI mockups):

| Environment | Hero PNG (1280×760) | Animated GIF (960×570) | Source |
|---|---|---|---|
| VS Code | `vscode-example.png` | — | Real `vscode-package-json-with-sidebar.png` |
| JetBrains IDEs | `jetbrains-example.png` | `jetbrains-example.gif` (3 frames) | Real `jetbrains-inline-highlighting.png`, `jetbrains-package-json-with-sidebar.png`, `jetbrains-package-context-menu.png` |
| OpenIDEA | `openidea-example.png` | — | Real `openidea-inline-findings.png` |
| CLI & CI | `cli-example.png` | `cli-example.gif` (3 frames) | Verbatim stdout of `node scripts/cli.js check ./examples/demo-project` (`--fail-on high`, `--format markdown`, `--format sarif`) |

The VS Code README links to these through `raw.githubusercontent.com/albiummid/pkg-guard/master/docs/media/`, so they must be pushed to `master` before they show in the Marketplace listing.

To record real IDE GIFs/videos, use the demo project in [`examples/demo-project/`](../../examples/demo-project): it has setup steps and a storyboard for each GIF.
