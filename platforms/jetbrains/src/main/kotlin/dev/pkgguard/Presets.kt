package dev.pkgguard

/**
 * The presets of issue #67: Quiet, Balanced and Strict. This is the table of src/analysis/presets.ts in the core; a change to one
 * is a change to the other, and the README documents it.
 */
object Presets {
    /** The preset used when none is set or the name is unknown: the values Pkg Guard had before presets. */
    const val DEFAULT = "strict"

    val names: List<String> = listOf("quiet", "balanced", "strict")

    /** What a preset sets: the minimum Severity and the three update options. */
    data class Values(
        val minSeverity: String,
        val enableOutdated: Boolean,
        val showMajorUpdates: Boolean,
        val checkSync: Boolean,
    )

    private val table = mapOf(
        "quiet" to Values(minSeverity = "high", enableOutdated = false, showMajorUpdates = false, checkSync = false),
        "balanced" to Values(minSeverity = "moderate", enableOutdated = true, showMajorUpdates = false, checkSync = true),
        "strict" to Values(minSeverity = "low", enableOutdated = true, showMajorUpdates = true, checkSync = true),
    )

    /**
     * The four options with the preset applied. A null option was not set by the user, so the preset decides it; a set option
     * overrides the preset for that option only.
     */
    fun resolve(
        preset: String?,
        minSeverity: String?,
        enableOutdated: Boolean?,
        showMajorUpdates: Boolean?,
        checkSync: Boolean?,
    ): Values {
        val base = table[preset] ?: table.getValue(DEFAULT)
        return Values(
            minSeverity = minSeverity ?: base.minSeverity,
            enableOutdated = enableOutdated ?: base.enableOutdated,
            showMajorUpdates = showMajorUpdates ?: base.showMajorUpdates,
            checkSync = checkSync ?: base.checkSync,
        )
    }
}
