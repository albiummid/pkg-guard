package dev.pkgguard

import com.google.gson.JsonParser
import com.intellij.icons.AllIcons
import com.intellij.ide.BrowserUtil
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.ActionPlaces
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.DefaultActionGroup
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.service
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.DumbAwareAction
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.SimpleToolWindowPanel
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.PopupHandler
import com.intellij.ui.ColoredTreeCellRenderer
import com.intellij.ui.ScrollPaneFactory
import com.intellij.ui.SimpleTextAttributes
import com.intellij.ui.content.ContentFactory
import com.intellij.ui.treeStructure.Tree
import java.awt.Component
import java.awt.datatransfer.StringSelection
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import javax.swing.JTree
import javax.swing.tree.DefaultMutableTreeNode
import javax.swing.tree.DefaultTreeModel
import javax.swing.tree.TreePath

private sealed interface Node
private data class ProjectNode(val file: VirtualFile) : Node
/** `id` stays the same while the title's counts change, so a section keeps its expanded state across redraws. */
private data class SectionNode(val title: String, val attention: Boolean = false, val id: String = title) : Node
private data class DepNode(val file: VirtualFile, val entry: Entry) : Node
private data class VersionNode(val file: VirtualFile, val entry: Entry, val version: String) : Node
private data class NotesNode(val title: String) : Node
private data class NoteNode(val text: String) : Node
private data class ScriptNode(val file: VirtualFile, val name: String, val command: String) : Node
/** One Suppression: an ignored Advisory or package, with whether it still applies. */
private data class SuppressionNode(val suppression: SuppressionState, val active: Boolean) : Node

class PkgGuardToolWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val panel = PkgGuardPanel(project)
        toolWindow.contentManager.addContent(ContentFactory.getInstance().createContent(panel, "", false))
        Disposer.register(toolWindow.disposable, panel)
        panel.scanMissingThenRebuild()
    }
}

private class PkgGuardPanel(private val project: Project) : SimpleToolWindowPanel(true, true), com.intellij.openapi.Disposable {
    private val svc = project.service<PkgGuardService>()
    private val model = DefaultTreeModel(DefaultMutableTreeNode())
    private val tree = Tree(model)

    /** Manifests whose first scan is still running: they show "Needs attention" with an auditing message instead of being absent. */
    @Volatile private var auditing: Set<String> = emptySet()

    init {
        tree.isRootVisible = false
        tree.cellRenderer = Renderer()
        tree.emptyText.text = "" // set by rebuild() once the manifests are known, never while they are being scanned
        javax.swing.ToolTipManager.sharedInstance().registerComponent(tree)
        setContent(ScrollPaneFactory.createScrollPane(tree))

        val refresh = object : DumbAwareAction("Refresh", "Re-scan all package.json files", AllIcons.Actions.Refresh) {
            override fun actionPerformed(e: AnActionEvent) = svc.refreshAll(clearCaches = true)
        }
        toolbar = ActionManager.getInstance().createActionToolbar(ActionPlaces.TOOLWINDOW_TOOLBAR_BAR, DefaultActionGroup(refresh), true).also { it.targetComponent = this }.component

        tree.addMouseListener(object : PopupHandler() {
            override fun invokePopup(comp: Component, x: Int, y: Int) {
                val node = selected() ?: return
                val actions = actionsFor(node)
                if (actions.isNotEmpty()) ActionManager.getInstance().createActionPopupMenu("PkgGuardPopup", DefaultActionGroup(actions)).component.show(comp, x, y)
            }
        })
        tree.addMouseListener(object : MouseAdapter() {
            override fun mouseClicked(e: MouseEvent) {
                if (e.clickCount == 2) when (val n = selected()) {
                    is DepNode -> open(n.file, n.entry.line, n.entry.nameStart)
                    is ProjectNode -> open(n.file, 0, 0)
                    else -> {}
                }
            }
        })
        // A finished scan only redraws the tree from the stored results. Starting scans from here would make every finished scan start more.
        project.messageBus.connect(this).subscribe(PKG_GUARD_TOPIC, PkgGuardListener { rebuild() })
    }

    private fun selected(): Node? = (tree.lastSelectedPathComponent as? DefaultMutableTreeNode)?.userObject as? Node

    private fun open(file: VirtualFile, line: Int, col: Int) = OpenFileDescriptor(project, file, line, col).navigate(true)

    /** Once, when the tool window opens: scans the projects that have no result yet (each scan redraws the tree), then draws what there is. */
    fun scanMissingThenRebuild() {
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                val missing = svc.findProjects().filter { !svc.states.containsKey(it.path) }
                auditing = missing.map { it.path }.toSet()
                if (missing.isNotEmpty()) rebuild() // draw the projects now, each with its section waiting on the audit
                missing.forEach {
                    try {
                        svc.scan(it)
                    } finally {
                        auditing = auditing - it.path
                    }
                }
            } catch (e: ProcessCanceledException) {
                return@executeOnPooledThread // the project closed
            } finally {
                auditing = emptySet()
            }
            rebuild()
        }
    }

    /** Rebuilds the tree from the stored scan results. Never starts a scan. */
    fun rebuild() {
        ApplicationManager.getApplication().executeOnPooledThread {
            val files = try {
                svc.findProjects()
            } catch (e: ProcessCanceledException) {
                return@executeOnPooledThread
            }
            val scripts = files.associateWith { scriptsOf(it) }
            val waiting = auditing
            ApplicationManager.getApplication().invokeLater({
                val root = DefaultMutableTreeNode()
                for (f in files) {
                    val st = svc.states[f.path]
                    val p = DefaultMutableTreeNode(ProjectNode(f))
                    if (st == null) {
                        if (f.path !in waiting) continue
                        p.add(DefaultMutableTreeNode(SectionNode("Needs attention · auditing…", attention = true, id = "attention")).also { s -> s.add(DefaultMutableTreeNode(NoteNode("Auditing dependencies…"))) })
                        root.add(p)
                        continue
                    }
                    fun depNode(e: Entry) = DefaultMutableTreeNode(DepNode(f, e)).also { d ->
                        // only versions newer than the installed one, so "Update to" never downgrades
                        st.newer[e.name].orEmpty().take(30).forEach { d.add(DefaultMutableTreeNode(VersionNode(f, e, it))) }
                    }
                    val attention = needsAttention(st.entries, st.findings)
                    if (attention.entries.isNotEmpty()) p.add(DefaultMutableTreeNode(SectionNode("Needs attention ${attentionSummary(attention)}", attention = true, id = "attention")).also { s -> attention.entries.forEach { s.add(depNode(it)) } })
                    val sc = scripts[f].orEmpty()
                    if (sc.isNotEmpty()) p.add(DefaultMutableTreeNode(SectionNode("scripts (${sc.size})", id = "scripts")).also { s -> sc.forEach { (n, c) -> s.add(DefaultMutableTreeNode(ScriptNode(f, n, c))) } })
                    for (section in listOf("dependencies", "devDependencies", "optionalDependencies")) {
                        val deps = st.entries.filter { it.section == section }
                        if (deps.isEmpty()) continue
                        p.add(DefaultMutableTreeNode(SectionNode("$section (${deps.size})", id = section)).also { s -> deps.forEach { s.add(depNode(it)) } })
                    }
                    if (st.notes.isNotEmpty()) p.add(DefaultMutableTreeNode(NotesNode("Notes (${st.notes.size}) · source: ${sourceLabel(st.source)}")).also { n -> st.notes.forEach { n.add(DefaultMutableTreeNode(NoteNode(it))) } })
                    root.add(p)
                }
                // One Suppressions section for the whole workspace, after the projects, not repeated under each of them.
                val projectCount = root.childCount
                val sups = listSuppressions(svc.settings.state)
                if (sups.isNotEmpty() && projectCount > 0) {
                    root.add(DefaultMutableTreeNode(SectionNode("Suppressions (${sups.size})", id = "suppressions")).also { s -> sups.forEach { (x, active) -> s.add(DefaultMutableTreeNode(SuppressionNode(x, active))) } })
                }
                val expanded = (0 until tree.rowCount).filter { tree.isExpanded(it) }.mapNotNull { tree.getPathForRow(it)?.let(::keyOf) }.toSet()
                tree.emptyText.text = emptyStateText(files.size)
                model.setRoot(root)
                // Sections start closed. A lone project opens to its section headers; with several, each opens when picked.
                // After that, redraws keep whatever the user opened.
                fun restore(path: TreePath) {
                    for (c in (path.lastPathComponent as DefaultMutableTreeNode).children()) {
                        val child = path.pathByAddingChild(c)
                        if (keyOf(child) in expanded) {
                            tree.expandPath(child)
                            restore(child)
                        }
                    }
                }
                for (i in 0 until projectCount) {
                    val path = TreePath(arrayOf(root, root.getChildAt(i)))
                    val key = keyOf(path)
                    val firstDraw = knownProjects.add(key)
                    if (if (firstDraw) projectCount == 1 else key in expanded) {
                        tree.expandPath(path)
                        restore(path)
                    }
                }
                if (sups.isNotEmpty() && projectCount > 0 && "suppressions" in expanded) tree.expandPath(TreePath(arrayOf(root, root.lastChild as DefaultMutableTreeNode)))
            }, project.disposed)
        }
    }

    /** Projects already drawn once; only a project seen for the first time gets the default expansion. */
    private val knownProjects = mutableSetOf<String>()

    /** A stable identity for a tree path that survives a redraw, which replaces every node object. */
    private fun keyOf(path: TreePath): String = path.path.drop(1).joinToString("/") { n ->
        when (val o = (n as DefaultMutableTreeNode).userObject) {
            is ProjectNode -> o.file.path
            is SectionNode -> o.id
            is NotesNode -> "notes"
            is DepNode -> o.entry.name
            is VersionNode -> o.version
            is ScriptNode -> o.name
            is SuppressionNode -> o.suppression.id
            is NoteNode -> o.text
            else -> ""
        }
    }

    private fun scriptsOf(file: VirtualFile): Map<String, String> = try {
        JsonParser.parseString(svc.textOf(file)).asJsonObject.getAsJsonObject("scripts")?.entrySet()?.associate { it.key to it.value.asString }.orEmpty()
    } catch (e: Exception) {
        emptyMap()
    }

    private fun actionsFor(node: Node): List<AnAction> {
        fun act(title: String, run: () -> Unit) = DumbAwareAction.create(title) { run() }
        return when (node) {
            is ProjectNode -> {
                val st = svc.states[node.file.path]
                listOfNotNull(
                    st?.let { act("Install all dependencies") { Installer.install(project, node.file, it.pm) } },
                    act("Re-scan this project") {
                        ApplicationManager.getApplication().executeOnPooledThread {
                            try {
                                svc.sidecar.call<Boolean>("clearCache") // fresh advisories and versions, like the toolbar Refresh
                                svc.scanText(node.file, svc.textOf(node.file), force = true)
                            } catch (e: ProcessCanceledException) {
                                // the project closed
                            }
                        }
                    },
                    act("Update all — patch") { UpdateFlow.updateAll(project, node.file, "patch") },
                    act("Update all — minor") { UpdateFlow.updateAll(project, node.file, "minor") },
                    act("Update all — major") { UpdateFlow.updateAll(project, node.file, "major") },
                    act("Add dependency…") { AddDependency.run(project, node.file, st?.pm) },
                    act("Fix vulnerabilities") { FixVulns.run(project, node.file) },
                    act("Upgrade report…") { UpdateFlow.upgradeReport(project, node.file) },
                    act("Open package.json") { open(node.file, 0, 0) },
                )
            }
            is DepNode -> {
                val st = svc.states[node.file.path]
                val bump = st?.bumps?.get(node.entry.name)
                val latest = st?.info?.get(node.entry.name)?.versions?.firstOrNull()
                listOfNotNull(
                    latest?.let { act("Update to latest ($it)") { UpdateFlow.update(project, node.file, node.entry, it) } },
                    bump?.patch?.let { act("Update to newest patch ($it)") { UpdateFlow.update(project, node.file, node.entry, it) } },
                    bump?.minor?.let { act("Update to newest minor ($it)") { UpdateFlow.update(project, node.file, node.entry, it) } },
                    bump?.major?.let { act("Update to newest major ($it)") { UpdateFlow.update(project, node.file, node.entry, it) } },
                    act("Update to version…") { UpdateFlow.update(project, node.file, node.entry, null) },
                    act("Check compatibility with version…") { UpdateFlow.update(project, node.file, node.entry, null, onlyReport = true) },
                    act("Show changelog…") { UpdateFlow.changelog(project, node.file, node.entry) },
                    act("Open on npm") { BrowserUtil.browse("https://www.npmjs.com/package/${node.entry.name}") },
                    act("Open repository") { UpdateFlow.openRepo(project, node.file, node.entry) },
                    act("Go to dependency") { open(node.file, node.entry.line, node.entry.nameStart) },
                    act("Remove dependency…") { RemoveDependency.run(project, node.file, node.entry.name, node.entry.section) },
                    act("Copy package name") { com.intellij.openapi.ide.CopyPasteManager.getInstance().setContents(StringSelection(node.entry.name)) },
                )
            }
            is VersionNode -> listOf(
                act("Update to ${node.version}") { UpdateFlow.update(project, node.file, node.entry, node.version) },
                act("Changelog: installed to this") { UpdateFlow.versionChangelog(project, node.file, node.entry, node.version, thisOnly = false) },
                act("Changelog: this version only") { UpdateFlow.versionChangelog(project, node.file, node.entry, node.version, thisOnly = true) },
            )
            is ScriptNode -> listOf(act("Run script") {
                val pm = svc.states[node.file.path]?.pm?.name ?: "npm"
                Installer.runScript(project, node.file.parent.path, pm, node.name)
            })
            is SuppressionNode -> listOf(act("Stop ignoring") {
                removeSuppression(svc.settings.state, node.suppression.kind, node.suppression.id)
                svc.refreshAll(clearCaches = false)
            })
            is SectionNode, is NotesNode, is NoteNode -> emptyList()
        }
    }

    override fun dispose() {}

    private inner class Renderer : ColoredTreeCellRenderer() {
        override fun customizeCellRenderer(tree: JTree, value: Any?, selected: Boolean, expanded: Boolean, leaf: Boolean, row: Int, hasFocus: Boolean) {
            toolTipText = null
            when (val n = (value as? DefaultMutableTreeNode)?.userObject) {
                is ProjectNode -> {
                    icon = AllIcons.Nodes.Module
                    val rel = project.basePath?.let { n.file.path.removePrefix(it).trimStart('/') } ?: n.file.path
                    append(rel, SimpleTextAttributes.REGULAR_BOLD_ATTRIBUTES)
                    val vulns = svc.states[n.file.path]?.findings?.count { it.kind == "vuln" || it.kind == "transitive" } ?: 0
                    if (vulns > 0) append("  $vulns vulnerable", SimpleTextAttributes.ERROR_ATTRIBUTES)
                }
                is SectionNode -> {
                    if (n.attention) icon = AllIcons.General.Warning
                    append(n.title, SimpleTextAttributes.GRAYED_BOLD_ATTRIBUTES)
                }
                is NotesNode -> {
                    icon = AllIcons.General.Information
                    append(n.title, SimpleTextAttributes.GRAYED_BOLD_ATTRIBUTES)
                }
                is NoteNode -> if (isCheckFailure(n.text)) {
                    icon = AllIcons.General.Error
                    append(n.text, SimpleTextAttributes.ERROR_ATTRIBUTES)
                } else append(n.text, SimpleTextAttributes.GRAYED_ATTRIBUTES)
                is DepNode -> {
                    val st = svc.states[n.file.path]
                    val usage = svc.usages[n.file.path]?.get(n.entry.name)
                    val findings = st?.findings?.filter { it.entry.name == n.entry.name && it.entry.section == n.entry.section }.orEmpty()
                    val worst = if (findings.any { it.level == "error" }) SimpleTextAttributes.ERROR_ATTRIBUTES else if (findings.any { it.level == "warning" }) SimpleTextAttributes.ERROR_ATTRIBUTES.derive(SimpleTextAttributes.STYLE_PLAIN, com.intellij.ui.JBColor.ORANGE, null, null) else SimpleTextAttributes.REGULAR_ATTRIBUTES
                    icon = when {
                        findings.any { it.level == "error" } -> AllIcons.General.Error
                        findings.any { it.level == "warning" } -> AllIcons.General.Warning
                        findings.any { it.level == "info" } -> AllIcons.General.Information
                        else -> AllIcons.Nodes.PpLib
                    }
                    append(n.entry.name, worst)
                    st?.installed?.get(n.entry.name)?.let { append("  $it", SimpleTextAttributes.GRAYED_ATTRIBUTES) }
                    usage?.let { append("  ·  ${it.tag}", SimpleTextAttributes.GRAYED_ATTRIBUTES) }
                    st?.bumps?.get(n.entry.name)?.let { b ->
                        val parts = listOfNotNull(b.patch?.let { "patch $it" }, b.minor?.let { "minor $it" }, b.major?.let { "major $it" })
                        if (parts.isNotEmpty()) append("  → " + parts.joinToString(" · "), SimpleTextAttributes.GRAY_ITALIC_ATTRIBUTES)
                    }
                    if (findings.any { it.kind == "vuln" || it.kind == "transitive" }) {
                        // the row says "no fix" only when every vulnerability on it is unfixed; a fixable one still offers an Update or Pin
                        val vulns = findings.filter { it.kind == "vuln" || it.kind == "transitive" }
                        val unfixed = vulns.all { it.unfixed == true }
                        append(if (unfixed) "  ⚠ vulnerable, no fix" else "  ⚠ vulnerable", SimpleTextAttributes.ERROR_ATTRIBUTES)
                    }
                    if (findings.any { it.kind == "deprecated" }) append("  deprecated", SimpleTextAttributes.GRAYED_ATTRIBUTES)
                    if (findings.any { it.kind == "unsynced" }) append("  out of sync", SimpleTextAttributes.GRAYED_ATTRIBUTES)
                    toolTipText = formatDepTooltip(n.entry.name, n.entry.range, st?.installed?.get(n.entry.name), usage, findings)
                }
                is VersionNode -> {
                    append(n.version)
                    val installed = svc.states[n.file.path]?.installed?.get(n.entry.name)
                    if (n.version == installed) append("  installed", SimpleTextAttributes.GRAYED_ATTRIBUTES)
                }
                is ScriptNode -> {
                    icon = AllIcons.Actions.Execute
                    append(n.name)
                    append("  ${n.command}", SimpleTextAttributes.GRAYED_ATTRIBUTES)
                }
                is SuppressionNode -> {
                    icon = if (n.active) AllIcons.General.Information else AllIcons.General.Warning
                    append(n.suppression.id, SimpleTextAttributes.REGULAR_ATTRIBUTES)
                    val until = when {
                        n.suppression.expires.isEmpty() -> "no expiry"
                        n.active -> "until ${n.suppression.expires.take(10)}"
                        else -> "expired ${n.suppression.expires.take(10)}"
                    }
                    val text = listOf(n.suppression.reason, until).filter { it.isNotEmpty() }.joinToString(" · ")
                    append("  $text", SimpleTextAttributes.GRAYED_ATTRIBUTES)
                }
            }
        }
    }
}
