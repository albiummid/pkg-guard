package dev.pkgguard.ui.media

import com.intellij.driver.client.Driver
import com.intellij.driver.model.OnDispatcher
import com.intellij.driver.sdk.getToolWindow
import com.intellij.driver.sdk.ui.components.ideFrame
import com.intellij.driver.sdk.waitFor
import dev.pkgguard.ui.harness.MockServer
import dev.pkgguard.ui.harness.PkgGuardIde
import dev.pkgguard.ui.harness.Repo
import dev.pkgguard.ui.harness.SandboxProject
import dev.pkgguard.ui.harness.applyIntention
import dev.pkgguard.ui.harness.documentText
import dev.pkgguard.ui.harness.expandPkgGuardSections
import dev.pkgguard.ui.harness.openProjectFile
import dev.pkgguard.ui.harness.showIntentions
import dev.pkgguard.ui.harness.waitForHighlights
import dev.pkgguard.ui.harness.waitForPopupItem
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import java.awt.Point
import java.nio.file.Path
import kotlin.io.path.writeText
import kotlin.time.Duration.Companion.seconds

/**
 * The JetBrains media story for `pnpm cli media capture jetbrains [eco]` (see docs/media/README.md). It drives the sandbox IDE of
 * the end-to-end harness on an ecosystem's showcase project, answered by the mock server, in a window of
 * [MediaIdeConfig.WIDTH] × [MediaIdeConfig.HEIGHT], once per theme, and writes `jetbrains-<eco>-<shot>-<theme>.png`:
 *
 * 1. `editor`: the manifest with its annotations;
 * 2. `quickfix`: the Alt+Enter popup on the direct Vulnerability, with its Update Fix;
 * 3. `toolwindow` (npm only, as the tool window lists package.json projects): the manifest and the Pkg Guard tool window,
 *    with Needs attention and the dependencies open;
 *
 * then applies the Update. The GIF `tour` (in the GIF theme only) shows the three shots and the applied Fix.
 *
 * It runs only when the capture command sets `pkgguard.media.out`; a plain `./gradlew testUi` skips it.
 */
class MediaCapture {
    @Test
    fun `capture the media story`() {
        val options = MediaOptions.from()
        assumeTrue(options != null, "no media capture asked for (pkgguard.media.out is not set)")
        capture(options!!)
    }

    private fun capture(o: MediaOptions) {
        val fixture = Repo.mockFixture(o.fixture)
        for (theme in o.themes) {
            println("\n== jetbrains ${o.eco}, ${theme.id} theme (IDE ${PkgGuardIde.ideVersion}) ==")
            MockServer.start(fixture).use { mock ->
                // a fresh copy per theme, as the story applies a Fix to it; at the same path on every run, which the IDE shows
                val parent = Path.of(System.getProperty("java.io.tmpdir"), "pkg-guard-media")
                parent.toFile().deleteRecursively()
                SandboxProject.fromFixture(fixture, name = o.projectName, parent = parent, ecosystems = listOf(o.ecosystem)).use { project ->
                    project.dir.resolve(".idea/workspace.xml").writeText(MediaIdeConfig.WORKSPACE_XML)
                    val framesDir = if (theme == o.gifTheme) o.framesDir else null
                    PkgGuardIde.run("media-${o.eco}-${theme.id}", project, mock, configure = { MediaIdeConfig.configure(this, theme) }) { driver ->
                        val cam = Camera(driver, o.outDir, framesDir, o.prefix, theme)
                        try {
                            story(driver, project, o, cam)
                            check(mock.misses.isEmpty()) { "The mock server had no recording for: ${mock.misses.joinToString()}" }
                        } catch (e: Throwable) {
                            val shot = Repo.root.resolve("platforms/jetbrains/build/media/${o.prefix}-${theme.id}-failure.png")
                            runCatching { Camera.writePng(Camera.grab(driver), shot) }.onSuccess { System.err.println("Screenshot of the failure: $shot") }
                            throw e
                        }
                    }
                }
            }
        }
    }

    private fun story(driver: Driver, project: SandboxProject, o: MediaOptions, cam: Camera) {
        val manifest = project.ideaPath(o.manifest)
        val lines = project.read(o.manifest).lines()
        // the line that declares it, as a whole word, in any manifest format
        val declaring = Regex("""(^|[\s"'])${Regex.escape(o.dependency)}($|[\s"'=:<>~!])""", RegexOption.IGNORE_CASE)
        val line = lines.indexOfFirst { declaring.containsMatchIn(it) }
        check(line >= 0) { "${o.dependency} is not in ${o.manifest}" }
        // the caret goes inside the dependency's name
        val column = lines[line].indexOf(o.dependency, ignoreCase = true) + 1
        val fixTitle = "Update ${o.dependency} to"

        driver.ideFrame { resize(MediaIdeConfig.WIDTH, MediaIdeConfig.HEIGHT) }
        driver.withContext(OnDispatcher.EDT) { driver.getToolWindow("Project").hide() }
        driver.openProjectFile(o.manifest)
        driver.waitForHighlights(manifest, what = "the Findings of ${o.dependency}") { hs -> hs.any { it.line == line && o.dependency in it.description } }
        // The error stripe can keep marks it placed while the window was still settling, a pixel off from run to run;
        // a change of size makes it place them again.
        driver.ideFrame { resize(MediaIdeConfig.WIDTH, MediaIdeConfig.HEIGHT - 40) }
        settle(1000)
        driver.ideFrame { resize(MediaIdeConfig.WIDTH, MediaIdeConfig.HEIGHT) }
        calm(driver)
        settle(1500)
        cam.shot("editor", "tour", 2500)

        driver.showIntentions(line, column)
        driver.waitForPopupItem(fixTitle)
        settle(600)
        cam.shot("quickfix", "tour", 2500)
        driver.ideFrame { keyboard { escape() } }

        if (o.ecosystem == "npm") {
            driver.expandPkgGuardSections(o.manifest, "Needs attention", "dependencies (")
            calm(driver)
            settle(1500)
            cam.shot("toolwindow", "tour", 3000)
            driver.openProjectFile(o.manifest)
        }

        driver.applyIntention(line, column, fixTitle)
        // Findings are about the installed version, which the lockfile still has, so the edited line is what shows the Fix
        val before = lines[line].trim()
        waitFor(30.seconds, 1.seconds, "the ${o.dependency} Update in the editor") { before !in driver.documentText(manifest) }
        calm(driver)
        settle(1500)
        cam.frame("tour", 3000)
    }

    /** Moves the mouse to an empty spot of the main toolbar, so no hover or tooltip shows. */
    private fun calm(driver: Driver) {
        driver.ideFrame { moveMouse(Point(component.width / 2, 10)) }
    }

    private fun settle(ms: Long) = Thread.sleep(ms)
}
