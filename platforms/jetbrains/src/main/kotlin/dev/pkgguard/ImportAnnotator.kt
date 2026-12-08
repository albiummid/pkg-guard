package dev.pkgguard

import com.intellij.lang.annotation.AnnotationHolder
import com.intellij.lang.annotation.ExternalAnnotator
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.TextRange
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiFile

private val SOURCE_EXTENSIONS = setOf("js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte", "astro")

fun isSourceFile(file: VirtualFile): Boolean = file.extension?.lowercase() in SOURCE_EXTENSIONS && !file.path.contains("/node_modules/")

/** Import warnings: the vulnerability findings of a dependency, repeated on the imports of that package in JS / TS files. */
class ImportAnnotator : ExternalAnnotator<ImportAnnotator.Input, List<ImportFinding>>() {
    private val log = logger<ImportAnnotator>()

    class Input(val file: VirtualFile, val text: String, val project: Project)

    override fun collectInformation(file: PsiFile): Input? {
        val vf = file.virtualFile ?: return null
        if (!isSourceFile(vf)) return null
        // registered for every language: a .vue file has several, annotate it once
        if (file.language != file.viewProvider.baseLanguage) return null
        val settings = file.project.service<PkgGuardSettings>().state
        val service = file.project.service<PkgGuardService>()
        if (!settings.importWarnings) service.importStates.remove(vf.path)
        if (settings.showPackageSize == "off") service.importSizes.remove(vf.path)
        if (!settings.importWarnings && settings.showPackageSize == "off") return null
        return Input(vf, file.text, file.project)
    }

    override fun doAnnotate(input: Input?): List<ImportFinding>? {
        input ?: return null
        val service = input.project.service<PkgGuardService>()
        val settings = service.settings.state
        return try {
            val manifests = service.manifestsAbove(input.file).map { scan ->
                val sizes = mutableMapOf<String, Int>()
                for (e in scan.entries) {
                    val installed = scan.installed[e.name]
                    val bytes = if (installed != null) scan.info[e.name]?.sizes?.get(installed) else null
                    if (bytes != null) sizes[e.name] = bytes
                }
                mapOf("entries" to scan.entries, "findings" to scan.findings, "sizes" to sizes)
            }
            val result: List<ImportFinding> =
                if (!settings.importWarnings || manifests.isEmpty()) emptyList()
                else service.sidecar.call("importFindings", mapOf("text" to input.text, "manifests" to manifests))
            service.importStates[input.file.path] = result
            val sizes: List<ImportSize> =
                if (settings.showPackageSize == "off" || manifests.isEmpty()) emptyList()
                else service.sidecar.call("importSizes", mapOf("text" to input.text, "manifests" to manifests))
            service.importSizes[input.file.path] = sizes
            result
        } catch (e: Exception) {
            log.warn("import warnings failed for ${input.file.path}", e)
            null
        }
    }

    override fun apply(file: PsiFile, result: List<ImportFinding>?, holder: AnnotationHolder) {
        result ?: return
        val doc = file.viewProvider.document ?: return
        for (f in result) {
            if (f.ref.line >= doc.lineCount) continue
            val lineStart = doc.getLineStartOffset(f.ref.line)
            if (lineStart + f.ref.end > doc.getLineEndOffset(f.ref.line)) continue
            var b = holder.newAnnotation(severityOf(f.level), f.message).range(TextRange(lineStart + f.ref.start, lineStart + f.ref.end))
                .tooltip(advisoryTooltip(f.code, f.message))
            advisoryLink(f.url)?.let { b = b.withFix(OpenAdvisoryIntention(f.code, it)) }
            b.create()
        }
    }
}
