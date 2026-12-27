package dev.pkgguard.ui.media

import com.intellij.ide.starter.ide.IDETestContext
import java.nio.file.Path
import kotlin.io.path.createDirectories
import kotlin.io.path.exists
import kotlin.io.path.readText
import kotlin.io.path.writeText

/**
 * A theme the media is captured in: the New UI theme of the IDE (`themeId`) and its matching editor color scheme. Both are written
 * into the IDE's config before it starts, so the first frame is already in the theme.
 */
enum class MediaTheme(val id: String, val lafThemeId: String, val colorScheme: String) {
    LIGHT("light", "ExperimentalLight", "Light"),
    DARK("dark", "ExperimentalDark", "Dark");

    companion object {
        fun of(id: String): MediaTheme = entries.firstOrNull { it.id == id } ?: error("no media theme \"$id\"; themes: ${entries.joinToString { it.id }}")
    }
}

/**
 * The IDE settings that keep screenshots the same from run to run: theme, editor font, no caret blinking, a scale of 1, and
 * nothing that comes and goes on its own (notification balloons, the memory indicator, the JSON schema widget,
 * which names the schema only once it has been downloaded).
 */
object MediaIdeConfig {
    /** The window's size, in pixels, as the VS Code media. */
    const val WIDTH = 1280
    const val HEIGHT = 800

    /** The files of the `options` folder of the IDE's config folder for [theme], by file name. */
    fun files(theme: MediaTheme): Map<String, String> = mapOf(
        "laf.xml" to """
            <application>
              <component name="LafManager" autodetect="false">
                <laf themeId="${theme.lafThemeId}" />
              </component>
            </application>
        """.trimIndent(),
        "colors.scheme.xml" to """
            <application>
              <component name="EditorColorsManagerImpl">
                <global_color_scheme name="${theme.colorScheme}" />
              </component>
            </application>
        """.trimIndent(),
        // JetBrains Mono ships with the IDE, so the editor font is the same on every machine
        "editor-font.xml" to """
            <application>
              <component name="DefaultFont">
                <option name="VERSION" value="1" />
                <option name="FONT_SIZE" value="14" />
                <option name="FONT_SIZE_2D" value="14.0" />
                <option name="FONT_FAMILY" value="JetBrains Mono" />
                <option name="LINE_SPACING" value="1.2" />
              </component>
            </application>
        """.trimIndent(),
        // balloons such as "launched with a script launcher" would cover the shot
        "notifications.xml" to """
            <application>
              <component name="NotificationConfiguration" showBalloons="false" />
            </application>
        """.trimIndent(),
        // the memory indicator shows a different number every time, and the schema widget changes as schemas load
        "ide.general.xml" to """
            <application>
              <component name="StatusBar">
                <option name="widgets">
                  <map>
                    <entry key="Memory" value="false" />
                    <entry key="JSONSchemaSelector" value="false" />
                  </map>
                </option>
              </component>
            </application>
        """.trimIndent(),
        "editor.xml" to """
            <application>
              <component name="EditorSettings">
                <option name="IS_CARET_BLINKING" value="false" />
              </component>
            </application>
        """.trimIndent(),
    )

    /** Writes [files] into `<configDir>/options`. */
    fun write(configDir: Path, theme: MediaTheme) {
        val options = configDir.resolve("options").createDirectories()
        for ((name, xml) in files(theme)) {
            val file = options.resolve(name)
            // IDE Starter may already have written settings of its own into the file: add ours to them
            val old = if (file.exists()) file.readText() else ""
            val text = if ("</application>" in old) old.replace("</application>", xml.substringAfter("<application>").substringBeforeLast("</application>").trim('\n') + "\n</application>") else xml + "\n"
            file.writeText(text)
        }
    }

    /** The `.idea/workspace.xml` of a media project: the header colour, which the IDE otherwise picks anew for every copy. */
    val WORKSPACE_XML = """
        <?xml version="1.0" encoding="UTF-8"?>
        <project version="4">
          <component name="ProjectColorInfo">{
          &quot;associatedIndex&quot;: 0
        }</component>
        </project>
    """.trimIndent()

    /** Applies the media settings for [theme] to a Starter context, before the IDE starts. */
    fun configure(ctx: IDETestContext, theme: MediaTheme) {
        write(ctx.paths.configDir, theme)
        ctx.applyVMOptionsPatch {
            addSystemProperty("sun.java2d.uiScale", "1.0")
        }
    }
}
