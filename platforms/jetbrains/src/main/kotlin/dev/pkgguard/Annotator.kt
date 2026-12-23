package dev.pkgguard

import com.intellij.codeInsight.intention.IntentionAction
import com.intellij.codeInsight.intention.preview.IntentionPreviewInfo
import com.intellij.lang.annotation.AnnotationHolder
import com.intellij.lang.annotation.ExternalAnnotator
import com.intellij.lang.annotation.HighlightSeverity
import com.intellij.openapi.components.service
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.TextRange
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiFile

fun isPackageJson(file: VirtualFile): Boolean = file.name == "package.json" && !file.path.contains("/node_modules/")

fun severityOf(level: String): HighlightSeverity = when (level) {
    "error" -> HighlightSeverity.ERROR
    "warning" -> HighlightSeverity.WARNING
    else -> HighlightSeverity.WEAK_WARNING
}

/** Vulnerability / update / deprecation findings and usage hover tooltips on the dependency lines of package.json. */
class PackageJsonAnnotator : ExternalAnnotator<PackageJsonAnnotator.Input, PackageJsonAnnotator.Result>() {
    class Input(val file: VirtualFile, val text: String, val project: Project)
    class Result(val scan: ScanResponse, val usages: Map<String, DepUsage>)

    override fun collectInformation(file: PsiFile): Input? {
        val vf = file.virtualFile ?: return null
        return if (isPackageJson(vf)) Input(vf, file.text, file.project) else null
    }

    override fun doAnnotate(input: Input?): Result? {
        input ?: return null
        val service = input.project.service<PkgGuardService>()
        val before = service.states[input.file.path]?.findings
        val scan = service.scanText(input.file, input.text) ?: return null
        if (scan.findings != before) service.refreshImportWarnings()
        return Result(scan, service.usages[input.file.path].orEmpty())
    }

    override fun apply(file: PsiFile, result: Result?, holder: AnnotationHolder) {
        result ?: return
        val doc = file.viewProvider.document ?: return
        val summaries = result.scan.summaries.associateBy { it.line to it.name }
        // the hover shows one card for each line, on the worst Finding (the only one the IDE shows when Levels differ)
        val carded = mutableSetOf<Pair<Int, String>>()
        for (f in result.scan.findings.sortedByDescending { severityOf(it.level) }) {
            if (f.entry.line >= doc.lineCount) continue
            val lineStart = doc.getLineStartOffset(f.entry.line)
            val end = lineStart + f.entry.end
            if (end > doc.textLength) continue
            var b = holder.newAnnotation(severityOf(f.level), f.message).range(TextRange(lineStart + f.entry.nameStart, end))
            if (f.kind == "outdated" || f.kind == "stale") b = b.textAttributes(com.intellij.openapi.editor.DefaultLanguageHighlighterColors.LINE_COMMENT)
            f.fixes.forEach { b = b.withFix(ApplyFixIntention(f, it)) }
            val key = f.entry.line to f.entry.name
            summaries[key]?.let { b = b.tooltip(if (carded.add(key)) summaryTooltip(it, f.entry.range, result.usages[f.entry.name]) else "") }
            if (f.kind == "vuln" || f.kind == "transitive") {
                advisoryLink(f.url)?.let { b = b.withFix(OpenAdvisoryIntention(f.code, it)) }
            }
            b.create()
        }
        for (entry in result.scan.entries) {
            val usage = result.usages[entry.name] ?: continue
            if (entry.line >= doc.lineCount || (entry.line to entry.name) in carded) continue
            val lineStart = doc.getLineStartOffset(entry.line)
            val end = lineStart + entry.end
            if (end > doc.textLength) continue
            holder.newSilentAnnotation(HighlightSeverity.INFORMATION)
                .range(TextRange(lineStart + entry.nameStart, end))
                .tooltip("${entry.name} — ${formatUsageHover(usage)}")
                .create()
        }
    }
}

/** Alt+Enter action for one `Fix` of a finding. */
class ApplyFixIntention(private val finding: Finding, private val fix: Fix) : IntentionAction {
    override fun getText(): String = fix.title
    override fun getFamilyName(): String = "Pkg Guard"
    override fun isAvailable(project: Project, editor: Editor?, file: PsiFile?): Boolean = file?.virtualFile != null
    override fun startInWriteAction(): Boolean = false

    // the default preview would run `invoke` on a copy, which would talk to the sidecar
    override fun generatePreview(project: Project, editor: Editor, file: PsiFile): IntentionPreviewInfo = IntentionPreviewInfo.EMPTY

    override fun invoke(project: Project, editor: Editor?, file: PsiFile?) {
        val vf = file?.virtualFile ?: return
        Fixer.apply(project, vf, finding.entry, fix)
    }
}
