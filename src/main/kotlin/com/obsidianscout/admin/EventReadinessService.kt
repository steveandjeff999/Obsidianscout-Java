package com.obsidianscout.admin

import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.db.ApiMatches
import com.obsidianscout.db.ScoutingAssignments
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.IntegrationService
import com.obsidianscout.integrations.MatchCanonical
import com.obsidianscout.integrations.SharedApiKeyService
import com.obsidianscout.integrations.TeamCacheOverrideService
import com.obsidianscout.routes.EventRecord
import com.obsidianscout.scouting.AllianceService
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.selectAll
import java.time.Duration
import java.time.Instant
import java.time.LocalDate

/**
 * One line of the pre-event checklist. [status] is ok, warn, fail or info. [params] carries the numbers the
 * page puts into the line's text (counts, dates, source names), so wording and translation stay on the client.
 */
@Serializable
data class ReadinessCheck(
    val id: String,
    val status: String,
    val params: Map<String, String> = emptyMap(),
    /** Page that fixes it, e.g. /admin-settings or /assignments. */
    val link: String? = null
)

@Serializable
data class EventReadinessResponse(
    val eventKey: String,
    val eventName: String? = null,
    val startDate: String? = null,
    val checks: List<ReadinessCheck>,
    val okCount: Int,
    val warnCount: Int,
    val failCount: Int,
    val generatedAt: Long
)

/** Everything the checklist looks at, read in one go so [EventReadinessService.evaluate] stays pure. */
internal data class ReadinessSnapshot(
    val program: String,
    val eventKey: String,
    val event: EventRecord?,
    val teamCount: Int,
    val qualMatchCount: Int,
    val qualSlots: Int,
    val assignedQualSlots: Int,
    val pitAssignments: Int,
    val lastSyncedAt: Instant?,
    val hasTbaKey: Boolean,
    val hasFirstKey: Boolean,
    val hasMatch13Key: Boolean,
    val rateLimitedSources: List<String>,
    val useEpa: Boolean,
    val useOpr: Boolean,
    val useXp: Boolean,
    val matchFieldCount: Int,
    val scoringFieldCount: Int,
    val pitFieldCount: Int,
    val userCount: Int
)

/**
 * Pre-event checklist for admins: is the event picked and synced, are the API keys and stats sources set up,
 * do the scouting forms score points, are there enough scouts and are the qualification matches assigned.
 */
object EventReadinessService {
    /** One scout per robot in a match: 3 v 3 in FRC, 2 v 2 in FTC. */
    const val SCOUTS_PER_MATCH = 6
    const val FTC_SCOUTS_PER_MATCH = 4
    /** Event data older than this is called out as stale. */
    val STALE_SYNC: Duration = Duration.ofHours(24)

    fun check(session: UserSession): EventReadinessResponse = evaluate(snapshot(session), Instant.now(), LocalDate.now())

    internal fun snapshot(session: UserSession): ReadinessSnapshot {
        val settings = AllianceService.getEffectiveSettings(session.teamNumber, session.program)
        val program = if (session.program.equals("FTC", ignoreCase = true)) "FTC" else "FRC"
        val eventKey = settings.resolvedEventKey().lowercase().trim()
        val matchConfig = runCatching { ConfigService.getConfig(session.teamNumber, session.program) }.getOrNull()
        val pitConfig = runCatching { ConfigService.getPitConfig(session.teamNumber, session.program) }.getOrNull()

        val counts = readTransaction {
            val teams = if (eventKey.isBlank()) 0 else TeamCacheOverrideService.teamRows(eventKey, session.teamNumber, session.program).size
            val quals = if (eventKey.isBlank()) emptyList() else TeamCacheOverrideService.matchRows(eventKey, session.teamNumber, session.program)
                .filter { MatchCanonical.normalizeCompLevel(it[ApiMatches.compLevel]) == "qm" }
            val qualSlotKeys = quals.flatMap { row ->
                val teamsInMatch = decodeTeams(row[ApiMatches.redTeams]) + decodeTeams(row[ApiMatches.blueTeams])
                teamsInMatch.mapNotNull { key -> teamNumberOf(key)?.let { row[ApiMatches.matchKey].lowercase() to it } }
            }.toSet()

            val assignments = if (eventKey.isBlank()) emptyList() else ScoutingAssignments.selectAll().where {
                (ScoutingAssignments.ownerTeamNumber eq session.teamNumber) and
                    (ScoutingAssignments.program eq session.program) and
                    (ScoutingAssignments.eventKey.lowerCase() eq eventKey)
            }.toList()
            val assignedSlots = assignments
                .filter { it[ScoutingAssignments.assignmentType].equals("MATCH", ignoreCase = true) }
                .mapNotNull { row ->
                    val matchKey = row[ScoutingAssignments.matchKey]?.lowercase() ?: return@mapNotNull null
                    val target = row[ScoutingAssignments.targetTeamNumber] ?: return@mapNotNull null
                    matchKey to target
                }
                .filter { it in qualSlotKeys }
                .toSet()
            val pit = assignments.count { it[ScoutingAssignments.assignmentType].equals("PIT", ignoreCase = true) }

            val users = Users.selectAll().where {
                (Users.teamNumber eq session.teamNumber) and com.obsidianscout.guest.GuestAccounts.peopleOnly() and (Users.program eq session.program)
            }.count().toInt()

            listOf(teams, quals.size, qualSlotKeys.size, assignedSlots.size, pit, users)
        }

        return ReadinessSnapshot(
            program = program,
            eventKey = eventKey,
            event = if (eventKey.isBlank()) null else IntegrationService.getEvent(eventKey, session.teamNumber, session.program),
            teamCount = counts[0],
            qualMatchCount = counts[1],
            qualSlots = counts[2],
            assignedQualSlots = counts[3],
            pitAssignments = counts[4],
            lastSyncedAt = if (eventKey.isBlank()) null else IntegrationService.eventSyncedAt(eventKey),
            hasTbaKey = settings.apiKeys.tbaKey.isNotBlank(),
            hasFirstKey = settings.apiKeys.firstUsername.isNotBlank() && settings.apiKeys.firstKey.isNotBlank(),
            hasMatch13Key = settings.apiKeys.match13Key.isNotBlank(),
            rateLimitedSources = runCatching { SharedApiKeyService.rateLimitedSources(program).map { it.label } }.getOrDefault(emptyList()),
            useEpa = program == "FRC" && settings.useStatboticsEpa,
            useOpr = settings.useTbaOpr,
            useXp = program == "FRC" && settings.useMatch13xP,
            matchFieldCount = matchConfig?.let { inputFields(it) } ?: 0,
            scoringFieldCount = matchConfig?.let { scoringFields(it) } ?: 0,
            pitFieldCount = pitConfig?.let { inputFields(it) } ?: 0,
            userCount = counts[5]
        )
    }

    internal fun evaluate(s: ReadinessSnapshot, now: Instant, today: LocalDate): EventReadinessResponse {
        val checks = mutableListOf<ReadinessCheck>()
        val settingsLink = "/admin-settings"

        // 1. Event picked and known.
        if (s.eventKey.isBlank()) {
            checks += ReadinessCheck("event_selected", "fail", link = settingsLink)
        } else if (s.event == null) {
            checks += ReadinessCheck("event_selected", "fail", mapOf("eventKey" to s.eventKey), settingsLink)
        } else {
            val params = buildMap {
                put("eventKey", s.eventKey)
                put("name", s.event.name)
                s.event.startDate?.let { put("startDate", it.take(10)) }
                daysUntil(s.event.startDate, today)?.let { put("daysUntil", it.toString()) }
            }
            checks += ReadinessCheck("event_selected", "ok", params)
        }

        // 2. Data source credentials.
        val keyCheck = when {
            s.program == "FTC" -> ReadinessCheck("api_keys", "ok", mapOf("sources" to if (s.hasFirstKey) "FTC Scout, FIRST" else "FTC Scout"))
            !s.hasTbaKey && !s.hasFirstKey -> ReadinessCheck("api_keys", "fail", link = settingsLink)
            else -> ReadinessCheck("api_keys", "ok", mapOf("sources" to listOfNotNull(
                "The Blue Alliance".takeIf { s.hasTbaKey }, "FIRST".takeIf { s.hasFirstKey }
            ).joinToString(", ")))
        }
        checks += keyCheck
        if (s.rateLimitedSources.isNotEmpty()) {
            checks += ReadinessCheck("shared_keys_rate_limited", "warn", mapOf("sources" to s.rateLimitedSources.joinToString(", ")), settingsLink)
        }

        // 3. Teams and schedule synced.
        if (s.eventKey.isNotBlank()) {
            checks += if (s.teamCount > 0) {
                ReadinessCheck("teams_synced", "ok", mapOf("count" to s.teamCount.toString()))
            } else {
                ReadinessCheck("teams_synced", "fail", link = "/events")
            }
            checks += if (s.qualMatchCount > 0) {
                ReadinessCheck("schedule_synced", "ok", mapOf("count" to s.qualMatchCount.toString()))
            } else {
                // Normal until the schedule is published, usually the evening before quals.
                ReadinessCheck("schedule_synced", "warn", link = "/matches")
            }
            checks += when {
                s.lastSyncedAt == null -> ReadinessCheck("last_sync", "warn", link = "/events")
                Duration.between(s.lastSyncedAt, now) > STALE_SYNC ->
                    ReadinessCheck("last_sync", "warn", mapOf("syncedAt" to s.lastSyncedAt.toEpochMilli().toString()), "/events")
                else -> ReadinessCheck("last_sync", "ok", mapOf("syncedAt" to s.lastSyncedAt.toEpochMilli().toString()))
            }
        }

        // 4. Stats sources for predictions.
        val enabled = listOfNotNull("Statbotics EPA".takeIf { s.useEpa }, "Match 13 xP".takeIf { s.useXp },
            (if (s.program == "FTC") "FTC Scout OPR" else "TBA OPR").takeIf { s.useOpr })
        checks += when {
            s.useXp && !s.hasMatch13Key -> ReadinessCheck("stats_sources", "warn", mapOf("missing" to "Match 13"), settingsLink)
            s.useOpr && s.program == "FRC" && !s.hasTbaKey -> ReadinessCheck("stats_sources", "warn", mapOf("missing" to "The Blue Alliance"), settingsLink)
            enabled.isEmpty() -> ReadinessCheck("stats_sources", "info", link = settingsLink)
            else -> ReadinessCheck("stats_sources", "ok", mapOf("sources" to enabled.joinToString(", ")))
        }

        // 5. Scouting forms.
        checks += when {
            s.matchFieldCount == 0 -> ReadinessCheck("match_config", "fail", link = settingsLink)
            s.scoringFieldCount == 0 -> ReadinessCheck("match_config", "warn", mapOf("fields" to s.matchFieldCount.toString()), settingsLink)
            else -> ReadinessCheck("match_config", "ok", mapOf("fields" to s.matchFieldCount.toString(), "scoring" to s.scoringFieldCount.toString()))
        }
        checks += if (s.pitFieldCount > 0) {
            ReadinessCheck("pit_config", "ok", mapOf("fields" to s.pitFieldCount.toString()))
        } else {
            ReadinessCheck("pit_config", "warn", link = settingsLink)
        }

        // 6. People and assignments.
        val scoutsNeeded = if (s.program == "FTC") FTC_SCOUTS_PER_MATCH else SCOUTS_PER_MATCH
        checks += if (s.userCount >= scoutsNeeded) {
            ReadinessCheck("scouts", "ok", mapOf("count" to s.userCount.toString()))
        } else {
            ReadinessCheck("scouts", "warn", mapOf("count" to s.userCount.toString(), "needed" to scoutsNeeded.toString()), "/users")
        }
        if (s.eventKey.isNotBlank() && s.qualSlots > 0) {
            val pct = (100.0 * s.assignedQualSlots / s.qualSlots).toInt()
            val params = mapOf("assigned" to s.assignedQualSlots.toString(), "total" to s.qualSlots.toString(), "percent" to pct.toString())
            checks += when {
                s.assignedQualSlots >= s.qualSlots -> ReadinessCheck("match_assignments", "ok", params)
                else -> ReadinessCheck("match_assignments", "warn", params, "/assignments")
            }
        }
        if (s.eventKey.isNotBlank() && s.teamCount > 0) {
            checks += if (s.pitAssignments > 0) {
                ReadinessCheck("pit_assignments", "ok", mapOf("count" to s.pitAssignments.toString()))
            } else {
                ReadinessCheck("pit_assignments", "info", link = "/assignments")
            }
        }

        return EventReadinessResponse(
            eventKey = s.eventKey,
            eventName = s.event?.name,
            startDate = s.event?.startDate,
            checks = checks,
            okCount = checks.count { it.status == "ok" },
            warnCount = checks.count { it.status == "warn" },
            failCount = checks.count { it.status == "fail" },
            generatedAt = now.toEpochMilli()
        )
    }

    private fun daysUntil(startDate: String?, today: LocalDate): Long? {
        val start = startDate?.take(10)?.let { runCatching { LocalDate.parse(it) }.getOrNull() } ?: return null
        return java.time.temporal.ChronoUnit.DAYS.between(today, start)
    }

    private val NON_INPUT_TYPES = setOf("section", "header", "divider", "label")
    private val RESERVED_FIELDS = setOf("eventKey", "matchKey", "matchNumber", "targetTeamNumber")

    internal fun inputFields(config: ScoutingConfig): Int =
        config.fields.count { it.type.lowercase() !in NON_INPUT_TYPES && it.id !in RESERVED_FIELDS }

    /** Fields that add points to a scouted match: a points-per value, or a select option worth points. */
    internal fun scoringFields(config: ScoutingConfig): Int = config.fields.count { field ->
        (field.pointsPer ?: 0.0) != 0.0 || field.options.any { it.points != 0.0 }
    }

    private fun decodeTeams(text: String): List<String> =
        runCatching { JsonSupport.json.decodeFromString(ListSerializer(String.serializer()), text) }.getOrDefault(emptyList())

    /** "frc254" / "254" / "frc254/9254" style keys to a team number. */
    private fun teamNumberOf(key: String): Int? {
        val parts = key.split("/")
        parts.getOrNull(1)?.toIntOrNull()?.let { return it }
        return parts[0].trim().lowercase().removePrefix("frc").removePrefix("ftc").toIntOrNull()
    }
}
