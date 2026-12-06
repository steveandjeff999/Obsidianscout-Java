package com.obsidianscout.config

import com.obsidianscout.db.FeatureFlagsTable
import com.obsidianscout.db.readTransaction
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Instant
import java.time.LocalDate
import java.util.concurrent.atomic.AtomicReference

@Serializable
data class FlagTeam(val teamNumber: Int, val program: String = "FRC")

/** A flag the code knows about. [defaultState] applies until a superadmin changes it. */
data class KnownFlag(
    val key: String,
    val description: String,
    val defaultState: String,
    val owner: String,
    /** After this date the flag should be removed from the code (a unit test lists expired flags). */
    val expiresOn: LocalDate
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
    val expiresOn: String,
    val expired: Boolean,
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

    val STATES = setOf("off", "teams", "percent", "on")
    private const val CACHE_MS = 30_000L

    val KNOWN: List<KnownFlag> = listOf(
        KnownFlag(
            DOUBLE_SCOUT_MERGE,
            "Analytics combine two scouts' entries for the same robot and match into one record (planned double-scouting). Changes some teams' averages and match counts.",
            "off", "analytics", LocalDate.of(2027, 6, 1)
        ),
        KnownFlag(SCHEDULE_IMPORT, "Import a match schedule from PDF, photo, spreadsheet or text on the Matches page.", "on", "integrations", LocalDate.of(2027, 6, 1)),
        KnownFlag(DEFENSE_PLAN, "Defense target suggestions on Match Planning.", "on", "analytics", LocalDate.of(2027, 6, 1)),
        KnownFlag(SEASON_ROLLOVER, "Season rollover wizard in Admin Settings.", "on", "admin", LocalDate.of(2027, 6, 1)),
        KnownFlag(EVENT_COMPARE, "Compare Events tab on the Events page.", "on", "integrations", LocalDate.of(2027, 6, 1))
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
        return if (row == null) evaluate(known.defaultState, emptyList(), 0, key, teamNumber, program)
        else evaluate(row.state, row.teams, row.percent, key, teamNumber, program)
    }

    /** Keys of every flag that is on for this team, for `/api/auth/me`. */
    fun enabledFor(teamNumber: Int, program: String): List<String> = KNOWN.map { it.key }.filter { isOn(it, teamNumber, program) }

    fun list(today: LocalDate = LocalDate.now()): List<FeatureFlagDto> {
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
                expiresOn = known.expiresOn.toString(),
                expired = today.isAfter(known.expiresOn),
                updatedBy = row?.updatedBy ?: "",
                updatedAt = row?.updatedAt?.toEpochMilli()
            )
        }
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
