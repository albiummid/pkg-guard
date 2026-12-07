package dev.pkgguard

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AttentionTest {
    private fun entry(name: String, section: String = "dependencies") = Entry(name, "^1.0.0", section, 0, 0, 0, 0, 0)
    private fun finding(kind: String, e: Entry, level: String = "warning") = Finding(kind, e, level, "m", inline = "i")

    @Test
    fun `lists dependencies with a vulnerability, transitive vulnerability, deprecation or unsynced install`() {
        val es = listOf("a", "b", "c", "d", "e").map { entry(it) }
        val fs = listOf(finding("vuln", es[0]), finding("transitive", es[1]), finding("deprecated", es[2]), finding("unsynced", es[3]))
        val res = needsAttention(es, fs)
        assertEquals(es.take(4), res.entries)
        assertEquals(AttentionCounts(vuln = 1, transitive = 1, deprecated = 1, unsynced = 1), res.counts)
    }

    @Test
    fun `updates and stale ranges alone do not need attention`() {
        val es = listOf(entry("a"), entry("b"))
        val res = needsAttention(es, listOf(finding("outdated", es[0], "info"), finding("stale", es[1], "info")))
        assertTrue(res.entries.isEmpty())
        assertEquals(AttentionCounts(), res.counts)
    }

    @Test
    fun `no actionable findings gives an empty result`() {
        val res = needsAttention(listOf(entry("a")), emptyList())
        assertTrue(res.entries.isEmpty())
        assertEquals(AttentionCounts(), res.counts)
    }

    @Test
    fun `sorts by finding kind then severity level, preserving declaration order on ties`() {
        val outdated = entry("outdated")
        val stale = entry("stale")
        val unsynced = entry("unsynced")
        val deprecated = entry("deprecated")
        val vulnWarn1 = entry("vulnWarn1")
        val clean = entry("clean")
        val transitive = entry("transitive")
        val vulnErr = entry("vulnErr")
        val vulnWarn2 = entry("vulnWarn2")
        val vulnInfo = entry("vulnInfo")

        val es = listOf(outdated, stale, unsynced, deprecated, vulnWarn1, clean, transitive, vulnErr, vulnWarn2, vulnInfo)
        val fs = listOf(
            finding("outdated", outdated, "info"),
            finding("stale", stale, "info"),
            finding("unsynced", unsynced, "warning"),
            finding("deprecated", deprecated, "warning"),
            finding("vuln", vulnWarn1, "warning"),
            finding("transitive", transitive, "warning"),
            finding("vuln", vulnErr, "error"),
            finding("vuln", vulnWarn2, "warning"),
            finding("vuln", vulnInfo, "info"),
        )

        val res = needsAttention(es, fs)
        assertEquals(listOf(vulnErr, vulnWarn1, vulnWarn2, vulnInfo, transitive, deprecated, unsynced), res.entries)
        assertEquals(AttentionCounts(vuln = 4, transitive = 1, deprecated = 1, unsynced = 1), res.counts)
        assertEquals(res.entries.size, res.counts.vuln + res.counts.transitive + res.counts.deprecated + res.counts.unsynced)
    }

    @Test
    fun `a dependency with several findings is listed once, placed and counted by its most serious finding`() {
        val a = entry("a")
        val b = entry("b")
        val c = entry("c")
        val es = listOf(a, b, c)
        val fs = listOf(
            finding("deprecated", a, "warning"),
            finding("outdated", a, "info"),
            finding("unsynced", b, "warning"),
            finding("vuln", b, "error"),
            finding("unsynced", c, "warning"),
            finding("transitive", c, "warning"),
        )
        val res = needsAttention(es, fs)
        assertEquals(listOf(b, c, a), res.entries)
        assertEquals(AttentionCounts(vuln = 1, transitive = 1, deprecated = 1, unsynced = 0), res.counts)
        assertEquals(res.entries.size, res.counts.vuln + res.counts.transitive + res.counts.deprecated + res.counts.unsynced)
    }

    @Test
    fun `same name in two sections is treated as two dependencies`() {
        val a = entry("a", "dependencies")
        val aDev = entry("a", "devDependencies")
        val res = needsAttention(
            listOf(a, aDev),
            listOf(
                finding("deprecated", a, "warning"),
                finding("unsynced", aDev, "warning"),
                finding("vuln", aDev, "error"),
            ),
        )
        assertEquals(listOf(aDev, a), res.entries)
        assertEquals(AttentionCounts(vuln = 1, transitive = 0, deprecated = 1, unsynced = 0), res.counts)
        assertEquals(res.entries.size, res.counts.vuln + res.counts.transitive + res.counts.deprecated + res.counts.unsynced)
    }

    @Test
    fun `formats attention summary omitting zero kinds`() {
        val es = listOf("v1", "v2", "d1", "u1", "u2").map { entry(it) }
        val fs = listOf(
            finding("vuln", es[0], "error"),
            finding("vuln", es[1], "warning"),
            finding("deprecated", es[2], "warning"),
            finding("unsynced", es[3], "warning"),
            finding("unsynced", es[4], "warning"),
        )
        assertEquals("5 · 2 vulnerable · 1 deprecated · 2 out of sync", attentionSummary(needsAttention(es, fs)))
    }
}
