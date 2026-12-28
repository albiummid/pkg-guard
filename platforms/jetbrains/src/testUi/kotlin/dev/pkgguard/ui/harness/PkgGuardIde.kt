package dev.pkgguard.ui.harness

import com.intellij.driver.client.Driver
import com.intellij.driver.sdk.waitForIndicators
import com.intellij.ide.starter.driver.engine.runIdeWithDriver
import com.intellij.ide.starter.ide.IDETestContext
import com.intellij.ide.starter.ide.IdeProductProvider
import com.intellij.ide.starter.models.IdeInfo
import com.intellij.ide.starter.models.TestCase
import com.intellij.ide.starter.plugins.PluginConfigurator
import com.intellij.ide.starter.project.LocalProjectInfo
import com.intellij.ide.starter.runner.Starter
import java.nio.file.Path
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes

/**
 * Launches a sandbox IDE (IDE Starter + Driver) with the built plugin, open on a [SandboxProject] whose scanner talks only to a
 * [MockServer]. Shared by the end-to-end tests and the Marketplace media capture.
 *
 * ```
 * MockServer.start(Repo.mockFixture("npm")).use { mock ->
 *     val project = SandboxProject.fromFixture(Repo.mockFixture("npm"))
 *     PkgGuardIde.run("myTest", project, mock) { driver -> ... }
 * }
 * ```
 */
object PkgGuardIde {
    /** The IDE to run: `ide.test.version` comes from the `testUi` Gradle task (the plugin's base IDE, its oldest supported build). */
    val ideVersion: String get() = System.getProperty("ide.test.version") ?: error("ide.test.version is not set; run the tests through `./gradlew testUi`")

    /** The plugin zip `buildPlugin` produced, passed by the `testUi` Gradle task. */
    val pluginArchive: Path get() = Path.of(System.getProperty("path.to.build.plugin") ?: error("path.to.build.plugin is not set; run the tests through `./gradlew testUi`"))

    /**
     * A Starter context for [project] with the plugin installed, the mock server's endpoint overrides in the IDE's environment (the
     * scanner process inherits it) and the first-run dialogs off. [configure] can adjust it further (window size, theme, …).
     */
    fun context(testName: String, project: SandboxProject, mock: MockServer, ide: IdeInfo = IdeProductProvider.IC, configure: IDETestContext.() -> Unit = {}): IDETestContext {
        val testCase = TestCase(ide, LocalProjectInfo(project.dir)).withVersion(ideVersion)
        val ctx = Starter.newContext(testName = testName, testCase = testCase)
        PluginConfigurator(ctx).installPluginFromPath(pluginArchive)
        // The scanner gets the environment through the IDE, which must not swap it for a login shell's.
        ctx.disableLoadShellEnv(true)
        ctx.applyVMOptionsPatch {
            for ((k, v) in mock.env) withEnv(k, v)
            // the developer's own ~/.npmrc (scoped registries, tokens) must not decide where the scanner goes
            withEnv("NPM_CONFIG_USERCONFIG", project.dir.resolveSibling("no-npmrc").toString())
            // nor may their Docker credentials
            withEnv("DOCKER_CONFIG", project.dir.resolveSibling("no-docker").toString())
            // A trusted project, as a developer's would be: trust is what lets the plugin run commands, and the dialog would block the test.
            addSystemProperty("idea.trust.all.projects", true)
            addSystemProperty("ide.show.tips.on.startup.default.value", false)
            addSystemProperty("jb.consents.confirmation.enabled", false)
            addSystemProperty("jb.privacy.policy.text", "<!--999.999-->")
            addSystemProperty("idea.initially.ask.config", "never")
        }
        ctx.configure()
        return ctx
    }

    /**
     * Starts the IDE, waits until the project is open and indexed, runs [block], then closes the IDE (also when [block] fails).
     */
    fun run(
        testName: String,
        project: SandboxProject,
        mock: MockServer,
        ide: IdeInfo = IdeProductProvider.IC,
        timeout: Duration = 10.minutes,
        configure: IDETestContext.() -> Unit = {},
        block: (Driver) -> Unit,
    ) {
        context(testName, project, mock, ide, configure).runIdeWithDriver(runTimeout = timeout).useDriverAndCloseIde {
            waitForIndicators(5.minutes)
            block(this)
        }
    }
}
