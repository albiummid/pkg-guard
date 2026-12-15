# Spec: fixes from the December 2026 code audit

- **Status:** Draft
- **Base:** `master` @ `c6edb17`
- **Source:** the Opus 5.5 audit (22 findings: 5 high, 9 medium, 8 low)
- **Related issues:** #88 (VS Code Fix preview goes stale → F11), #89 (duplicate versions, touches F5/F13)

## Goals

1. Fix every confirmed finding, and add a regression test for each one that fails on `c6edb17`.
2. Never write to a file outside the project being scanned. This is the highest priority: F2 and F3 can rewrite an unrelated `package.json`.
3. Don't change the protocol (`src/types/protocol.ts`) unless a phase says so. When a phase does change it, update the VS Code and JetBrains clients in the same PR.

## Non-goals

- Feature work from #59–#87.
- Refactoring beyond what each fix needs.
- Performance work. F15 is the only exception, and only because it also fixes a correctness problem.

## Delivery plan

The fixes ship as six PRs, in this order. Phases 1 and 2 must merge before a release. Phases 3–6 are independent and can be done in parallel.

| Phase | PR | Findings | Risk |
|---|---|---|---|
| 1 | Project-boundary safety | F2, F3 | High: wrong file written |
| 2 | Manifest encoding robustness | F1, F4 | High: scans fail on Windows |
| 3 | Pin correctness | F5, F19, F13 | High/Med: wrong advice |
| 4 | Advisory data correctness | F6, F7, F8, F9, F14 | Medium: false or stale findings |
| 5 | Concurrency and editor flows | F10, F11, F16, F22, F21 | Medium |
| 6 | Parser and lookup hygiene | F12, F15, F17, F18, F20 | Low/Med |

**Before starting:** run `pnpm install`, then `node platforms/vscode/scripts/test.js`, and record the baseline. The audit never ran the tests because `node_modules` was missing.

---

## Phase 1: Project-boundary safety (F2, F3)

### Problem
- `findLock` (`src/analysis/scan.ts:39`) walks up to the filesystem root and accepts the first lockfile it finds. A stray `~/package-lock.json` then supplies the versions reported as "installed (lock)".
- `pinTarget` (`src/analysis/fixes.ts:43`) calls `detectPm(dirname(pkgFile))` without the manifest and without `stopAt`. So a stray parent lockfile plus a parent `package.json` makes **Pin** rewrite and save the parent manifest.

### Required behaviour
- **R1.1:** Treat a lockfile in an ancestor folder as the project's lockfile only when it covers the scanned folder:
  - **npm:** `packages["<rel>"]` exists in the lockfile, or the ancestor `package.json` `workspaces` matches `<rel>`.
  - **pnpm:** `importers["<rel>"]` exists.
  - **yarn berry:** there is a `<name>@workspace:<rel>` entry.
  - **yarn classic:** the ancestor `package.json` `workspaces` matches `<rel>`.
  - **bun:** `workspaces["<rel>"]` exists in `bun.lock`.
  - A lockfile in the scanned folder itself is always accepted.
- **R1.2:** When an ancestor lockfile does not cover the folder, keep walking up. If no covering lockfile is found, report `lock: 'none'` and add a note naming the lockfile that was ignored.
- **R1.3:** Apply the same rule to the workspace root that `detectPm` reports. A `root` is only valid if it covers the folder under R1.1.
- **R1.4:** Pins never re-derive their target. `scan()` computes `ScanResult.pinTarget?: { file: string; pm: PackageManager['name'] }`. `fixEffect` and `pinsEffect` take it from the scan result (or from the request that carries it) instead of calling `pinTarget(pkgFile)`.
- **R1.5:** Defence in depth: `fixEffect` and `pinsEffect` refuse any target that is not the scanned manifest or the covering workspace root.

### Design notes
- Add `coversFolder(lockFile, kind, text, rel): boolean` to `src/sources/lockfile.ts`, and use it in `findLock` and `detectPm` (`src/manifest/packageManager.ts`).
- `findLock` already reads the file for the readable kinds. Return the text so `scan()` doesn't read it a second time.
- Remove `pinTarget()`, or keep it only as an internal helper that takes `stopAt`.

### Tests (`src/test/hardening.test.ts`)
- A temp tree `home/package-lock.json` plus `home/proj/package.json` with no lockfile → `lock === 'none'` and a note is added.
- A real npm workspace (the root lockfile has `packages["packages/a"]`) → the member uses the root lockfile, as it does today.
- A stray parent `package.json` plus a parent lockfile, then Pin from the child → the edit targets the child manifest, or Pin is not offered. The test must never see the parent as `file`.
- The same cases for pnpm (`importers`) and yarn berry.

---

## Phase 2: Manifest encoding robustness (F1, F4)

### Problem
- A manifest or lockfile that starts with a UTF-8 BOM makes `JSON.parse` throw. `locateDeps` still matches entries, so the result is half a scan plus the note "package.json is not valid JSON yet", and root Pins throw.
- On JetBrains, Pins on a root `package.json` with CRLF line endings are built from the raw disk text and contain `\r`, which IntelliJ's `DocumentImpl` rejects.

### Required behaviour
- **R2.1:** Every read of a JSON manifest or lockfile strips one leading `﻿` before parsing. Add a single helper `readJsonText()` or `stripBom()` in `src/manifest/packageJson.ts` and use it in `scan.ts` (root manifest, npm lockfile, `readInstalledPkg`, `installedFromNodeModules`), `fixes.ts` (pin source), and `lockfile.ts`/`pnpmLock.ts`.
- **R2.2:** Edits computed on text that has a BOM keep their line and character offsets valid against the original document. Lines are 0-based, and the BOM is only on line 0. When the source had a BOM, add 1 to `startChar` and `endChar` on line 0, or use whole-document replacement and keep the BOM.
- **R2.3:** `replaceAll` and `addToSection` keep the source's line endings: if the source uses `\r\n`, the output uses `\r\n`.
- **R2.4:** JetBrains `applyEdits` (`platforms/jetbrains/.../Edits.kt`) normalises `newText` with `StringUtil.convertLineSeparators` before inserting it into a `Document`.

### Tests
- `scan()` on `'﻿' + manifest` → findings match the same manifest without a BOM, and there is no "not valid JSON" note.
- `pinsEffect` on a CRLF and BOM root manifest → the output parses, keeps the BOM and CRLF, and edit ranges hit the right characters.
- JetBrains: a unit test for `applyEdits` with `\r\n` in `newText`, if the Gradle test harness is available. Otherwise test it manually on Windows and record the result in the PR.

---

## Phase 3: Pin correctness (F5, F19, F13)

### F5: Pin across a major version for the vulnerable copy itself
- **Where:** `src/analysis/findings.ts:125`, `src/analysis/report.ts:245`
- **R3.1:** A Pin is offered only if `major(worst.version) === major(need)`, in addition to the existing `others` check. When the majors differ, offer no Pin and add the note "fixed only in `<need>` (a new major); upgrade the parent `<p[0]>`".
- **R3.2:** Apply the same rule in the report path (`report.ts`), so the CLI and the editors agree.
- **Test:** a transitive `x@1.4.0` that is fixed only in `2.0.0` → no `addOverride` fix, and the note is present.

### F19: Transitive Pin title overcounts advisories
- **R3.3:** "fixes N advisories" counts only the advisories with a `fixedIn` that the pinned version fixes, that is `compare(need, fixedIn) >= 0` (the pinned version `need` fixes every advisory with `fixedIn <= need`). This matches the direct path at `findings.ts:91`. (Erratum: the earlier wording said "that `^need` satisfies", which was wrong; the implementation never tested a range.)
- **Test:** two advisories where only one has `fixedIn` → the title says "fixes 1 advisory".

### F13: Synthesized root nodes overwrite lockfile nodes (yarn/pnpm)
- **Where:** `src/analysis/scan.ts:171`
- **R3.4:** When `scan()` synthesizes a node for a root dependency, it must not replace a node that already exists. Use `if (!g.nodes.has(id)) g.nodes.set(id, …)`.
- **Test:** a yarn lockfile where `foo@1.0.0` has deps and the root range floor is `1.0.0` → transitive hits under `foo` are still reported.

---

## Phase 4: Advisory data correctness (F6, F7, F8, F9, F14)

### F6: OSV `fixed` taken from the wrong range
- **Where:** `src/sources/osv.ts:84`
- **R4.1:** Once a range contains the version, its result is final for that `affected` entry. If that range has no `fixed`, return `{ inRange: true }` for that entry. The next `affected` entry may still supply a `fixed`, because separate entries describe separate packages or ecosystems. Ranges in the same entry must not supply one.
- **Check first:** confirm against two or three real OSV records that a later range really can't legitimately close the interval. If it can, record "no change" in the PR with the evidence.
- **Test:** an advisory with `[introduced 1.0, (open)]` and `[introduced 3.0, fixed 3.2]`, and version `1.5` → no `fixed`.

### F7: Advisory details cached forever
- **R4.2:** Give `detailCache` the same TTL as the ID cache (6 h). Store `{ at, value }`, and treat expired entries as missing in `osv.ts:255`.
- **Test:** inject a clock. An entry older than 6 h is fetched again.

### F8: Detail fetch failures flood findings
- **R4.3:** If fetching an advisory's details fails, drop that advisory from range-based matching. Do not report it as affecting every version. Add one note per scan: "N advisories could not be loaded; results may be incomplete". Don't cache the failure.
- **Test:** a stubbed fetch returns 500 for details → no findings come from that advisory, and the note is present.

### F9: Version suggestions ignore the `latest` dist-tag
- **Where:** `src/analysis/fixes.ts:13` (`latestStable`), `src/sources/registry.ts:68`
- **R4.4:** If `dist-tags.latest` is stable, it is the suggestion ceiling. Never suggest a stable version above `latest`. This covers maintenance releases on old majors and "latest" being held back. If `latest` is missing or not stable, keep the current behaviour.
- **Test:** `versions: [1.9.0, 2.0.0]` with `latest: 1.9.0` → `latestStable` returns `1.9.0`.

### F14: Guessed (floor) versions drive outdated, deprecated and report rows
- **Where:** `src/analysis/findings.ts:190`, `src/analysis/report.ts:274`
- **R4.5:** When `installedFrom === 'floor'`, skip deprecation and "outdated" findings for that dependency, and mark the report row as "not installed". Vulnerability checks on the floor version stay, because they're useful before install, but they are labelled "range floor".
- **Test:** no lockfile or node_modules, `"x": "^1.0.0"` where `1.0.0` is deprecated → no deprecation finding.

---

## Phase 5: Concurrency and editor flows (F10, F11, F16, F22, F21)

### F10: Scan ledger race on `forget()` and `retainOnly()`
- **Where:** `src/analysis/scanLedger.ts:26`, `platforms/jetbrains/.../ScanCoordinator.kt:73, 96`
- **R5.1:** Sequence numbers come from one counter that only increases and is never reset per key. `forget()` and `retainOnly()` delete only the latest-committed marker. A job that started before a `forget()` must not commit after it: record a per-key "generation" and check it at commit time.
- Apply the same change to `ScanCoordinator.kt`.
- **Test:** start job A, `forget(key)`, start job B, finish B, then finish A → A is rejected.

### F11: VS Code fix previews go stale before confirmation (#88)
- **Where:** `platforms/vscode/src/commands/commands.ts:250`
- **R5.2:** After the modal returns, compare `document.version` with the version captured when the preview was built. If they differ, rescan and recompute the edits. If the fix no longer applies, show "The file changed; the fix was recomputed" or "no longer applies".
- Close #88 with this PR.

### F16: "Remove" deletes from every section
- **Where:** `src/manifest/edit.ts:21`, `commands.ts:298`
- **R5.3:** `removeDependency(text, name, section?)`. When the caller knows the node's section, remove it only from that section. Without a section, keep the old behaviour.
- **Test:** `x` in both `dependencies` and `devDependencies`, remove with `section: 'devDependencies'` → `x` stays in `dependencies`.

### F22: Early exit on stdin close
- **Where:** `src/server.ts:131`
- **R5.4:** On `end`, wait for in-flight requests and flush stdout (`process.stdout.write('', cb)`) before `process.exit(0)`. Add a hard timeout of 5 s.
- **Test:** `server.test.ts`: send a request, close stdin right away → the reply is still received.

### F21: Windows sidecar update fallback
- **Where:** `platforms/jetbrains/.../Sidecar.kt:37`
- **R5.5:** If the atomic move fails, fall back to copy and replace (`REPLACE_EXISTING`). If that also fails, log the error and run the bundled `server.js` straight from the plugin's resources dir. Never run a stale sidecar quietly. The sidecar reports its version, and the plugin checks it on startup.

---

## Phase 6: Parser and lookup hygiene (F12, F15, F17, F18, F20)

- **F12, Bun workspace members** (`src/sources/lockfile.ts:235`, `scan.ts:142`): pass `member` to `buildBunGraph`, and resolve `<member-name>/<dep>` before `<dep>`. **Test:** a bun.lock workspace fixture whose member has its own `lodash` version.
- **F15, `.npmrc` lookup** (`src/sources/npmrc.ts:90, 142`): read only the project root `.npmrc` (as bounded by `stopAt` or the workspace root), the user `~/.npmrc`, and the global one. Do not read every ancestor. Memoize per scan with the file's mtime as the key. **Test:** an ancestor `.npmrc` outside the project is ignored.
- **F17, one-line `"scripts": { … }`** (`src/manifest/edit.ts:33`): `locateKeys` must handle an object that opens and closes on the same line. Fall back to scanning that line's keys. **Test:** `{"scripts": {"a": "x", "b": "y"}}`.
- **F18, `parseJsonc` trailing commas** (`src/sources/lockfile.ts:220`): replace the regex with a small scanner that knows about strings, or strip commas only outside string literals. **Test:** the string value `"a,}"` survives.
- **F20, changelog tag matching** (`src/sources/changelog.ts:131`): match `tag === version`, `v<version>`, `<name>@<version>`, or `<basename>@<version>`, using a full-token comparison instead of `includes`. **Test:** looking up `react` does not pick `react-dom@18.3.0`.

---

## Definition of done (every PR)

- Each fix has a regression test that fails on `c6edb17` and passes after the fix.
- `pnpm biome check` and the VS Code test script pass. The JetBrains build passes for Phases 2 and 5.
- `CHANGELOG.md` gets an entry under *Unreleased → Fixed*.
- No protocol change unless the phase lists one. Phase 1 adds `pinTarget` to `ScanResult`, which is an internal type, so check whether it travels over the wire (`server.ts`).
- If a finding turns out not to be a bug, record "no change" in the PR with the evidence.

## Open questions

1. **F9:** should "show major updates" still offer versions above `latest` (for example a `next` major that has gone stable but isn't tagged `latest`)? The spec's default is no.
2. **F14:** should vulnerabilities on a floor version be on by default, or controlled by a setting?
3. **F6:** this needs checking against real OSV data before changing (see the "Check first" note in R4.1). Answered in the F6 evidence note below.

## F6 evidence (OSV records, checked 2026-12-15)

Records fetched with `curl -s https://api.osv.dev/v1/vulns/<ID>` and `POST /v1/query` (only package names and advisory ids were sent). The matcher was `rangeMatch` from `src/sources/osv.ts`, bundled with esbuild for a throwaway check.

- **Multiple ranges in one `affected` entry:** none found. I scanned about 60 packages (npm: minimist, semver, ws, tar, braces, express, axios, node-forge, lodash, qs, jsonwebtoken, next, handlebars, undici, vite, webpack, dompurify, jquery and others; PyPI: django, pillow, jinja2, requests, urllib3, werkzeug, flask, cryptography and others; Go; Maven; RubyGems; crates.io) and 1,477 entries that have an explicit `versions` list. No entry has two SEMVER/ECOSYSTEM ranges. The multi-range entries that do exist pair one GIT range (commit-hash fixes, which the matcher skips) with one ECOSYSTEM/SEMVER range, for example PYSEC-2025-61 (pillow) and PYSEC-2013-19 (django). So the union change is not exercised by any real record I could find.
- **Union semantics are supported by the spec:** the OSV schema (ossf.github.io/osv-schema) says a version "is considered affected if it lies within any one of the ranges or is listed in the versions list", and that versions above `last_affected` are unaffected. The current `rangeMatch` follows this: a fix is reported only when every covering range closes the version, and the highest such fix is used. No change to R4.1's intent beyond what the code already does.
- **Within one range, closed then open (GO-2026-7067, github.com/docker/docker, `SEMVER` events `[introduced 0, fixed 25.0.19-0.20260930191804-250d0dd1b699+incompatible, introduced 26.0.0-rc1+incompatible]`):** the matcher gives the fix for 25.0.0+incompatible and no fix for 26.1.0+incompatible, which is correct. Regression test added: "a closed interval followed by an open one in the same range".
- **Bug found and fixed (PYSEC-2026-4035, django, `ECOSYSTEM` events `[0, fixed 5.2.17, introduced 6.0a1, fixed 6.0.8]`):** PEP 440 pre-releases such as `6.0a1` do not parse as semver, and an unparseable string compares equal to everything. So `introduced: 6.0a1` opened the range for every version, and `5.2.17` (a fixed version) was reported as affected. Across all real entries, 395 (version, fixedIn) pairs were wrong, all PyPI. Fix: `ordered()` in `osv.ts` rewrites `N(.N)*(a|b|rc)N` to semver pre-release form (`6.0-a.1`) before comparing. After the fix, all 65,712 versions in the real `versions` lists are matched, and no reported fix is still affected by its entry. Regression test added: "PyPI pre-release events (OSV PYSEC-2026-4035, django)".
- **Limit:** this is a narrow shim for a/b/rc pre-releases. Other PEP 440 forms (`.post`, `.dev`) are still unparsed. The schema says ECOSYSTEM versions are uninterpreted strings, so a full ordering per ecosystem would be a separate change.
