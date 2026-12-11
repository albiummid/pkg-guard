# Screenshots and GIFs

The images the READMEs and Marketplace listings show. They are captured by a command, not recorded by hand: it drives the IDE through the end-to-end harness on a showcase project, with every OSV and registry reply served by the mock server from recorded fixtures, at a fixed window size, fonts and theme. So an image only changes when the UI does.

## Capturing

```bash
pnpm cli media capture vscode            # every ecosystem with a showcase project
pnpm cli media capture vscode npm        # one ecosystem
pnpm cli media capture vscode npm --out /tmp/media --no-gifs
```

It downloads the minimum supported VS Code (as `pnpm cli vscode test` does), opens the showcase in a window of 1280 × 800 at zoom 0, once in the light and once in the dark theme, and runs a scripted story:

1. opens the manifest and waits for its inline Findings;
2. hovers the hint of a direct Vulnerability;
3. opens the quick fix menu on it, applies the Update, then undoes it;
4. opens the Pkg Guard sidebar with **Needs attention** expanded;
5. runs **Check compatibility** on a major update from the sidebar and shows the report.

On Linux without a display, wrap it in `xvfb-run -a -s "-screen 0 1920x1080x24"`. If the mock server gets a request it has no recording for, the capture fails, and a screenshot of the failing step is saved as `platforms/vscode/.vscode-test/media-<eco>-<theme>-failure.png`.

### JetBrains

```bash
pnpm cli media capture jetbrains         # every ecosystem with a showcase project
pnpm cli media capture jetbrains npm --out /tmp/media
```

It needs JDK 21 (as the plugin build does) and Node 24 on the `PATH`. It runs the UI test `dev.pkgguard.ui.media.MediaCapture` through `./gradlew testUi`, which builds the plugin, and IDE Starter downloads the oldest supported IntelliJ IDEA Community into `out/` (see the UI tests in [CONTRIBUTING.md](../../CONTRIBUTING.md)). For each theme it opens a copy of the showcase in a new IDE whose config sets the New UI Light or Dark theme, its editor color scheme and JetBrains Mono 14 (the IDE ships both fonts), resizes the window to 1280 × 800 and runs a scripted story:

1. opens the manifest and waits for its annotations;
2. presses Alt+Enter on a direct Vulnerability, with the popup showing its Update;
3. shows the Pkg Guard tool window, expanded;
4. applies the Update from Alt+Enter.

The screenshots are taken of the IDE window as it is on screen, so the IDE must be on a display nothing covers: on a desktop the capture takes over the keyboard and mouse while it runs, so prefer the Media workflow or `xvfb-run` on Linux. A failing step is saved as `platforms/jetbrains/build/media/jetbrains-<eco>-<theme>-failure.png`, and the IDE logs are under `out/perf-startup/tests/media-<eco>-<theme>/`. A plain `./gradlew testUi` skips the capture.

### GIFs

A GIF is not a screen recording. While the story runs (in the dark theme only), the capturer also saves a screenshot at each step it wants in a GIF, as a numbered frame with how long it stays on screen (`<framesDir>/<ide>-<eco>-<gif>/<n>-<ms>.png`). Afterwards `scripts/media.js` joins each folder of frames into `<ide>-<eco>-<gif>.gif` with [ffmpeg](https://ffmpeg.org) (10 fps, 960 px wide, one shared palette), so a GIF is as repeatable as the screenshots and shows each step for a fixed time. Without `ffmpeg` on `PATH` (or `FFMPEG` set to its path), the command says so and writes the PNGs only.

## Files

Files are named `<ide>-<ecosystem>-<shot>`. PNGs end in `-<theme>` (`-light` or `-dark`), one per theme; GIFs have no theme suffix, since they are made in the dark theme only.

These are committed and linked from the READMEs (captured locally with `pnpm cli media capture vscode npm --no-gifs`):

| File | Shows |
|---|---|
| `vscode-npm-editor-{light,dark}.png` | The manifest with its inline Findings |
| `vscode-npm-hover-{light,dark}.png` | The hover of a Vulnerability: advisories and Fix links |
| `vscode-npm-quickfix-{light,dark}.png` | The quick fix menu (`Ctrl+.`) with the Update to the fixed version |
| `vscode-npm-sidebar-{light,dark}.png` | The manifest with the sidebar and its Needs attention list. **Hero image** of the root README and the VS Code listing |
| `vscode-npm-compat-{light,dark}.png` | The sidebar and a Compatibility check report with its companion updates |

These are not committed yet. The first run of the Media workflow produces them (the GIFs need its ffmpeg, the JetBrains images its display), and its pull request adds them; until then no README links to them:

| File | Shows |
|---|---|
| `vscode-npm-inline.gif` | Steps 1 to 3 |
| `vscode-npm-sidebar.gif` | Steps 4 and 5 |
| `jetbrains-npm-editor-{light,dark}.png` | The manifest with its annotations |
| `jetbrains-npm-quickfix-{light,dark}.png` | The Alt+Enter popup with the Update to the fixed version |
| `jetbrains-npm-toolwindow-{light,dark}.png` | The manifest with the Pkg Guard tool window |
| `jetbrains-npm-tour.gif` | JetBrains steps 1 to 4 |

The showcase projects are mock fixtures: `src/test/fixtures/mock/<ecosystem>-showcase/` (see [its README](../../src/test/fixtures/mock/README.md) to re-record one). The npm showcase is a single `package.json` with direct and Transitive vulnerabilities, a deprecated package and a React major update whose peers need companion updates.

Every IDE's capturer reads the showcase of each ecosystem from `scripts/showcases.json` (the JetBrains `MediaSetupTest` checks it too): `fixture` (the folder under `src/test/fixtures/mock/`), `projectName` (the name the copied project folder opens as), `manifest` (the file the story opens), `vulnerable` (a dependency with a direct Vulnerability, for the hover and the Fix), and `compat` with `compatSection` (the dependency the VS Code Compatibility check runs on, and the sidebar section it is listed under).

Other files here:

- `vscode-package-json-with-sidebar.png` is the hero image of VS Code releases up to 0.2.1, whose Marketplace listings link to it on `master`. Keep it until no listing shows those versions.
- `jetbrains-package-json-with-sidebar.png`, `jetbrains-inline-highlighting.png` and `jetbrains-package-context-menu.png` were recorded by hand. The JetBrains README shows the first until the Media workflow has committed the `jetbrains-npm-*` images; then point it at `jetbrains-npm-toolwindow-light.png` and keep the old files while a published listing links to them.

## Links

The VS Code README links to the images through `raw.githubusercontent.com/albiummid/pkg-guard/master/docs/media/`, because the Marketplace shows that README. A new or renamed image therefore shows in the listing only once it is on `master`, and an image a published listing links to must not be deleted or renamed. The root README uses relative links.

## The Media workflow

**Actions > Media > Run workflow** (`.github/workflows/media.yml`) captures the media in a pinned Linux container (the Playwright image by digest, with fixed versions of ffmpeg and the DejaVu fonts), compares each PNG with the committed one, and opens a pull request with the PNGs that differ by more than the tolerance (0.2 % of the pixels, each by more than a small colour threshold), together with the GIFs of the same IDE and ecosystem.

**check_stable** is on by default: the workflow captures a second time and fails, before any pull request is opened, when the two runs differ by more than the tolerance. A capture that is not deterministic would otherwise propose images that change on every run. Turn it off only to save time on a rerun of a capture already known to be stable.

Run it after a UI change, and before a release. Captures made on another OS or with other fonts differ from the container's, so commit the workflow's images rather than local ones. To compare locally:

```bash
pnpm cli media compare docs/media /tmp/media            # list the PNGs that changed
pnpm cli media compare docs/media /tmp/media --apply    # copy them (and their GIFs) into docs/media
```

## Adding an IDE or an ecosystem

- **Ecosystem:** add a showcase fixture under `src/test/fixtures/mock/` and its entry to `scripts/showcases.json` (if its workspace copy needs files the fixture does not hold, add a `prepares` entry in `platforms/vscode/scripts/media.js`). The story is the same for every ecosystem.
- **IDE:** add a capturer to `IDES` in `scripts/media.js`. It writes `<ide>-<eco>-<shot>-<theme>.png` and the GIF frames described at the top of that file; the command turns the frames into GIFs. Then add the IDE to the `ide` choices of the Media workflow, with any setup it needs.
