package dev.pkgguard.ui.harness

import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.copyTo
import kotlin.io.path.createDirectories
import kotlin.io.path.writeText

/**
 * A throwaway IDE project made from a fixture's `project/` folder.
 *
 * It is copied into a fresh temporary folder outside the repository, so the scanner never walks up into the repository's own
 * `node_modules`. The `.idea` folder is written up front: one module whose content root is the project, so the plugin's file index
 * search finds the manifests, and the plugin's project settings (`pkgGuard.xml`), so the first scan already uses them.
 */
class SandboxProject private constructor(val dir: Path) : AutoCloseable {
    /** Deletes the temporary folder. Call it after the IDE has closed. A file still held open (Windows) is left behind. */
    override fun close() {
        dir.parent.toFile().deleteRecursively()
    }

    /** The text of a project file, read from disk. */
    fun read(relative: String): String = Files.readString(dir.resolve(relative))

    /** The absolute path of a project file as the IDE's virtual file system writes it (forward slashes). */
    fun ideaPath(relative: String): String = dir.resolve(relative).toAbsolutePath().toString().replace('\\', '/')

    companion object {
        /**
         * Settings for a hermetic run of the recorded fixtures: no sync checks (a copied fixture has no `node_modules`, so every
         * dependency would read "not installed"), no audit fallback and no install after a Fix (both run npm), no periodic re-scan.
         */
        val HERMETIC_SETTINGS = mapOf(
            "checkSync" to "false",
            "auditFallback" to "false",
            "installAfterFix" to "never",
            "refreshIntervalHours" to "0",
        )

        /**
         * Copies `fixture/project` (for example [Repo.mockFixture]`("npm")`) into a new temporary folder and writes its `.idea`.
         * [settings] are `PkgGuardSettings.State` fields, written to `.idea/pkgGuard.xml`. [ecosystems] are the ecosystem ids turned on on top of the defaults (a preview ecosystem is off). [moduleType] fits IntelliJ IDEA; use
         * `WEB_MODULE` for WebStorm and the other IDEs without Java. [name] is the project folder's name, which the IDE shows as the
         * project's. [parent] is the folder the project goes into, which [close] deletes: pass a fixed one when the project's
         * path must be the same from run to run (the IDE derives the project's header colour from it).
         */
        fun fromFixture(
            fixture: Path,
            settings: Map<String, String> = HERMETIC_SETTINGS,
            moduleType: String = "JAVA_MODULE",
            name: String = fixture.fileName.toString(),
            parent: Path = Files.createTempDirectory("pkg-guard-e2e-"),
            ecosystems: List<String> = emptyList(),
        ): SandboxProject {
            val source = fixture.resolve("project")
            require(Files.isDirectory(source)) { "no project/ folder in $fixture" }
            val dir = parent.resolve(name)
            Files.walk(source).use { paths ->
                paths.forEach { p ->
                    val target = dir.resolve(source.relativize(p).toString())
                    if (Files.isDirectory(p)) target.createDirectories() else p.copyTo(target)
                }
            }
            val idea = dir.resolve(".idea").createDirectories()
            idea.resolve("modules.xml").writeText(
                """
                <?xml version="1.0" encoding="UTF-8"?>
                <project version="4">
                  <component name="ProjectModuleManager">
                    <modules>
                      <module fileurl="file://${'$'}PROJECT_DIR${'$'}/e2e.iml" filepath="${'$'}PROJECT_DIR${'$'}/e2e.iml" />
                    </modules>
                  </component>
                </project>
                """.trimIndent(),
            )
            dir.resolve("e2e.iml").writeText(
                """
                <?xml version="1.0" encoding="UTF-8"?>
                <module type="$moduleType" version="4">
                  <component name="NewModuleRootManager" inherit-compiler-output="true">
                    <exclude-output />
                    <content url="file://${'$'}MODULE_DIR${'$'}" />
                    <orderEntry type="sourceFolder" forTests="false" />
                  </component>
                </module>
                """.trimIndent(),
            )
            var options = settings.entries.joinToString("\n") { (k, v) -> """    <option name="$k" value="$v" />""" }
            if (ecosystems.isNotEmpty()) {
                val entries = ecosystems.joinToString("") { """<entry key="$it" value="true" />""" }
                options += "\n    <option name=\"ecosystems\">\n      <map>$entries</map>\n    </option>"
            }
            idea.resolve("pkgGuard.xml").writeText(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<project version=\"4\">\n  <component name=\"PkgGuardSettings\">\n$options\n  </component>\n</project>\n",
            )
            return SandboxProject(dir)
        }
    }
}
