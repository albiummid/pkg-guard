# Changelog

All notable changes to Pkg Guard are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/). Add entries under **Unreleased** as you go; `pnpm cli release`
moves them under the new version. If Unreleased is empty at release time, entries are generated from the commit messages.

## [Unreleased]

## [0.4.0] - 2026-12-28

### Added

- **Dart and Flutter (Pub), preview:** `pubspec.yaml` is scanned with `pubspec.lock` for vulnerabilities (direct and transitive), updates, retracted versions and discontinued packages, with a Compatibility check for Dart and Flutter SDK constraints, Pins through `dependency_overrides` and Import warnings. Packages from the Flutter SDK are skipped. Pub's advisory coverage is limited.
- **Rust (Cargo), preview:** `Cargo.toml` and `Cargo.lock` are checked for vulnerabilities, updates and yanked releases, with a `rust-version` Compatibility check and Import warnings. There is no Pin.
- **Go modules, preview:** `go.mod` is scanned for vulnerabilities, updates, retracted versions and deprecated modules, with Pins by requirement, a Go-version Compatibility check and Import warnings. In a trusted workspace `go mod graph` shows which requirement pulls in an indirect module. Modules matched by `GOPRIVATE` are not looked up.
- VS Code's Fix vulnerabilities writes Updates, Pins and the install command in the manifest's own ecosystem.
- JetBrains: Fix vulnerabilities and Update rewrite non-npm manifests in their own format.
- **Python (PyPI), preview:** `pyproject.toml`, `Pipfile` and `requirements*.txt` are checked for vulnerabilities, updates and yanked releases, using the lockfile or `.venv`. There is no Pin and no private index support.
- **PHP (Composer) support in the scanner, preview:** `composer.json` and `composer.lock` are scanned for vulnerabilities (direct and transitive), updates and abandoned packages, with a Compatibility check, Import warnings on `use` statements and `composer` commands in the upgrade report. Updates keep the constraint's style. There is no Pin for Composer. VS Code and JetBrains open `composer.json` when the ecosystem is turned on.
- **Laravel:** packages built on `illuminate/*` are proposed for update together with the framework, and a Laravel release line past its end of security fixes is flagged.
- The ecosystem registry (`src/ecosystems/ecosystems.json`) is the one list of supported ecosystems and their status. `pnpm cli version` generates the VS Code activation events, document selectors, keywords and settings, and the JetBrains file and annotator registrations from it, and `pnpm cli version --check` fails when they drift. TOML and YAML manifests are registered through optional dependencies on their language plugins, so the JetBrains plugin still loads without them.
- Per-ecosystem settings: `pkgGuard.ecosystems.<id>.enabled` (a preview ecosystem is off unless turned on) and, where an ecosystem has a registry, `pkgGuard.ecosystems.<id>.registry`. The npm `pkgGuard.registry` is unchanged. Registry settings are ignored from workspace config in untrusted VS Code workspaces, and npm's registry is never sent to another ecosystem. JetBrains has the same settings under Pkg Guard.
- Docker (preview): `Dockerfile` and `Containerfile` base images are checked in VS Code and JetBrains when Docker is turned on. Its scan notes say it is in preview. The sidebar, import warnings and add or remove dependency stay npm-only.

### Improved

- Each dependency line now ends with one short message, such as `⚠ 24 vulnerabilities, update to 0.36.0`: the total of its direct and transitive vulnerabilities, then the version to move to, or `deprecated` or `no fix yet` when there is none. A dependency that is only outdated shows `update available: <version>`. The vulnerable packages (`qs`, `form-data`, …) with their installed and fixed versions, major updates and the other Findings moved to the hover. Sidebar rows show the same in short form, `⚠ 24 → 0.36.0` (VS Code, JetBrains and OpenIDEA).
- VS Code and OpenIDEA list one Problems entry per dependency instead of one per Finding, so the hover shows the summary instead of a stack of messages. The VS Code sidebar tooltip still lists every Finding in full.

### Fixed

- VS Code on Windows: the Fix links in a dependency's hover (Update, Ignore advisory, Pin) no longer answer "The findings changed since this hover was shown" every time.

## [0.3.0] - 2026-12-22

### Improved

- JetBrains: the plugin id is now `albiummid.pkg-guard`, the same as in VS Code and OpenIDEA. It was `dev.pkgguard` up to 0.2.1; if you installed that, remove it and install the new one.
- VS Code: the **Scripts** section now leads each project in the sidebar, ahead of Needs attention, Actions and the dependency sections, so a project's scripts are the first thing in reach.
- The engine is split into an ecosystem-neutral core and an **Ecosystem adapter**, with npm as the only adapter, ready for more ecosystems. Nothing changes for users: the same Findings, Fixes, policy file, Suppressions, Presets and `check` output. Scan responses now carry an `ecosystem` field (`"npm"`), which the JetBrains model reads (see `docs/adr/0005-ecosystem-adapter-seam.md`).
- A vulnerability with no fixed version is marked **no fix** in VS Code (sidebar, inline text and hover) and in JetBrains (tool window row), so it no longer looks like something one click can fix. Its message gives mitigation hints (replace the package or its parent, pin it to a version the advisory does not affect, or ignore the advisory) in place of an Update or Pin, and it keeps the level its severity gives (see `docs/adr/0001-level-for-unfixed-findings.md`).

### Added

- **OpenIDEA plugin** (preview, `platforms/openidea`): inline Findings, quick fixes with the Compatibility check, Suppressions, a tool window, import warnings, changelogs, the upgrade report, and installs after a fix. It runs the same scanner as the other editors and needs OpenIDEA 0.1.58+ and Node.js 24+ (see `platforms/openidea/README.md` and `docs/adr/0006-openidea-host-over-node-sidecar.md`).
- Each dependency in VS Code and JetBrains now shows a usage tag (`imported in N files`, `not imported`, or `dev-only` when imported only from test or known root tool-config files) in the sidebar, Needs attention entries, and hovers, resolving monorepo imports to the nearest declaring `package.json`. Config-referenced tooling not imported in JS/TS files is not detected and reads `not imported`; truncated or oversized scans read `usage unknown`.
- **Presets** pick how many Findings show in one choice: **Quiet** (minimum Severity high, no update suggestions, no out-of-sync warnings), **Balanced** (minimum Severity moderate, no major-version updates) or **Strict**, the default, which keeps the previous defaults. VS Code has the `pkgGuard.preset` setting and JetBrains has a *Preset* choice in its settings. A setting you set yourself (minimum Severity, update suggestions, major-version updates, out-of-sync warnings) overrides the preset for that option only; vulnerability checks are not part of a preset (see the VS Code and JetBrains READMEs).
- `pnpm cli check --format markdown|sarif` (with `--output <file>`) writes the report as Markdown for a PR comment (grouped by severity, linked advisory ids, truncated to GitHub's comment limit with a count of the rest) or as SARIF 2.1.0 for code scanning (a rule per Finding kind, results at the package.json line, stable fingerprints). The exit codes are the same for every format (see `docs/adr/0004-check-output-formats.md`).
- Ignoring a vulnerability or a package's update suggestions asks for an optional reason and a snooze (7, 30 or 90 days, or until removed). The result is a Suppression: it hides its Finding until it expires, then the Finding returns on the next scan. VS Code and JetBrains both show a Suppressions section that lists each Suppression with its reason and expiry, and can stop ignoring one. The existing `ignoredAdvisories` and `ignoredPackages` settings keep working and never expire.
- A committed policy file, `pkg-guard.json`, next to the scanned `package.json` sets the minimum Severity and Suppressions (with reason and expiry) for the editors and the JetBrains plugin, so a team and its CI see the same Findings. Where the file sets `minSeverity` it replaces the host's, and its Suppressions add to the host's. An invalid file (unknown key, bad value, or a date that is not ISO 8601) applies none of its rules and shows a note saying why (see `docs/adr/0002-policy-file-precedence.md` and the README).
- A **Duplicate versions** Finding shows when the lockfile installs a package in two or more versions (for example lodash 4.17.21 and 3.10.1), on each direct dependency that pulls one in, with one line per package. It names every installed version and the ones that dependency reaches, calls out vulnerable copies at the worst of their Severities, and offers a Pin to one version when all versions are caret-compatible (or a range bump on the line of a package the project declares). Platform binaries and alias roots are not counted (yarn classic lockfiles carry no os/cpu, so platform binaries there are not excluded). A package installed in several versions only because duplicated parents each pull it is not reported, unless the project declares it directly (VS Code and JetBrains).
- `pnpm cli check [folder | package.json] [--fail-on low|moderate|high|critical]` runs the editors' scan on a project or workspace in a terminal or CI, applies its `pkg-guard.json`, and prints the Findings. With `--fail-on` it exits `1` when a vulnerability Finding meets the Severity; `2` covers bad arguments, a missing project or an internal failure, `3` an invalid policy file, and `4` a vulnerability check that could not be completed, so the codes stay distinct (see the README and `docs/adr/0003-check-exit-codes.md`). It runs the compiled core, so `pnpm cli core compile` comes first.

### Fixed

- A lockfile in a folder above the project (for example `~/package-lock.json`) is no longer used as the project's lockfile, and a Pin is no longer written to that folder's `package.json`. A parent folder now counts as the workspace root only when it declares the project in `workspaces` or `pnpm-workspace.yaml`, or its lockfile has an entry for it; otherwise the scan notes that the lockfile was ignored.
- A `package.json` or lockfile that starts with a UTF-8 byte-order mark (common on Windows) is read correctly, so the scan no longer reports "not valid JSON" and root Pins no longer fail.
- Pins written to a root `package.json` with CRLF line endings no longer insert a `\r` into the editor document in JetBrains, and edits never insert a BOM into the editor's text.
- A Transitive vulnerability whose fix exists only in a newer major of the package no longer gets a Pin, which would have forced the vulnerable copy onto that major; the Finding and the report name the parent to upgrade instead.
- The Pin's "fixes N advisories" count now includes only the advisories that the pinned version fixes, and the Transitive title counts the same way.
- A dependency with no lockfile entry for its lowest version no longer replaces the lockfile's node for that version, so its transitive vulnerabilities are still found (yarn and pnpm projects).
- A `bun.lock` workspace member now uses its own copy of a dependency (`<member>/<dep>`) instead of the hoisted one, so the installed version and vulnerability checks match what the member gets.
- `.npmrc` lookups read only the project's folder and the workspace root that lists it, not every ancestor folder, so a stray `.npmrc` above the project no longer changes its registries or credentials.
- The script line lookup handles a `scripts` object written on one line, and ignores a nested key or text inside a string that is also named `scripts`.
- JSONC in `bun.lock` keeps a comma inside a string value (for example `"a,}"`); only trailing commas are removed.
- Changelog lookups match release tags as whole tokens (`<version>`, `v<version>`, `<name>@<version>` or `<basename>@<version>`), so `react` no longer picks up `react-dom@18.3.0` release notes. Release tags in any other form (for example `pkg-v1.2.3`) are no longer matched.
- A scan that was running when its package.json was forgotten (deleted, or its results dropped) can no longer store its result afterwards, in VS Code and JetBrains. A later scan of a file that came back is not affected.
- VS Code: a vulnerability fix that was previewed in the Fix dialog is no longer applied from the old text when the package.json changed while the dialog was open. The fixes are recomputed, and the dialog says so, or says the fix no longer applies (#88).
- VS Code: removing a dependency from the tree removes it only from the section it was shown under, so a package declared in both `dependencies` and `devDependencies` keeps the other one. JetBrains does the same from its tool window.
- The Node sidecar answers every request already read before it exits when its input closes, instead of dropping the last replies.
- JetBrains: if the scanner script cannot be replaced on Windows (it is in use), the plugin copies it, then extracts the bundled copy under a versioned name and runs that, and refuses to run a sidecar whose version differs from the plugin's.
- An advisory's fixed version now comes from the range that covers the installed version. A later range of the same advisory (for example a closed range after an open one) no longer supplies a fixed version that does not clear it.
- Advisory details are cached for 6 hours, like the advisory ids, so an advisory that changed upstream is picked up by the next scan.
- When an advisory's details cannot be loaded, it is no longer reported as affecting every version a range allows; the scan notes how many advisories could not be loaded. The next scan requests them again.
- Version suggestions never go above the registry's stable `latest` version, so a maintenance release on an older major, or a version newer than a held-back `latest`, is no longer suggested.
- The fix version suggested for a Pin or a Transitive vulnerability no longer goes above a held-back stable `latest` version. It is the newest stable version between the fix floor and `latest`; when `latest` is below the fix floor, the suggestion still meets the floor.
- The override audit notes how many advisories could not be loaded, as the scan does, so its verdicts are not presented as complete when some advisory details failed.
- A dependency with nothing installed is checked at the lowest version its range allows, so the scan no longer reports a deprecation or an outdated version for that guess. A vulnerability on that guess is still reported, labelled "range floor", and the report lists the dependency as not installed.
- Advisory ranges with PEP 440 pre-release versions (such as `6.0a1` or `1.9rc2`) are ordered before their release, so an `introduced` pre-release no longer marks every lower version as affected and a fixed version is no longer reported as affected. This prepares OSV matching for other ecosystems; no npm result changes today.

## [0.2.1] - 2026-12-07

### Improved

- **Needs attention** now shows the same dependencies, order and header breakdown in VS Code and JetBrains: only actionable Findings (vulnerabilities, Transitive vulnerabilities, deprecations and Out-of-sync installs) are listed, sorted by kind and severity level, with per-kind counts in the header (e.g. `5 · 2 vulnerable · 1 deprecated · 2 out of sync`), severity icons in JetBrains and an `out of sync` marker on unsynced rows. While a project is still being audited, the section stays in place with an "Auditing dependencies…" message instead of appearing only once the audit finishes.
- The sidebar tree opens tidier: sections start collapsed (a lone project opens to its section headers, with several projects each stays closed until picked) and the sections follow one order: Needs attention, Actions (VS Code), Scripts, dependencies, devDependencies, optionalDependencies. JetBrains also keeps what you opened across redraws, by section instead of by row.

## [0.2.0] - 2026-12-07

### Added

- Transitive vulnerabilities are now found in projects that use yarn berry (v2 and later) lockfiles, including packages installed under an npm alias and each workspace member; the "lockfile not supported" note no longer appears for them.
- Transitive vulnerabilities are found in projects with a `pnpm-lock.yaml` (lockfile formats v5, v6 and v9), shown on the direct dependency that pulls them in; in a pnpm workspace each member is read from its own importer entry, and a Pin goes to `pnpm.overrides` in the workspace root.
- A project with a `bun.lock` gets Transitive vulnerability checks, attributed to the direct dependency that pulls them in; the binary `bun.lockb` is still not supported and keeps its scan note. A Pin goes to `overrides`, which bun reads.
- Registry lookups honour per-scope registries and authentication from `.npmrc` (user file, and the project's in a trusted workspace); credentials go only to the registry they belong to.
- JetBrains: each project in the tool window has a "Needs attention (n)" group on top listing the dependencies with a vulnerability, transitive vulnerability, deprecation or out-of-sync install, with the same actions as the dependencies below; it is hidden when nothing needs attention.
- JetBrains: a version under a dependency offers "Changelog: installed to this" and "Changelog: this version only", opening the release notes in the changelog viewer with their source named (the npm page when the package has no repository).
- JetBrains: a project's menu in the tool window has "Fix vulnerabilities": after a confirmation that lists them, it updates vulnerable dependencies (in every section that declares them) and pins Transitive vulnerabilities in the workspace root's `package.json`, then offers the install once.
- JetBrains: the tool window shows each project's scan notes (unsupported lockfile, dependencies not checked, audit fallback) under an expandable "Notes (n)" entry with the data source of the last scan; a failed vulnerability check is shown in red.
- JetBrains: a status bar widget shows how many dependencies are vulnerable and how many updates are available (the tooltip names the data source); clicking it re-scans with fresh advisory and registry data.
- With no lockfile and no `node_modules`, a dependency is checked against every published version its range allows instead of only the lowest one, so an advisory that affects only a later allowed release (a malicious publish, for example) is reported as "may be vulnerable", naming the affected versions, with a fix that raises the range past them. It costs one OSV.dev query per dependency, plus the details of each of the package's advisories (cached), and no extra registry requests; with update checks off or no registry data only the lowest version is checked, as before, and a scan note says so.
- JetBrains: a project without a `package.json` shows "No package.json found" and what Pkg Guard needs in the tool window, instead of an empty tree; it never shows while existing manifests are still being scanned.
- The upgrade report audits the project's `resolutions` / `overrides` (yarn, including scoped keys such as `**/parent/pkg`; npm; bun; `pnpm.overrides`) in a new Overrides section: each entry is compared with what the packages requesting it would get without it, and marked still needed (that version has an Advisory), no longer needed, forcing another major (its range shares no published version with a range a package requests, and that package would be safe without it), or unused. Nested npm overrides, pnpm or bun lockfiles and npm v1 lockfiles are listed as not checked. With yarn v1 it reminds that removing a resolution leaves the old version locked until its lockfile entries are re-resolved.
- JetBrains: the scanner uses the IDE's HTTP proxy settings for advisory and registry requests (manual HTTP proxy; credentials are never logged). VS Code uses the editor proxy.
- JetBrains: a "Pkg Guard: Re-scan" action in Find Action, the Tools menu and the editor popup of a `package.json` clears the caches and re-scans every project, like the tool window Refresh; it also works while the IDE is indexing.
- Import warnings: vulnerable dependencies are flagged on their `import` / `require` lines in JS and TS files (end-of-line text, hover and Problems in VS Code; inspections in JetBrains). Toggle with `pkgGuard.importWarnings` or the JetBrains settings page.
- JetBrains: end-of-line hints like VS Code (`⚠ 3 vulns → 4.18.1`) on package.json dependency lines and import lines.
- JetBrains: vulnerability findings and import warnings offer an "Open advisory" action (Alt+Enter) that opens the advisory page (http and https links only), and their tooltip names the advisory id.

### Improved

- Re-scan every project periodically (every 6 hours by default) with fresh advisory data, so new vulnerabilities show up in an editor left open. Set `pkgGuard.refreshIntervalHours` (or the JetBrains setting) to change it, or 0 to turn it off.
- JetBrains: editing package.json now refreshes the import warnings of open JS / TS files.
- VS Code: import warnings remember the nearest `package.json` of a folder instead of walking the file system on every edit, until a `package.json` is created, deleted or moved.

### Fixed

- Upgrade report: a Vulnerabilities section, right after the summary, lists every Vulnerability the scan found, Transitive vulnerabilities included, one row per affected package version with its Severity, Advisories, the direct dependencies that pull it in, its fixed version and the Fix available (an Update, a Pin, or why there is none, with a hint for a resolution scoped to the parent in yarn projects). The summary counts known Vulnerabilities (direct and transitive) apart from the upgrades that fix one, and an upgrade is marked when its own dependency range brings a fixed version of a vulnerable direct child on every path to it. A Vulnerability with an Advisory that has no fixed version says so and is not claimed as fixed by any upgrade. Previously the report ignored Transitive vulnerabilities and could read as if the project were clean. A patch row is only folded into its minor row when the minor row fixes the same Vulnerabilities.
- Upgrade report: every dependency that was not checked is named with its reason (not installed, or registry lookup failed), and the scan's own notes appear under Notes. A registry lookup is retried once after a timeout, network error or server error, with a 30 s timeout so large packages are no longer dropped. A package appears at most once per section (the patch row only stays when its minor row lands in another section), and a `@types/node` target newer than the lowest Node major in `engines.node` is noted, moving a non-major upgrade to "Review before upgrading".
- JetBrains: "Add dependency…" reports a failed registry lookup (network, registry error) separately from a package that does not exist, and no longer fails on a package that has deprecated versions.
- JetBrains: after Add dependency, Remove dependency, an Update or a Fix, `package.json` is saved even when no install runs (install setting "never", an untrusted project, or no known package manager).
- JetBrains: "Fix vulnerabilities" plans against the current editor text, and the status bar stops counting a `package.json` that was deleted.
- JetBrains: every `package.json` of a project is now scanned in the background once indexing is done, so Findings, the tool window and import warnings are ready without opening anything.
- A failed `npm audit` / `yarn audit` fallback (offline, an error report, the old npm 6 format) is now reported as a failed check instead of "no vulnerabilities".
- npm workspace members are checked against their own nested copy of a package, not the root's.
- Packages installed under an npm alias are looked up under their real name; peer dependencies npm installed are followed.
- Advisories without a severity rating (and malware records) are no longer hidden by `minSeverity`; the severity is read from the CVSS score when there is no rating. Advisories can be ignored by any of their ids, including the CVE id.
- A failed advisory lookup is retried by the next scan instead of being remembered as "unknown severity, no fix"; concurrent scans share OSV and registry requests, and result pages are followed.
- Compact or one-line `dependencies` sections are found; dependencies that cannot be located, have no known version, or sit in a lockfile that is not supported (pnpm, bun) now produce a scan note.
- A Pin is written to the workspace root's `package.json`, keeps the file's formatting and an existing nested npm override, and is not offered when it would force several majors of a package or when the package is also a direct dependency. A `>=` range keeps its operator when updated; an update's title counts only the advisories it fixes.
- Dist-tag ranges (`next`, `canary`) are no longer reported as out of sync.
- JetBrains: "Add dependency…" in a project's menu in the tool window looks up the newest stable version, inserts it sorted into dependencies or devDependencies as one undoable edit, and offers the install.
- JetBrains: an install after an Update or Pin saves `package.json` first, so it installs the new versions.
- JetBrains: one scan per `package.json` (no more cascade of duplicate scans when the tool window opens), an older scan never replaces a newer result, Cancel interrupts a scan, a timeout says which call timed out, applying settings no longer fails running scans, and a scanner error is shown again after it had recovered.
- JetBrains: a Node.js older than 24 now gets a clear message instead of a scanner that starts and fails; the plugin only calls Kotlin standard library functions that exist in IDE 242 (which bundles Kotlin 1.9), so it cannot fail at runtime on the oldest supported IDE; closing a project cancels its refresh.
- A Pin is also not offered when the workspace root manifest it is written to declares the package; VS Code "Fix vulnerabilities" checks that root before it changes anything, so it cannot stop half way.
- JetBrains: "Update to" only offers versions newer than the installed one; Update, Update all and Changelog scan first when the project has not been scanned yet; a change in one project no longer re-scans the others; bun lockfiles and `npm-shrinkwrap.json` are watched.
- JetBrains: dependencies in the tool window can be removed from the context menu: after a confirmation the dependency is removed from every section that declares it (an emptied section is dropped) as one undoable edit, and the install is offered afterwards.
- JetBrains: removes the use of the platform APIs deprecated in 2025.2 and 2026.3, builds for Java 21, and CI now runs the plugin verifier (failing on compatibility problems and deprecated API use) against IDE builds 242, 252 and 2026.3.
- VS Code: workspace settings for the registry, install-after-fix and the audit fallback are ignored in untrusted workspaces; granting trust re-scans.
- VS Code: fix titles are escaped in the hover, a hover link applies the Fix it shows even after a re-scan, a Fix is refused when the line changed since the scan, scripts run as a quoted task, installs use the terminal's working directory, and only web links from registry data are opened.
- VS Code: only real `package.json` files on disk are scanned (not diff views), a closed file no longer gets its diagnostics back, a newer scan result is never replaced by an older one, "Re-scan" fetches fresh data, and the welcome view shows when there is no `package.json`.
- Upgrade report: Compatibility issues are judged against the whole upgrade. A peer, Node-engine or dependent problem the Installed version already has is shown as info, "already the case", instead of a reason for caution; an upgrade whose peer another upgrade in the report meets reads "upgrade together with name@version" and is no longer counted as caution; major upgrades are checked too and name the packages that block them (and whether a newer version of them accepts the target), while packages of one family upgraded to the same major don't flag each other. Without `node_modules`, dependents' peer ranges are read from the registry data of the installed versions.

## [0.1.3] - 2026-10-28

### Fixed

- Remove unnecessary quotes in test script path in package.json

## [0.1.2] - 2026-10-28

### Added

- Implement upgrade report functionality with markdown output and UI integration
- Add the Pkg Guard JetBrains plugin for inline vulnerability warnings and package updates

### Improved

- Update version across all relevant files and add release checks
- Add CI and release workflows, changelog management, and versioning scripts
- Add domain documentation, issue tracker guidelines, and triage labels; refactor severity to level in findings
- Add issue and pull request templates, enhance contributing guidelines, and update README
- Add MIT license files and update package.json licenses to MIT
- Enhance README with detailed features and demo recordings for Pkg Guard
- Add versioning system with version.yml and set-version script
- Update JetBrains plugin integration and improve project trust handling

[Unreleased]: https://github.com/albiummid/pkg-guard/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/albiummid/pkg-guard/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/albiummid/pkg-guard/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/albiummid/pkg-guard/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/albiummid/pkg-guard/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/albiummid/pkg-guard/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/albiummid/pkg-guard/releases/tag/v0.1.2
