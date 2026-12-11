# Pkg Guard

Shows vulnerability warnings and update suggestions for the dependencies declared in a Manifest, and offers safe fixes.

## Language

### Ecosystems

**Ecosystem**:
A package world with its own Manifest format, lockfiles, registry and version rules, named as OSV names it (`npm`, `Packagist`, `Pub`, `crates.io`, `Go`, `PyPI`). npm is the only one supported so far.
_Avoid_: Language, platform, package manager

**Manifest**:
The file in which a project declares its dependencies, such as `package.json` for npm. Findings are shown on its dependency lines.
_Avoid_: Package file, project file

**Ecosystem adapter**:
The part of the engine that knows one Ecosystem: which Manifests it handles, how to read them, its lockfiles and Installed versions, its registry, its version rules, and its Fixes. The rest of the engine reaches an Ecosystem only through its adapter. Each adapter is `preview` or `stable`.
_Avoid_: Plugin, provider, driver

**Framework pack**:
Extra knowledge about one framework on top of its Ecosystem adapter (for example Laravel or Flutter): packages that must be updated together, SDK-provided packages to skip, Compatibility issues and end-of-life notices. Chosen when the adapter recognises the framework in the Manifest. None exists yet.
_Avoid_: Framework adapter, plugin

### Versions

**Declared range**:
The version constraint written in the Manifest for a dependency (e.g. `^1.2.0` in a `package.json`).
_Avoid_: Version, requirement

**Installed version**:
The exact version of a dependency confirmed by the lockfile or the install folder (`node_modules` for npm).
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

### Findings

**Finding**:
A warning shown on one dependency line of a Manifest, with the Fixes and Suppressions available for it. Its kind is one of: vulnerability, Transitive vulnerability, available Update, deprecation, Stale range, or Out-of-sync install. One Finding groups every Vulnerability of its kind on that line.
_Avoid_: Issue, diagnostic, alert

**Import warning**:
The vulnerability and Transitive vulnerability Findings of a dependency, repeated where a source file imports that package (for npm, an `import` / `require` in a JS or TS file). Uses the nearest Manifest above the file that declares the package.
_Avoid_: Import finding, import diagnostic

**Stale range**:
A Finding on a Declared range whose floor is below the Installed version that the lockfile or the install folder confirms, while the range still allows that version. For example, `^4.17.15` with 4.17.21 installed. Its Update raises the range to the Installed version.
_Avoid_: Outdated range, behind

**Out-of-sync install**:
A Finding on a dependency whose installed copy is missing or doesn't satisfy the Declared range, or whose lockfile version doesn't satisfy the range or differs from the installed copy. Reported only when the install folder exists (`node_modules` for npm), and never for optional dependencies. Its Fix is a Sync.
_Avoid_: Missing dependency, drift

**Severity**:
How serious a Vulnerability is: critical, high, moderate, low or unknown. Comes from the Advisory.
_Avoid_: Risk, priority

**Level**:
How a Finding or Compatibility issue is presented: error, warning or info. For a Finding, derived from the Severity of its worst Vulnerability.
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
A Fix that forces the version of a transitive package from the Manifest, where the Ecosystem has a way to (npm: `resolutions` or `overrides`).
_Avoid_: Override, resolution

**Sync**:
A Fix that runs the Ecosystem's install command so the installed copies and the lockfile match the Manifest (npm: `npm install` and friends, so `node_modules` matches `package.json`). Doesn't change the Declared range.
_Avoid_: Reinstall, restore

**Suppression**:
A one-click action that hides a finding without changing the dependency, stored in host settings. Either ignoring an Advisory or ignoring a package. Leaves the vulnerable version in place.
_Avoid_: Ignore fix, dismissal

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
