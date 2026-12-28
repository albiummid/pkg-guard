package dev.pkgguard.ui.harness

import com.intellij.driver.client.Remote
import com.intellij.driver.sdk.Project
import com.intellij.driver.sdk.VirtualFile

// IDE classes the Driver SDK of build 242 has no interface for. Each interface names the IDE class it calls into; for a `utility`
// interface the methods are that class's static methods.

@Remote("com.intellij.openapi.vfs.LocalFileSystem")
interface LocalFileSystemRef {
    fun getInstance(): LocalFileSystemRef
    fun findFileByPath(path: String): VirtualFile?
}

@Remote("com.intellij.openapi.fileEditor.FileDocumentManager")
interface FileDocumentManagerRef {
    fun getInstance(): FileDocumentManagerRef
    fun getDocument(file: VirtualFile): DocumentRef?
}

@Remote("com.intellij.openapi.editor.Document")
interface DocumentRef {
    fun getText(): String
    fun getLineNumber(offset: Int): Int
}

@Remote("com.intellij.codeInsight.daemon.impl.DaemonCodeAnalyzerImpl")
interface DaemonCodeAnalyzerImplStatics {
    /** Every highlight of the document at or above `minSeverity` (null: all), including those of external annotators. */
    fun getHighlights(document: DocumentRef, minSeverity: HighlightSeverityRef?, project: Project): List<HighlightInfoRef>
}

@Remote("com.intellij.codeInsight.daemon.impl.HighlightInfo")
interface HighlightInfoRef {
    fun getDescription(): String?
    fun getToolTip(): String?
    fun getSeverity(): HighlightSeverityRef
    fun getStartOffset(): Int
    fun getEndOffset(): Int
}

@Remote("com.intellij.lang.annotation.HighlightSeverity")
interface HighlightSeverityRef {
    fun getName(): String
}
