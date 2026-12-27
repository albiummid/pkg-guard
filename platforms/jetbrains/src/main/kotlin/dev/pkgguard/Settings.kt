package dev.pkgguard

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.components.service
import com.intellij.openapi.options.BoundConfigurable
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogPanel
import com.intellij.ui.dsl.builder.COLUMNS_LARGE
import com.intellij.ui.dsl.builder.Row
import com.intellij.ui.dsl.builder.bindIntText
import com.intellij.ui.dsl.builder.bindItem
import com.intellij.ui.dsl.builder.bindSelected
import com.intellij.ui.dsl.builder.bindText
import com.intellij.ui.dsl.builder.columns
import com.intellij.ui.dsl.builder.panel

@Service(Service.Level.PROJECT)
@State(name = "PkgGuardSettings", storages = [Storage("pkgGuard.xml")])
class PkgGuardSettings : PersistentStateComponent<PkgGuardSettings.State> {
    // Mirrors the VS Code `pkgGuard.*` options.
    class State {
        var nodePath: String = "node"
        var enableVulnerabilities: Boolean = true
        var checkTransitive: Boolean = true
        var importWarnings: Boolean = true
        var refreshIntervalHours: Int = 6
        /** One choice for the options below (see [Presets]). */
        var preset: String = Presets.DEFAULT
        // The options a preset sets. null means the user has not set it, so the preset decides it.
        var enableOutdated: Boolean? = null
        var showMajorUpdates: Boolean? = null
        var checkSync: Boolean? = null
        var minSeverity: String? = null
        var auditFallback: Boolean = true
        var installAfterFix: String = "ask"
        var registry: String = "https://registry.npmjs.org"
        /** Per ecosystem id: whether its manifests are scanned. Absent means the registry's default (a preview ecosystem is off). */
        var ecosystems: MutableMap<String, Boolean> = mutableMapOf()
        /** Per ecosystem id, except npm (which keeps `registry`): the registry URL its lookups use. */
        var registries: MutableMap<String, String> = mutableMapOf()
        var ignoredAdvisories: MutableList<String> = mutableListOf()
        var ignoredPackages: MutableList<String> = mutableListOf()
        /** Suppressions with a reason and optional expiry, added from a Finding. The legacy lists above never expire. */
        var suppressions: MutableList<SuppressionState> = mutableListOf()
    }

    private var state = State()
    override fun getState(): State = state
    override fun loadState(s: State) {
        state = s
    }

    /** Whether the manifests of an ecosystem are scanned: what the user set, else on for a stable ecosystem and off for a preview one. */
    fun ecosystemEnabled(id: String): Boolean = state.ecosystems[id] ?: (GeneratedEcosystems.REGISTRATIONS.firstOrNull { it.id == id }?.preview != true)

    /** The options the scan runs with: the preset, with each option the user set explicitly on top. */
    fun resolved(): Presets.Values = state.let {
        Presets.resolve(it.preset, it.minSeverity, it.enableOutdated, it.showMajorUpdates, it.checkSync)
    }

    /** The `Settings` object of src/types/scan.ts. `yarn audit` / `npm audit` run code from the project, so they need a trusted project. */
    fun forSidecar(project: Project): Map<String, Any> = mapOf(
        "enableVulnerabilities" to state.enableVulnerabilities,
        "checkTransitive" to state.checkTransitive,
        "enableOutdated" to resolved().enableOutdated,
        "showMajorUpdates" to resolved().showMajorUpdates,
        "checkSync" to resolved().checkSync,
        "minSeverity" to resolved().minSeverity,
        "auditFallback" to (state.auditFallback && ProjectTrust.isTrusted(project)),
        "registry" to state.registry,
        "registries" to state.registries,
        "trusted" to ProjectTrust.isTrusted(project),
        "ignoredAdvisories" to state.ignoredAdvisories,
        "ignoredPackages" to state.ignoredPackages,
        "suppressions" to state.suppressions.map { it.toSidecar() },
    )
}

/** The choice of an option the user has not set: the preset decides it. */
private const val FROM_PRESET = "From preset"

/** On, Off, or From preset for a setting the preset governs (null is From preset). */
private fun Row.presetChoice(get: () -> Boolean?, set: (Boolean?) -> Unit) =
    comboBox(listOf(FROM_PRESET, "On", "Off")).bindItem(
        { get().let { v -> if (v == null) FROM_PRESET else if (v) "On" else "Off" } },
        { set(if (it == "On") true else if (it == "Off") false else null) },
    )

class PkgGuardConfigurable(private val project: Project) : BoundConfigurable("Pkg Guard") {
    private fun csv(list: MutableList<String>, set: (MutableList<String>) -> Unit) =
        Pair({ list.joinToString(", ") }, { text: String -> set(text.split(',').map { it.trim() }.filter { it.isNotEmpty() }.toMutableList()) })

    override fun createPanel(): DialogPanel {
        val s = project.service<PkgGuardSettings>().state
        val advisories = csv(s.ignoredAdvisories) { s.ignoredAdvisories = it }
        val packages = csv(s.ignoredPackages) { s.ignoredPackages = it }
        return panel {
            row("Node executable:") {
                textField().bindText(s::nodePath).columns(COLUMNS_LARGE).comment("Node.js 24 or newer. Runs the scanner bundled with the plugin.")
            }
            group("Checks") {
                row("Preset:") {
                    comboBox(Presets.names).bindItem({ s.preset }, { s.preset = it ?: Presets.DEFAULT })
                        .comment("One choice for the minimum Severity and the update options below. An option set below overrides the preset.")
                }
                row { checkBox("Report known vulnerabilities (OSV.dev)").bindSelected(s::enableVulnerabilities) }
                row { checkBox("Include transitive dependencies (yarn.lock / package-lock.json / pnpm-lock.yaml / bun.lock)").bindSelected(s::checkTransitive) }
                row { checkBox("Show vulnerability warnings on imports in JS / TS files").bindSelected(s::importWarnings) }
                row("Suggest newer versions from the registry:") { presetChoice({ s.enableOutdated }, { s.enableOutdated = it }) }
                row("Also suggest updates that cross a major version:") { presetChoice({ s.showMajorUpdates }, { s.showMajorUpdates = it }) }
                row("Warn when node_modules doesn't match package.json:") {
                    presetChoice({ s.checkSync }, { s.checkSync = it }).comment("Also offers to raise ranges to the installed version")
                }
                row { checkBox("Fall back to yarn / npm audit when OSV.dev is unreachable (trusted projects only)").bindSelected(s::auditFallback) }
                row("Re-scan every (hours):") {
                    intTextField(0..168).bindIntText(s::refreshIntervalHours).comment("Fetches fresh advisories and versions so new vulnerabilities show up in a long-running IDE. 0 turns it off.")
                }
                row("Hide vulnerabilities below:") {
                    comboBox(listOf(FROM_PRESET, "low", "moderate", "high", "critical"))
                        .bindItem({ s.minSeverity ?: FROM_PRESET }, { s.minSeverity = if (it == FROM_PRESET) null else it })
                }
            }
            group("Updates") {
                row("Run install after an update:") {
                    comboBox(listOf("ask", "auto", "never")).bindItem({ s.installAfterFix }, { s.installAfterFix = it ?: "ask" })
                }
                row("Registry:") { textField().bindText(s::registry).columns(COLUMNS_LARGE) }
            }
            group("Ecosystems") {
                // one row per ecosystem of the registry; a preview ecosystem is off until it is turned on
                for (ecosystem in GeneratedEcosystems.REGISTRATIONS) {
                    val label = if (ecosystem.preview) "${ecosystem.displayName} (preview)" else ecosystem.displayName
                    row { checkBox("Scan $label manifests").bindSelected({ project.service<PkgGuardSettings>().ecosystemEnabled(ecosystem.id) }, { s.ecosystems[ecosystem.id] = it }) }
                    if (ecosystem.registryUrl != null && ecosystem.id != "npm") {
                        row("$label registry:") { textField().bindText({ s.registries[ecosystem.id] ?: ecosystem.registryUrl }, { s.registries[ecosystem.id] = it }).columns(COLUMNS_LARGE) }
                    }
                }
            }
            group("Ignore") {
                row("Advisories:") { textField().bindText(advisories.first, advisories.second).columns(COLUMNS_LARGE).comment("Comma separated GHSA-… / CVE-… ids") }
                row("Packages:") { textField().bindText(packages.first, packages.second).columns(COLUMNS_LARGE).comment("Comma separated; no update suggestions for these") }
            }
        }
    }

    override fun apply() {
        super.apply()
        // the node path may have changed; restart off the EDT, since it waits for the process lock
        ApplicationManager.getApplication().executeOnPooledThread {
            if (project.isDisposed) return@executeOnPooledThread
            project.service<Sidecar>().restart()
            project.service<PkgGuardService>().refreshAll(clearCaches = false)
        }
        project.service<PkgGuardService>().schedulePeriodicRefresh()
    }
}
