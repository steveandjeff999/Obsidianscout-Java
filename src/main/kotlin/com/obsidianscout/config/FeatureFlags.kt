package com.obsidianscout.config

import com.obsidianscout.db.AppSettings
import com.obsidianscout.db.FeatureFlagsTable
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.greater
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Instant
import java.util.concurrent.atomic.AtomicReference

@Serializable
data class FlagTeam(val teamNumber: Int, val program: String = "FRC")

@Serializable
data class FeatureFlagTeamInfo(
    val teamNumber: Int,
    val program: String,
    val userCount: Int = 0
)

@Serializable
data class FeatureFlagsOverviewDto(
    val flags: List<FeatureFlagDto>,
    val teams: List<FeatureFlagTeamInfo>,
    /** flagKey -> ("FRC:254" -> bucket 0..99) so the UI uses exact server-authoritative buckets. */
    val buckets: Map<String, Map<String, Int>>
)

/** A flag the code knows about. [defaultState] applies until a superadmin changes it. */
data class KnownFlag(
    val key: String,
    val description: String,
    val defaultState: String,
    val owner: String
)

@Serializable
data class FeatureFlagDto(
    val key: String,
    val description: String,
    val state: String,
    val teams: List<FlagTeam> = emptyList(),
    val percent: Int = 0,
    val defaultState: String,
    val owner: String,
    val updatedBy: String = "",
    val updatedAt: Long? = null
)

@Serializable
data class FeatureFlagUpdateRequest(
    val state: String,
    val teams: List<FlagTeam> = emptyList(),
    val percent: Int = 0
)

/**
 * Server-operator feature flags (#84): turn an unfinished or risky feature on for some teams, a share of teams, or
 * everyone, without a release. Team toggles in Admin Settings (such as Match Predictions) are separate: those are a
 * team admin's choice about finished features.
 *
 * States: "off", "teams" (only [FeatureFlagDto.teams]), "percent" (a stable share of teams) and "on".
 * "percent" buckets each team with `hash(key + team + program) % 100`, so a whole team always gets the same answer
 * and raising the percentage only ever adds teams.
 *
 * Flags are read from the cluster database and cached for [CACHE_MS]; a change clears this node's cache at once and
 * reaches other nodes within that time.
 */
object FeatureFlags {
    const val DOUBLE_SCOUT_MERGE = "double_scout_merge"
    const val SCHEDULE_IMPORT = "schedule_import"
    const val DEFENSE_PLAN = "defense_plan"
    const val SEASON_ROLLOVER = "season_rollover"
    const val EVENT_COMPARE = "event_compare"
    const val LOCAL_AI = "local_ai"
    const val STRENGTH_OF_SCHEDULE = "strength_of_schedule"
    const val PICK_LIST_COMMENTS = "pick_list_comments"
    const val ROBOT_PHOTO_HISTORY = "robot_photo_history"
    const val MY_STATS = "my_stats"
    const val TEAM_CHAT = "team_chat"
    const val SCOUTING_ALLIANCES = "scouting_alliances"
    const val CUSTOM_ANALYTICS = "custom_analytics"
    const val MATCH_PREDICTIONS = "match_predictions"
    const val BATTERY_TRACKER = "battery_tracker"
    const val MATCH_CHECKLIST = "match_checklist"
    const val DEVICE_STATUS = "device_status"
    const val USER_DATA_EXPORT = "user_data_export"
    const val WIDGETS = "widgets"
    const val STATBOTICS = "statbotics"
    const val AGENT_PROPOSALS = "agent_proposals"
    const val SOFT_NAVIGATION = "soft_navigation"
    const val FTC_PROGRAM = "ftc_program"
    const val GUEST_LINKS = "guest_links"
    const val APP_AGE_CHECK = "app_age_check"

    val STATES = setOf("off", "teams", "percent", "on")
    private const val CACHE_MS = 30_000L

    val KNOWN: List<KnownFlag> = listOf(
        KnownFlag(
            DOUBLE_SCOUT_MERGE,
            "Analytics combine two scouts' entries for the same robot and match into one record (planned double-scouting). Changes some teams' averages and match counts.",
            "on", "analytics"
        ),
        KnownFlag(SCHEDULE_IMPORT, "Import a match schedule from PDF, photo, spreadsheet or text on the Matches page.", "on", "integrations"),
        KnownFlag(DEFENSE_PLAN, "Defense target suggestions on Match Planning.", "on", "analytics"),
        KnownFlag(SEASON_ROLLOVER, "Season rollover wizard in Admin Settings.", "on", "admin"),
        KnownFlag(EVENT_COMPARE, "Compare Events tab on the Events page.", "on", "integrations"),
        KnownFlag(LOCAL_AI, "Local AI Scouting Assistant page and model manifest.", "on", "ai"),
        KnownFlag(STRENGTH_OF_SCHEDULE, "Strength of Schedule metrics on Projected Rankings.", "on", "analytics"),
        KnownFlag(PICK_LIST_COMMENTS, "Team comments on Pick Lists and Alliance Selection.", "on", "analytics"),
        KnownFlag(ROBOT_PHOTO_HISTORY, "Robot photo history timeline on Team profiles.", "on", "scouting"),
        KnownFlag(MY_STATS, "Personal My Stats page for scouts.", "on", "scouting"),
        KnownFlag(TEAM_CHAT, "Team Chat channels and messaging.", "on", "collaboration"),
        KnownFlag(SCOUTING_ALLIANCES, "Multi-team Scouting Alliances and shared data.", "on", "collaboration"),
        KnownFlag(CUSTOM_ANALYTICS, "Custom Analytics report builder.", "on", "analytics"),
        KnownFlag(MATCH_PREDICTIONS, "Match Predictions game and leaderboard.", "on", "scouting"),
        KnownFlag(BATTERY_TRACKER, "Pit Battery Tracker tool.", "on", "tools"),
        KnownFlag(MATCH_CHECKLIST, "Pre-match drive-team checklist tool.", "on", "tools"),
        KnownFlag(DEVICE_STATUS, "Scout device low-battery and low-storage warnings.", "on", "scouting"),
        KnownFlag(USER_DATA_EXPORT, "Self-service and admin user data ZIP export.", "on", "admin"),
        KnownFlag(WIDGETS, "Home-screen widget tokens and snapshots.", "on", "integrations"),
        KnownFlag(
            STATBOTICS,
            "Statbotics integration: EPA in predictions, rankings and validation, season EPA on team profiles, and Compare Events for FRC. Off while the Statbotics API is unavailable; a team's saved EPA switch is kept and applies again when this is on.",
            "off", "integrations"
        ),
        KnownFlag(
            AGENT_PROPOSALS,
            "Assistant agent: drafts changes (assignments, pick list) as proposals that a person reviews before they apply, plus the Assistant Reviews and Assistant Features pages.",
            "on", "ai"
        ),
        KnownFlag(
            SOFT_NAVIGATION,
            "Smooth navigation: links swap only the page content and keep the sidebar and connections running, instead of loading a whole new page. A change reaches a browser on its next full page load.",
            "on", "ui"
        ),
        KnownFlag(
            FTC_PROGRAM,
            "FTC teams can use this server. Off: nobody can sign up, sign in or stay signed in on an FTC team, and FTC public data pages are hidden. Superadmins keep access and nothing is deleted. Choose teams to keep only those FTC teams. FRC is never affected. Links and feeds a team already shared keep working.",
            "on", "admin"
        ),
        KnownFlag(
            GUEST_LINKS,
            "Team admins can create guest links: anyone with the link scouts for that team without an account, using buttons, numbers and choices only (no text, photos or names). Off: existing links stop working at once and nobody can create new ones.",
            "on", "scouting"
        ),
        KnownFlag(
            APP_AGE_CHECK,
            "The app can't save anything until the person has accepted the current terms with a birth date, as on the website. App versions that can't ask for a birth date can't save anything while it is on. Turn it off if teams still need them.",
            "on", "admin"
        )
    )

    private data class Row(val state: String, val teams: List<FlagTeam>, val percent: Int, val updatedBy: String, val updatedAt: Instant)
    private data class Cache(val at: Long, val rows: Map<String, Row>)

    private val cache = AtomicReference<Cache?>(null)
    private val teamsSerializer = ListSerializer(FlagTeam.serializer())

    private fun rows(): Map<String, Row> {
        val now = System.currentTimeMillis()
        cache.get()?.let { if (now - it.at < CACHE_MS) return it.rows }
        val loaded = runCatching {
            readTransaction {
                FeatureFlagsTable.selectAll().associate { row ->
                    row[FeatureFlagsTable.flagKey] to Row(
                        state = row[FeatureFlagsTable.state],
                        teams = runCatching { JsonSupport.json.decodeFromString(teamsSerializer, row[FeatureFlagsTable.teamsJson]) }.getOrDefault(emptyList()),
                        percent = row[FeatureFlagsTable.percent],
                        updatedBy = row[FeatureFlagsTable.updatedBy],
                        updatedAt = row[FeatureFlagsTable.updatedAt]
                    )
                }
            }
        }.getOrElse { cache.get()?.rows ?: emptyMap() }
        cache.set(Cache(now, loaded))
        return loaded
    }

    fun clearCache() = cache.set(null)

    /** Stable 0-99 bucket for a team under one flag. */
    internal fun bucket(key: String, teamNumber: Int, program: String): Int =
        Math.floorMod("$key|$teamNumber|${program.uppercase()}".hashCode(), 100)

    internal fun evaluate(state: String, teams: List<FlagTeam>, percent: Int, key: String, teamNumber: Int, program: String): Boolean =
        when (state) {
            "on" -> true
            "teams" -> teams.any { it.teamNumber == teamNumber && it.program.equals(program, ignoreCase = true) }
            "percent" -> bucket(key, teamNumber, program) < percent.coerceIn(0, 100)
            else -> false
        }

    fun isOn(key: String, teamNumber: Int, program: String): Boolean {
        val known = KNOWN.firstOrNull { it.key == key } ?: return false
        val row = rows()[key]
        val state = row?.state ?: known.defaultState
        // Superadmin accounts (teamNumber == 0) are exempt from "teams" allowlist lockouts,
        // because teamNumber <= 0 is stripped from the allowlist.
        if (teamNumber == 0 && state == "teams") return true
        return if (row == null) evaluate(known.defaultState, emptyList(), 0, key, teamNumber, program)
        else evaluate(row.state, row.teams, row.percent, key, teamNumber, program)
    }

    /** Whether [key] is "on" for every team, for pages shown to visitors who aren't signed in. */
    fun isOnForEveryone(key: String): Boolean {
        val known = KNOWN.firstOrNull { it.key == key } ?: return false
        return (rows()[key]?.state ?: known.defaultState) == "on"
    }

    /** Whether [key] is on for at least some teams. */
    fun isOnForSome(key: String): Boolean {
        val known = KNOWN.firstOrNull { it.key == key } ?: return false
        return (rows()[key]?.state ?: known.defaultState) != "off"
    }

    /** Whether Statbotics (and every EPA number from it) is on for this team. */
    fun statboticsOn(teamNumber: Int, program: String): Boolean = isOn(STATBOTICS, teamNumber, program)

    /** Keys of every flag that is on for this team, for `/api/auth/me`. */
    fun enabledFor(teamNumber: Int, program: String): List<String> = KNOWN.map { it.key }.filter { isOn(it, teamNumber, program) }

    fun list(): List<FeatureFlagDto> {
        val stored = rows()
        return KNOWN.map { known ->
            val row = stored[known.key]
            FeatureFlagDto(
                key = known.key,
                description = known.description,
                state = row?.state ?: known.defaultState,
                teams = row?.teams ?: emptyList(),
                percent = row?.percent ?: 0,
                defaultState = known.defaultState,
                owner = known.owner,
                updatedBy = row?.updatedBy ?: "",
                updatedAt = row?.updatedAt?.toEpochMilli()
            )
        }
    }

    fun listKnownTeams(): List<FeatureFlagTeamInfo> {
        val counts = linkedMapOf<Pair<Int, String>, Int>()
        runCatching {
            readTransaction {
                Users.select(Users.teamNumber, Users.program)
                    .where { (Users.teamNumber greater 0) and com.obsidianscout.guest.GuestAccounts.peopleOnly() }
                    .forEach { row ->
                        val teamNumber = row[Users.teamNumber]
                        val program = if (row[Users.program].equals("FTC", ignoreCase = true)) "FTC" else "FRC"
                        val key = teamNumber to program
                        counts[key] = (counts[key] ?: 0) + 1
                    }
                AppSettings.select(AppSettings.teamNumber, AppSettings.program)
                    .where { AppSettings.teamNumber greater 0 }
                    .forEach { row ->
                        val teamNumber = row[AppSettings.teamNumber]
                        val program = if (row[AppSettings.program].equals("FTC", ignoreCase = true)) "FTC" else "FRC"
                        val key = teamNumber to program
                        counts.putIfAbsent(key, 0)
                    }
            }
        }
        return counts.entries
            .map { (key, count) -> FeatureFlagTeamInfo(teamNumber = key.first, program = key.second, userCount = count) }
            .sortedWith(compareBy<FeatureFlagTeamInfo> { it.program }.thenBy { it.teamNumber })
    }

    fun overview(): FeatureFlagsOverviewDto {
        val flags = list()
        val teams = listKnownTeams()
        val buckets = KNOWN.associate { known ->
            known.key to teams.associate { team ->
                "${team.program}:${team.teamNumber}" to bucket(known.key, team.teamNumber, team.program)
            }
        }
        return FeatureFlagsOverviewDto(flags = flags, teams = teams, buckets = buckets)
    }

    fun update(key: String, request: FeatureFlagUpdateRequest, username: String): FeatureFlagDto {
        require(KNOWN.any { it.key == key }) { "Unknown flag: $key" }
        require(request.state in STATES) { "State must be one of ${STATES.joinToString()}" }
        val teams = request.teams.filter { it.teamNumber > 0 }
            .map { it.copy(program = if (it.program.equals("FTC", ignoreCase = true)) "FTC" else "FRC") }
            .distinct()
        val percent = request.percent.coerceIn(0, 100)
        val now = Instant.now()
        val teamsJson = JsonSupport.json.encodeToString(teamsSerializer, teams)
        transaction {
            val changed = FeatureFlagsTable.update({ FeatureFlagsTable.flagKey eq key }) {
                it[state] = request.state
                it[FeatureFlagsTable.teamsJson] = teamsJson
                it[FeatureFlagsTable.percent] = percent
                it[updatedBy] = username
                it[updatedAt] = now
            }
            if (changed == 0) {
                FeatureFlagsTable.insert {
                    it[flagKey] = key
                    it[state] = request.state
                    it[FeatureFlagsTable.teamsJson] = teamsJson
                    it[FeatureFlagsTable.percent] = percent
                    it[updatedBy] = username
                    it[updatedAt] = now
                }
            }
        }
        clearCache()
        return list().first { it.key == key }
    }
}
