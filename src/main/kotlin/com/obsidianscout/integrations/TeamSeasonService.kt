package com.obsidianscout.integrations

import com.obsidianscout.analytics.AnalyticsService
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.db.ApiEvents
import com.obsidianscout.db.readTransaction
import com.obsidianscout.scouting.AllianceService
import com.obsidianscout.scouting.ScoutingService
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.slf4j.LoggerFactory
import java.time.Instant
import java.time.LocalDate
import java.util.concurrent.ConcurrentHashMap

// ── Response models ─────────────────────────────────────────────────────────────────────────────────

/** A season-wide number from one source, e.g. Statbotics EPA or FTC Scout teleop OPR, with its rank when known. */
@Serializable
data class TeamSeasonRating(
    val source: String,
    val metric: String,
    val value: Double,
    val rank: Int? = null,
    val outOf: Int? = null
)

/** Statbotics EPA rank in one scope: world, country, state or district. [label] names the country/state/district. */
@Serializable
data class TeamSeasonRank(
    val scope: String,
    val rank: Int,
    val teamCount: Int? = null,
    val percentile: Double? = null,
    val label: String? = null
)

@Serializable
data class TeamSeasonSummary(
    val eventsPlayed: Int = 0,
    val eventsScheduled: Int = 0,
    val wins: Int? = null,
    val losses: Int? = null,
    val ties: Int? = null,
    val winRate: Double? = null,
    val bestRank: Int? = null,
    val averageRank: Double? = null,
    val bestOpr: Double? = null,
    val averageOpr: Double? = null,
    val epaStart: Double? = null,
    val epaMax: Double? = null,
    val scoutedMatches: Int = 0,
    val scoutedEvents: Int = 0,
    val scoutedAveragePoints: Double? = null,
    val awardCount: Int = 0
)

/** One event the team attended (or is registered for) this season, merged across every source. */
@Serializable
data class TeamSeasonEvent(
    val eventKey: String,
    val name: String? = null,
    val startDate: String? = null,
    val endDate: String? = null,
    val week: Int? = null,
    /** regional, district, district_cmp, cmp_division, cmp_finals, offseason, preseason, qualifier, ... */
    val type: String? = null,
    /** upcoming, ongoing or completed. */
    val status: String? = null,
    val qualRank: Int? = null,
    val numTeams: Int? = null,
    val qualWins: Int? = null,
    val qualLosses: Int? = null,
    val qualTies: Int? = null,
    val rankingScore: Double? = null,
    val allianceNumber: Int? = null,
    /** 0 = captain, 1 = first pick, 2 = second pick, 3 = backup. */
    val alliancePick: Int? = null,
    /** TBA playoff level reached (qf, sf, f) and whether the team won or was eliminated there. */
    val playoffLevel: String? = null,
    val playoffStatus: String? = null,
    val playoffWins: Int? = null,
    val playoffLosses: Int? = null,
    val playoffTies: Int? = null,
    val epa: Double? = null,
    val opr: Double? = null,
    val scoutedMatches: Int = 0,
    val scoutedAveragePoints: Double? = null,
    val isCurrentEvent: Boolean = false
)

@Serializable
data class TeamSeasonAward(val name: String, val eventKey: String? = null)

/** How each data source did: ok, empty (answered, nothing for this team), skipped (no key / not used) or error. */
@Serializable
data class TeamSeasonSource(val id: String, val status: String, val detail: String? = null)

@Serializable
data class TeamSeasonResponse(
    val teamNumber: Int,
    val program: String,
    val year: Int,
    val nickname: String? = null,
    val rookieYear: Int? = null,
    val summary: TeamSeasonSummary,
    val ratings: List<TeamSeasonRating> = emptyList(),
    val ranks: List<TeamSeasonRank> = emptyList(),
    val events: List<TeamSeasonEvent> = emptyList(),
    val awards: List<TeamSeasonAward> = emptyList(),
    val sources: List<TeamSeasonSource> = emptyList(),
    val generatedAt: Long
)

// ── Internal pieces ─────────────────────────────────────────────────────────────────────────────────

internal data class SeasonRecord(val wins: Int, val losses: Int, val ties: Int)

/** What one source knows about the team's season. Events are partial and merged by key. */
internal data class SeasonPart(
    val events: List<TeamSeasonEvent> = emptyList(),
    val awards: List<TeamSeasonAward> = emptyList(),
    val ratings: List<TeamSeasonRating> = emptyList(),
    val ranks: List<TeamSeasonRank> = emptyList(),
    val record: SeasonRecord? = null,
    val nickname: String? = null,
    val rookieYear: Int? = null,
    val epaStart: Double? = null,
    val epaMax: Double? = null
) {
    fun isEmpty() = events.isEmpty() && awards.isEmpty() && ratings.isEmpty() && ranks.isEmpty() && record == null
}

/** Every external source's answer for one team and season, before our own scouting data is added. */
internal data class ExternalSeason(val parts: List<SeasonPart>, val sources: List<TeamSeasonSource>)

/** Our own scouting for one event: matches scouted and their average scouted points. */
internal data class ScoutedEventStats(val matches: Int, val averagePoints: Double?)

private class SourceSkipped(val reason: String) : Exception(reason)

/** At most [max] acquisitions per key in each [windowMs] window, counted in this node's memory. */
internal class FixedWindowLimiter(private val max: Int, private val windowMs: Long) {
    /** key -> [window start ms, count]; only touched inside compute, which locks the key. */
    private val windows = ConcurrentHashMap<String, LongArray>()

    fun tryAcquire(key: String, nowMs: Long): Boolean {
        var allowed = false
        windows.compute(key) { _, w ->
            when {
                w == null || nowMs - w[0] >= windowMs -> { allowed = true; longArrayOf(nowMs, 1) }
                w[1] < max -> { allowed = true; w[1]++; w }
                else -> w
            }
        }
        if (windows.size > 10_000) windows.entries.removeIf { nowMs - it.value[0] >= windowMs }
        return allowed
    }
}

/**
 * Season-long stats for one team, combined from every data source the team has: The Blue Alliance (events,
 * ranks, playoff results, awards, per-event OPR), the FIRST API (when TBA can't answer), Statbotics (season
 * EPA, world/country/state ranks, per-event EPA and records), Match 13 (season xP), FTC Scout for FTC, and the
 * team's own scouting entries across every event of the season.
 *
 * External answers are cached per team, season and key: a finished season for a day (its results don't change),
 * the current season for a few minutes, and an answer with a failed source for a minute so a refresh doesn't
 * hammer a source that is down or rate limiting us. Scouting data is always fresh. Each team may start only
 * [MAX_LOADS_PER_MINUTE] uncached lookups a minute on a node, since every one spends that team's API quota
 * (or the server's default keys).
 */
object TeamSeasonService {
    private val log = LoggerFactory.getLogger("TeamSeasonService")
    internal const val CURRENT_SEASON_CACHE_SECONDS = 600L
    internal const val PAST_SEASON_CACHE_SECONDS = 86_400L
    internal const val ERROR_CACHE_SECONDS = 60L
    private const val MAX_CACHE_ENTRIES = 2_000
    const val MAX_LOADS_PER_MINUTE = 20

    private data class Cached(val at: Instant, val expiresAt: Instant, val data: ExternalSeason)
    private val cache = ConcurrentHashMap<String, Cached>()
    private val loadLimiter = FixedWindowLimiter(MAX_LOADS_PER_MINUTE, 60_000L)

    suspend fun getSeason(session: UserSession, teamNumber: Int, yearParam: Int?): TeamSeasonResponse {
        val settings = AllianceService.getEffectiveSettings(session.teamNumber, session.program)
        val program = if (session.program.equals("FTC", ignoreCase = true)) "FTC" else "FRC"
        val year = yearParam ?: settings.year
        val external = loadExternal(settings, program, teamNumber, year, limiterKey = "$program|${session.teamNumber}")
        val scouted = scoutedByEvent(session, teamNumber, year)
        val eventNames = storedEventNames(scouted.keys)
        return assemble(
            teamNumber = teamNumber,
            program = program,
            year = year,
            external = external,
            scouted = scouted,
            storedEventNames = eventNames,
            currentEventKey = settings.resolvedEventKey().lowercase(),
            today = LocalDate.now()
        )
    }

    // ── Assembly (pure; unit tested) ────────────────────────────────────────────────────────────────

    internal fun assemble(
        teamNumber: Int,
        program: String,
        year: Int,
        external: ExternalSeason,
        scouted: Map<String, ScoutedEventStats>,
        storedEventNames: Map<String, String>,
        currentEventKey: String,
        today: LocalDate,
        now: Instant = Instant.now()
    ): TeamSeasonResponse {
        val merged = LinkedHashMap<String, TeamSeasonEvent>()
        external.parts.forEach { part ->
            part.events.forEach { event ->
                val key = event.eventKey.lowercase()
                merged[key] = merged[key]?.let { mergeEvent(it, event) } ?: event.copy(eventKey = key)
            }
        }
        // Events we scouted that no source listed (offseason, custom or not yet synced events).
        scouted.keys.forEach { key ->
            if (key !in merged) merged[key] = TeamSeasonEvent(eventKey = key, name = storedEventNames[key])
        }

        val events = merged.values.map { event ->
            val stats = scouted[event.eventKey]
            event.copy(
                name = event.name ?: storedEventNames[event.eventKey],
                status = event.status ?: statusFromDates(event.startDate, event.endDate, today),
                scoutedMatches = stats?.matches ?: 0,
                scoutedAveragePoints = stats?.averagePoints,
                isCurrentEvent = currentEventKey.isNotBlank() && event.eventKey == currentEventKey
            )
        }.sortedWith(compareBy<TeamSeasonEvent>({ it.startDate ?: "9999" }, { it.eventKey }))

        val awards = external.parts.flatMap { it.awards }
            .distinctBy { it.name.lowercase() to it.eventKey?.lowercase() }

        // Season record: a source's own season total when it has one, otherwise every event's quals + playoffs.
        val sourceRecord = external.parts.firstNotNullOfOrNull { it.record }
        val record = sourceRecord ?: events.fold(SeasonRecord(0, 0, 0)) { acc, e ->
            SeasonRecord(
                acc.wins + (e.qualWins ?: 0) + (e.playoffWins ?: 0),
                acc.losses + (e.qualLosses ?: 0) + (e.playoffLosses ?: 0),
                acc.ties + (e.qualTies ?: 0) + (e.playoffTies ?: 0)
            )
        }.takeIf { it.wins + it.losses + it.ties > 0 }
        val played = record?.let { it.wins + it.losses + it.ties } ?: 0

        val ranks = events.mapNotNull { it.qualRank }
        val oprs = events.mapNotNull { it.opr }
        val scoutedEvents = scouted.values.filter { it.matches > 0 }
        val scoutedMatches = scoutedEvents.sumOf { it.matches }
        val scoutedWeighted = scoutedEvents.filter { it.averagePoints != null }
        val scoutedAverage = if (scoutedWeighted.isEmpty()) null else {
            scoutedWeighted.sumOf { it.averagePoints!! * it.matches } / scoutedWeighted.sumOf { it.matches }
        }

        val summary = TeamSeasonSummary(
            eventsPlayed = events.count { it.status == "completed" || it.status == "ongoing" },
            eventsScheduled = events.size,
            wins = record?.wins,
            losses = record?.losses,
            ties = record?.ties,
            winRate = if (record != null && played > 0) (record.wins + 0.5 * record.ties) / played else null,
            bestRank = ranks.minOrNull(),
            averageRank = if (ranks.isEmpty()) null else ranks.average(),
            bestOpr = oprs.maxOrNull(),
            averageOpr = if (oprs.isEmpty()) null else oprs.average(),
            epaStart = external.parts.firstNotNullOfOrNull { it.epaStart },
            epaMax = external.parts.firstNotNullOfOrNull { it.epaMax },
            scoutedMatches = scoutedMatches,
            scoutedEvents = scoutedEvents.size,
            scoutedAveragePoints = scoutedAverage,
            awardCount = awards.size
        )

        return TeamSeasonResponse(
            teamNumber = teamNumber,
            program = program,
            year = year,
            nickname = external.parts.firstNotNullOfOrNull { it.nickname },
            rookieYear = external.parts.firstNotNullOfOrNull { it.rookieYear },
            summary = summary,
            ratings = external.parts.flatMap { it.ratings },
            ranks = external.parts.flatMap { it.ranks },
            events = events,
            awards = awards,
            sources = external.sources + TeamSeasonSource("scouting", if (scoutedMatches > 0) "ok" else "empty"),
            generatedAt = now.toEpochMilli()
        )
    }

    /** Fills [a]'s blanks from [b]; [a] comes from the higher-priority source. */
    internal fun mergeEvent(a: TeamSeasonEvent, b: TeamSeasonEvent) = a.copy(
        name = a.name ?: b.name,
        startDate = a.startDate ?: b.startDate,
        endDate = a.endDate ?: b.endDate,
        week = a.week ?: b.week,
        type = a.type ?: b.type,
        status = a.status ?: b.status,
        qualRank = a.qualRank ?: b.qualRank,
        numTeams = a.numTeams ?: b.numTeams,
        qualWins = a.qualWins ?: b.qualWins,
        qualLosses = a.qualLosses ?: b.qualLosses,
        qualTies = a.qualTies ?: b.qualTies,
        rankingScore = a.rankingScore ?: b.rankingScore,
        allianceNumber = a.allianceNumber ?: b.allianceNumber,
        alliancePick = a.alliancePick ?: b.alliancePick,
        playoffLevel = a.playoffLevel ?: b.playoffLevel,
        playoffStatus = a.playoffStatus ?: b.playoffStatus,
        playoffWins = a.playoffWins ?: b.playoffWins,
        playoffLosses = a.playoffLosses ?: b.playoffLosses,
        playoffTies = a.playoffTies ?: b.playoffTies,
        epa = a.epa ?: b.epa,
        opr = a.opr ?: b.opr
    )

    internal fun statusFromDates(startDate: String?, endDate: String?, today: LocalDate): String? {
        val start = parseDate(startDate) ?: return null
        val end = parseDate(endDate) ?: start
        return when {
            today.isBefore(start) -> "upcoming"
            today.isAfter(end) -> "completed"
            else -> "ongoing"
        }
    }

    private fun parseDate(value: String?): LocalDate? =
        value?.take(10)?.let { runCatching { LocalDate.parse(it) }.getOrNull() }

    // ── Our own scouting ────────────────────────────────────────────────────────────────────────────

    private fun scoutedByEvent(session: UserSession, teamNumber: Int, year: Int): Map<String, ScoutedEventStats> {
        val config = ConfigService.getConfig(session.teamNumber, session.program)
        val prefix = year.toString()
        return ScoutingService.listEntries(session)
            .filter { it.targetTeamNumber == teamNumber && !it.isPrescout }
            .mapNotNull { entry -> entry.eventKey?.trim()?.lowercase()?.takeIf { it.startsWith(prefix) }?.let { it to entry } }
            .groupBy({ it.first }, { it.second })
            .mapValues { (_, entries) ->
                val scores = entries.map { AnalyticsService.scoreEntry(config, it) }
                ScoutedEventStats(entries.size, if (scores.isEmpty()) null else scores.average())
            }
    }

    private fun storedEventNames(keys: Set<String>): Map<String, String> {
        if (keys.isEmpty()) return emptyMap()
        return runCatching {
            readTransaction {
                ApiEvents.selectAll().where { ApiEvents.eventKey inList keys.toList() }
                    .associate { it[ApiEvents.eventKey].lowercase() to it[ApiEvents.name] }
            }
        }.getOrDefault(emptyMap())
    }

    // ── External sources ────────────────────────────────────────────────────────────────────────────

    private suspend fun loadExternal(settings: ApiSettings, program: String, teamNumber: Int, year: Int, limiterKey: String): ExternalSeason {
        val keyTag = ConditionalHttpCache.credentialTag(
            listOf(settings.apiKeys.tbaKey, settings.apiKeys.firstUsername, settings.apiKeys.firstKey, settings.apiKeys.match13Key,
                settings.statboticsBaseUrl, settings.useMatch13xP.toString(), settings.statboticsAvailable.toString()).joinToString("|")
        )
        val cacheKey = "$program|$teamNumber|$year|$keyTag"
        cache[cacheKey]?.takeIf { Instant.now().isBefore(it.expiresAt) }?.let { return it.data }

        // Only lookups that reach the outside sources count against the team's limit.
        if (!loadLimiter.tryAcquire(limiterKey, System.currentTimeMillis())) {
            throw ApiException(HttpStatusCode.TooManyRequests, "Too many season lookups for your team right now. Try again in a minute.")
        }

        val data = if (program == "FTC") loadFtc(teamNumber, year) else loadFrc(settings, teamNumber, year)
        val now = Instant.now()
        val seconds = cacheSeconds(program, year, LocalDate.now(), hadError = data.sources.any { it.status == "error" })
        if (cache.size >= MAX_CACHE_ENTRIES) evict(now)
        cache[cacheKey] = Cached(now, now.plusSeconds(seconds), data)
        return data
    }

    /** Drops expired entries, then the oldest tenth if the cache is still full. */
    private fun evict(now: Instant) {
        cache.entries.removeIf { !now.isBefore(it.value.expiresAt) }
        if (cache.size < MAX_CACHE_ENTRIES) return
        cache.entries.sortedBy { it.value.at }.take(MAX_CACHE_ENTRIES / 10).forEach { cache.remove(it.key, it.value) }
    }

    /**
     * How long one external answer is kept: a minute when a source failed (so it's tried again soon), a day for a
     * season that is over, otherwise [CURRENT_SEASON_CACHE_SECONDS].
     */
    internal fun cacheSeconds(program: String, year: Int, today: LocalDate, hadError: Boolean): Long = when {
        hadError -> ERROR_CACHE_SECONDS
        isPastSeason(program, year, today) -> PAST_SEASON_CACHE_SECONDS
        else -> CURRENT_SEASON_CACHE_SECONDS
    }

    /**
     * True once every event of the season, offseason ones included, is over: after December for FRC (the season is
     * the calendar year), after August of the next year for FTC (a 2025 season runs September 2025 to summer 2026).
     */
    internal fun isPastSeason(program: String, year: Int, today: LocalDate): Boolean {
        val seasonEnd = if (program == "FTC") LocalDate.of(year + 1, 8, 31) else LocalDate.of(year, 12, 31)
        return today.isAfter(seasonEnd)
    }

    /**
     * [block]'s value, or null when it fails, for optional per-event extras (one event's OPR or ranking) that
     * shouldn't sink the whole season. Unlike runCatching it lets cancellation through, so a closed request or a
     * failed sibling stops this coroutine instead of being taken for a missing value.
     */
    private inline fun <T> nullOnFailure(block: () -> T?): T? = try {
        block()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        null
    }

    private suspend fun runSource(id: String, block: suspend () -> SeasonPart): Pair<TeamSeasonSource, SeasonPart?> = try {
        val part = block()
        TeamSeasonSource(id, if (part.isEmpty()) "empty" else "ok") to part
    } catch (e: CancellationException) {
        throw e
    } catch (e: SourceSkipped) {
        TeamSeasonSource(id, "skipped", e.reason) to null
    } catch (e: Exception) {
        log.warn("Season stats from $id failed: ${e.message}")
        TeamSeasonSource(id, "error", e.message?.take(160)) to null
    }

    private suspend fun loadFrc(settings: ApiSettings, teamNumber: Int, year: Int): ExternalSeason = coroutineScope {
        val tbaDeferred = async {
            runSource("tba") {
                if (settings.apiKeys.tbaKey.isBlank()) throw SourceSkipped("no_key")
                fetchTba(settings, teamNumber, year)
            }
        }
        val statboticsDeferred = async {
            runSource("statbotics") {
                if (!settings.statboticsAvailable) throw SourceSkipped("disabled")
                fetchStatbotics(settings, teamNumber, year)
            }
        }
        val match13Deferred = async {
            runSource("match13") {
                if (settings.apiKeys.match13Key.isBlank()) throw SourceSkipped("no_key")
                if (!settings.useMatch13xP) throw SourceSkipped("disabled")
                val xp = IntegrationService.match13SeasonXp(settings, year, teamNumber)
                SeasonPart(ratings = listOfNotNull(xp?.let { TeamSeasonRating("match13", "xp", it.xp, it.rank, it.teamCount) }))
            }
        }
        val tba = tbaDeferred.await()
        // FIRST covers the same ground as TBA, so it is only asked when TBA had nothing to give.
        val first = if (tba.second != null && tba.first.status == "ok") {
            TeamSeasonSource("first", "skipped", "tba_used") to null
        } else {
            runSource("first") {
                if (settings.apiKeys.firstUsername.isBlank() || settings.apiKeys.firstKey.isBlank()) throw SourceSkipped("no_key")
                fetchFirst(settings, teamNumber, year)
            }
        }
        val statbotics = statboticsDeferred.await()
        val match13 = match13Deferred.await()
        // Order is merge priority: official results first, then Statbotics' copy of them, then ratings.
        // With Statbotics flagged off it isn't listed at all, not even as skipped.
        val ordered = if (settings.statboticsAvailable) listOf(tba, first, statbotics, match13) else listOf(tba, first, match13)
        ExternalSeason(ordered.mapNotNull { it.second }, ordered.map { it.first })
    }

    // TBA ------------------------------------------------------------------------------------------

    private suspend fun tbaOrNull(settings: ApiSettings, path: String): JsonElement? = try {
        IntegrationService.tbaGet(settings, path)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        if (e.message?.contains("HTTP 404") == true) null else throw e
    }

    private suspend fun fetchTba(settings: ApiSettings, teamNumber: Int, year: Int): SeasonPart = coroutineScope {
        val teamKey = "frc$teamNumber"
        val teamDeferred = async { tbaOrNull(settings, "team/$teamKey") as? JsonObject }
        val eventsDeferred = async { tbaOrNull(settings, "team/$teamKey/events/$year/simple") as? JsonArray }
        val statusesDeferred = async { tbaOrNull(settings, "team/$teamKey/events/$year/statuses") as? JsonObject }
        val awardsDeferred = async { tbaOrNull(settings, "team/$teamKey/awards/$year") as? JsonArray }

        val today = LocalDate.now()
        val eventObjs = eventsDeferred.await().orEmpty().mapNotNull { it as? JsonObject }
        // Event OPRs, only for events that have started (TBA has none before matches are played).
        val oprs = eventObjs.mapNotNull { obj ->
            val key = obj.str("key") ?: return@mapNotNull null
            val start = parseDate(obj.str("start_date"))
            if (start != null && start.isAfter(today)) return@mapNotNull null
            async {
                val opr = nullOnFailure {
                    ((tbaOrNull(settings, "event/$key/oprs") as? JsonObject)?.obj("oprs"))?.dbl(teamKey)
                }
                key to opr
            }
        }.awaitAll().toMap()

        val statuses = statusesDeferred.await()
        val events = eventObjs.mapNotNull { obj ->
            val key = obj.str("key") ?: return@mapNotNull null
            val status = statuses?.get(key) as? JsonObject
            val qual = status?.obj("qual")
            val ranking = qual?.obj("ranking")
            val qualRecord = ranking?.obj("record")
            val sortInfo = (qual?.get("sort_order_info") as? JsonArray)?.firstOrNull() as? JsonObject
            val rankingScore = if (sortInfo?.str("name")?.contains("Ranking", ignoreCase = true) == true) {
                ((ranking?.get("sort_orders") as? JsonArray)?.firstOrNull() as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()
            } else null
            val alliance = status?.obj("alliance")
            val playoff = status?.obj("playoff")
            val playoffRecord = playoff?.obj("record")
            TeamSeasonEvent(
                eventKey = key,
                name = obj.str("name"),
                startDate = obj.str("start_date"),
                endDate = obj.str("end_date"),
                type = tbaEventType(obj.int("event_type")),
                qualRank = ranking?.int("rank"),
                numTeams = qual?.int("num_teams"),
                qualWins = qualRecord?.int("wins"),
                qualLosses = qualRecord?.int("losses"),
                qualTies = qualRecord?.int("ties"),
                rankingScore = rankingScore,
                allianceNumber = alliance?.int("number"),
                alliancePick = alliance?.int("pick"),
                playoffLevel = playoff?.str("level"),
                playoffStatus = playoff?.str("status"),
                playoffWins = playoffRecord?.int("wins"),
                playoffLosses = playoffRecord?.int("losses"),
                playoffTies = playoffRecord?.int("ties"),
                opr = oprs[key]
            )
        }

        val awards = awardsDeferred.await().orEmpty().mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val name = obj.str("name") ?: return@mapNotNull null
            TeamSeasonAward(name, obj.str("event_key"))
        }

        val team = teamDeferred.await()
        SeasonPart(
            events = events,
            awards = awards,
            nickname = team?.str("nickname"),
            rookieYear = team?.int("rookie_year")
        )
    }

    internal fun tbaEventType(type: Int?): String? = when (type) {
        0 -> "regional"
        1 -> "district"
        2 -> "district_cmp"
        3 -> "cmp_division"
        4 -> "cmp_finals"
        5 -> "district_cmp_division"
        6 -> "foc"
        7 -> "remote"
        99 -> "offseason"
        100 -> "preseason"
        else -> null
    }

    // FIRST API ------------------------------------------------------------------------------------

    private suspend fun fetchFirst(settings: ApiSettings, teamNumber: Int, year: Int): SeasonPart = coroutineScope {
        val eventsDeferred = async { IntegrationService.fetchFirstJson(settings, year, "events?teamNumber=$teamNumber") }
        val awardsDeferred = async {
            runCatching { IntegrationService.fetchFirstJson(settings, year, "awards/team/$teamNumber") }.getOrNull()
        }
        val today = LocalDate.now()
        val eventObjs = arrayIn(eventsDeferred.await(), "Events").mapNotNull { it as? JsonObject }
        val events = eventObjs.mapNotNull { obj ->
            val code = obj.str("code") ?: return@mapNotNull null
            async {
                val start = parseDate(obj.str("dateStart"))
                val ranking = if (start == null || !start.isAfter(today)) {
                    nullOnFailure {
                        arrayIn(IntegrationService.fetchFirstJson(settings, year, "rankings/$code?teamNumber=$teamNumber"), "Rankings")
                            .firstOrNull() as? JsonObject
                    }
                } else null
                TeamSeasonEvent(
                    eventKey = canonicalTbaEventKey(year, code),
                    name = obj.str("name"),
                    startDate = obj.str("dateStart")?.take(10),
                    endDate = obj.str("dateEnd")?.take(10),
                    type = firstEventType(obj.str("type")),
                    qualRank = ranking?.int("rank"),
                    qualWins = ranking?.int("wins"),
                    qualLosses = ranking?.int("losses"),
                    qualTies = ranking?.int("ties"),
                    rankingScore = ranking?.dbl("sortOrder1")
                )
            }
        }.awaitAll()
        val awards = arrayIn(awardsDeferred.await(), "Awards").mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val name = obj.str("name") ?: return@mapNotNull null
            TeamSeasonAward(name, obj.str("eventCode")?.let { canonicalTbaEventKey(year, it) })
        }
        SeasonPart(events = events, awards = awards)
    }

    internal fun firstEventType(type: String?): String? = when (type?.lowercase()) {
        null, "" -> null
        "regional" -> "regional"
        "districtevent" -> "district"
        "districtchampionship" -> "district_cmp"
        "districtchampionshipdivision" -> "district_cmp_division"
        "districtchampionshipwithlevels" -> "district_cmp"
        "championshipsubdivision" -> "cmp_division"
        "championshipdivision", "championship" -> "cmp_finals"
        "offseason", "offseasonwithazuresync" -> "offseason"
        else -> type.lowercase()
    }

    // Statbotics -----------------------------------------------------------------------------------

    private suspend fun fetchStatbotics(settings: ApiSettings, teamNumber: Int, year: Int): SeasonPart = coroutineScope {
        val yearDeferred = async { IntegrationService.statboticsGet(settings, "team_year/$teamNumber/$year") as? JsonObject }
        val eventsDeferred = async {
            IntegrationService.statboticsGet(settings, "team_events?team=$teamNumber&year=$year&limit=100") as? JsonArray
        }
        val teamYear = yearDeferred.await()
        val epa = teamYear?.obj("epa")
        val breakdown = epa?.obj("breakdown")
        val ranksObj = epa?.obj("ranks")
        val worldRank = ranksObj?.obj("total")

        val ratings = buildList {
            epa?.dbl("total_points")?.let { add(TeamSeasonRating("statbotics", "epa", it, worldRank?.int("rank"), worldRank?.int("team_count"))) }
            breakdown?.dbl("auto_points")?.let { add(TeamSeasonRating("statbotics", "epa_auto", it)) }
            breakdown?.dbl("teleop_points")?.let { add(TeamSeasonRating("statbotics", "epa_teleop", it)) }
            breakdown?.dbl("endgame_points")?.let { add(TeamSeasonRating("statbotics", "epa_endgame", it)) }
        }
        val ranks = listOf("total" to "world", "country" to "country", "state" to "state", "district" to "district").mapNotNull { (field, scope) ->
            val obj = ranksObj?.obj(field) ?: return@mapNotNull null
            val rank = obj.int("rank") ?: return@mapNotNull null
            val label = when (scope) {
                "country" -> teamYear.str("country")
                "state" -> teamYear.str("state")
                "district" -> teamYear.str("district")?.uppercase()
                else -> null
            }
            // Statbotics ranks teams outside any district too; that number means nothing for them.
            if (scope == "district" && label == null) return@mapNotNull null
            TeamSeasonRank(scope, rank, obj.int("team_count"), obj.dbl("percentile"), label)
        }
        val record = teamYear?.obj("record")?.let { r ->
            val wins = r.int("wins") ?: return@let null
            SeasonRecord(wins, r.int("losses") ?: 0, r.int("ties") ?: 0)
        }

        val events = eventsDeferred.await().orEmpty().mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val key = obj.str("event") ?: return@mapNotNull null
            val qual = obj.obj("record")?.obj("qual")
            val elim = obj.obj("record")?.obj("elim")
            val elimPlayed = (elim?.int("count") ?: 0) > 0
            TeamSeasonEvent(
                eventKey = key,
                name = obj.str("event_name"),
                // Statbotics gives the event's start as epoch seconds rather than a date.
                startDate = obj.dbl("time")?.toLong()?.takeIf { it > 0 }?.let {
                    Instant.ofEpochSecond(it).atZone(java.time.ZoneOffset.UTC).toLocalDate().toString()
                },
                week = obj.int("week"),
                type = obj.str("type")?.lowercase(),
                status = obj.str("status")?.lowercase()?.takeIf { it in setOf("upcoming", "ongoing", "completed") },
                qualRank = qual?.int("rank"),
                numTeams = qual?.int("num_teams"),
                qualWins = qual?.int("wins"),
                qualLosses = qual?.int("losses"),
                qualTies = qual?.int("ties"),
                rankingScore = qual?.dbl("rps_per_match"),
                allianceNumber = elim?.int("alliance"),
                playoffWins = if (elimPlayed) elim?.int("wins") else null,
                playoffLosses = if (elimPlayed) elim?.int("losses") else null,
                playoffTies = if (elimPlayed) elim?.int("ties") else null,
                epa = obj.obj("epa")?.dbl("total_points")
            )
        }

        SeasonPart(
            events = events,
            ratings = ratings,
            ranks = ranks,
            record = record,
            nickname = teamYear?.str("name"),
            rookieYear = teamYear?.int("rookie_year"),
            epaStart = epa?.obj("stats")?.dbl("start"),
            epaMax = epa?.obj("stats")?.dbl("max")
        )
    }

    // FTC Scout ------------------------------------------------------------------------------------

    private suspend fun loadFtc(teamNumber: Int, year: Int): ExternalSeason {
        val result = runSource("ftcscout") { fetchFtcScout(teamNumber, year) }
        return ExternalSeason(listOfNotNull(result.second), listOf(result.first))
    }

    private suspend fun fetchFtcScout(teamNumber: Int, year: Int): SeasonPart {
        // Only this season's stats type: older (remote) seasons lack the wins/losses fields and would fail the query.
        val statsTypes = FtcIntegrationService.seasonTypes(year).eventStatsTypes
            .filter { it == "TeamEventStats$year" || (it.startsWith("TeamEventStats$year") && !it.endsWith("Remote")) }
        val statsSelection = if (statsTypes.isEmpty()) "__typename" else
            "__typename " + statsTypes.joinToString(" ") { "... on $it { rank rp wins losses ties qualMatchesPlayed opr { totalPoints } }" }
        val query = """
            query(${'$'}n: Int!, ${'$'}s: Int!) {
              teamByNumber(number: ${'$'}n) {
                name rookieYear
                quickStats(season: ${'$'}s) { tot { value rank } auto { value rank } dc { value rank } eg { value rank } count }
                events(season: ${'$'}s) { eventCode event { name start end type ongoing finished } stats { $statsSelection } }
                awards(season: ${'$'}s) { type placement eventCode }
              }
            }
        """.trimIndent()
        val data = FtcIntegrationService.ftcScoutQuery(query, buildJsonObject {
            put("n", teamNumber)
            put("s", year)
        })
        val team = data.obj("teamByNumber") ?: return SeasonPart()

        val quick = team.obj("quickStats")
        val count = quick?.int("count")
        val ratings = listOf("tot" to "opr", "auto" to "opr_auto", "dc" to "opr_teleop", "eg" to "opr_endgame").mapNotNull { (field, metric) ->
            val obj = quick?.obj(field) ?: return@mapNotNull null
            val value = obj.dbl("value") ?: return@mapNotNull null
            TeamSeasonRating("ftcscout", metric, value, obj.int("rank"), count)
        }

        val events = (team["events"] as? JsonArray).orEmpty().mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val code = obj.str("eventCode") ?: return@mapNotNull null
            val event = obj.obj("event")
            val stats = obj.obj("stats")?.takeIf { it.containsKey("rank") }
            val status = when {
                event?.bool("ongoing") == true -> "ongoing"
                event?.bool("finished") == true -> "completed"
                else -> null
            }
            TeamSeasonEvent(
                eventKey = "$year${code.lowercase()}",
                name = event?.str("name"),
                startDate = event?.str("start"),
                endDate = event?.str("end"),
                type = event?.str("type")?.lowercase(),
                status = status,
                qualRank = stats?.int("rank"),
                qualWins = stats?.int("wins"),
                qualLosses = stats?.int("losses"),
                qualTies = stats?.int("ties"),
                rankingScore = stats?.dbl("rp"),
                opr = stats?.obj("opr")?.dbl("totalPoints")
            )
        }

        val awards = (team["awards"] as? JsonArray).orEmpty().mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val type = obj.str("type") ?: return@mapNotNull null
            TeamSeasonAward(ftcAwardName(type, obj.int("placement")), obj.str("eventCode")?.let { "$year${it.lowercase()}" })
        }

        return SeasonPart(
            events = events,
            awards = awards,
            ratings = ratings,
            nickname = team.str("name"),
            rookieYear = team.int("rookieYear")
        )
    }

    /** "Inspire", 1 -> "Inspire Award"; "Inspire", 3 -> "Inspire Award (3rd place)"; Winner/Finalist are alliance results. */
    internal fun ftcAwardName(type: String, placement: Int?): String {
        val base = when (type.lowercase()) {
            "winner" -> "Winning Alliance"
            "finalist" -> "Finalist Alliance"
            else -> type.replace(Regex("([a-z])([A-Z])"), "$1 $2") + " Award"
        }
        if (placement == null || placement <= 1 || type.equals("winner", true) || type.equals("finalist", true)) return base
        val suffix = when {
            placement % 100 in 11..13 -> "th"
            placement % 10 == 2 -> "nd"
            placement % 10 == 3 -> "rd"
            else -> "th"
        }
        return "$base ($placement$suffix place)"
    }

    // ── JSON helpers ────────────────────────────────────────────────────────────────────────────────

    private fun arrayIn(root: JsonElement?, key: String): List<JsonElement> = when (root) {
        is JsonArray -> root
        is JsonObject -> ((root[key] ?: root[key.replaceFirstChar { it.lowercase() }]) as? JsonArray).orEmpty()
        else -> emptyList()
    }

    private fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject
    private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    private fun JsonObject.dbl(key: String): Double? = (this[key] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()?.takeIf { it.isFinite() }
    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.contentOrNull?.let { it.toIntOrNull() ?: it.toDoubleOrNull()?.toInt() }
    private fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.contentOrNull?.toBooleanStrictOrNull()
}
