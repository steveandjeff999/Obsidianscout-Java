package com.obsidianscout.ai.agent

import com.obsidianscout.analytics.AnalyticsReportService
import com.obsidianscout.analytics.CreateReportRequest
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.integrations.ImportCheckRequest
import com.obsidianscout.integrations.ImportCommitRequest
import com.obsidianscout.integrations.ImportParseTextRequest
import com.obsidianscout.integrations.ImportedMatch
import com.obsidianscout.integrations.ScheduleImportService
import com.obsidianscout.scouting.CreateShareRequest
import com.obsidianscout.scouting.ShareService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.time.Instant
import java.time.temporal.ChronoUnit

// ======================================================================= custom analytics report (F4)

@Serializable
data class ReportWidgetDraft(
    /** kpi | bar | stacked_bar | line | scatter | box | radar | donut | heatmap | histogram | matrix */
    val type: String,
    val title: String,
    /** A scouting form field id, calc_total_score / calc_auto_score / calc_teleop_score / calc_endgame_score, or calc_pts_<field id>. */
    val measure: String,
    val aggregation: String = "avg",
    val secondaryMeasures: List<String> = emptyList(),
    val topN: Int = 0,
    /** col-3 | col-4 | col-6 | col-8 | col-12 */
    val width: String = "col-6"
)

@Serializable
data class AnalyticsReportPayload(
    val title: String,
    val category: String = "Assistant",
    val description: String = "",
    val eventKey: String = "",
    val teams: List<Int> = emptyList(),
    val widgets: List<ReportWidgetDraft>,
    val isShared: Boolean = false
)

/** Saves a Custom Analytics report the user described (catalog F4). */
object AnalyticsReportKind : ProposalKind {
    override val id = "analytics.report"
    override val label = "Custom Analytics report"
    override val description = "Saves a Custom Analytics report built from the charts you describe, so it can be opened and edited later."
    override val access = AccessRule.AnalyticsOrPage("custom-analytics")
    override val icon = "dashboard_customize"
    override val group = "reports"
    override val features = listOf(FeatureFlags.CUSTOM_ANALYTICS)
    override val examples = listOf(
        "Make a report with average total points, auto vs teleop, and a radar of our top 6 picks",
        "Save a scouting accuracy dashboard for this event"
    )

    private val TYPES = setOf("kpi", "bar", "stacked_bar", "line", "scatter", "box", "violin", "radar", "donut", "heatmap", "histogram", "matrix")
    private val AGGREGATIONS = setOf("avg", "sum", "max", "min", "count", "median", "stdev")
    private val WIDTHS = setOf("col-3", "col-4", "col-6", "col-8", "col-12")
    private val CALC = setOf("calc_total_score", "calc_auto_score", "calc_teleop_score", "calc_endgame_score", "matchNumber")

    private fun measures(session: UserSession): Map<String, String> {
        val fields = ConfigService.getConfig(session.teamNumber, session.program).fields
        return CALC.associateWith { it.removePrefix("calc_").replace('_', ' ') } +
            fields.associate { it.id to it.label } + fields.associate { "calc_pts_${it.id}" to "${it.label} points" }
    }

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<AnalyticsReportPayload>(payload, "report")
        if (p.widgets.isEmpty()) bad("The report has no charts.")
        if (p.widgets.size > 16) bad("At most 16 charts in one report.")
        val known = measures(session)
        val widgets = p.widgets.map { w ->
            val type = w.type.trim().lowercase()
            if (type !in TYPES) bad("Chart type must be one of ${TYPES.joinToString(", ")}.")
            val agg = w.aggregation.trim().lowercase()
            if (agg !in AGGREGATIONS) bad("Aggregation must be one of ${AGGREGATIONS.joinToString(", ")}.")
            fun measure(m: String): String = m.trim().takeIf { it in known } ?: bad("\"$m\" is not a measure. Use a field id from your scouting form or ${CALC.joinToString(", ")}.")
            ReportWidgetDraft(type, AgentSchedule.text(w.title, 80, "A chart title"), measure(w.measure), agg, w.secondaryMeasures.take(4).map(::measure),
                w.topN.coerceIn(0, 60), w.width.trim().takeIf { it in WIDTHS } ?: "col-6")
        }
        val eventKey = p.eventKey.trim().ifBlank { null }?.let(::cleanEventKey).orEmpty()
        return encode(AnalyticsReportPayload(AgentSchedule.text(p.title, 100, "The report title"), p.category.trim().take(40).ifBlank { "Assistant" },
            p.description.trim().take(300), eventKey, p.teams.filter { it > 0 }.distinct().take(60), widgets, p.isShared))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(AnalyticsReportPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = decode(payload).eventKey.ifBlank { null }
    override fun title(payload: JsonObject): String = "Report: ${decode(payload).title}"
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256("report")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val names = measures(session)
        val warnings = buildList {
            if (AnalyticsReportService.listReports(session).any { it.title.equals(p.title, true) }) add(PreviewWarning("info", "A report called \"${p.title}\" already exists; this adds another."))
            if (p.isShared) add(PreviewWarning("info", "The report is shared with your whole team."))
        }
        val rows = p.widgets.map { w ->
            val what = buildString {
                append("${w.aggregation} of ${names[w.measure] ?: w.measure}")
                if (w.secondaryMeasures.isNotEmpty()) append(" with ${w.secondaryMeasures.joinToString(", ") { names[it] ?: it }}")
                append(" by team")
                if (w.topN > 0) append(", top ${w.topN}")
            }
            AgentSchedule.fieldRow(p.title, w.type.replace('_', ' '), w.title, null, what, change = "add")
        }
        return ProposalPreview(
            summary = "Saves the report \"${p.title}\" with ${p.widgets.size} chart${if (p.widgets.size == 1) "" else "s"}",
            counts = mapOf("added" to p.widgets.size, "changed" to 0, "removed" to 0),
            warnings = warnings,
            view = "field_table",
            data = buildJsonObject { putJsonArray("rows") { rows.forEach { add(it) } } }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val config = buildJsonObject {
            put("title", p.title)
            put("category", p.category)
            put("description", p.description)
            put("isShared", p.isShared)
            put("isDefault", false)
            putJsonObject("slicers") {
                put("eventKey", p.eventKey)
                putJsonArray("teamNumbers") { p.teams.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } }
                put("practice", true); put("quals", true); put("playoffs", true); put("includePrescout", true)
            }
            putJsonArray("calculatedMetrics") {}
            putJsonArray("widgets") {
                p.widgets.forEachIndexed { i, w ->
                    add(buildJsonObject {
                        put("id", "w_agent_${i + 1}")
                        put("type", w.type)
                        put("title", w.title)
                        put("subtitle", "")
                        put("width", w.width)
                        put("dimension", "teamNumber")
                        put("measure", w.measure)
                        put("aggregation", w.aggregation)
                        putJsonArray("secondaryMeasures") { w.secondaryMeasures.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } }
                        put("palette", "obsidian")
                        put("sort", "val_desc")
                        put("topN", w.topN)
                    })
                }
            }
        }
        val created = AnalyticsReportService.createReport(session, CreateReportRequest(p.title, p.category, p.description.ifBlank { null },
            strictJson.encodeToString(JsonObject.serializer(), config), p.isShared, false))
        return buildJsonObject {
            put("reportId", created.id)
            put("link", "/custom-analytics?report=${created.id}")
        }
    }
}

// ======================================================================= share link (F5)

@Serializable
data class SharePayload(
    val title: String,
    val description: String = "",
    /** match_data | pit_data | qual_data */
    val resourceType: String,
    val eventKey: String,
    /** team | alliance | public */
    val accessScope: String = "team",
    val expiresInDays: Int = 7
)

/** Creates a read-only share link to the team's data for an event (catalog F5). */
object ShareLinkKind : ProposalKind {
    override val id = "share.create"
    override val label = "Share link"
    override val description = "Creates a read-only link to your match, pit or qualitative data for an event. Private notes are always hidden."
    override val access = AccessRule.AnalyticsOrAbove
    override val icon = "share"
    override val group = "reports"
    override val examples = listOf("Make a link to our pit data for our alliance partners, good for 3 days")

    private val TYPES = mapOf("match_data" to "Match scouting data", "pit_data" to "Pit scouting data", "qual_data" to "Qualitative scouting data")
    private val SCOPES = mapOf("team" to "Your team only", "alliance" to "Your scouting alliance", "public" to "Anyone with the link")

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<SharePayload>(payload, "share link")
        val type = p.resourceType.trim().lowercase()
        if (type !in TYPES) bad("Data to share must be ${TYPES.keys.joinToString(", ")}.")
        val scope = p.accessScope.trim().lowercase()
        if (scope !in SCOPES) bad("Who can open it must be team, alliance or public.")
        if (p.expiresInDays !in 1..30) bad("A link can last 1 to 30 days.")
        return encode(SharePayload(AgentSchedule.text(p.title, 120, "The title"), p.description.trim().take(500), type, cleanEventKey(p.eventKey), scope, p.expiresInDays))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(SharePayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()
    override fun title(payload: JsonObject): String = "Share link: ${decode(payload).title}"
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256("share")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val warnings = buildList {
            if (p.accessScope == "public") add(PreviewWarning("warn", "Anyone with the link can open it until it expires."))
        }
        val rows = listOf(
            AgentSchedule.fieldRow(p.title, "", "Data", null, TYPES[p.resourceType], change = "add"),
            AgentSchedule.fieldRow(p.title, "", "Event", null, p.eventKey, change = "add"),
            AgentSchedule.fieldRow(p.title, "", "Who can open it", null, SCOPES[p.accessScope], change = "add"),
            AgentSchedule.fieldRow(p.title, "", "Expires", null, "After ${p.expiresInDays} day${if (p.expiresInDays == 1) "" else "s"}", change = "add"),
            AgentSchedule.fieldRow(p.title, "", "Private notes", null, "Hidden", change = "add")
        )
        return ProposalPreview(
            summary = "Creates a link to your ${TYPES[p.resourceType]?.lowercase()} for ${p.eventKey}",
            counts = mapOf("added" to 1, "changed" to 0, "removed" to 0),
            warnings = warnings,
            view = "field_table",
            data = buildJsonObject { putJsonArray("rows") { rows.forEach { add(it) } } }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val link = runBlocking(Dispatchers.IO) {
            ShareService.createShare(session, CreateShareRequest(
                title = p.title, description = p.description.ifBlank { null }, resourceType = p.resourceType, targetEventKey = p.eventKey,
                accessScope = p.accessScope, redactPrivateNotes = true, expiresAt = Instant.now().plus(p.expiresInDays.toLong(), ChronoUnit.DAYS).toString()
            ))
        }
        return buildJsonObject {
            put("shareId", link.id)
            put("link", "/shared/${link.token}")
        }
    }
}

// ======================================================================= schedule import (G3)

@Serializable
data class ScheduleImportPayload(
    val eventKey: String,
    /** The pasted schedule text; read into [rows] when the draft is made, then dropped. */
    val text: String = "",
    val rows: List<ImportedMatch> = emptyList(),
    /** merge (add and update) or replace (also remove saved matches the paste doesn't have). */
    val mode: String = "merge"
)

/** Imports a match schedule the user pasted (catalog G3). */
object ScheduleImportKind : ProposalKind {
    override val id = "schedule.import"
    override val label = "Schedule import"
    override val description = "Reads a match schedule you pasted (a table, a PDF's text, a list) and saves it as the event's schedule."
    override val access = AccessRule.Admin
    override val icon = "event_upcoming"
    override val group = "reports"
    override val features = listOf(FeatureFlags.SCHEDULE_IMPORT)
    override val examples = listOf("Here's the practice schedule from the pit board: ... import it")

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<ScheduleImportPayload>(payload, "schedule import")
        val eventKey = cleanEventKey(p.eventKey)
        val mode = p.mode.trim().lowercase().ifBlank { "merge" }
        if (mode !in setOf("merge", "replace")) bad("Mode must be merge or replace.")
        val rows = if (p.text.isNotBlank()) ScheduleImportService.parseText(session, ImportParseTextRequest(eventKey, p.text)).rows else p.rows
        if (rows.isEmpty()) bad("No matches could be read from that schedule.")
        if (rows.size > 400) bad("At most 400 matches in one import.")
        val errors = ScheduleImportService.recheck(session, ImportCheckRequest(eventKey, rows)).issues.filter { it.level == "error" }
        if (errors.isNotEmpty()) bad("The schedule has ${errors.size} problem(s) to fix first: ${errors.take(3).joinToString("; ") { it.message }}")
        return encode(ScheduleImportPayload(eventKey, "", rows, mode))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(ScheduleImportPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()
    override fun title(payload: JsonObject): String = decode(payload).let { "Schedule import: ${it.rows.size} matches (${it.mode})" }

    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = decode(payload)
        val check = ScheduleImportService.recheck(session, ImportCheckRequest(p.eventKey, p.rows))
        return sha256(check.diffs.joinToString("|") { "${it.status}:${it.old?.red}:${it.old?.blue}" } + check.removed.size)
    }

    private fun label(m: ImportedMatch) = if (m.compLevel == "practice") "P${m.matchNumber ?: "?"}" else "Q${m.matchNumber ?: "?"}"

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val check = ScheduleImportService.recheck(session, ImportCheckRequest(p.eventKey, p.rows))
        val warnings = check.issues.map { i ->
            PreviewWarning(i.level, (i.row?.let { r -> check.rows.getOrNull(r)?.let { "${label(it)}: " } } ?: "") + i.message)
        }.toMutableList()
        if (p.mode == "replace" && check.removed.isNotEmpty()) warnings += PreviewWarning("warn", "${check.removed.size} saved match(es) not in the paste would be deleted.")
        fun teams(m: ImportedMatch?) = m?.let { "Red ${it.red.joinToString(", ")} · Blue ${it.blue.joinToString(", ")}" }
        val rows = check.rows.mapIndexedNotNull { i, m ->
            val d = check.diffs.getOrNull(i)
            when (d?.status) {
                "new" -> AgentSchedule.fieldRow(label(m), m.timeText ?: "", "Alliances", null, teams(m), change = "add")
                "changed" -> AgentSchedule.fieldRow(label(m), m.timeText ?: "", "Alliances", teams(d.old), teams(m), change = "change")
                else -> null
            }
        } + (if (p.mode == "replace") check.removed.map { AgentSchedule.fieldRow(label(it), it.timeText ?: "", "Alliances", teams(it), null, change = "remove") } else emptyList())
        val added = check.diffs.count { it.status == "new" }
        val changed = check.diffs.count { it.status == "changed" }
        val removed = if (p.mode == "replace") check.removed.size else 0
        val unchanged = check.diffs.count { it.status == "unchanged" }
        return ProposalPreview(
            summary = "Imports ${check.rows.size} matches: $added new, $changed changed${if (removed > 0) ", $removed removed" else ""}${if (unchanged > 0) ", $unchanged unchanged" else ""}",
            counts = mapOf("added" to added, "changed" to changed, "removed" to removed),
            warnings = warnings,
            view = "field_table",
            data = buildJsonObject { putJsonArray("rows") { rows.forEach { add(it) } } }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val res = ScheduleImportService.commit(session, ImportCommitRequest(p.eventKey, p.rows, p.mode))
        com.obsidianscout.cache.RedisCache.bumpEventVersion(p.eventKey)
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("schedule", "rankings"))
        return buildJsonObject {
            put("saved", res.saved)
            put("removed", res.removed)
            put("link", "/matches")
        }
    }
}
