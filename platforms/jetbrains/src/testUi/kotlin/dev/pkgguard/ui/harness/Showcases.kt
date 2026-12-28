package dev.pkgguard.ui.harness

import com.google.gson.JsonParser
import java.nio.file.Files

/** One showcase project of scripts/showcases.json: a recorded fixture of one ecosystem (and framework). */
data class Showcase(val id: String, val ecosystem: String, val fixture: String, val projectName: String, val manifest: String, val expectedDependencies: List<String>)

/**
 * A Finding expected on a manifest: 0-based [line], the IDE's severity name and a part of the message. A null severity is a Finding
 * the IDE draws no highlight for, because one of a higher Level covers the same range: it is read from the line's hover card.
 */
data class Expected(val line: Int, val severity: String?, val text: String) {
    fun isIn(highlights: List<Highlight>) = highlights.any {
        it.line == line && if (severity == null) text in it.toolTip else it.severity == severity && text in it.description
    }
}

/** The one Alt+Enter Update a showcase applies: the intention's [title] and the text [line] has afterwards. */
data class ExpectedFix(val line: Int, val title: String, val newLine: String)

object Showcases {
    val all: List<Showcase> by lazy {
        val json = JsonParser.parseString(Files.readString(Repo.root.resolve("scripts/showcases.json"))).asJsonObject
        json.entrySet().map { (id, value) ->
            val o = value.asJsonObject
            fun text(key: String) = o.get(key)?.asString.orEmpty()
            val named = listOf("vulnerable", "compat", "transitive", "deprecated").map(::text).filter { it.isNotEmpty() }.distinct()
            Showcase(id, text("ecosystem"), text("fixture"), text("projectName"), text("manifest"), named)
        }
    }

    private fun error(line: Int, text: String) = Expected(line, "ERROR", text)
    private fun warning(line: Int, text: String) = Expected(line, "WARNING", text)
    private fun inCard(line: Int, text: String) = Expected(line, null, text)
    private fun info(line: Int, text: String) = Expected(line, "WEAK WARNING", text)

    /**
     * What each showcase shows, from the same recordings the sidecar tests read. No Finding depends on a program of the machine: Go's
     * `go mod graph` only moves indirect modules, and Docker's image scan needs trivy or grype.
     */
    val findings: Map<String, List<Expected>> = mapOf(
        "npm" to listOf(
            error(12, "lodash@4.17.20 has 4 known vulnerabilities"),
            inCard(11, "body-parser"),
            warning(15, "request@2.88.2 is deprecated"),
            info(13, "react: major update available 17.0.2 → 19.3.1"),
        ),
        "Packagist" to listOf(
            error(6, "guzzlehttp/guzzle@7.4.0 has 13 known vulnerabilities"),
            inCard(7, "league/commonmark"),
            inCard(7, "Laravel 10 reached end of life"),
            warning(10, "swiftmailer/swiftmailer@6.3.0 is deprecated"),
            info(8, "laravel/sanctum: major update available 3.3.3 → 4.5.0"),
        ),
        "Pub" to listOf(
            error(8, "archive@3.3.0 has 2 known vulnerabilities"),
            warning(9, "Transitive: http@0.13.1 (via oauth2 › http)"),
            info(9, "oauth2: patch update available 2.0.2 → 2.0.5"),
            warning(12, "pedantic@1.11.1 is deprecated"),
        ),
        "flutter" to listOf(
            error(10, "archive@3.3.0 has 2 known vulnerabilities"),
            warning(11, "Transitive: http@0.13.0 (via oauth2 › http)"),
            info(11, "oauth2: patch update available 2.0.0 → 2.0.5"),
            warning(14, "pedantic@1.11.0 is deprecated"),
        ),
        "crates.io" to listOf(
            warning(8, "chrono@0.4.19 has 2 known vulnerabilities"),
            warning(8, "Transitive: time@0.1.43 (via chrono › time)"),
            warning(9, "crossbeam-channel@0.5.14 is deprecated"),
            error(11, "smallvec@1.6.0 has 1 known vulnerability"),
        ),
        "Go" to listOf(
            error(8, "golang.org/x/text@0.3.7 has 3 known vulnerabilities"),
            warning(6, "github.com/golang/protobuf@1.5.2 is deprecated"),
            info(6, "github.com/golang/protobuf: patch update available 1.5.2 → 1.5.4"),
        ),
        "PyPI" to listOf(
            error(5, "flask@2.2.2 has 2 known vulnerabilities"),
            inCard(5, "werkzeug"),
            error(7, "pyyaml@5.3.1 has 1 known vulnerability"),
        ),
        "docker" to listOf(
            info(0, "node: minor update available 18.19.0-alpine → 18.20.5-alpine"),
            info(0, "node: major update available 18.19.0-alpine → 22.12.0-alpine"),
        ),
    )

    // Lines with few advisories, so that the popup lists every intention without scrolling
    val fixes: Map<String, ExpectedFix> = mapOf(
        "npm" to ExpectedFix(12, "Update lodash to 4.18.1 (fixes 4 advisories)", "    \"lodash\": \"4.18.1\","),
        "Packagist" to ExpectedFix(8, "Update laravel/sanctum to ^4.5.0 (MAJOR)", "        \"laravel/sanctum\": \"^4.5.0\","),
        "Pub" to ExpectedFix(8, "Update archive to ^3.6.1 (fixes 2 advisories)", "  archive: ^3.6.1   # reads the exported statements"),
        "flutter" to ExpectedFix(10, "Update archive to ^3.6.1 (fixes 2 advisories)", "  archive: ^3.6.1   # reads the exported reports"),
        "crates.io" to ExpectedFix(8, "Update chrono to 0.4.46 (fixes 1 advisory)", "chrono = \"0.4.46\""),
        "Go" to ExpectedFix(8, "Update golang.org/x/text to v0.45.0 (fixes 3 advisories)", "\tgolang.org/x/text v0.45.0"),
        "PyPI" to ExpectedFix(7, "Update pyyaml to ==5.4.1 (fixes 1 advisory)", "    \"PyYAML==5.4.1\","),
        "docker" to ExpectedFix(0, "Update node to 18.20.5-alpine (minor)", "FROM node:18.20.5-alpine AS build"),
    )
}
