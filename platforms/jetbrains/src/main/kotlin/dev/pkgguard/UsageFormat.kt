package dev.pkgguard

/** Hover text for a dependency's usage, keeping the file count visible for dev-only dependencies too. */
fun formatUsageHover(usage: DepUsage): String = when {
    usage.unknown == true -> "usage unknown"
    usage.files <= 0 -> "not imported"
    usage.devOnly -> "dev-only (${usage.files} ${if (usage.files == 1) "file" else "files"})"
    else -> usage.tag
}

/** Tooltip text for a dependency row in the tool window (Needs attention and dependency sections). */
fun formatDepTooltip(
    name: String,
    range: String,
    installed: String?,
    usage: DepUsage?,
    findings: List<Finding>,
): String {
    val header = buildString {
        append(name).append(" ").append(range)
        if (installed != null) append(" — installed ").append(installed)
        if (usage != null) append(" — ").append(formatUsageHover(usage))
    }
    if (findings.isEmpty()) return header
    return header + "\n\n" + findings.joinToString("\n\n") { it.message }
}
