package com.obsidianscout.ai.agent

import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.routes.ScoutingEntryRequest
import com.obsidianscout.scouting.DoubleScoutService
import com.obsidianscout.scouting.PickListCommentRequest
import com.obsidianscout.scouting.PickListCommentService
import com.obsidianscout.scouting.ResolveDisagreementRequest
import com.obsidianscout.scouting.ScoutingEntryRecord
import com.obsidianscout.scouting.ScoutingService
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.jetbrains.exposed.v1.jdbc.transactions.transaction

private fun shown(v: JsonElement?): String = when (v) {
    null, JsonNull -> "(blank)"
    is JsonPrimitive -> v.content.ifBlank { "(blank)" }
    else -> v.toString().take(200)
}

// ======================================================================= pick-list comments (D3)

@Serializable
data class PickCommentDraft(val team: Int, val kind: String = "note", val body: String)

@Serializable
data class PickCommentsPayload(val eventKey: String, val comments: List<PickCommentDraft>)

/** Adds Pro / Con / Note comments to teams on the pick list (catalog D3). */
object PickListCommentsKind : ProposalKind {
    override val id = "picklist.comments"
    override val label = "Pick list comments"
    override val description = "Adds Pro, Con and Note comments to teams on the pick list, drawn from scouting data and notes."
    override val access = AccessRule.AnalyticsOrAbove
    override val icon = "rate_review"
    override val group = "picks"
    override val features = listOf(FeatureFlags.PICK_LIST_COMMENTS)
    override val examples = listOf(
        "Add a pro and a con for each of our top 8 picks from the scouting notes",
        "Note on 1678 that their climb failed twice yesterday"
    )

    private val KINDS = setOf("pro", "con", "note")
    private const val MAX_COMMENTS = 60

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<PickCommentsPayload>(payload, "pick list comments")
        val eventKey = cleanEventKey(p.eventKey)
        if (p.comments.isEmpty()) bad("The draft has no comments.")
        if (p.comments.size > MAX_COMMENTS) bad("At most $MAX_COMMENTS comments in one draft.")
        val comments = p.comments.map {
            if (it.team <= 0) bad("Team numbers must be positive.")
            val kind = it.kind.trim().lowercase()
            if (kind !in KINDS) bad("A comment's kind must be pro, con or note.")
            PickCommentDraft(it.team, kind, AgentSchedule.text(it.body, PickListCommentService.MAX_BODY, "A comment for team ${it.team}"))
        }
        return encode(PickCommentsPayload(eventKey, comments))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(PickCommentsPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String {
        val p = decode(payload)
        return "Pick list comments: ${p.comments.size} on ${p.comments.map { it.team }.distinct().size} teams"
    }

    /** Comments are only added, so other people's edits never make the draft stale. */
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256(decode(payload).eventKey)

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val names = AgentSchedule.teamNames(p.eventKey, p.comments.map { it.team })
        val existing = runCatching { PickListCommentService.list(session, p.eventKey) }.getOrDefault(emptyList())
        val warnings = mutableListOf<PreviewWarning>()
        p.comments.forEach { c ->
            if (existing.any { it.teamNumber == c.team && it.body.trim().equals(c.body.trim(), true) }) {
                warnings += PreviewWarning("warn", "Team ${c.team} already has the comment \"${c.body.take(60)}\".")
            }
        }
        val rows = p.comments.sortedWith(compareBy({ it.team }, { listOf("pro", "con", "note").indexOf(it.kind) })).map { c ->
            AgentSchedule.fieldRow("Team ${c.team}${names[c.team]?.takeIf { it.isNotBlank() }?.let { " $it" } ?: ""}", "", c.kind.replaceFirstChar { it.uppercase() }, null, c.body, change = "add")
        }
        return ProposalPreview(
            summary = "Adds ${p.comments.size} comment${if (p.comments.size == 1) "" else "s"} on ${p.comments.map { it.team }.distinct().size} team${if (p.comments.map { it.team }.distinct().size == 1) "" else "s"}",
            counts = mapOf("added" to p.comments.size, "changed" to 0, "removed" to 0),
            warnings = warnings,
            view = "field_table",
            data = buildJsonObject { putJsonArray("rows") { rows.forEach { add(it) } } }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        transaction {
            p.comments.forEach { PickListCommentService.create(session, PickListCommentRequest(p.eventKey, it.team, it.kind, it.body)) }
        }
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("alliance-selection"))
        return buildJsonObject {
            put("comments", p.comments.size)
            put("link", "/pick-list")
        }
    }
}

// ======================================================================= double-scout resolutions (B1)

@Serializable
data class ResolutionDraft(
    val matchKey: String,
    val team: Int,
    /** keep | average | both_fine */
    val choice: String,
    /** For keep: the entry to keep. */
    val entryId: String? = null,
    val reason: String = ""
)

@Serializable
data class ResolutionsPayload(val eventKey: String, val items: List<ResolutionDraft>)

/** Decides double-scouted robot-matches whose two entries disagree (catalog B1). */
object DoubleScoutResolveKind : ProposalKind {
    override val id = "double_scout.resolve"
    override val label = "Double-scout decisions"
    override val description = "Decides robot-matches where two scouts disagree: keep one entry, average them, or mark both fine, with a reason for each."
    override val access = AccessRule.AnalyticsOrAbove
    override val icon = "rule"
    override val group = "quality"
    override val examples = listOf(
        "Go through the double-scouting disagreements and suggest which entry to keep",
        "Average the disagreements where the two scouts are within 3 points"
    )

    private val CHOICES = setOf("keep", "average", "both_fine")
    private const val MAX_ITEMS = 80

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<ResolutionsPayload>(payload, "double-scout decisions")
        val eventKey = cleanEventKey(p.eventKey)
        if (p.items.isEmpty()) bad("The draft has no decisions.")
        if (p.items.size > MAX_ITEMS) bad("At most $MAX_ITEMS decisions in one draft.")
        val open = DoubleScoutService.disagreements(session, eventKey).items.associateBy { it.matchKey.lowercase() to it.targetTeamNumber }
        val seen = mutableSetOf<Pair<String, Int>>()
        val items = p.items.map { r ->
            val key = r.matchKey.trim().lowercase() to r.team
            val d = open[key] ?: bad("Team ${r.team} in ${r.matchKey} has no double-scouting disagreement.")
            if (!seen.add(key)) bad("Team ${r.team} in ${r.matchKey} appears twice in the draft.")
            val choice = r.choice.trim().lowercase()
            if (choice !in CHOICES) bad("A decision must be keep, average or both_fine.")
            val entry = if (choice == "keep") {
                val id = r.entryId?.trim() ?: bad("Keeping one entry needs the entry to keep (team ${r.team}, ${r.matchKey}).")
                if (d.entries.none { it.id == id }) bad("Entry $id is not one of the entries for team ${r.team} in ${r.matchKey}.")
                id
            } else null
            ResolutionDraft(key.first, r.team, choice, entry, r.reason.trim().take(300))
        }
        return encode(ResolutionsPayload(eventKey, items))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(ResolutionsPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String = "Double-scout decisions: ${decode(payload).items.size}"

    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = decode(payload)
        val keys = p.items.map { it.matchKey to it.team }.toSet()
        return sha256(DoubleScoutService.disagreements(session, p.eventKey).items
            .filter { (it.matchKey.lowercase() to it.targetTeamNumber) in keys }
            .sortedBy { "${it.matchKey}|${it.targetTeamNumber}" }
            .joinToString("\n") { d -> "${d.matchKey}|${d.targetTeamNumber}|${d.choice}|${d.entries.map { it.id }.sorted()}" })
    }

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val schedule = AgentSchedule.matches(p.eventKey)
        val open = DoubleScoutService.disagreements(session, p.eventKey).items.associateBy { it.matchKey.lowercase() to it.targetTeamNumber }
        val warnings = mutableListOf<PreviewWarning>()
        val rows = mutableListOf<JsonObject>()
        var changed = 0
        p.items.forEach { r ->
            val d = open[r.matchKey to r.team]
            val group = "${AgentSchedule.keyLabel(r.matchKey, schedule)} · team ${r.team}"
            if (d == null) {
                warnings += PreviewWarning("warn", "$group no longer has a disagreement.", r.matchKey)
                return@forEach
            }
            if (d.choice != null) {
                changed++
                warnings += PreviewWarning("info", "$group was already decided (${d.choice}); this replaces it.", r.matchKey)
            }
            val decision = when (r.choice) {
                "keep" -> "Keep ${d.entries.firstOrNull { it.id == r.entryId }?.username ?: "one entry"}'s entry"
                "average" -> "Average the entries"
                else -> "Both entries are fine"
            }
            rows += AgentSchedule.fieldRow(group, d.entries.joinToString(" vs ") { it.username ?: "scout" }, "Decision", d.choice, decision, r.reason, if (d.choice == null) "add" else "change")
            d.diffs.take(6).forEach { diff ->
                rows += AgentSchedule.fieldRow(group, "", diff.key, null, diff.values.joinToString("  |  ") { shown(it) }, change = "same")
            }
        }
        return ProposalPreview(
            summary = "Decides ${p.items.size} double-scouted robot-match${if (p.items.size == 1) "" else "es"}",
            counts = mapOf("added" to p.items.size - changed, "changed" to changed, "removed" to 0),
            warnings = warnings,
            view = "field_table",
            data = buildJsonObject { putJsonArray("rows") { rows.forEach { add(it) } } }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        transaction {
            p.items.forEach { DoubleScoutService.resolve(session, ResolveDisagreementRequest(p.eventKey, it.matchKey, it.team, it.choice, it.entryId)) }
        }
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("scouting"))
        return buildJsonObject {
            put("decided", p.items.size)
            put("link", "/data-validation")
        }
    }
}

// ======================================================================= entry corrections (B3)

@Serializable
data class EntryFix(val entryId: String, val field: String, val value: JsonElement, val reason: String)

@Serializable
data class EntryFixesPayload(
    val eventKey: String,
    val fixes: List<EntryFix>,
    /** Filled in by the server: each field's value before the fix, kept in the history. */
    val original: Map<String, JsonElement> = emptyMap()
)

/**
 * Corrects values in submitted match scouting entries (catalog B3). Team admins only, the same as editing someone
 * else's entry on the Data page; every fix needs a reason, and the old values stay in the proposal history.
 */
object EntryCorrectionsKind : ProposalKind {
    override val id = "entries.correct"
    override val label = "Scouting entry fixes"
    override val description = "Corrects values in submitted match scouting entries, with a reason for each. The old values are kept in the history."
    override val access = AccessRule.Admin
    override val icon = "edit_note"
    override val group = "quality"
    override val examples = listOf(
        "Fix entries where auto points are higher than the alliance's whole auto score",
        "Q14 team 254: the scout typed 40 cones, it should be 4"
    )

    private const val MAX_FIXES = 40
    private val SKIP_TYPES = setOf("label", "divider", "section", "header", "text_block", "static_text", "info")
    private val META = setOf("team", "teamNumber", "targetTeamNumber", "match", "matchKey", "matchNumber", "eventKey", "event")

    private fun entries(session: UserSession, eventKey: String): Map<String, ScoutingEntryRecord> =
        ScoutingService.listEntries(session, includePrescout = false, all = true, eventKey = eventKey)
            .filter { it.ownerTeamNumber == session.teamNumber }.associateBy { it.id }

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<EntryFixesPayload>(payload, "entry fixes")
        val eventKey = cleanEventKey(p.eventKey)
        if (p.fixes.isEmpty()) bad("The draft has no fixes.")
        if (p.fixes.size > MAX_FIXES) bad("At most $MAX_FIXES fixes in one draft.")
        val config = ConfigService.getConfig(session.teamNumber, session.program)
        val fields = config.fields.filter { it.type.lowercase() !in SKIP_TYPES }.associateBy { it.id }
        val all = entries(session, eventKey)
        val seen = mutableSetOf<String>()
        val original = mutableMapOf<String, JsonElement>()
        val fixes = p.fixes.map { f ->
            val entry = all[f.entryId.trim()] ?: bad("Entry ${f.entryId} was not found among your team's entries at this event.")
            val field = fields[f.field.trim()] ?: bad("\"${f.field}\" is not a field on your match scouting form.")
            if (field.id in META) bad("Team and match can't be changed here.")
            if (!seen.add("${entry.id}|${field.id}")) bad("The same field of one entry is fixed twice.")
            val value = f.value as? JsonPrimitive ?: bad("A fixed value must be a number, text or true/false.")
            if (field.type.lowercase() in setOf("number", "counter", "slider", "rating", "stepper") && value.content.toDoubleOrNull() == null) {
                bad("${field.label} needs a number.")
            }
            field.min?.let { min -> value.content.toDoubleOrNull()?.let { if (it < min) bad("${field.label} can't be below $min.") } }
            field.max?.let { max -> value.content.toDoubleOrNull()?.let { if (it > max) bad("${field.label} can't be above $max.") } }
            original["${entry.id}|${field.id}"] = entry.data[field.id] ?: JsonNull
            EntryFix(entry.id, field.id, value, AgentSchedule.text(f.reason, 300, "The reason for fixing ${field.label}"))
        }
        return encode(EntryFixesPayload(eventKey, fixes, original))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(EntryFixesPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String {
        val p = decode(payload)
        return "Entry fixes: ${p.fixes.size} value${if (p.fixes.size == 1) "" else "s"} in ${p.fixes.map { it.entryId }.distinct().size} entries"
    }

    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = decode(payload)
        val all = entries(session, p.eventKey)
        return sha256(p.fixes.joinToString("\n") { "${it.entryId}|${it.field}|${all[it.entryId]?.data?.get(it.field)}" })
    }

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val schedule = AgentSchedule.matches(p.eventKey)
        val labels = ConfigService.getConfig(session.teamNumber, session.program).fields.associate { it.id to it.label }
        val all = entries(session, p.eventKey)
        val warnings = mutableListOf<PreviewWarning>()
        val rows = p.fixes.mapNotNull { f ->
            val e = all[f.entryId]
            if (e == null) {
                warnings += PreviewWarning("error", "Entry ${f.entryId} no longer exists.")
                return@mapNotNull null
            }
            val group = "${e.matchKey?.let { AgentSchedule.keyLabel(it.lowercase(), schedule) } ?: "?"} · team ${e.targetTeamNumber ?: "?"}"
            AgentSchedule.fieldRow(group, e.username ?: "scout", labels[f.field] ?: f.field, shown(e.data[f.field]), shown(f.value), f.reason)
        }
        warnings += PreviewWarning("info", "These are scouts' submitted values. The old values stay in this proposal's history.")
        return ProposalPreview(
            summary = "Fixes ${p.fixes.size} value${if (p.fixes.size == 1) "" else "s"} in ${p.fixes.map { it.entryId }.distinct().size} scouting entr${if (p.fixes.map { it.entryId }.distinct().size == 1) "y" else "ies"}",
            counts = mapOf("added" to 0, "changed" to rows.size, "removed" to 0),
            warnings = warnings,
            view = "field_table",
            data = buildJsonObject { putJsonArray("rows") { rows.forEach { add(it) } } }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val config = ConfigService.getConfig(session.teamNumber, session.program)
        transaction {
            val all = entries(session, p.eventKey)
            p.fixes.groupBy { it.entryId }.forEach { (id, fixes) ->
                val entry = all[id] ?: bad("Entry $id no longer exists.")
                val data = JsonObject(entry.data + fixes.associate { it.field to it.value })
                ScoutingService.updateEntry(session, id, ScoutingEntryRequest(data), config)
            }
        }
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("scouting"))
        return buildJsonObject {
            put("fixed", p.fixes.size)
            putJsonArray("original") { p.fixes.forEach { f -> add(buildJsonObject { put("entryId", f.entryId); put("field", f.field); put("value", p.original["${f.entryId}|${f.field}"] ?: JsonNull) }) } }
            put("link", "/data")
        }
    }
}
