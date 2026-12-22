# Demo recordings and screenshots

Referenced by the READMEs. Record real IDE captures at full native resolution, under 5 MB each:

## Raw real captures

| File | Resolution | Shows |
|---|---|---|
| `vscode-package-json-with-sidebar.png` | 1500×817 | Real VS Code capture: `package.json` warnings with the Pkg Guard sidebar |
| `jetbrains-package-json-with-sidebar.png` | 1468×956 | Real JetBrains capture: `package.json` with the Pkg Guard tool window |
| `jetbrains-inline-highlighting.png` | 1553×957 | Real JetBrains capture: inline vulnerability & update annotations |
| `jetbrains-package-context-menu.png` | 747×666 | Real JetBrains capture: package context menu actions |
| `openidea-inline-findings.png` | 1920×1080 | Real OpenIDEA capture: inline findings |

## Framed showcase images (native 1:1 resolution)

Each image wraps the unmodified real screenshot above (or verbatim CLI stdout) at its exact natural resolution — no downscaling and no black letterboxing — inside an explanatory gradient frame:

| Environment | Framed PNG | Resolution | Source |
|---|---|---|---|
| VS Code | `vscode-example.png` | 1564×972 | `vscode-package-json-with-sidebar.png` |
| JetBrains IDEs | `jetbrains-example.png` | 1760×1100 (16:10) | `jetbrains-package-json-with-sidebar.png` |
| JetBrains IDEs (inline) | `jetbrains-inline-example.png` | 1760×1100 (16:10) | `jetbrains-inline-highlighting.png` |
| JetBrains IDEs (menu) | `jetbrains-context-menu-example.png` | 1760×1100 (16:10) | `jetbrains-package-context-menu.png` |
| OpenIDEA | `openidea-example.png` | 1984×1235 | `openidea-inline-findings.png` |
| CLI & CI | `cli-example.png` | 1464×934 | Verbatim `pnpm cli check ./examples/demo-project --fail-on high` output |

## Animated GIFs

Built directly from real dark-theme IDE captures and verbatim CLI stdout (no mockups, no black letterboxing):

| File | Resolution | Size | Frames | Shows |
|---|---|---|---|---|
| `jetbrains-example.gif` | 1280×800 (16:10) | 543 KB | 3 | Real JetBrains dark captures: tool window → inline highlighting → context menu |
| `openidea-example.gif` | 1280×816 | 366 KB | 4 | Real OpenIDEA 0.1.62 Islands Dark captures: inline → sidebar → hover advisory → Alt+Enter quick fixes |
| `cli-example.gif` | 1280×740 | 288 KB | 3 | Verbatim `pnpm cli check` output: terminal → Markdown PR comment → SARIF 2.1.0 |

VS Code only has one real static capture here (`vscode-package-json-with-sidebar.png`), so `platforms/vscode/README.md` uses the full-resolution PNG.

## Planned GIF recordings

| File | Shows |
|---|---|
| `vscode-inline.gif` | Opening a `package.json`: inline warnings, hover, quick fix to the fixed version |
| `vscode-sidebar.gif` | Activity bar → Pkg Guard: needs-attention list, update to latest, changelog, compatibility check |
| `jetbrains-inline.gif` | Opening a `package.json`: inline warnings, Alt+Enter fix |
| `jetbrains-toolwindow.gif` | **Pkg Guard** tool window: update, changelog, compatibility check |

The VS Code README links to these through `raw.githubusercontent.com/albiummid/pkg-guard/master/docs/media/`, so they must be pushed to `master` before they show in the Marketplace listing.

To record real IDE GIFs/videos, use the demo project in [`examples/demo-project/`](../../examples/demo-project): it has setup steps and a storyboard for each GIF.
