package dev.pkgguard

// JSON shapes of the Node sidecar (src/server.ts). The TypeScript types in src/types are the source of truth; src/test/protocol.test.ts fails when this file disagrees with them. Optional fields are nullable because Gson leaves missing ones null.

data class Entry(
    val name: String,
    val range: String,
    val section: String,
    val line: Int,
    val nameStart: Int,
    val end: Int,
    val versionStart: Int,
    val versionEnd: Int,
    /** The prefixes by which source files import the package (PHP namespaces). Sent back with `importFindings`. */
    val importPrefixes: List<String>? = null,
)

data class Fix(
    val type: String, // setVersion | addOverride | ignoreAdvisory | ignorePackage | install
    val title: String,
    val range: String? = null,
    val major: Boolean? = null,
    val section: String? = null,
    val name: String? = null,
    val id: String? = null,
)

/** One vulnerable copy of a package, as a dependency line's hover lists it. */
data class VulnerablePackage(val name: String, val version: String, val count: Int, val fixedIn: String? = null, val url: String? = null)

/** What one dependency line shows: a short text at its end, and the details for its hover. */
data class LineSummary(
    val line: Int,
    val name: String,
    val level: String, // error | warning | info
    /** The end of the editor line, in words. */
    val text: String,
    /** The same for a narrow tool window row, in symbols. */
    val short: String,
    val headline: String? = null,
    val packages: List<VulnerablePackage> = emptyList(),
    val notes: List<String> = emptyList(),
)

data class Finding(
    val kind: String, // vuln | transitive | duplicate | outdated | deprecated | stale | unsynced
    val entry: Entry,
    val level: String, // error | warning | info
    val message: String,
    val code: String? = null,
    val url: String? = null,
    val inline: String,
    val fixes: List<Fix> = emptyList(),
    /** Set on a vulnerability or transitive Finding whose Advisories name no fixed version (an Unfixed Finding). */
    val unfixed: Boolean? = null,
    /** Set on a vulnerability or transitive Finding: the package copy it is about. */
    val vulnerable: VulnerablePackage? = null,
    /** The version its Update moves to, without the range operator. */
    val target: String? = null,
)

/** A bare package specifier in a JS/TS import / require; columns of the quoted string on its line. */
data class ImportRef(val name: String, val line: Int, val start: Int, val end: Int)

data class ImportFinding(
    val ref: ImportRef,
    val level: String, // error | warning | info
    val message: String,
    val inline: String,
    val code: String? = null,
    val url: String? = null,
)

data class DepUsage(val files: Int, val devOnly: Boolean, val unknown: Boolean? = null, val tag: String)

data class UsageManifestInput(val pkgFile: String, val declared: List<String>)

data class ImportUsageParams(val roots: List<String>, val manifests: List<UsageManifestInput>, val overrides: Map<String, String>? = null)

data class ImportUsageResponse(val usage: Map<String, Map<String, DepUsage>>, val incomplete: Boolean? = null)

data class Pm(val name: String, val installCmd: String, val overrideSection: String, val root: String? = null, val updateCmd: String? = null) {
    /** What a Sync runs after `names` changed (src/analysis/syncCommand.ts). Empty when there is nothing to install. */
    fun syncCommand(names: List<String>): String {
        val safe = names.filter { Regex("[A-Za-z0-9@][A-Za-z0-9._/@-]*").matches(it) }
        return if (updateCmd != null && safe.isNotEmpty()) "$updateCmd ${safe.joinToString(" ")}" else installCmd
    }
}

data class VersionInfo(val latest: String? = null, val versions: List<String> = emptyList(), val deprecated: Map<String, String> = emptyMap())

data class Bump(val patch: String? = null, val minor: String? = null, val major: String? = null)

data class ScanResponse(
    /** The ecosystem the manifest was read as (`npm`): the id of its adapter in the engine, and its OSV.dev ecosystem name. */
    val ecosystem: String,
    val entries: List<Entry>,
    val installed: Map<String, String>,
    val findings: List<Finding>,
    val info: Map<String, VersionInfo>,
    val bumps: Map<String, Bump>,
    /** Stable versions newer than the installed one, newest first, as the core worked them out. */
    val newer: Map<String, List<String>> = emptyMap(),
    val lock: String,
    val pm: Pm,
    val source: String,
    /** The image scanner that ran, when [source] is `scanner` (`trivy`, `grype`). */
    val scanner: String? = null,
    val notes: List<String>,
    /** What each dependency line shows at its end and on hover, worked out by the core. */
    val summaries: List<LineSummary> = emptyList(),
    /** The framework pack that applied, if one did. */
    val framework: FrameworkInfo? = null,
)

/** The framework a project uses (`laravel`), and the installed version of its package. */
data class FrameworkInfo(val id: String, val version: String? = null)

data class TextEdit(val startLine: Int, val startChar: Int, val endLine: Int, val endChar: Int, val newText: String)

/** `type` is edit | setting | install. `file` is set when the edits belong to another manifest than the scanned one (a Pin goes to the workspace root). */
data class FixEffect(val type: String, val edits: List<TextEdit>? = null, val key: String? = null, val value: String? = null, val file: String? = null)

data class Issue(val level: String, val text: String)

data class CompanionUpdate(val name: String, val from: String, val to: String, val reason: String)

data class CompatResponse(val issues: List<Issue>, val companions: List<CompanionUpdate>, val text: String)

/** Only the Markdown is used here; the structured `report` the sidecar also returns is ignored. */
data class UpgradeReportResponse(val markdown: String)

data class ChangelogResponse(val source: String? = null, val markdown: String? = null, val url: String? = null)

data class RepoUrl(val url: String? = null, val npm: String)

data class RangeUpdate(val name: String, val version: String, val section: String? = null)

// Params of the manifest-editing methods. `addDependencyEdits` and `removeDependencyEdits` answer List<TextEdit> (one whole-document replacement).
data class RemoveDependencyParams(val text: String, val name: String, val section: String? = null)

/** Reply of `versions`: the newest stable version, the newest stable versions and the deprecated ones (version to message); the call answers null when the registry does not know the package. */
data class VersionsResponse(val latest: String? = null, val versions: List<String> = emptyList(), val deprecated: Map<String, String>? = null)
