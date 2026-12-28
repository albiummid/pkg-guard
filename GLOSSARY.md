# Pkg Guard

Shows vulnerability warnings and update suggestions for the dependencies declared in a Manifest (`package.json`, `composer.json`, a `Dockerfile`), and offers safe fixes.

## Language

### Ecosystems

**Ecosystem**:
A family of packages with its own Manifest format, registry, version scheme and tools. npm is stable; Docker images, PHP (Composer), Dart (Pub), Rust (Cargo), Go modules and Python (PyPI) are in preview. An Ecosystem's id is also the name OSV.dev uses for it (`npm`, `Packagist`), and a scan response names it.
_Avoid_: Language, package manager (a package manager is one of an Ecosystem's tools), platform (that is an IDE)

**Ecosystem registry**:
The data of every Ecosystem the engine supports, in `src/ecosystems/ecosystems.json`: its id, its status (`preview` or `stable`), display name, Manifest names and globs, editor language ids, Manifest format and keywords. The engine and the repository CLI both read it. `pnpm cli version` generates the IDE registrations (activation events, document selectors, keywords, settings, file and annotator registrations) from it, and `pnpm cli version --check` fails when they drift.
_Avoid_: Ecosystem list

**Preview ecosystem**:
An Ecosystem whose status is `preview`. Its Manifests are scanned only when the user turns it on (`pkgGuard.ecosystems.<id>.enabled`), and its scan notes say it is in preview. A `stable` Ecosystem is on unless turned off.

**Ecosystem adapter**:
The part of the engine that knows one Ecosystem: which Manifests it handles, how it reads them and their lockfiles, which versions are installed, how its registry and version scheme work, how Declared ranges are edited, and, where the Ecosystem has them, Pins, Syncs, Compatibility rules and an import locator. The core reaches an Ecosystem only through its adapter, taken from the one Ecosystem registry in the engine, which also gives each adapter a status of `preview` or `stable` ([ADR-0005](docs/adr/0005-ecosystem-adapter-seam.md)).
_Avoid_: Plugin, driver, provider, language support

**Framework pack**:
Optional knowledge about one framework on top of an Ecosystem (Laravel on Composer, Flutter on Pub), used when the framework's package is among the Manifest's dependencies. It can name the update-together group of an Update of the framework (Companion updates) and add end-of-life notices; and skip packages an SDK provides. The packs are Laravel and Flutter.
_Avoid_: Plugin, preset (a Preset is a different thing)

**End-of-life notice**:
The deprecation Finding a Framework pack puts on the framework's dependency line when the installed release line (Laravel 10) is past its end of security fixes, by the dates of endoflife.date. It reads `end of life`, and needs an Installed version and update checks.
_Avoid_: EOL warning, unsupported version

**Platform requirement**:
A requirement in `composer.json` that names no package (`php`, `ext-*`, `lib-*`). It is not scanned; the Compatibility check compares it with what the target needs.
_Avoid_: PHP dependency, system dependency

**Manifest**:
The file in which a project declares its dependencies and their Declared ranges, such as `package.json` for npm. One Manifest is one scan: every Finding sits on a line of it, and its folder holds the Policy file.
_Avoid_: Package file, config file

### Versions

**Declared range**:
The version constraint written in `package.json` for a dependency (e.g. `^1.2.0`).
_Avoid_: Version, requirement

**Installed version**:
The exact version of a dependency confirmed by the lockfile or `node_modules`.
_Avoid_: Current version, resolved version

**Floor version**:
The lowest version a Declared range permits (`^1.2.0` gives `1.2.0`), used only when no Installed version can be confirmed. A guess, so warnings based on it read "may be vulnerable".
_Avoid_: Assumed version, installed version

**Allowed version**:
A published version of a package that its Declared range allows (prereleases only when the range names one). Known from the registry data fetched for available Updates.
_Avoid_: Candidate version, matching version

### Security

**Advisory**:
A published record of a security flaw in a package, with its affected versions and fixed version, identified by an ID. Sourced from OSV.dev.
_Avoid_: CVE, report

**Vulnerability**:
An Advisory that applies to one specific copy of a package (an Installed or Floor version) in the user's project. One Advisory yields one Vulnerability per affected copy. With only a Floor version, the Advisory is checked against every Allowed version, not only the Floor version: it applies when it affects any of them, and the warning names the Allowed versions it affects. When the Allowed versions are not known (update checks off, no registry data), only the Floor version is checked.
_Avoid_: Issue, finding

**Transitive vulnerability**:
A Vulnerability in a package the user did not declare, shown on the direct dependency that pulls it in.
_Avoid_: Indirect vulnerability, nested vulnerability

**Unfixed**:
A Vulnerability or Transitive vulnerability Finding whose Advisories name no fixed version. It offers no Update or Pin, only Suppression, and shows Mitigation hints. Its Level still comes from the Severity ([ADR-0001](docs/adr/0001-level-for-unfixed-findings.md)).
_Avoid_: Unfixable, unpatched, wontfix

### Findings

**Finding**:
A warning shown on one dependency line in a Manifest (for example `package.json`), with the Fixes and Suppressions available for it. Its kind is one of: vulnerability, Transitive vulnerability, Duplicate versions, available Update, deprecation, Stale range, or Out-of-sync install. One Finding groups every Vulnerability of its kind on that line.
_Avoid_: Issue, diagnostic, alert

**Duplicate versions**:
A Finding on a direct dependency that pulls in copies of a package the lockfile installs more than once (e.g. three copies of lodash). Copies are counted by installed version, and platform binaries and alias roots are not counted (yarn classic lockfiles carry no os/cpu, so platform binaries there are not excluded). It names every installed version and the versions this dependency reaches, calls out the vulnerable ones, and offers a Pin to the highest release when all versions are caret-compatible (or a range bump on the declared line). Left out when every copy is pulled only by duplicated parents, unless the project declares the package itself.
_Avoid_: Duplicate dependency, multiple copies, dedupe finding

**Line summary**:
The one short text at the end of a dependency line and on its sidebar row, covering all of its Findings: `⚠ 24 vulnerabilities, update to 0.36.0` in the editor, `⚠ 24 → 0.36.0` in the sidebar. The count is every vulnerability and Transitive vulnerability; the version is the one its Update moves to, which need not fix all of them. The hover lists the details.
_Avoid_: Inline text, badge

**Import warning**:
The vulnerability and Transitive vulnerability Findings of a dependency, repeated on an `import` / `require` of that package in a JS or TS source file. Uses the nearest `package.json` above the file that declares the package.
_Avoid_: Import finding, import diagnostic

**Usage tag**:
A label shown on a dependency in the sidebar, hover, and Needs attention entries reporting how many source files import it (`imported in N file(s)`, `dev-only`, `not imported`, or `usage unknown` when the workspace scan hit its file or size limit). Built on the same import scan as Import warnings; tooling dependencies referenced only via CLI scripts or non-JS configuration are not detected as imports and read `not imported`.
_Avoid_: Usage badge, import count badge

**dev-only**:
A Usage tag assigned when at least one source file imports a dependency and every importing file is a test file (`.test.` or `.spec.` suffix, or under `test`, `tests`, `__tests__`, `__mocks__`, or `e2e`) or a known tool config file at a package root (such as `vite.config.*`, `vitest.config.*`, `jest.config.*`, `eslint.config.*`, or `.eslintrc.*`).
_Avoid_: Test-only, config-only

**nearest declaring package.json**:
The closest `package.json` above a source file (walking upward folder by folder to the workspace root) that lists the imported package in its dependencies. Both Import warnings and Usage tags resolve monorepo imports through it so each package counts only the imports it owns.
_Avoid_: Owning manifest, root package.json

**Stale range**:
A Finding on a Declared range whose floor is below the Installed version that the lockfile or `node_modules` confirms, while the range still allows that version. For example, `^4.17.15` with 4.17.21 installed. Its Update raises the range to the Installed version.
_Avoid_: Outdated range, behind

**Out-of-sync install**:
A Finding on a dependency whose installed copy is missing or doesn't satisfy the Declared range, or whose lockfile version doesn't satisfy the range or differs from the installed copy. In npm the installed copy is the one in `node_modules`: it is reported only when a `node_modules` folder exists, and never for optional dependencies. Its Fix is a Sync.
_Avoid_: Missing dependency, drift

**Severity**:
How serious a Vulnerability is: critical, high, moderate, low or unknown. Comes from the Advisory.
_Avoid_: Risk, priority

**Level**:
How a Finding or Compatibility issue is presented: error, warning or info. For a Finding, derived from the Severity of its worst Vulnerability, whether or not the Finding is Unfixed ([ADR-0001](docs/adr/0001-level-for-unfixed-findings.md)).
_Avoid_: Severity

**Needs attention**:
The dependencies of a project with an actionable Finding (vulnerability, Transitive vulnerability, deprecation or Out-of-sync install), ordered by the most serious one. Available Updates and Stale ranges are excluded.
_Avoid_: Urgent dependencies, problem dependencies

### Actions

**Fix**:
A one-click action that makes a finding go away. Either an Update or a Pin, which edit the Manifest, or a Sync.
_Avoid_: Patch, remediation

**Update**:
A Fix that changes a dependency's Declared range to a newer version.
_Avoid_: Upgrade, bump

**Pin**:
A Fix that forces the version of a transitive package from the Manifest, in an Ecosystem that has a way to (Composer has none, and a scan note says so). In npm it is written to `resolutions` (yarn) or `overrides` (npm, bun, pnpm) in the workspace root's `package.json`. An Ecosystem with no such way offers no Pin.
_Avoid_: Override, resolution

**Sync**:
A Fix that runs the Ecosystem's install command so the installed copies and the lockfile match the Manifest. In npm that is the package manager's install (`npm install`, `yarn install`, ...), which updates `node_modules` and the lockfile. Doesn't change the Declared range.
_Avoid_: Reinstall, restore

**Mitigation hint**:
Advice in the message of an Unfixed Finding on what to do without a fixed version (replace the package or its parent, pin it to a version the Advisory does not affect, or ignore the Advisory). Text only: it is not a Fix and has no button.
_Avoid_: Workaround, suggestion

**Suppression**:
A hidden Finding that leaves the dependency unchanged: either an Advisory ignored by id (any alias matches), or a package whose update suggestions and Duplicate versions Findings are skipped. Stored in host settings, in the OpenIDEA plugin's own storage (its settings are read-only to plugins), or in the Policy file, with an optional **reason** (why it is ignored) and an optional **expiry** (the snooze; once it passes, the Suppression no longer applies and its Finding returns). The legacy `ignoredAdvisories` / `ignoredPackages` lists are Suppressions without a reason or expiry. Leaves the vulnerable version in place.
_Avoid_: Ignore fix, dismissal, snooze (as a separate concept: a snooze is only the expiry of a Suppression)

### Policy

**Policy file**:
The committed `pkg-guard.json` in the folder of the scanned `package.json`, shared by the editors and CI. Holds the minimum Severity and Suppressions. Where it sets the minimum Severity it overrides the host's; its Suppressions add to the host's ([ADR-0002](docs/adr/0002-policy-file-precedence.md)).
_Avoid_: Config, config file, team settings, rc file

### Settings

**Preset**:
A named choice (Quiet, Balanced or Strict) that sets the minimum Severity and the update options (update suggestions, major updates, out-of-sync checks) in one go. Quiet shows the fewest Findings, Strict the most, and Strict is the default. A setting the user sets explicitly overrides the Preset for that option only. Vulnerability checks are not part of a Preset.
_Avoid_: Profile, mode, level (a Finding's Level is a different thing)

### Compatibility

**Compatibility check**:
The pre-flight analysis of an Update to a target version, showing what else would break or change.
_Avoid_: Preflight, impact analysis

**Compatibility issue**:
One problem or notice found by a Compatibility check, at a Level of error, warning or info.
_Avoid_: Issue, conflict

**Companion update**:
An Update to a different dependency that is needed for the target version to work, offered only when a newer version of that dependency accepts the target. If none does, the result is an error-level Compatibility issue with no Companion update.
_Avoid_: Related update, dependent update
