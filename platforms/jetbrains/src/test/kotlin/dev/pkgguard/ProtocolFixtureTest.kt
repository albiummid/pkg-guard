package dev.pkgguard

import com.google.gson.Gson
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The golden sidecar replies in src/test/fixtures/protocol (R1.5 of docs/specs/2026-12-openidea-plugin.md), which the core
 * tests compare against the real sidecar and the Rust client deserializes too. A file's stem names its type in
 * src/types/protocol.ts. Decoded with a plain Gson, exactly as SidecarClient does.
 */
class ProtocolFixtureTest {
    private val gson = Gson()

    /** Gradle runs the tests in platforms/jetbrains; walk up to the directory that holds the fixtures, wherever that is. */
    private fun fixtureDir(): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, "src/test/fixtures/protocol")
            if (candidate.isDirectory) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("src/test/fixtures/protocol not found above ${File("").absolutePath}")
    }

    private fun read(stem: String): String = File(fixtureDir(), "$stem.json").readText(Charsets.UTF_8)

    /** Stem -> the Kotlin type the client decodes it into. A new fixture file without an entry here fails the test below. */
    private val types: Map<String, Class<*>> = mapOf(
        "scan" to ScanResponse::class.java,
        "compat" to CompatResponse::class.java,
    )

    @Test
    fun `every fixture file has a Kotlin type to decode into`() {
        val stems = fixtureDir().listFiles { f -> f.extension == "json" }!!.map { it.nameWithoutExtension }.sorted()
        assertTrue("no fixtures found", stems.isNotEmpty())
        assertEquals("fixture stems without a mapping in ProtocolFixtureTest", types.keys.sorted(), stems)
    }

    @Test
    fun `scan fixture decodes into ScanResponse`() {
        val scan = gson.fromJson(read("scan"), ScanResponse::class.java)
        assertEquals("npm", scan.ecosystem)
        assertEquals(listOf("left", "right"), scan.entries.map { it.name })
        assertEquals(mapOf("left" to "1.0.0", "right" to "2.0.0"), scan.installed)
        assertTrue(scan.findings.isNotEmpty())
        assertEquals("transitive", scan.findings.first().kind)
    }

    @Test
    fun `compat fixture decodes into CompatResponse`() {
        val compat = gson.fromJson(read("compat"), CompatResponse::class.java)
        assertEquals(1, compat.issues.size)
        assertEquals("error", compat.issues[0].level)
        assertEquals(listOf(CompanionUpdate("right", "2.0.0", "3.0.0", "peer left ^1.0.0")), compat.companions)
        assertTrue(compat.text.startsWith("left 1.0.0"))
    }
}
