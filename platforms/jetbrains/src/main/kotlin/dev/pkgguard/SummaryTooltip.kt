package dev.pkgguard

private const val MAX_PACKAGES = 5

private fun esc(s: String): String = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")

/** The hover card of a dependency line, as the HTML an editor tooltip renders (its links are opened by [AdvisoryTooltipLink]): vulnerable packages, the other Findings, then usage. */
fun summaryTooltip(summary: LineSummary, range: String, usage: DepUsage?): String {
    val blocks = mutableListOf("<b>${esc(summary.name)}</b> ${esc(range)}")
    summary.headline?.let { headline ->
        val rows = summary.packages.take(MAX_PACKAGES).joinToString("") { p ->
            val name = advisoryLink(p.url)?.let { "<a href=\"#pkgguard/${esc(it)}\">${esc(p.name)}</a>" } ?: esc(p.name)
            val fix = p.fixedIn?.let { "${esc(p.version)} → ${esc(it)}" } ?: "${esc(p.version)}, no fix"
            "<tr><td>$name</td><td align=\"right\">&nbsp;&nbsp;${p.count}&nbsp;&nbsp;</td><td>$fix</td></tr>"
        }
        val rest = summary.packages.size - MAX_PACKAGES
        val more = if (rest > 0) "<tr><td>+$rest more</td></tr>" else ""
        blocks += "<b>⚠ ${esc(headline)}</b><table cellpadding=\"1\" cellspacing=\"0\">$rows$more</table>"
    }
    if (summary.notes.isNotEmpty()) blocks += summary.notes.joinToString("<br>") { esc(it) }
    usage?.let { blocks += esc(formatUsageHover(it)) }
    return "<html>${blocks.joinToString("<hr>")}</html>"
}
