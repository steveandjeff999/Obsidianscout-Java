package com.obsidianscout.ai.agent

import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.ApiMatches
import com.obsidianscout.db.ApiTeams
import com.obsidianscout.db.readTransaction
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.jdbc.selectAll

/** One scheduled match, as the draft kinds need it. */
internal data class SchedMatch(
    val key: String,
    val compLevel: String,
    val setNumber: Int?,
    val number: Int?,
    val red: List<Int>,
    val blue: List<Int>,
    val played: Boolean,
    val scheduledTime: Long?
) {
    val label: String
        get() = if (compLevel == "qm") "Q${number ?: "?"}" else "${compLevel.uppercase()}${setNumber ?: ""}-${number ?: "?"}"
    val teams: List<Int> get() = red + blue
}

/** Shared schedule and text helpers for the draft kinds. */
internal object AgentSchedule {
    /** Team numbers from a stored alliance: a JSON array (["frc254", ...], as sync writes it) or "frc254,frc1678". */
    fun teamsOf(raw: String): List<Int> {
        val keys = runCatching { Json.parseToJsonElement(raw).jsonArray.map { it.jsonPrimitive.content } }
            .getOrElse { raw.split(",") }
        return keys.mapNotNull(::teamNumberOf)
    }

    /** "frc254" / "254" / "frc254/9254" (the second number wins), the same rule as EventReadinessService. */
    fun teamNumberOf(key: String): Int? {
        val parts = key.split("/")
        parts.getOrNull(1)?.trim()?.toIntOrNull()?.let { return it }
        return parts[0].trim().lowercase().removePrefix("frc").removePrefix("ftc").toIntOrNull()
    }

    fun matches(eventKey: String): Map<String, SchedMatch> = readTransaction {
        ApiMatches.selectAll().where { ApiMatches.eventKey eq eventKey }.associate { m ->
            val key = m[ApiMatches.matchKey]
            key to SchedMatch(
                key = key,
                compLevel = m[ApiMatches.compLevel].lowercase(),
                setNumber = m[ApiMatches.setNumber],
                number = m[ApiMatches.matchNumber],
                red = teamsOf(m[ApiMatches.redTeams]),
                blue = teamsOf(m[ApiMatches.blueTeams]),
                played = m[ApiMatches.actualTime] != null,
                scheduledTime = m[ApiMatches.scheduledTime]
            )
        }
    }

    fun levelRank(level: String?): Int = when (level?.lowercase()) {
        "qm" -> 1; "ef" -> 2; "qf" -> 3; "sf" -> 4; "f" -> 5; else -> 0
    }

    val matchOrder: Comparator<SchedMatch> = compareBy({ levelRank(it.compLevel) }, { it.setNumber ?: 0 }, { it.number ?: 0 }, { it.key })

    /** A match key from the schedule; unknown keys are refused. */
    fun requireMatch(schedule: Map<String, SchedMatch>, raw: String): SchedMatch {
        val key = raw.trim().lowercase()
        return schedule[key] ?: bad("Match $key is not in this event's schedule.")
    }

    fun keyLabel(key: String, schedule: Map<String, SchedMatch>): String =
        schedule[key]?.label ?: key.substringAfter('_').uppercase()

    fun teamNames(eventKey: String, teams: Collection<Int>): Map<Int, String> = if (teams.isEmpty()) emptyMap() else readTransaction {
        ApiTeams.selectAll().where { (ApiTeams.eventKey eq eventKey) and (ApiTeams.teamNumber inList teams.toList()) }
            .associate { it[ApiTeams.teamNumber] to (it[ApiTeams.nickname] ?: it[ApiTeams.name] ?: "") }
    }

    fun memberNames(session: UserSession): Map<String, String> =
        AgentAccess.teamMembers(session.teamNumber, session.program).associate { it.userId to it.username }

    /** Trimmed text of at most [max] characters; blank or missing is refused with [what] in the message. */
    fun text(raw: String?, max: Int, what: String): String {
        val v = raw?.replace("\r\n", "\n")?.trim().orEmpty()
        if (v.isEmpty()) bad("$what is empty.")
        if (v.length > max) bad("$what is too long (max $max characters).")
        return v
    }

    fun parseObject(raw: String?): JsonObject =
        runCatching { Json.parseToJsonElement(raw ?: "{}") as? JsonObject }.getOrNull() ?: JsonObject(emptyMap())

    fun str(o: JsonObject?, key: String): String? = (o?.get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content

    /** A `document` preview block: one document, its target, the current text and the proposed text. */
    fun documentBlock(heading: String, target: String, before: String?, after: String, meta: List<Pair<String, String>> = emptyList(), format: String = "markdown"): JsonObject =
        buildJsonObject {
            put("heading", heading)
            put("target", target)
            put("format", format)
            before?.takeIf { it.isNotBlank() }?.let { put("before", it) }
            put("after", after)
            if (meta.isNotEmpty()) putJsonArray("meta") { meta.forEach { (k, v) -> add(buildJsonObject { put("label", k); put("value", v) }) } }
        }

    /** A `field_table` preview row. */
    fun fieldRow(group: String, label: String, field: String, before: String?, after: String?, reason: String? = null, change: String = "change"): JsonObject =
        buildJsonObject {
            put("group", group)
            put("label", label)
            put("field", field)
            before?.let { put("before", it) }
            after?.let { put("after", it) }
            reason?.takeIf { it.isNotBlank() }?.let { put("reason", it) }
            put("change", change)
        }

    fun emptyArray() = JsonArray(emptyList())
}
