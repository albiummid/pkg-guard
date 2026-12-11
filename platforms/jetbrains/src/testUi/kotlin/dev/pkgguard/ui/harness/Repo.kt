package dev.pkgguard.ui.harness

import java.nio.file.Path

/** Where the repository and the tools the tests need are, as passed by the `testUi` Gradle task. */
object Repo {
    /** The repository root (scripts/, src/test/fixtures/). */
    val root: Path = Path.of(System.getProperty("pkgguard.repoRoot") ?: "../..").toAbsolutePath().normalize()

    /** The Node executable that runs the mock server, and that the plugin's scanner runs on (it finds `node` on the PATH). */
    val node: String = System.getProperty("pkgguard.node")?.takeIf { it.isNotBlank() } ?: "node"

    /** A recorded ecosystem fixture, such as `npm`: `project/` holds the manifests, `recorded/` the server's answers. */
    fun mockFixture(ecosystem: String): Path = root.resolve("src/test/fixtures/mock").resolve(ecosystem)
}
