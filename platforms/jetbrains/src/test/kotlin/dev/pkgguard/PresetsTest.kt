package dev.pkgguard

import org.junit.Assert.assertEquals
import org.junit.Test

class PresetsTest {
    private val quiet = Presets.Values(minSeverity = "high", enableOutdated = false, showMajorUpdates = false, checkSync = false)
    private val balanced = Presets.Values(minSeverity = "moderate", enableOutdated = true, showMajorUpdates = false, checkSync = true)
    private val strict = Presets.Values(minSeverity = "low", enableOutdated = true, showMajorUpdates = true, checkSync = true)

    @Test
    fun `each preset maps to its documented values`() {
        assertEquals(quiet, Presets.resolve("quiet", null, null, null, null))
        assertEquals(balanced, Presets.resolve("balanced", null, null, null, null))
        assertEquals(strict, Presets.resolve("strict", null, null, null, null))
    }

    @Test
    fun `no preset or an unknown one is strict, the default`() {
        assertEquals(strict, Presets.resolve(null, null, null, null, null))
        assertEquals(strict, Presets.resolve("loud", null, null, null, null))
        assertEquals("strict", Presets.DEFAULT)
    }

    @Test
    fun `an explicit setting overrides the preset for that option only`() {
        assertEquals(
            Presets.Values(minSeverity = "low", enableOutdated = false, showMajorUpdates = false, checkSync = false),
            Presets.resolve("quiet", "low", null, null, null),
        )
        assertEquals(
            Presets.Values(minSeverity = "moderate", enableOutdated = true, showMajorUpdates = true, checkSync = true),
            Presets.resolve("balanced", null, null, true, null),
        )
    }

    @Test
    fun `an explicit false still overrides a preset that is on`() {
        assertEquals(false, Presets.resolve("strict", null, null, null, false).checkSync)
        assertEquals(true, Presets.resolve("quiet", null, true, null, null).enableOutdated)
    }

    @Test
    fun `the names are the three presets in order`() {
        assertEquals(listOf("quiet", "balanced", "strict"), Presets.names)
    }
}
