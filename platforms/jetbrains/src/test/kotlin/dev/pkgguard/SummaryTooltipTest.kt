package dev.pkgguard

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SummaryTooltipTest {
    private fun pkg(name: String, fixedIn: String? = "2.0.0", url: String? = null) = VulnerablePackage(name, "1.0.0", 1, fixedIn, url)

    @Test
    fun listsPackagesNotesAndUsage() {
        val html = summaryTooltip(
            LineSummary(2, "request", "warning", "⚠ 2 vulnerabilities, deprecated", "⚠ 2 | deprecated", "2 vulnerabilities (1 direct, 1 transitive)", listOf(pkg("qs", url = "https://osv.dev/x"), pkg("request", fixedIn = null)), listOf("deprecated: use <fetch>")),
            "^2.88.2",
            DepUsage(1, false, null, "imported in 1 file"),
        )
        assertTrue(html, html.contains("<a href=\"#pkgguard/https://osv.dev/x\">qs</a>"))
        assertTrue(html, html.contains("1.0.0 → 2.0.0"))
        assertTrue(html, html.contains("1.0.0, no fix"))
        assertTrue("text from the registry is escaped", html.contains("use &lt;fetch&gt;"))
        assertTrue(html, html.contains("imported in 1 file"))
    }

    @Test
    fun capsTheListAndIgnoresUnsafeLinks() {
        val html = summaryTooltip(LineSummary(2, "p", "error", "⚠ 7 vulnerabilities", "⚠ 7", "7 vulnerabilities (7 transitive)", List(7) { pkg("d$it", url = "javascript:x") }), "1", null)
        assertFalse(html.contains("href"))
        assertFalse(html.contains("d5"))
        assertTrue(html.contains("+2 more"))
        assertEquals(1, Regex("<hr>").findAll(html).count())
    }
}
