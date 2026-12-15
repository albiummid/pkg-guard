package dev.pkgguard

import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZoneOffset

/** One Suppression of src/types/suppression.ts. An empty `reason` or `expires` is left out of the sidecar request. */
class SuppressionState {
    var kind: String = "advisory"
    var id: String = ""
    var reason: String = ""
    var expires: String = ""
}

/** Snooze choices of the ignore prompt: the label and the days it lasts (0 = until removed). */
private val SNOOZES = listOf("Until I remove it" to 0, "7 days" to 7, "30 days" to 30, "90 days" to 90)

/**
 * The instant an `expires` value lapses, read the way the core's Date.parse reads it for the forms the plugin writes and the forms a
 * person might type: an instant with Z (`2026-12-31T10:00:00Z`), a date-time with an offset (`2026-12-31T10:00:00+02:00`), a date-time
 * without one (read in the system time zone, as Date.parse does), or a date alone, which lapses at UTC midnight at the start of that
 * day. Null when the text is none of these; the caller treats that as expired, like the core does.
 */
fun expiresAt(text: String): Instant? =
    runCatching { Instant.parse(text) }.getOrNull()
        ?: runCatching { OffsetDateTime.parse(text).toInstant() }.getOrNull()
        ?: runCatching { LocalDateTime.parse(text).atZone(ZoneId.systemDefault()).toInstant() }.getOrNull()
        ?: runCatching { LocalDate.parse(text).atStartOfDay(ZoneOffset.UTC).toInstant() }.getOrNull()

/** Whether a Suppression still applies at `now`. A value that is not a date counts as expired, like in the core. */
fun SuppressionState.isActive(now: Instant = Instant.now()): Boolean =
    expires.isEmpty() || expiresAt(expires)?.isAfter(now) == true

/** The Suppression as the sidecar reads it from its `suppressions` setting. */
fun SuppressionState.toSidecar(): Map<String, Any> {
    val m = mutableMapOf<String, Any>("kind" to kind, "id" to id)
    if (reason.isNotEmpty()) m["reason"] = reason
    if (expires.isNotEmpty()) m["expires"] = expires
    return m
}

/**
 * Asks for the optional reason and the snooze of a new Suppression. Null when the user cancels either dialog. Runs on the EDT, where
 * the intention action that applies the ignore fix runs.
 */
fun askSuppression(project: Project, kind: String, id: String): SuppressionState? {
    val reason = Messages.showInputDialog(project, "Why ignore $id? (optional)", "Pkg Guard", Messages.getQuestionIcon()) ?: return null
    val options = SNOOZES.map { it.first }.toTypedArray()
    val choice = Messages.showChooseDialog(project, "How long to ignore $id?", "Pkg Guard", Messages.getQuestionIcon(), options, options[0])
    if (choice < 0 || choice >= SNOOZES.size) return null
    val days = SNOOZES[choice].second
    return SuppressionState().apply {
        this.kind = kind
        this.id = id
        this.reason = reason.trim()
        this.expires = if (days > 0) Instant.now().plus(Duration.ofDays(days.toLong())).toString() else ""
    }
}

/** Every Suppression the settings hold, legacy ignore lists included (they never expire), with whether it still applies now. */
fun listSuppressions(state: PkgGuardSettings.State, now: Instant = Instant.now()): List<Pair<SuppressionState, Boolean>> {
    val legacy = state.ignoredAdvisories.map { SuppressionState().apply { kind = "advisory"; id = it } } +
        state.ignoredPackages.map { SuppressionState().apply { kind = "package"; id = it } }
    return (legacy + state.suppressions).map { it to it.isActive(now) }
}

/**
 * Milliseconds until the earliest active Suppression expires, kept within what an Alarm accepts. Null when no active Suppression has an
 * expiry. Pure: the caller passes the clock.
 */
fun nextSuppressionExpiryDelayMs(state: PkgGuardSettings.State, now: Instant = Instant.now()): Long? {
    val earliest = state.suppressions.filter { it.isActive(now) && it.expires.isNotEmpty() }.mapNotNull { expiresAt(it.expires) }.minOrNull() ?: return null
    return Duration.between(now, earliest).toMillis().coerceIn(1L, Int.MAX_VALUE.toLong())
}

/** Removes a Suppression from the structured list and from the legacy ignore list it may have come from. */
fun removeSuppression(state: PkgGuardSettings.State, kind: String, id: String) {
    state.suppressions.removeAll { it.kind == kind && it.id == id }
    (if (kind == "advisory") state.ignoredAdvisories else state.ignoredPackages).remove(id)
}
