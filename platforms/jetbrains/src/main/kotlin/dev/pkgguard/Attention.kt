package dev.pkgguard

/** Finding kinds that need action, in display priority order. Updates and Stale ranges alone do not count. */
private val KIND_ORDER = mapOf("vuln" to 0, "transitive" to 1, "deprecated" to 2, "unsynced" to 3)
private val LEVEL_ORDER = mapOf("error" to 0, "warning" to 1, "info" to 2)

data class AttentionCounts(
    val vuln: Int = 0,
    val transitive: Int = 0,
    val deprecated: Int = 0,
    val unsynced: Int = 0,
)

data class AttentionResult(
    val entries: List<Entry>,
    val counts: AttentionCounts,
)

private data class AttentionRank(val kind: String, val kindRank: Int, val levelRank: Int) : Comparable<AttentionRank> {
    override fun compareTo(other: AttentionRank): Int =
        compareValuesBy(this, other, { it.kindRank }, { it.levelRank })
}

/**
 * The dependencies of a project that need attention, sorted by highest-priority finding kind
 * (vuln, transitive, deprecated, unsynced) then severity level (error, warning, info),
 * preserving declaration order on ties. Updates and Stale ranges alone do not count.
 * Each dependency is counted once under its most serious finding kind.
 */
fun needsAttention(entries: List<Entry>, findings: List<Finding>): AttentionResult {
    val best = mutableMapOf<Pair<String, String>, AttentionRank>()
    for (f in findings) {
        val k = KIND_ORDER[f.kind] ?: continue
        val l = LEVEL_ORDER[f.level] ?: Int.MAX_VALUE
        val rank = AttentionRank(f.kind, k, l)
        val key = f.entry.section to f.entry.name
        val prev = best[key]
        if (prev == null || rank < prev) best[key] = rank
    }

    var vuln = 0
    var transitive = 0
    var deprecated = 0
    var unsynced = 0
    val matched = mutableListOf<Entry>()
    for (e in entries) {
        val rank = best[e.section to e.name] ?: continue
        matched += e
        when (rank.kind) {
            "vuln" -> vuln++
            "transitive" -> transitive++
            "deprecated" -> deprecated++
            "unsynced" -> unsynced++
        }
    }

    val sorted = matched.sortedWith(compareBy { best[it.section to it.name] })
    return AttentionResult(sorted, AttentionCounts(vuln, transitive, deprecated, unsynced))
}

/** Formats the total and non-zero per-kind breakdown, e.g. "5 · 2 vulnerable · 1 deprecated · 2 out of sync". */
fun attentionSummary(result: AttentionResult): String {
    val c = result.counts
    val parts = listOfNotNull(
        if (c.vuln > 0) "${c.vuln} vulnerable" else null,
        if (c.transitive > 0) "${c.transitive} transitive" else null,
        if (c.deprecated > 0) "${c.deprecated} deprecated" else null,
        if (c.unsynced > 0) "${c.unsynced} out of sync" else null,
    )
    return (listOf("${result.entries.size}") + parts).joinToString(" · ")
}
