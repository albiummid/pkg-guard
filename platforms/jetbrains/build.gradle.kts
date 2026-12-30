import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType
import org.jetbrains.intellij.platform.gradle.tasks.VerifyPluginTask
import org.jetbrains.kotlin.gradle.dsl.JvmDefaultMode
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.3.21"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = "dev.pkgguard"
version = providers.gradleProperty("version").get()

repositories {
    mavenCentral()
    intellijPlatform { defaultRepositories() }
}

// The tests only need plain JUnit 4 (no IDE fixtures), which the IDE distribution ships.
val junit4Jar = provider { intellijPlatform.platformPath.resolve("lib/junit4.jar").toFile() }

dependencies {
    intellijPlatform {
        // WebStorm has the same platform + JSON modules; develop against IDEA Community for a smaller download.
        create(IntelliJPlatformType.IntellijIdeaCommunity, providers.gradleProperty("pkgguard.ideaVersion").get())
        pluginVerifier()
    }
    testImplementation(files(junit4Jar))

    // End-to-end UI tests (src/testUi): the IntelliJ Platform Gradle Plugin adds the Starter + Driver framework for the base IDE's
    // build (242) to this source set; these are the libraries it expects the test itself to bring.
    "testUiImplementation"("org.junit.jupiter:junit-jupiter:5.10.3")
    "testUiRuntimeOnly"("org.junit.platform:junit-platform-launcher:1.10.3")
    "testUiImplementation"("org.jetbrains.kotlin:kotlin-stdlib:1.9.24")
    "testUiImplementation"("org.kodein.di:kodein-di-jvm:7.20.2")
    "testUiImplementation"("org.jetbrains.kotlinx:kotlinx-coroutines-core-jvm:1.11.0")
    "testUiImplementation"("com.google.code.gson:gson:2.10.1")
}

kotlin {
    jvmToolchain(providers.gradleProperty("pkgguard.jvm").get().toInt())
    compilerOptions {
        // The plugin ships no Kotlin standard library of its own; it uses the one in the IDE. IDE 242, the oldest supported build,
        // bundles 1.9.24, so the code may only call standard library functions that exist there (a newer one would fail at runtime
        // with NoSuchMethodError, which the plugin verifier does not see). The language level can be newer: it needs no library.
        apiVersion.set(KotlinVersion.KOTLIN_1_9)
        languageVersion.set(KotlinVersion.KOTLIN_2_1)
        // The IDE's interfaces are compiled with JVM default methods. The compatibility modes make each implementing class
        // re-declare every inherited interface method, which the plugin verifier reports as overriding deprecated and internal
        // API; no-compatibility (the old -Xjvm-default=all) just inherits them.
        jvmDefault.set(JvmDefaultMode.NO_COMPATIBILITY)
    }
}

// The Node sidecar and the change notes come from the root CLI.
val isWindows = System.getProperty("os.name").lowercase().contains("win")
val repoRoot = file("../..")
fun cli(vararg args: String) = (if (isWindows) listOf("cmd", "/c", "node", "scripts/cli.js") else listOf("node", "scripts/cli.js")) + args

// The plugin's own version, read at run time to check that the Node sidecar it runs is the same release. A resource file avoids
// the IDE's plugin-descriptor API, which the plugin verifier reports as internal.
tasks.processResources {
    val pluginVersion = version.toString()
    inputs.property("pluginVersion", pluginVersion)
    doLast { destinationDir.resolve("pkgguard-version.txt").writeText(pluginVersion) }
}

// This version's CHANGELOG.md section as HTML; empty for a dev build whose version has no section yet.
val changeNotesHtml = providers.exec {
    workingDir = repoRoot
    commandLine(cli("changelog", "notes", version.toString(), "--html"))
    isIgnoreExitValue = true
}.standardOutput.asText

intellijPlatform {
    instrumentCode = false // Kotlin only: no .form files or @NotNull instrumentation needed
    pluginConfiguration {
        ideaVersion {
            sinceBuild = providers.gradleProperty("pkgguard.sinceBuild").get()
            untilBuild = provider { null }
        }
        changeNotes = changeNotesHtml
    }
    // Only used by a manual `signPlugin` / `publishPlugin`. The release workflow does not run them: it signs and uploads
    // the zip the build job built and tested (see .github/workflows/release.yml).
    signing {
        certificateChain = providers.environmentVariable("CERTIFICATE_CHAIN")
        privateKey = providers.environmentVariable("PRIVATE_KEY")
        password = providers.environmentVariable("PRIVATE_KEY_PASSWORD")
    }
    publishing { token = providers.environmentVariable("PUBLISH_TOKEN") }
    // The plugin has no upper build limit, so the newest release is verified too: the oldest supported IDE, the last standalone
    // IDEA Community (2025.2) and the newest unified IntelliJ IDEA. Raise the last one when a new IDE is released.
    pluginVerification {
        // Deprecated or internal API usage and compatibility problems fail the build instead of only being reported.
        failureLevel = listOf(
            VerifyPluginTask.FailureLevel.COMPATIBILITY_PROBLEMS,
            VerifyPluginTask.FailureLevel.DEPRECATED_API_USAGES,
            VerifyPluginTask.FailureLevel.INTERNAL_API_USAGES,
            VerifyPluginTask.FailureLevel.INVALID_PLUGIN,
            VerifyPluginTask.FailureLevel.MISSING_DEPENDENCIES,
        )
        ides {
            create(IntelliJPlatformType.IntellijIdeaCommunity, providers.gradleProperty("pkgguard.ideaVersion").get())
            create(IntelliJPlatformType.IntellijIdeaCommunity, "2025.2.4")
            create(IntelliJPlatformType.IntellijIdea, "2026.3")
        }
    }
}

val coreDir = repoRoot
val buildServer = tasks.register<Exec>("buildServer") {
    workingDir = repoRoot
    commandLine(cli("core", "build:server"))
    inputs.dir(coreDir.resolve("src"))
    outputs.file(coreDir.resolve("dist/sidecar/server.js"))
}
val copyServer = tasks.register<Copy>("copyServer") {
    dependsOn(buildServer)
    from(coreDir.resolve("dist/sidecar/server.js"))
    into(layout.buildDirectory.dir("generated/pkgguard-resources/pkgguard"))
}
val copyPluginLogo = tasks.register<Copy>("copyPluginLogo") {
    from("src/main/resources/icons/pluginIcon.svg")
    into(layout.buildDirectory.dir("generated/pkgguard-resources/META-INF"))
}
sourceSets.main { resources.srcDir(layout.buildDirectory.dir("generated/pkgguard-resources")) }
tasks.processResources { dependsOn(copyServer, copyPluginLogo) }

// After the build, copy the plugin zip to <repo root>/output/jetbrains.
val copyToOutput = tasks.register<Copy>("copyToOutput") {
    from(tasks.buildPlugin.flatMap { it.archiveFile })
    into(file("../../output/jetbrains"))
}
tasks.buildPlugin { finalizedBy(copyToOutput) }

// End-to-end UI tests (src/testUi): `./gradlew testUi` builds the plugin, then IDE Starter downloads the base IDE
// (pkgguard.ideaVersion, the oldest supported build), installs the plugin and drives the IDE with the Driver framework, while
// scripts/mock-server.js answers OSV and registry requests from src/test/fixtures/mock. Needs Node.js 24 on the PATH (or
// -Dpkgguard.node=<path>) and a display; on Linux with
// DISPLAY unset, IDE Starter starts the IDE under xvfb-run itself (don't wrap Gradle in it: the IDE can't use that display). Not part of `test` or `check`.
tasks.named<Test>("testUi") {
    systemProperty("pkgguard.repoRoot", repoRoot.absolutePath)
    providers.systemProperty("pkgguard.node").orNull?.let { systemProperty("pkgguard.node", it) }
    // The media capture (pnpm cli media capture jetbrains, dev.pkgguard.ui.media.MediaCapture) is asked for with -Dpkgguard.media.*.
    // It screenshots the IDE's window from the test JVM, which therefore needs the display too (platforms/jetbrains/scripts/media.js).
    val media = providers.systemPropertiesPrefixedBy("pkgguard.media.").get()
    if (media.isNotEmpty()) {
        systemProperties(media)
        systemProperty("java.awt.headless", "false")
    }
    // the test JVM only drives the IDE, which runs in its own process
    maxParallelForks = 1
    testLogging {
        events("passed", "skipped", "failed", "standard_error")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
    // Every run re-checks the IDE: the result depends on the downloaded IDE and the mock fixtures, not only on the inputs Gradle sees.
    outputs.upToDateWhen { false }
}
