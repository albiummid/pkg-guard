package dev.pkgguard.ui.media

import com.intellij.driver.client.Driver
import com.intellij.driver.sdk.ui.components.ideFrame
import java.awt.image.BufferedImage
import java.nio.file.Path
import javax.imageio.ImageIO
import kotlin.io.path.createDirectories

/**
 * Screenshots of the IDE window, as PNG shots and GIF frames, named as `scripts/media.js` expects:
 * `<outDir>/<prefix>-<shot>-<theme>.png` and `<framesDir>/<prefix>-<gif>/<n>-<ms>.png`. [framesDir] is null when no GIFs are
 * recorded in this theme.
 */
class Camera(private val driver: Driver, private val outDir: Path, private val framesDir: Path?, private val prefix: String, private val theme: MediaTheme) {
    private val counters = mutableMapOf<String, Int>()

    /** Writes `<prefix>-<shot>-<theme>.png` and adds it to [gif] as a frame shown for [ms]. */
    fun shot(shot: String, gif: String?, ms: Int = 2500) {
        val image = grab(driver)
        writePng(image, outDir.resolve(shotName(prefix, shot, theme)))
        if (gif != null) write(gif, image, ms)
    }

    /** Adds the current window to [gif] as a frame shown for [ms] (a no-op when no GIFs are recorded). */
    fun frame(gif: String, ms: Int = 1200) {
        if (framesDir != null) write(gif, grab(driver), ms)
    }

    private fun write(gif: String, image: BufferedImage, ms: Int) {
        val dir = framesDir ?: return
        val n = (counters[gif] ?: -1) + 1
        counters[gif] = n
        writePng(image, dir.resolve("$prefix-$gif").createDirectories().resolve(frameName(n, ms)))
    }

    companion object {
        fun shotName(prefix: String, shot: String, theme: MediaTheme) = "$prefix-$shot-${theme.id}.png"

        fun frameName(n: Int, ms: Int) = "${n.toString().padStart(3, '0')}-$ms.png"

        /** The IDE window as it is on screen, popups over it included. */
        fun grab(driver: Driver): BufferedImage {
            var image: BufferedImage? = null
            driver.ideFrame { image = getScreenshot() }
            return image ?: error("no screenshot of the IDE window")
        }

        fun writePng(image: BufferedImage, file: Path) {
            file.parent.createDirectories()
            check(ImageIO.write(image, "png", file.toFile())) { "no PNG writer for $file" }
        }
    }
}
