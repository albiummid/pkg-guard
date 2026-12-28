# Demo recordings and screenshots

There are two sets of images here:

- **Captured by a command** (`vscode-<ecosystem>-*`): [`pnpm cli media capture`](#captured-by-a-command) drives VS Code on a showcase project whose OSV and registry replies come from recorded fixtures, at a fixed window size, font and theme, so an image only changes when the UI does.
- **Recorded by hand** (everything else): [real captures](#raw-real-captures), their framed versions and GIFs. The READMEs and Marketplace listings currently show these.

## Captured by a command

```bash
pnpm cli media capture vscode            # every ecosystem with a showcase project
pnpm cli media capture vscode npm        # one ecosystem
pnpm cli media capture vscode npm --out /tmp/media --no-gifs
```

It downloads the minimum supported VS Code (as `pnpm cli vscode test` does), opens the showcase in a 1280 × 800 window at zoom 0, once in the light and once in the dark theme, and runs a scripted story:

1. opens the manifest and waits for its inline Findings;
2. hovers the hint of a direct Vulnerability;
3. opens the quick fix menu on it, applies the Update, then undoes it;
4. opens the Pkg Guard sidebar with **Needs attention** expanded;
5. runs **Check compatibility** on a major update from the sidebar and shows the report.

It opens a VS Code window; on Linux, `xvfb-run -a -s "-screen 0 1920x1080x24"` keeps it off the desktop. If the mock server gets a request it has no recording for, the capture fails. A screenshot of a failing step is saved as `platforms/vscode/.vscode-test/media-<eco>-<theme>-failure.png`.

A GIF is not a screen recording: the story saves a screenshot at each step (dark theme only) with how long to show it, and [ffmpeg](https://ffmpeg.org) joins them (10 fps, 960 px wide). Without `ffmpeg` on `PATH` (or `FFMPEG` set to its path), the command says so and writes the PNGs only.

| File | Shows |
|---|---|
| `vscode-npm-editor-{light,dark}.png` | The manifest with its inline Findings |
| `vscode-npm-hover-{light,dark}.png` | The hover of a Vulnerability, with its Fix links |
| `vscode-npm-quickfix-{light,dark}.png` | The quick fix menu (`Ctrl+.`) with the Update to the fixed version |
| `vscode-npm-sidebar-{light,dark}.png` | The manifest with the sidebar and its Needs attention list |
| `vscode-npm-compat-{light,dark}.png` | The sidebar and a Compatibility check report with its companion updates |
| `vscode-npm-inline.gif` | Steps 1 to 3 |
| `vscode-npm-sidebar.gif` | Steps 4 and 5 |

The sidebar and tool window list only `package.json` projects, so only npm has the sidebar and Compatibility shots. The other ecosystems (`Packagist`, `Pub`, `flutter`, `crates.io`, `Go`, `PyPI`, `docker`) get the editor, hover (VS Code) and quick fix shots and the GIF, in preview mode. Docker has no Vulnerability, so its story shows the Node update.

The showcase projects are mock fixtures: `src/test/fixtures/mock/<ecosystem>-showcase/` (see [their README](../../src/test/fixtures/mock/README.md) to re-record one). The npm showcase is a single `package.json` with direct and Transitive vulnerabilities, a deprecated package and a React major update whose peers need companion updates. `scripts/showcases.json` names, for each ecosystem, the fixture, the folder name it opens as, the manifest, the dependency the hover and Fix use (`vulnerable`) and the one the Compatibility check runs on (`compat`, listed under `compatSection`).

### The Media workflow

**Actions > Media > Run workflow** (`.github/workflows/media.yml`) captures in a pinned Linux container (the Playwright image by digest, with fixed versions of ffmpeg and the DejaVu fonts), compares each PNG with the committed one, and opens a pull request with the PNGs that differ by more than the tolerance (0.01 % of the pixels, each by more than a small colour threshold), together with the GIFs of the same IDE and ecosystem. **check_stable** (on by default) captures twice and fails, before any pull request is opened, when the two runs differ by more than the tolerance.

Captures made on another OS or with other fonts differ from the container's, so commit the workflow's images rather than local ones. To compare locally:

```bash
pnpm cli media compare docs/media /tmp/media            # list the PNGs that changed
pnpm cli media compare docs/media /tmp/media --apply    # copy them (and their GIFs) into docs/media
```

### Adding an IDE or an ecosystem

- **Ecosystem:** add a showcase fixture under `src/test/fixtures/mock/` and its entry to `scripts/showcases.json` (if its workspace copy needs files the fixture does not hold, add a `prepares` entry in `platforms/vscode/scripts/media.js`). The story is the same for every ecosystem.
- **IDE:** add a capturer to `IDES` in `scripts/media.js`. It writes `<ide>-<eco>-<shot>-<theme>.png` and the GIF frames described at the top of that file; the command turns the frames into GIFs. Then add the IDE to the `ide` choices of the Media workflow, with any setup it needs.

## Recording by hand

Record real IDE captures at full native resolution, under 5 MB each.

All hand-recorded captures show only the demo project in [`examples/demo-project/`](../../examples/demo-project). Never capture another project: paths, names and commit messages end up in a public README.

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
| `jetbrains-inline.gif` | Opening a `package.json`: inline warnings, Alt+Enter fix |
| `jetbrains-toolwindow.gif` | **Pkg Guard** tool window: update, changelog, compatibility check |

The VS Code README links to images through `raw.githubusercontent.com/albiummid/pkg-guard/master/docs/media/`, because the Marketplace shows that README. A new or renamed image therefore shows in the listing only once it is on `master`, and an image a published listing links to must not be deleted or renamed. The other READMEs use relative links.

To record real JetBrains GIFs, use the demo project in [`examples/demo-project/`](../../examples/demo-project): it has setup steps and a storyboard for each GIF.
