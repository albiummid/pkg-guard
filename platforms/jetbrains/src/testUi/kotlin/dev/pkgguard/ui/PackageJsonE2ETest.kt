package dev.pkgguard.ui

import com.intellij.driver.sdk.waitFor
import dev.pkgguard.ui.harness.Highlight
import dev.pkgguard.ui.harness.MockServer
import dev.pkgguard.ui.harness.PkgGuardIde
import dev.pkgguard.ui.harness.Repo
import dev.pkgguard.ui.harness.SandboxProject
import dev.pkgguard.ui.harness.applyIntention
import dev.pkgguard.ui.harness.documentText
import dev.pkgguard.ui.harness.openProjectFile
import dev.pkgguard.ui.harness.pkgGuardToolWindowRows
import dev.pkgguard.ui.harness.waitForHighlights
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.time.Duration.Companion.seconds

/**
 * The plugin end to end in a real IDE: the npm fixture of the mock server (src/test/fixtures/mock/npm), opened in a sandbox IDE whose
 * scanner reaches only the mock. Checks the annotations on package.json, the Pkg Guard tool window and an Alt+Enter Update Fix.
 * The expected Findings are those `src/test/mockServer.test.ts` asserts for the same recordings.
 */
class PackageJsonE2ETest {
    private val fixture = Repo.mockFixture("npm")

    // package.json lines (0-based) of the fixture's dependencies
    private val lodash = 6
    private val mkdirp = 7
    private val ms = 8
    private val querystring = 9

    /** Compared without line endings: the editor uses \n whatever the file has on disk. */
    private fun String.lf() = replace("\r\n", "\n")

    private fun List<Highlight>.on(line: Int, severity: String, text: String) = any { it.line == line && it.severity == severity && it.description.contains(text) }

    @Test
    fun `annotations, the tool window and an Alt+Enter Update against the mock server`() {
        MockServer.start(fixture).use { mock ->
            SandboxProject.fromFixture(fixture).use { project ->
                val manifest = project.ideaPath("package.json")
                PkgGuardIde.run("packageJsonE2E", project, mock) { driver ->
                    driver.openProjectFile("package.json")

                    // annotations on the dependency lines
                    val all = driver.waitForHighlights(manifest, what = "the lodash vulnerability and the ms update") {
                        it.on(lodash, "ERROR", "lodash@4.17.20 has 4 known vulnerabilities") && it.on(ms, "WEAK WARNING", "ms: minor update available 2.0.0 → 2.1.3")
                    }
                    fun check(line: Int, severity: String, text: String) =
                        assertTrue(all.on(line, severity, text), "no $severity \"$text\" on line $line; highlights:\n${all.joinToString("\n")}")
                    check(lodash, "ERROR", "GHSA-35jh-r3h4-6jhm")
                    check(mkdirp, "WARNING", "Transitive: minimist@0.0.8 (via mkdirp › minimist) has 2 known vulnerabilities")
                    check(mkdirp, "WARNING", "mkdirp@0.5.1 is deprecated")
                    check(mkdirp, "WEAK WARNING", "mkdirp: patch update available 0.5.1 → 0.5.6")
                    check(mkdirp, "WEAK WARNING", "mkdirp: major update available 0.5.1 → 3.0.1")
                    check(querystring, "WARNING", "querystring@0.2.0 is deprecated")
                    check(querystring, "WEAK WARNING", "querystring: patch update available 0.2.0 → 0.2.1")
                    // the sandbox project's settings are in effect: no sync check, so no "not installed" Findings
                    assertTrue(all.none { it.description.contains("is not installed") }, all.joinToString("\n"))

                    // the Pkg Guard tool window
                    val rows = driver.pkgGuardToolWindowRows(ready = { rows -> rows.any { r -> r.any { it.startsWith("dependencies (4)") } } })
                    val text = rows.map { it.last() }
                    fun row(vararg parts: String) =
                        assertTrue(text.any { r -> parts.all { r.contains(it) } }, "no tool window row with ${parts.toList()}; rows:\n${text.joinToString("\n")}")
                    row("package.json", "2 vulnerable")
                    row("Needs attention 3 · 1 vulnerable · 1 transitive · 1 deprecated")
                    row("dependencies (4)")
                    // a row ends with the dependency's one-line summary (`⚠ 4 → 4.18.1`), not the separate markers it used to show
                    row("lodash", "4.17.20", "⚠ 4 → 4.18.1")
                    row("mkdirp", "0.5.1", "⚠ 2")
                    row("ms", "2.0.0", "2.1.3")
                    row("querystring", "0.2.0", "deprecated")

                    // Alt+Enter on lodash, then its Update Fix
                    val before = project.read("package.json").lf()
                    val expected = before.replace("\"lodash\": \"4.17.20\"", "\"lodash\": \"4.18.1\"")
                    assertNotEquals(before, expected)
                    driver.openProjectFile("package.json")
                    driver.applyIntention(lodash, 6, "Update lodash to 4.18.1 (fixes 4 advisories)")
                    waitFor(30.seconds, 1.seconds, "the lodash Update in the editor") { driver.documentText(manifest).lf() == expected }
                    // the Fix also saves package.json, since an install would read it from disk
                    waitFor(30.seconds, 1.seconds, "package.json saved") { project.read("package.json").lf() == expected }
                    assertEquals(expected, project.read("package.json").lf())
                    // No "vulnerability gone" check: Findings are about the installed version, and package-lock.json still has lodash
                    // 4.17.20 because nothing is installed here.
                }
            }
            // every request the run made was answered from the recordings
            assertEquals(emptyList<String>(), mock.misses)
            // a scan that ignored the endpoint overrides would leave the mock unused and still find the same things live
            assertTrue("POST /osv/v1/querybatch" in mock.requests, "the scan never asked the mock OSV: ${mock.requests}")
            assertTrue(mock.requests.any { it.startsWith("GET /registry/npm/") }, "the scan never asked the mock registry: ${mock.requests}")
        }
    }
}
