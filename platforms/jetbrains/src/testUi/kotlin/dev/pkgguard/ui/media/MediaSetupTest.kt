package dev.pkgguard.ui.media

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import dev.pkgguard.ui.harness.Repo
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.awt.image.BufferedImage
import java.nio.file.Files
import java.nio.file.Path
import javax.imageio.ImageIO

/** The parts of the media capture that start no IDE. */
class MediaSetupTest {
    /** `scripts/showcases.json`, the showcase of each ecosystem that platforms/jetbrains/scripts/media.js passes on as properties. */
    private val showcases: Map<String, Map<String, String>> = Gson().fromJson(
        Files.readString(Repo.root.resolve("scripts/showcases.json")),
        object : TypeToken<Map<String, Map<String, String>>>() {}.type,
    )

    /** The properties media.js sets for `eco`, as `-Dpkgguard.media.<key>`. */
    private fun propsFor(eco: String): Map<String, String> {
        val s = showcases.getValue(eco)
        return mapOf("out" to "/tmp/media", "eco" to eco, "fixture" to s.getValue("fixture"), "projectName" to s.getValue("projectName"), "manifest" to s.getValue("manifest"), "ecosystem" to s.getValue("ecosystem"), "dependency" to s.getValue("vulnerable").ifEmpty { s.getValue("compat") })
            .mapKeys { MediaOptions.PREFIX + it.key }
    }

    private val props = propsFor("npm")

    @Test
    fun `the options come from the pkgguard media properties, and are absent without an output folder`() {
        assertNull(MediaOptions.from { null })
        val o = MediaOptions.from { props[it] }!!
        assertEquals("jetbrains-npm", o.prefix)
        assertEquals(listOf(MediaTheme.LIGHT, MediaTheme.DARK), o.themes)
        assertEquals(MediaTheme.DARK, o.gifTheme)
        assertNull(o.framesDir)
        val dark = MediaOptions.from { (props + mapOf("pkgguard.media.themes" to "dark", "pkgguard.media.frames" to "/tmp/frames"))[it] }!!
        assertEquals(listOf(MediaTheme.DARK), dark.themes)
        assertEquals(Path.of("/tmp/frames"), dark.framesDir)
        assertThrows<IllegalStateException> { MediaOptions.from { (props - "pkgguard.media.fixture")[it] } }
        assertThrows<IllegalStateException> { MediaOptions.from { (props + mapOf("pkgguard.media.themes" to "sepia"))[it] } }
    }

    @Test
    fun `the showcase fixture of every ecosystem in showcases json exists`() {
        assertTrue(showcases.isNotEmpty())
        for (eco in showcases.filterValues { it["media"] == "yes" }.keys) {
            val o = MediaOptions.from { propsFor(eco)[it] }!!
            val manifest = Repo.mockFixture(o.fixture).resolve("project").resolve(o.manifest)
            assertTrue(Files.exists(manifest), "$manifest")
            assertTrue(Files.readString(manifest).contains(o.dependency, ignoreCase = true), "${o.dependency} in $manifest")
        }
    }

    @Test
    fun `each theme writes its look and feel and editor color scheme into the IDE config`() {
        for (theme in MediaTheme.entries) {
            val config = Files.createTempDirectory("pkg-guard-media-config-")
            MediaIdeConfig.write(config, theme)
            val laf = Files.readString(config.resolve("options/laf.xml"))
            assertTrue(laf.contains("autodetect=\"false\"") && laf.contains("themeId=\"${theme.lafThemeId}\""), laf)
            assertTrue(Files.readString(config.resolve("options/colors.scheme.xml")).contains("<global_color_scheme name=\"${theme.colorScheme}\" />"))
            assertTrue(Files.readString(config.resolve("options/editor-font.xml")).contains("JetBrains Mono"))
        }
    }

    @Test
    fun `shots and GIF frames are named as scripts media js reads them`() {
        assertEquals("jetbrains-npm-editor-light.png", Camera.shotName("jetbrains-npm", "editor", MediaTheme.LIGHT))
        assertEquals("007-2500.png", Camera.frameName(7, 2500))
        val file = Files.createTempDirectory("pkg-guard-media-png-").resolve("a/b.png")
        Camera.writePng(BufferedImage(4, 3, BufferedImage.TYPE_INT_RGB), file)
        val read = ImageIO.read(file.toFile())
        assertEquals(4, read.width)
        assertEquals(3, read.height)
    }
}
