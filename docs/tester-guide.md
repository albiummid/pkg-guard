# Tester guide

This guide is for people who try Pkg Guard builds that do not come from a store: a release candidate, or the `next` build of `master`. It covers installing each file, checking it, and reporting what you find.

## Which build to use

| Build | Where it comes from | Version looks like | Stores |
|---|---|---|---|
| **Release** | [Latest release](https://github.com/albiummid/pkg-guard/releases/latest) and the marketplaces | `0.2.1` | Yes (VS Code Marketplace, Open VSX, JetBrains Marketplace) |
| **Release candidate** | A GitHub prerelease tagged `v<version>-rc.<N>` | `0.2.0-rc.1` | No |
| **Next build** | The rolling [`next` prerelease](https://github.com/albiummid/pkg-guard/releases/tag/next) | `0.2.2-next.57` | No |

Use a release when you want a stable build. A release candidate is a preview of the next minor version that the maintainer wants checked before it ships. The next build is rebuilt from every push to `master` that passes CI, so it can change at any time. The [publishing docs](publishing.md) describe how each one is produced.

Every build comes with these files:

- `pkg-guard-<version>.vsix` for VS Code and its forks;
- `pkg-guard-jetbrains-<version>.zip` for the JetBrains IDEs;
- `SHA256SUMS.txt`, the SHA-256 checksum of each file above.

## Check the files first

Before you install, compare each file with `SHA256SUMS.txt`. Download all three into one folder.

macOS or Linux:

```bash
sha256sum --check --ignore-missing SHA256SUMS.txt
```

Windows (PowerShell), one file at a time:

```powershell
Get-FileHash -Algorithm SHA256 .\pkg-guard-jetbrains-0.2.2-next.57.zip
```

The hash it prints must match the line for that file in `SHA256SUMS.txt`. If it does not, download the file again. If it still does not match, do not install it, and report it (see below).

## Install in VS Code

1. Open the Extensions view.
2. Select the `...` menu at the top of the view and choose **Install from VSIX...**.
3. Pick the `.vsix` file and reload the window when asked (*Developer: Reload Window*).

## Install in Cursor, VSCodium or Windsurf

These editors are forks of VS Code and load the same `.vsix` file. Use the same steps as above, from their Extensions view. If the menu has no *Install from VSIX...* entry, install from a terminal with the editor's command line instead:

```bash
cursor --install-extension pkg-guard-<version>.vsix
codium --install-extension pkg-guard-<version>.vsix
windsurf --install-extension pkg-guard-<version>.vsix
```

Use only the command for the editor you have. Reload the window afterwards.

## Install in a JetBrains IDE

The JetBrains plugin runs its scanner with Node.js, so it needs **Node.js 24 or newer** on the machine.

1. Install Node.js 24 or newer, and check it with `node --version`.
2. Open *Settings | Plugins*, select the gear icon, and choose **Install Plugin from Disk...**.
3. Pick the `.zip` file and restart the IDE when asked.
4. If the plugin reports that Node.js was not found, or that its version is too old, open *Settings | Tools | Pkg Guard* and set **Node executable** to the full path of a Node.js 24 or newer binary (for example `/usr/local/bin/node`, or `C:\Program Files\nodejs\node.exe` on Windows). Leave it as `node` to use the one on your `PATH`.

The plugin works with WebStorm, IntelliJ IDEA and other JetBrains IDEs, build 242 or newer.

## Install in OpenIDEA

Needs OpenIDEA 0.1.58+, Node.js 24+, and a `.oiplugin` (install it from disk in **Settings › Plugins**). Run this checklist on the
oldest supported and the newest OpenIDEA before a release, with `examples/demo-project`:

1. Allow the permissions; open `packages/api/package.json`. Findings show at the line ends and in the status bar.
2. If it asks for Node 24, **Choose executable** for `node` fixes it.
3. **Alt+Enter** on `lodash`: apply the update. Undo with Ctrl+Z restores it. Save, then run the offered install.
4. Suppress an advisory with a reason; it disappears and is listed in the tool window.
5. Open a file that `require`s a vulnerable package: the line is marked.
6. Open the **Pkg Guard** tool window: expand a package, show a changelog, use a row's context menu.
7. Restart the IDE: Findings come back without a rescan.
8. Open a copy of the project in Restricted Mode: nothing runs.
9. On Windows, repeat 1 to 3 and run a script from the tool window.

## Check it works

Open a `package.json` in a project with a known-vulnerable dependency. You should see a warning on that dependency once the scan finishes. In VS Code, open the **Pkg Guard** view in the activity bar. In a JetBrains IDE, open the **Pkg Guard** tool window on the right side.

## Report a bug

Search [existing issues](https://github.com/albiummid/pkg-guard/issues) first, then open a new one with the bug report template. Include:

- **The build version.** Use the version in the file name (for example `0.2.0-rc.1` or `0.2.2-next.57`). You can also find it in the Extensions view (VS Code) or in *Settings | Plugins* (JetBrains). For a next build, the commit it was built from is on the `next` release page.
- **The IDE**, its version, and your OS.
- **Node.js version** (`node --version`) and the package manager your project uses (npm, yarn, pnpm or bun).
- **Steps to reproduce**, what you expected, and what happened. A minimal `package.json`, and the lockfile type, help most.
- **Logs.** In VS Code, *Output* and then *Pkg Guard*. In a JetBrains IDE, *Help* and then *Show Log*.

Report the advisory itself to [OSV.dev](https://osv.dev) if its data is wrong. Report a security problem privately, as described in [SECURITY.md](../SECURITY.md), and not in a public issue.
