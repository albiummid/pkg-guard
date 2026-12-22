# Demo recordings and screenshots

Referenced by the READMEs. Record real IDE captures at full native resolution, under 5 MB each:

All captures show only the demo project in [`examples/demo-project/`](../../examples/demo-project). Never capture another project: paths, names and commit messages end up in a public README.

## Raw real captures

| File | Resolution | Shows |
|---|---|---|
| `vscode-package-json-with-sidebar.png` | 1500×817 | Real VS Code 1.130 capture: `package.json` hints with the Pkg Guard sidebar |
| `jetbrains-package-json-with-sidebar.png` | 1468×956 | Real IntelliJ IDEA 2024.2 capture: `package.json` with the Pkg Guard tool window |
| `jetbrains-inline-highlighting.png` | 1468×956 | Real IntelliJ IDEA 2024.2 capture: the hover card of a dependency |
| `jetbrains-package-context-menu.png` | 1468×956 | Real IntelliJ IDEA 2024.2 capture: package context menu actions |
| `openidea-inline-findings.png` | 1920×1080 | Real OpenIDEA 0.1.62 capture: inline findings and the tool window |

## Framed showcase images (native 1:1 resolution)

Each image wraps the unmodified real screenshot above (or verbatim CLI stdout) at its natural resolution inside a gradient frame:

| Environment | Framed PNG | Resolution | Source |
|---|---|---|---|
| VS Code | `vscode-example.png` | 1564×971 | `vscode-package-json-with-sidebar.png` |
| JetBrains IDEs | `jetbrains-example.png` | 1532×1110 | `jetbrains-package-json-with-sidebar.png` |
| JetBrains IDEs (hover) | `jetbrains-inline-example.png` | 1532×1110 | `jetbrains-inline-highlighting.png` |
| JetBrains IDEs (menu) | `jetbrains-context-menu-example.png` | 1532×1110 | `jetbrains-package-context-menu.png` |
| OpenIDEA | `openidea-example.png` | 1984×1234 | `openidea-inline-findings.png` |
| CLI & CI | `cli-example.png` | 1464×934 | Verbatim `pnpm cli check ./examples/demo-project --fail-on high` output |

## Animated GIFs

Built from real dark-theme IDE captures and verbatim CLI stdout (no mockups), 1280 px wide:

| File | Frames | Shows |
|---|---|---|
| `vscode-example.gif` | 3 | Hints and sidebar → hover card → Quick Fix |
| `jetbrains-example.gif` | 3 | Hints and tool window → hover card → context menu |
| `openidea-example.gif` | 3 | Hints and tool window → hover → Alt+Enter quick fixes |
| `cli-example.gif` | 3 | Verbatim `pnpm cli check` output: terminal → Markdown PR comment → SARIF 2.1.0 |

`platforms/vscode/README.md` uses the PNG, because it is also the Marketplace listing.

## Planned GIF recordings

| File | Shows |
|---|---|
| `vscode-inline.gif` | Opening a `package.json`: inline warnings, hover, quick fix to the fixed version |
| `vscode-sidebar.gif` | Activity bar → Pkg Guard: needs-attention list, update to latest, changelog, compatibility check |
| `jetbrains-inline.gif` | Opening a `package.json`: inline warnings, Alt+Enter fix |
| `jetbrains-toolwindow.gif` | **Pkg Guard** tool window: update, changelog, compatibility check |

The VS Code README links to these through `raw.githubusercontent.com/albiummid/pkg-guard/master/docs/media/`, so they must be pushed to `master` before they show in the Marketplace listing.

To record real IDE GIFs/videos, use the demo project in [`examples/demo-project/`](../../examples/demo-project): it has setup steps and a storyboard for each GIF.
