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

GIFs are made from frames of the same story with [ffmpeg](https://ffmpeg.org), in the dark theme only. Without `ffmpeg` on `PATH` (or `FFMPEG` set to its path), the command says so and writes the PNGs only.

## Files

Files are named `<ide>-<ecosystem>-<shot>`, with the theme last on PNGs:

| File | Shows |
|---|---|
| `vscode-npm-editor-{light,dark}.png` | The manifest with its inline Findings |
| `vscode-npm-hover-{light,dark}.png` | The hover of a Vulnerability: advisories and Fix links |
| `vscode-npm-quickfix-{light,dark}.png` | The quick fix menu (`Ctrl+.`) with the Update to the fixed version |
| `vscode-npm-sidebar-{light,dark}.png` | The manifest with the sidebar and its Needs attention list. **Hero image** of the root README and the VS Code listing |
| `vscode-npm-compat-{light,dark}.png` | The sidebar and a Compatibility check report with its companion updates |
| `vscode-npm-inline.gif` | Steps 1 to 3 |
| `vscode-npm-sidebar.gif` | Steps 4 and 5 |

The showcase projects are mock fixtures: `src/test/fixtures/mock/<ecosystem>-showcase/` (see [its README](../../src/test/fixtures/mock/README.md) to re-record one). The npm showcase is a single `package.json` with direct and Transitive vulnerabilities, a deprecated package and a React major update whose peers need companion updates.

Other files here:

- `vscode-package-json-with-sidebar.png` is the hero image of VS Code releases up to 0.2.1, whose Marketplace listings link to it on `master`. Keep it until no listing shows those versions.
- `jetbrains-*.png` are still recorded by hand; JetBrains capture is not automated yet.

## Links

The VS Code README links to the images through `raw.githubusercontent.com/albiummid/pkg-guard/master/docs/media/`, because the Marketplace shows that README. A new or renamed image therefore shows in the listing only once it is on `master`, and an image a published listing links to must not be deleted or renamed. The root README uses relative links.

## The Media workflow

**Actions > Media > Run workflow** (`.github/workflows/media.yml`) captures the media in a pinned Linux container (the Playwright image by digest, with fixed versions of ffmpeg and the DejaVu fonts), compares each PNG with the committed one, and opens a pull request with the PNGs that differ by more than the tolerance (0.2 % of the pixels, each by more than a small colour threshold), together with the GIFs of the same IDE and ecosystem. Set **check_stable** to capture twice and fail when the two runs differ, to check that a capture is deterministic.

Run it after a UI change, and before a release. Captures made on another OS or with other fonts differ from the container's, so commit the workflow's images rather than local ones. To compare locally:

```bash
pnpm cli media compare docs/media /tmp/media            # list the PNGs that changed
pnpm cli media compare docs/media /tmp/media --apply    # copy them (and their GIFs) into docs/media
```

## Adding an IDE or an ecosystem

- **Ecosystem:** add a showcase fixture under `src/test/fixtures/mock/` and its entry to `showcases` in `platforms/vscode/scripts/media.js`. The story is the same for every ecosystem.
- **IDE:** add a capturer to `IDES` in `scripts/media.js`. It writes `<ide>-<eco>-<shot>-<theme>.png` and the GIF frames described at the top of that file; the command turns the frames into GIFs. Then add the IDE to the `ide` choices of the Media workflow, with any setup it needs.
