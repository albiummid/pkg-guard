package dev.pkgguard.ui

import com.intellij.driver.sdk.waitFor
import dev.pkgguard.ui.harness.MockServer
import dev.pkgguard.ui.harness.PkgGuardIde
import dev.pkgguard.ui.harness.Repo
import dev.pkgguard.ui.harness.SandboxProject
import dev.pkgguard.ui.harness.Showcase
import dev.pkgguard.ui.harness.Showcases
import dev.pkgguard.ui.harness.applyIntention
import dev.pkgguard.ui.harness.documentText
import dev.pkgguard.ui.harness.openProjectFile
import dev.pkgguard.ui.harness.waitForHighlights
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.TestFactory
import kotlin.time.Duration.Companion.seconds

/**
 * Every showcase of scripts/showcases.json in a real IDE against the mock server: its ecosystem turned on, the Findings annotated on
 * the manifest and one Alt+Enter Update applied to it.
 */
class ShowcaseE2ETest {
    private fun String.lf() = replace("\r\n", "\n")

    @TestFactory
    fun showcases(): List<DynamicTest> = Showcases.all.map { DynamicTest.dynamicTest(it.id) { run(it) } }

    private fun run(showcase: Showcase) {
        val fixture = Repo.mockFixture(showcase.fixture)
        val expected = Showcases.findings.getValue(showcase.id)
        val fix = Showcases.fixes.getValue(showcase.id)
        MockServer.start(fixture).use { mock ->
            SandboxProject.fromFixture(fixture, name = showcase.projectName, ecosystems = listOf(showcase.ecosystem)).use { project ->
                val manifest = project.ideaPath(showcase.manifest)
                PkgGuardIde.run("showcase-${showcase.id.replace('.', '-')}", project, mock) { driver ->
                    driver.openProjectFile(showcase.manifest)
                    driver.waitForHighlights(manifest, what = "the Findings of ${showcase.id}: $expected") { all ->
                        expected.all { e -> all.any { it.line == e.line && it.severity == e.severity && it.description.contains(e.text) } }
                    }

                    val before = project.read(showcase.manifest).lf()
                    val after = before.split("\n").toMutableList().also { it[fix.line] = fix.newLine }.joinToString("\n")
                    assertNotEquals(before, after)
                    // column 10 is inside every dependency line's annotated range, tabs included
                    driver.applyIntention(fix.line, 10, fix.title)
                    waitFor(30.seconds, 1.seconds, "${fix.title} in the editor") { driver.documentText(manifest).lf() == after }
                    waitFor(30.seconds, 1.seconds, "${showcase.manifest} saved") { project.read(showcase.manifest).lf() == after }
                    assertEquals(after, project.read(showcase.manifest).lf())
                }
            }
            assertEquals(emptyList<String>(), mock.misses)
            assertTrue(mock.requests.any { "/registry/" in it }, "the scan never asked the mock registry: ${mock.requests}")
        }
    }
}
