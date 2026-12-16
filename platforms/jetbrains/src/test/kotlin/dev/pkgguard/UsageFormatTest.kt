package dev.pkgguard

import com.google.gson.Gson
import org.junit.Assert.assertEquals
import org.junit.Test

class UsageFormatTest {
    private val gson = Gson()

    @Test
    fun `importUsage reply decodes into ImportUsageResponse`() {
        val json = """{"usage":{"/repo/package.json":{"lodash":{"files":2,"devOnly":false,"tag":"imported in 2 files"},"vitest":{"files":1,"devOnly":true,"tag":"dev-only"},"chalk":{"files":0,"devOnly":false,"unknown":true,"tag":"usage unknown"}}},"incomplete":true}"""
        val decoded = gson.fromJson(json, ImportUsageResponse::class.java)
        assertEquals(true, decoded.incomplete)
        assertEquals(DepUsage(2, false, null, "imported in 2 files"), decoded.usage["/repo/package.json"]?.get("lodash"))
        assertEquals(DepUsage(1, true, null, "dev-only"), decoded.usage["/repo/package.json"]?.get("vitest"))
        assertEquals(DepUsage(0, false, true, "usage unknown"), decoded.usage["/repo/package.json"]?.get("chalk"))
    }

    @Test
    fun `formatUsageHover shows file count for dev-only and handles unknown`() {
        assertEquals("usage unknown", formatUsageHover(DepUsage(0, false, true, "usage unknown")))
        assertEquals("not imported", formatUsageHover(DepUsage(0, false, null, "not imported")))
        assertEquals("dev-only (1 file)", formatUsageHover(DepUsage(1, true, null, "dev-only")))
        assertEquals("dev-only (3 files)", formatUsageHover(DepUsage(3, true, null, "dev-only")))
        assertEquals("imported in 2 files", formatUsageHover(DepUsage(2, false, null, "imported in 2 files")))
    }

    @Test
    fun `formatDepTooltip includes installed version, usage tag and findings`() {
        val entry = Entry("lodash", "^4.17.0", "dependencies", 0, 0, 0, 0, 0)
        val finding = Finding("vuln", entry, "error", "lodash has 1 known vulnerability", inline = "1 vulnerability")
        val tooltip = formatDepTooltip("lodash", "^4.17.0", "4.17.21", DepUsage(1, true, null, "dev-only"), listOf(finding))
        assertEquals("lodash ^4.17.0 — installed 4.17.21 — dev-only (1 file)\n\nlodash has 1 known vulnerability", tooltip)
    }
}
