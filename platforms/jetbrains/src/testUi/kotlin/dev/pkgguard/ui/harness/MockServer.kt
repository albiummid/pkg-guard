package dev.pkgguard.ui.harness

import com.google.gson.JsonParser
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/**
 * The repository's mock OSV and npm registry server (`scripts/mock-server.js`), run as a Node child process on a random local port.
 * It answers from the recorded fixtures under `src/test/fixtures/mock/<ecosystem>`; [env] holds the endpoint overrides
 * (`PKG_GUARD_OSV_URL`, `PKG_GUARD_REGISTRY_NPM`, …) that point the scanner at it.
 */
class MockServer private constructor(
    private val process: Process,
    val url: String,
    val env: Map<String, String>,
    private val missed: MutableList<String>,
    private val received: MutableList<String>,
) : AutoCloseable {
    /** What no recording answered so far (such as `npm packument left-pad`), from the lines the server logs for them. */
    val misses: List<String> get() = synchronized(missed) { missed.toList() }

    /** Every request served so far, such as `POST /osv/v1/querybatch`. */
    val requests: List<String> get() = synchronized(received) { received.toList() }

    override fun close() {
        process.destroy()
        if (!process.waitFor(10, TimeUnit.SECONDS)) process.destroyForcibly()
    }

    companion object {
        /** Starts the server on the recordings of `fixtureDirs` (first match wins) and waits for the line it prints when it listens. */
        fun start(vararg fixtureDirs: Path): MockServer {
            val cmd = listOf(Repo.node, Repo.root.resolve("scripts/mock-server.js").toString()) + fixtureDirs.map { it.toString() } + "--log-requests"
            val process = ProcessBuilder(cmd).start()
            // stderr (requests no recording answered) goes to the test output, and its misses to [misses]
            val missed = mutableListOf<String>()
            val received = mutableListOf<String>()
            Thread({
                process.errorStream.bufferedReader().forEachLine { line ->
                    System.err.println(line)
                    if (line.startsWith(MISS)) synchronized(missed) { missed += line.removePrefix(MISS) }
                    if (line.startsWith(REQUEST)) synchronized(received) { received += line.removePrefix(REQUEST) }
                }
            }, "mock-server-stderr").apply { isDaemon = true }.start()
            val firstLine = CompletableFuture.supplyAsync { process.inputStream.bufferedReader().readLine() }
            val line = try {
                firstLine.get(30, TimeUnit.SECONDS)
            } catch (e: Exception) {
                process.destroyForcibly()
                throw IllegalStateException("the mock server did not start: $cmd", e)
            } ?: run {
                process.destroyForcibly()
                error("the mock server exited before it printed its URL: $cmd")
            }
            val json = JsonParser.parseString(line).asJsonObject
            val env = json.getAsJsonObject("env").entrySet().associate { it.key to it.value.asString }
            return MockServer(process, json.get("url").asString, env, missed, received)
        }

        /** How `scripts/mock-server.js` logs a request it has no recording for. */
        private const val MISS = "[mock-server] not recorded: "
        private const val REQUEST = "[mock-server] request: "
    }
}
