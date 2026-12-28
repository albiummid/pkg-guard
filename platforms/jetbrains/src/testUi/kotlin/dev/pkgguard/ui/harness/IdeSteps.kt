package dev.pkgguard.ui.harness

import com.intellij.driver.client.Driver
import com.intellij.driver.model.OnDispatcher
import com.intellij.driver.sdk.getToolWindow
import com.intellij.driver.sdk.logicalPosition
import com.intellij.driver.sdk.openFile
import com.intellij.driver.sdk.singleProject
import com.intellij.driver.sdk.ui.components.JTreeUiComponent
import com.intellij.driver.sdk.ui.components.UiComponent
import com.intellij.driver.sdk.ui.components.codeEditor
import com.intellij.driver.sdk.ui.components.ideFrame
import com.intellij.driver.sdk.ui.UiText
import com.intellij.driver.sdk.ui.ui
import com.intellij.driver.sdk.waitFor
import java.awt.event.KeyEvent
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/** One editor highlight: 0-based line, severity name (`ERROR`, `WARNING`, `WEAK WARNING`, …) and its message. */
data class Highlight(val line: Int, val severity: String, val description: String, val toolTip: String = "")

/** Opens a project file in the editor, by its path relative to the project. */
fun Driver.openProjectFile(relative: String) = openFile(relative, singleProject(), false)

private fun Driver.document(path: String): DocumentRef {
    val file = utility(LocalFileSystemRef::class).getInstance().findFileByPath(path) ?: error("the IDE has no file $path")
    return utility(FileDocumentManagerRef::class).getInstance().getDocument(file) ?: error("no document for $path")
}

/** The editor's text of a file (unsaved changes included), by absolute path (see [SandboxProject.ideaPath]). */
fun Driver.documentText(path: String): String = withReadAction { document(path).getText() }

/** The current highlights of an open file, by absolute path, in document order. */
fun Driver.highlights(path: String): List<Highlight> = withReadAction {
    val doc = document(path)
    utility(DaemonCodeAnalyzerImplStatics::class).getHighlights(doc, null, singleProject())
        .map { Highlight(doc.getLineNumber(it.getStartOffset()), it.getSeverity().getName(), it.getDescription().orEmpty(), it.getToolTip().orEmpty()) }
}

/** Waits until the highlights of the file satisfy [ready], and returns them. */
fun Driver.waitForHighlights(path: String, timeout: Duration = 90.seconds, what: String, ready: (List<Highlight>) -> Boolean): List<Highlight> {
    var last: List<Highlight> = emptyList()
    try {
        waitFor(timeout, 1.seconds, "highlights: $what") {
            last = highlights(path)
            ready(last)
        }
    } catch (e: Exception) {
        throw AssertionError("timed out waiting for highlights: $what. Last seen:\n" + last.joinToString("\n"), e)
    }
    return last
}

/** Puts the caret at 0-based [line] / [column] of the focused code editor and presses Alt+Enter, which opens its intentions popup. */
fun Driver.showIntentions(line: Int, column: Int) {
    ideFrame {
        val editor = codeEditor()
        editor.setFocus()
        withContext(OnDispatcher.EDT) { editor.editor.getCaretModel().moveToLogicalPosition(logicalPosition(line, column)) }
        editor.keyboard { hotKey(KeyEvent.VK_ALT, KeyEvent.VK_ENTER) }
    }
}

/**
 * Puts the caret at 0-based [line] / [column] of the focused code editor, presses Alt+Enter and clicks the intention titled
 * [title] in the popup.
 */
fun Driver.applyIntention(line: Int, column: Int, title: String) {
    showIntentions(line, column)
    waitForPopupItem(title, 30.seconds).click()
}

/** Waits for a list item or label whose text contains [text] anywhere in the IDE's windows (popups included) and returns it. */
fun Driver.waitForPopupItem(text: String, timeout: Duration = 30.seconds): UiText {
    var found: UiText? = null
    var seen: List<String> = emptyList()
    try {
        waitFor(timeout, 500.milliseconds, "\"$text\" on screen") {
            val texts = ui.xx("//div[@class='JBList' or @class='MyList' or @class='HeavyWeightWindow']").list()
                // a window that is hidden or closing cannot be read (it has no screen location); the others still can
                .flatMap { c: UiComponent -> runCatching { c.findAllText() }.getOrDefault(emptyList()) }
            seen = texts.map { it.text }
            found = texts.firstOrNull { it.text.contains(text) }
            found != null
        }
    } catch (e: Exception) {
        // An empty list means no popup opened at all: the key press never arrived (no focus, or no rendered desktop).
        throw AssertionError("timed out waiting for \"$text\". List and popup texts on screen:\n" + seen.joinToString("\n"), e)
    }
    return found!!
}

/**
 * Shows the Pkg Guard tool window, expands its whole tree and returns every row as its path of node texts (from the project node
 * down), in display order.
 */
fun Driver.pkgGuardToolWindowRows(ready: (List<List<String>>) -> Boolean = { it.isNotEmpty() }, timeout: Duration = 60.seconds): List<List<String>> {
    withContext(OnDispatcher.EDT) { getToolWindow("Pkg Guard").show() }
    var rows: List<List<String>> = emptyList()
    try {
        waitFor(timeout, 1.seconds, "Pkg Guard tool window rows") {
            val tree = pkgGuardTree() ?: return@waitFor false
            tree.expandAll(10.seconds)
            rows = tree.collectExpandedPaths().map { it.path }
            ready(rows)
        }
    } catch (e: Exception) {
        throw AssertionError("timed out waiting for the Pkg Guard tool window. Last rows:\n" + rows.joinToString("\n") { it.joinToString(" / ") }, e)
    }
    return rows
}

/** Shows the Pkg Guard tool window of a single-project workspace and, once [manifest]'s scan is in, opens its [sections]. */
fun Driver.expandPkgGuardSections(manifest: String, vararg sections: String, timeout: Duration = 60.seconds) {
    withContext(OnDispatcher.EDT) { getToolWindow("Pkg Guard").show() }
    var tree: JTreeUiComponent? = null
    waitFor(timeout, 1.seconds, "Pkg Guard tool window sections ${sections.toList()}") {
        tree = pkgGuardTree()
        val texts = tree?.collectExpandedPaths().orEmpty().map { it.path.last() }
        sections.all { s -> texts.any { it.startsWith(s) } }
    }
    for (section in sections) tree!!.expandPath(manifest, section, fullMatch = false)
}

/** The tool window's tree: a plain platform `Tree` (the project view uses a subclass) whose rows include a dependency section. */
private fun Driver.pkgGuardTree(): JTreeUiComponent? =
    ui.xx("//div[@javaclass='com.intellij.ui.treeStructure.Tree']", JTreeUiComponent::class.java).list()
        .firstOrNull { t -> t.isVisible() && t.collectExpandedPaths().any { p -> p.path.any { it.startsWith("Needs attention") || it.startsWith("dependencies (") } } }
