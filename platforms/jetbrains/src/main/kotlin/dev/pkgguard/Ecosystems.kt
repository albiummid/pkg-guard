package dev.pkgguard

import com.intellij.openapi.components.service
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile

// The ecosystem registry as the IDE sees it. The registrations themselves are generated (GeneratedEcosystems.kt, from
// src/ecosystems/ecosystems.json); this file decides what they mean for a file and a project.

/** The registered Ecosystem whose manifest the path is, or null. A copy inside node_modules is never a manifest. */
fun ecosystemOf(path: String): EcosystemRegistration? =
    if (path.contains("/node_modules/")) null else GeneratedEcosystems.REGISTRATIONS.firstOrNull { r -> r.patterns.any { it.matches(path) } }

/** A manifest of an enabled Ecosystem: the only files the IDE scans, annotates and draws ghost text for. */
fun isEnabledManifest(project: Project, file: VirtualFile): Boolean {
    // relative to the project, so that a folder above it named build or vendor excludes nothing
    val ecosystem = ecosystemOf(file.path.removePrefix(project.basePath ?: "")) ?: return false
    return project.service<PkgGuardSettings>().ecosystemEnabled(ecosystem.id)
}
