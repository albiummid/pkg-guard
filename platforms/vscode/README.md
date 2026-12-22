# Pkg Guard

Vulnerability warnings and update suggestions right inside `package.json`, including transitive dependencies, with one-click fixes.

![Pkg Guard in a package.json with the sidebar](https://raw.githubusercontent.com/albiummid/pkg-guard/master/docs/media/vscode-example.png)

## Features

- **Inline hints** at the end of each dependency line, one short message each: `⚠ 24 vulnerabilities, update to 0.36.0`, `⚠ 7 vulnerabilities, deprecated`, `update available: 5.9.3`. The count covers direct and transitive vulnerabilities; the version is the one to update to, and packages pulled in transitively may need their own fix. Hover for the vulnerable packages with their installed and fixed versions, linked advisories and fixes.
- **Squiggles** and one Problems entry per dependency: red for high/critical, yellow for moderate, blue for info. A vulnerability in a transitive dependency is shown as a warning at most.
- **Quick fixes** (lightbulb or `Ctrl+.`): update to the fixed version, pin a transitive package via `resolutions` (yarn) or `overrides` (npm), ignore an advisory, stop suggesting updates for a package.
- **Transitive vulnerabilities** from `yarn.lock` (classic or berry), `package-lock.json`, `pnpm-lock.yaml` or `bun.lock`, shown on the direct dependency that pulls them in, with the path (`@nestjs/platform-express › express › body-parser`).
- **No lockfile and no `node_modules`**: every published version the declared range allows is checked, so `"p": "^1.0.0"` is flagged when an advisory hits 1.2.0 even though 1.0.0 is clean. The warning reads "may be vulnerable", names the affected versions, and its quick fix raises the range past them. The versions come from the registry data used for available Updates, so with `pkgGuard.enableOutdated` off, or no registry data, only the lowest version of the range is checked and a scan note says so.
- **Import warnings** in JS / TS files: a vulnerable package is flagged on every `import` / `require` of it, with the same end-of-line hint, hover and Problems entry. The nearest `package.json` that declares the package is used (workspace before root).
- **Status bar** summary; click to re-scan.

## Sidebar

Open **Pkg Guard** in the activity bar.

Every `package.json` in the workspace (monorepos included) appears as a project. Its sections appear in this order:

- **Scripts** (when the project has scripts): ▶ runs `npm|yarn|pnpm|bun run <script>` as a task (trusted workspaces only).
- **Needs attention**: dependencies with an actionable Finding (vulnerability, Transitive vulnerability, deprecation or Out-of-sync install), ordered by the most serious one.
- **Project actions**: install all, update all within the current major, add dependency, re-scan.
- **dependencies / devDependencies / optionalDependencies** with installed version and fix hints.
- **Upgrade report**: one Markdown report per project that groups available upgrades into safe (no breaking changes expected), needs caution (0.x minors, peer or Node-engine conflicts) and major, flags security fixes and deprecated packages, and includes a ready-to-run install command per group. Save or copy it from the notification.
- **Per dependency** (inline buttons and right-click): update to latest or a chosen version, open the npm page or repository, show the changelog, check compatibility, remove.

### Compatibility check

Before a version change, the target version is compared with your project:

- its `peerDependencies` against what is installed,
- `engines.node` against your project's `engines.node`,
- added or removed dependencies,
- installed packages whose own peer range would reject the new version. The newest release of each that accepts it is offered as a **companion update**.

Dependents are checked among your direct dependencies, using their installed `node_modules` manifests.

## Settings

### Presets

`pkgGuard.preset` picks how many Findings show. Each preset sets the four options marked "from preset" in the table, and any of them you set yourself wins over the preset. Vulnerability checks, the registry and the rest are not part of a preset.

| Preset | Minimum Severity | Update suggestions | Major-version updates | Out-of-sync warnings |
|---|---|---|---|---|
| `quiet` | `high` | off | off | off |
| `balanced` | `moderate` | on | off | on |
| `strict` (default) | `low` | on | on | on |

`strict` is the default because it is what Pkg Guard showed before presets, so an upgrade changes nothing until you pick another preset.

### All options

| Setting | Default | |
|---|---|---|
| `pkgGuard.enableVulnerabilities` | `true` | |
| `pkgGuard.checkTransitive` | `true` | needs a supported lockfile |
| `pkgGuard.refreshIntervalHours` | `6` | re-scan with fresh advisories this often; `0` turns it off |
| `pkgGuard.importWarnings` | `true` | warnings on imports in JS / TS files |
| `pkgGuard.preset` | `strict` | `quiet`, `balanced` or `strict`; sets the four options below in one choice (see Presets) |
| `pkgGuard.enableOutdated` | from preset (`true`) | update suggestions; set it to override the preset |
| `pkgGuard.showMajorUpdates` | from preset (`true`) | updates that cross a major version; set it to override the preset |
| `pkgGuard.checkSync` | from preset (`true`) | flag packages missing from or out of step with `node_modules`, and ranges behind the installed version; set it to override the preset |
| `pkgGuard.minSeverity` | from preset (`low`) | `low` / `moderate` / `high` / `critical`; set it to override the preset |
| `pkgGuard.auditFallback` | `true` | |
| `pkgGuard.registry` | `https://registry.npmjs.org` | |
| `pkgGuard.ignoredAdvisories` | `[]` | |
| `pkgGuard.ignoredPackages` | `[]` | |
| `pkgGuard.suppressions` | `[]` | Findings hidden with an optional reason and expiry. Added from a Finding's ignore action; an expired one shows its Finding again. Listed under Suppressions in the sidebar. |

## Notes

- Advisories come from [OSV.dev](https://osv.dev) (when OSV.dev is unreachable it falls back to `yarn audit` / `npm audit`, which need the network too, a `yarn.lock` v1 or `package-lock.json`, and a trusted workspace; if that fails as well the output channel says the check failed). Versions come from the npm registry.
- Requests to OSV.dev and the registry use the VS Code proxy (the `http.proxy` setting, or the proxy environment variables), as every extension request does. With no proxy configured they go out directly.
- Fixes only edit `package.json`. Run your package manager afterwards to update the lockfile.
- Not supported yet: the binary `bun.lockb` (direct dependencies are still checked using `node_modules` or the declared range), a dependency whose name and version are on different lines, and workspaces `catalog:` ranges. Private registries are supported: scoped registries and credentials from `.npmrc` (the user file, and the project file only in a trusted workspace) are used.

## Building from source

See the [repository README](https://github.com/albiummid/pkg-guard#development). To install a local build into VS Code, run `pnpm cli vscode install` from the repository root.
