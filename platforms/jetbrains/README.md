# Pkg Guard for JetBrains IDEs

Vulnerability warnings and update suggestions right inside `package.json`, including transitive dependencies. For WebStorm, IntelliJ IDEA and other JetBrains IDEs (build 242+).

![Pkg Guard in JetBrains IDEs](../../docs/media/jetbrains-example.gif)

### Tool window

![Pkg Guard in a package.json with the tool window](../../docs/media/jetbrains-example.png)

### Hover details

![Pkg Guard hover card with the vulnerable packages in JetBrains IDEs](../../docs/media/jetbrains-inline-example.png)

### Package actions

![Pkg Guard package context menu in JetBrains IDEs](../../docs/media/jetbrains-context-menu-example.png)

## Features

- **Annotations** on each dependency: known vulnerabilities and newer patch / minor / major versions.
- **End-of-line hints** at the end of each dependency line, one short message each: `⚠ 24 vulnerabilities, update to 0.36.0`, `⚠ 7 vulnerabilities, deprecated`, `update available: 5.9.3`. The count covers direct and transitive vulnerabilities; the version is the one to update to, and packages pulled in transitively may need their own fix. Hover for the vulnerable packages with their installed and fixed versions, linked advisories. Colored by severity.
- **Import warnings** in JS / TS files: vulnerable packages are flagged on their `import` / `require` lines, with an end-of-line hint.
- **Alt+Enter fixes**: update to the fixed version, pin a transitive package via `resolutions` / `overrides`, ignore an advisory, open the advisory in the browser.
- **Transitive vulnerabilities** from `yarn.lock` (classic v1 and berry v2+), `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` or `bun.lock`, shown on the direct dependency that pulls them in. The binary `bun.lockb` is not read; a project that has one gets no transitive checks, and the scan notes say so.
- **No lockfile and no `node_modules`**: every published version the declared range allows is checked, not only its lowest, so an advisory that hits only a later allowed release is still reported. The annotation reads "may be vulnerable", names the affected versions, and its fix raises the range past them. The versions come from the registry data used for update suggestions, so with update checks off, or no registry data, only the lowest version of the range is checked and a scan note says so.
- **Pkg Guard tool window** (right side): every `package.json` with its dependencies, update to latest or a chosen version (only newer versions are offered), changelog, run scripts. It also has:
  - a **Needs attention** group of the dependencies with a vulnerability, deprecation or out-of-sync install;
  - **Notes** per project: unsupported lockfile, dependencies not checked, the data source of the last scan;
  - project actions **Add dependency…**, **Fix vulnerabilities** (updates and pins every vulnerable dependency after a confirmation), **Re-scan this project**, and **Remove dependency…** on a dependency;
  - under each dependency, the newer versions with **Changelog** (installed to that version, or that version only);
  - a message with what Pkg Guard needs when the project has no `package.json`.
- **Status bar widget**: vulnerable and update counts over the project's `package.json` files (the tooltip names the data source); click to re-scan with fresh data. **Pkg Guard: Re-scan** is also in *Find Action*.
- **Compatibility check** before an update: peer dependencies, `engines.node`, and companion updates.
- **Settings page** under *Settings | Tools | Pkg Guard*. A **Preset** (Quiet, Balanced or Strict) sets the minimum Severity and the update options in one choice; an option you set yourself overrides the preset. Quiet shows the fewest Findings (minimum Severity high, no update suggestions, no out-of-sync warnings), Balanced hides vulnerabilities below moderate (no major-version updates), and Strict, the default, shows everything as before presets. The VS Code README lists the same values.

## Requirements

Node.js 24 or newer on the machine. If it is not found automatically, set its path in *Settings | Tools | Pkg Guard*.

## Proxy

If the IDE has an HTTP proxy configured (*Settings | Appearance & Behavior | System Settings | HTTP Proxy*, manual HTTP proxy), the plugin passes it to the scanner as `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` (with `NODE_USE_ENV_PROXY=1`), so OSV.dev, registry and changelog requests go through it. The proxy login is only handed to the scanner process and is never logged. With no IDE proxy the scanner keeps whatever proxy variables the IDE process already has. SOCKS and PAC (auto-config URL) proxies are not picked up.

## Install

Download the plugin `.zip`, then *Settings | Plugins | ⚙ | Install Plugin from Disk…*.

## Build from source

```bash
# From the repository root, install the shared toolchain once with `pnpm install`.
pnpm cli jetbrains build    # zip lands in output/jetbrains/
pnpm cli jetbrains run      # sandbox IDE
pnpm cli jetbrains verify   # plugin verifier
# End-to-end UI tests in a sandbox IDE against the mock OSV / registry server (needs a display; headless Linux needs only Xvfb installed, no xvfb-run wrapper).
cd platforms/jetbrains && ./gradlew testUi
```

The plugin bundles the shared scanner (`src/`) as a Node sidecar; the Gradle build runs `pnpm cli core build:server` from the repository root. See the [repository README](../../README.md) for the layout and versioning.
