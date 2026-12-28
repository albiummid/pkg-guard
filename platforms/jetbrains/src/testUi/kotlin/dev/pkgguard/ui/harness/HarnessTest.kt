package dev.pkgguard.ui.harness

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files

/** The parts of the harness that need no IDE: quick to run anywhere, including on a machine with no display. */
class HarnessTest {
    private val fixture = Repo.mockFixture("npm")

    @Test
    fun `the mock server serves the recordings and names the endpoint overrides`() {
        MockServer.start(fixture).use { mock ->
            assertEquals(setOf("PKG_GUARD_OSV_URL", "PKG_GUARD_REGISTRY_NPM", "PKG_GUARD_REGISTRY_PACKAGIST", "PKG_GUARD_EOL_URL", "PKG_GUARD_REGISTRY_CRATES_IO", "PKG_GUARD_REGISTRY_DOCKER", "PKG_GUARD_REGISTRY_GO", "PKG_GUARD_REGISTRY_PUB", "PKG_GUARD_REGISTRY_PYPI"), mock.env.keys.filter { it.startsWith("PKG_GUARD_") }.toSet())
            assertTrue(mock.env.getValue("PKG_GUARD_REGISTRY_NPM").startsWith(mock.url))
            val client = HttpClient.newHttpClient()
            val res = client.send(HttpRequest.newBuilder(URI("${mock.env.getValue("PKG_GUARD_REGISTRY_NPM")}/lodash")).build(), HttpResponse.BodyHandlers.ofString())
            assertEquals(200, res.statusCode())
            assertTrue(res.body().contains("\"4.18.1\""), res.body().take(200))
            assertEquals(emptyList<String>(), mock.misses)

            val missing = client.send(HttpRequest.newBuilder(URI("${mock.env.getValue("PKG_GUARD_REGISTRY_NPM")}/no-such-package")).build(), HttpResponse.BodyHandlers.ofString())
            assertEquals(404, missing.statusCode())
            val deadline = System.currentTimeMillis() + 5_000
            while (mock.misses.isEmpty() && System.currentTimeMillis() < deadline) Thread.sleep(50)
            assertEquals(listOf("npm packument no-such-package"), mock.misses)
        }
    }

    @Test
    fun `every showcase has expectations that fit its manifest, and its ecosystem is written to the settings`() {
        assertEquals(Showcases.all.map { it.id }.toSet(), Showcases.findings.keys)
        assertEquals(Showcases.all.map { it.id }.toSet(), Showcases.fixes.keys)
        for (showcase in Showcases.all) {
            SandboxProject.fromFixture(Repo.mockFixture(showcase.fixture), ecosystems = listOf(showcase.ecosystem)).use { project ->
                val lines = project.read(showcase.manifest).lines()
                val fix = Showcases.fixes.getValue(showcase.id)
                assertTrue(lines[fix.line] != fix.newLine, "${showcase.id}: the Fix changes nothing")
                for (e in Showcases.findings.getValue(showcase.id)) assertTrue(e.line < lines.size, "${showcase.id}: no line ${e.line}")
                assertTrue(project.read(".idea/pkgGuard.xml").contains("<entry key=\"${showcase.ecosystem}\" value=\"true\" />"))
            }
        }
    }

    @Test
    fun `a sandbox project is a copy outside the repository with the module and the plugin settings`() {
        val dir = SandboxProject.fromFixture(fixture).use { project ->
            assertFalse(project.dir.toAbsolutePath().startsWith(Repo.root), "${project.dir} is inside the repository")
            assertEquals(Files.readString(fixture.resolve("project/package.json")), project.read("package.json"))
            assertTrue(Files.exists(project.dir.resolve("package-lock.json")))
            assertTrue(project.read("e2e.iml").contains("<content url=\"file://\$MODULE_DIR\$\" />"))
            assertTrue(project.read(".idea/modules.xml").contains("\$PROJECT_DIR\$/e2e.iml"))
            val settings = project.read(".idea/pkgGuard.xml")
            assertTrue(settings.contains("<component name=\"PkgGuardSettings\">"))
            assertTrue(settings.contains("<option name=\"checkSync\" value=\"false\" />"))
            assertTrue(settings.contains("<option name=\"installAfterFix\" value=\"never\" />"))
            assertFalse(project.ideaPath("package.json").contains('\\'))
            project.dir
        }
        assertFalse(Files.exists(dir), "$dir was not deleted")
    }
}
