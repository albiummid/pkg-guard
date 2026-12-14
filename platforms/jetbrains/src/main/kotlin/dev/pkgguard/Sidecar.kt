package dev.pkgguard

import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.process.CapturingProcessHandler
import com.intellij.ide.plugins.PluginManagerCore
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.PathManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.extensions.PluginId
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.Project
import java.io.IOException
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption

/** The bundled Node scanner (src/server.ts of the repo), written to the IDE's system folder once per IDE session. */
object ScannerScript {
    private val log = logger<ScannerScript>()
    private var extracted: Path? = null

    /**
     * Writes the script through a temporary file and an atomic move, so a second project (or IDE) starting at the same moment
     * never reads a half-written file. The first call per session replaces whatever an older plugin version left behind.
     *
     * If the replacement fails (Windows keeps a file open while another process runs it), this falls back to a copy. If that fails too,
     * it extracts the bundled script to `server-<plugin version>.js` and runs that. This works from an installed plugin, which is a jar,
     * as well as from an unpacked one. The file is never deleted here. It never keeps running an older script without a word: the
     * sidecar's version is checked against the plugin's before its first request (see [Sidecar]).
     */
    @Synchronized
    fun path(): Path {
        extracted?.takeIf { Files.exists(it) }?.let { return it }
        val dir = Path.of(PathManager.getSystemPath(), "pkg-guard")
        Files.createDirectories(dir)
        val target = dir.resolve("server.js")
        val res = ScannerScript::class.java.getResource("/pkgguard/server.js")
            ?: error("server.js is missing from the plugin. Run `pnpm cli core build:server` and rebuild the plugin.")
        val tmp = Files.createTempFile(dir, "server-", ".js")
        try {
            res.openStream().use { Files.copy(it, tmp, StandardCopyOption.REPLACE_EXISTING) }
            val used = install(tmp, target, dir, res)
            extracted = used
            return used
        } finally {
            Files.deleteIfExists(tmp)
        }
    }

    /** Puts the new script at [target]; returns the path the sidecar should run. */
    private fun install(tmp: Path, target: Path, dir: Path, bundled: java.net.URL): Path {
        try {
            Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            return target
        } catch (e: IOException) {
            log.warn("Could not move the scanner into place at $target; copying instead", e)
        }
        try {
            Files.copy(tmp, target, StandardCopyOption.REPLACE_EXISTING)
            return target
        } catch (e: IOException) {
            log.error("Could not replace the scanner at $target. Running the bundled copy instead; the version check still applies.", e)
        }
        // The bundled copy, written under a name that carries the version: a later plugin version writes its own file.
        val fallback = dir.resolve("server-${pluginVersion() ?: "unknown"}.js")
        try {
            bundled.openStream().use { Files.copy(it, fallback, StandardCopyOption.REPLACE_EXISTING) }
        } catch (e: IOException) {
            // same version name, so an existing file is the same script (the version check still runs)
            if (!Files.exists(fallback)) throw e
            log.warn("Could not refresh $fallback; using the copy already there", e)
        }
        log.warn("Running the bundled scanner from $fallback")
        return fallback
    }
}

/** Version of the installed plugin, or null where the platform does not know it (unit tests). */
internal fun pluginVersion(): String? = PluginManagerCore.getPlugin(PluginId.getId(PLUGIN_ID))?.version

private const val PLUGIN_ID = "dev.pkgguard"

/** One Node scanner process per project; see [SidecarClient]. */
@Service(Service.Level.PROJECT)
class Sidecar(private val project: Project) : Disposable {
    private val log = logger<Sidecar>()

    val client = SidecarClient(
        launch = ::launch,
        checkCanceled = { ProgressManager.checkCanceled() },
        onStderr = { log.warn("sidecar: $it") },
        onBadLine = { line, e -> log.warn("bad sidecar line: $line", e) },
    )

    private fun launch(): Process {
        val node = project.service<PkgGuardSettings>().state.nodePath.ifBlank { "node" }
        val major = try {
            nodeMajorVersion(node)
        } catch (e: Exception) {
            throw IllegalStateException("Could not start Node.js (\"$node\"). Install Node $MIN_NODE_MAJOR+ or set its path in Settings | Tools | Pkg Guard. ${e.message}", e)
        }
        // An old Node starts and then fails on syntax or APIs of the bundled scanner, which reads as a crash. Say what is wrong instead.
        if (major < MIN_NODE_MAJOR) {
            throw IllegalStateException("Pkg Guard needs Node.js $MIN_NODE_MAJOR or newer, but \"$node\" is version $major. Install a newer Node or set its path in Settings | Tools | Pkg Guard.")
        }
        return try {
            GeneralCommandLine(node, ScannerScript.path().toString()).withCharset(UTF_8).withEnvironment(ProxyEnv.variables(ProxyEnv.fromIde())).createProcess()
        } catch (e: Exception) {
            throw IllegalStateException("Could not start Node.js (\"$node\"). Install Node $MIN_NODE_MAJOR+ or set its path in Settings | Tools | Pkg Guard. ${e.message}", e)
        }
    }

    /** Major version printed by `<node> --version` ("v24.1.0" gives 24). Throws when the command cannot run or prints something else. */
    private fun nodeMajorVersion(node: String): Int {
        val out = CapturingProcessHandler(GeneralCommandLine(node, "--version").withCharset(UTF_8)).runProcess(10_000)
        val major = Regex("""v?(\d+)\.""").find(out.stdout)?.groupValues?.get(1)?.toIntOrNull()
        check(out.exitCode == 0 && major != null) { "\"$node --version\" did not print a version (exit ${out.exitCode}): ${out.stderr.trim().take(200)}" }
        return major
    }

    private companion object {
        const val MIN_NODE_MAJOR = 24
    }

    inline fun <reified T> call(method: String, params: Any = emptyMap<String, Any>(), timeoutSec: Long = 120): T {
        checkSidecarVersion()
        return client.call(method, params, timeoutSec)
    }

    fun restart() = client.restart()

    /** Set once the sidecar reported the plugin's own version. */
    @Volatile private var versionChecked = false

    /** The mismatch message, once one was found: later calls fail with it at once, without asking the sidecar again. */
    @Volatile private var versionProblem: String? = null

    /**
     * Checks, once, that the running sidecar is the same version as this plugin. A stale script (an older plugin left it behind)
     * fails here with a message that says what to do, instead of answering with the wrong results. Public because [call] is inline.
     */
    fun checkSidecarVersion() {
        if (versionChecked) return
        versionProblem?.let { throw IllegalStateException(it) }
        val expected = pluginVersion() ?: return
        val reported: String = client.call("version")
        if (reported != expected) {
            val message = "Pkg Guard's scanner is version $reported but the plugin is $expected. Restart the IDE to load the matching scanner."
            log.error(message)
            versionProblem = message
            throw IllegalStateException(message)
        }
        versionChecked = true
    }

    override fun dispose() = client.restart()
}
