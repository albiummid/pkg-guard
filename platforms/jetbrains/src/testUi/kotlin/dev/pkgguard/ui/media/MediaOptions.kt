package dev.pkgguard.ui.media

import java.nio.file.Path

/**
 * What `pnpm cli media capture jetbrains` asks for. `platforms/jetbrains/scripts/media.js` passes it to Gradle as
 * `-Dpkgguard.media.<key>=…` system properties, and the `testUi` task hands every `pkgguard.media.*` property on to the test JVM.
 *
 * The showcase (the mock fixture, the name its project opens as, its manifest, ecosystem and the dependency whose Fix the
 * story shows) comes from `scripts/showcases.json`, so the ecosystems are listed in one place for every IDE.
 */
data class MediaOptions(
    val eco: String,
    val fixture: String,
    val projectName: String,
    val manifest: String,
    val ecosystem: String,
    /** The dependency whose Update the story shows. */
    val dependency: String,
    val themes: List<MediaTheme>,
    val outDir: Path,
    /** Where the GIF frames go (`<framesDir>/jetbrains-<eco>-<gif>/<n>-<ms>.png`), or null when no GIFs are made. */
    val framesDir: Path?,
    val gifTheme: MediaTheme,
) {
    /** Screenshots are named `<prefix>-<shot>-<theme>.png`, GIF frame folders `<prefix>-<gif>`. */
    val prefix: String get() = "jetbrains-$eco"

    companion object {
        const val PREFIX = "pkgguard.media."

        /** The options from [property] (by default the system properties), or null when no capture was asked for (no `out`). */
        fun from(property: (String) -> String? = System::getProperty): MediaOptions? {
            fun value(key: String) = property(PREFIX + key)?.takeIf { it.isNotBlank() }
            fun required(key: String) = value(key) ?: error("$PREFIX$key is not set; run the capture with `pnpm cli media capture jetbrains`")
            val out = value("out") ?: return null
            return MediaOptions(
                eco = required("eco"),
                fixture = required("fixture"),
                projectName = required("projectName"),
                manifest = required("manifest"),
                ecosystem = required("ecosystem"),
                dependency = required("dependency"),
                themes = (value("themes") ?: "light,dark").split(',').map { MediaTheme.of(it.trim()) },
                outDir = Path.of(out),
                framesDir = value("frames")?.let { Path.of(it) },
                gifTheme = MediaTheme.of(value("gifTheme") ?: "dark"),
            )
        }
    }
}
