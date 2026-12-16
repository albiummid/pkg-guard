package dev.pkgguard

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import org.junit.Assert.assertEquals
import org.junit.Test

class UsageFormatTest {
    private val gson = Gson()

    @Test
    fun `importUsage reply decodes into DepUsage map`() {
        val json = """{"/repo/package.json":{"lodash":{"files":2,"devOnly":false,"tag":"imported in 2 files"},"vitest":{"files":1,"devOnly":true,"tag":"dev-only"}}}"""
        val decoded: Map<String, Map<String, DepUsage>> = gson.fromJson(
            json,
            object : TypeToken<Map<String, Map<String, DepUsage>>>() {}.type,
        )
        assertEquals(DepUsage(2, false, "imported in 2 files"), decoded["/repo/package.json"]?.get("lodash"))
        assertEquals(DepUsage(1, true, "dev-only"), decoded["/repo/package.json"]?.get("vitest"))
    }

    @Test
    fun `formatUsageHover shows file count for dev-only and imported dependencies`() {
        assertEquals("not imported", formatUsageHover(DepUsage(0, false, "not imported")))
        assertEquals("dev-only (1 file)", formatUsageHover(DepUsage(1, true, "dev-only")))
        assertEquals("dev-only (3 files)", formatUsageHover(DepUsage(3, true, "dev-only")))
        assertEquals("imported in 2 files", formatUsageHover(DepUsage(2, false, "imported in 2 files")))
    }

    @Test
    fun `formatDepTooltip includes installed version, usage tag and findings`() {
        val entry = Entry("lodash", "^4.17.0", "dependencies", 0, 0, 0, 0, 0)
        val finding = Finding("vuln", entry, "error", "lodash has 1 known vulnerability")
        val tooltip = formatDepTooltip("lodash", "^4.17.0", "4.17.21", DepUsage(1, true, "dev-only"), listOf(finding))
        assertEquals("lodash ^4.17.0 — installed 4.17.21 — dev-only (1 file)\n\nlodash has 1 known vulnerability", tooltip)
    }
}
