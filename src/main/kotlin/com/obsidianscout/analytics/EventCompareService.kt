package com.obsidianscout.analytics

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.AllianceSelections
import com.obsidianscout.db.EventStrengthCache
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.FixedWindowLimiter
import com.obsidianscout.integrations.FtcIntegrationService
import com.obsidianscout.integrations.IntegrationService
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.scouting.AllianceSelectionService
import com.obsidianscout.scouting.PickLists
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Duration
import java.time.Instant
import java.util.UUID

/** One team's rating at an event, as stored in [EventStrengthCache]. */
@Serializable
data class EventTeamRating(val team: Int, val rating: Double)

@Serializable
data class CachedEventStrength(val metric: String, val ratings: List<EventTeamRating>)

@Serializable
data class EventCompareStats(
    val eventKey: String,
    /** "EPA" (Statbotics) for FRC, "OPR" (FTC Scout) for FTC. */
    val metric: String,
    val teamCount: Int,
    val average: Double? = null,
    val median: Double? = null,
    val top8Average: Double? = null,
    val top24Average: Double? = null,
    /** Teams rated at least the event average: how deep the field is. */
    val depth: Int = 0,
    /** Every rating, for the box plot. */
    val ratings: List<Double> = emptyList(),
    /** Where our team's rating would place in this field (1 = best), or null without a rating for us. */
    val ourRank: Int? = null,
    val ourRating: Double? = null,
    /** Teams on any of our pick lists' Want lists that are entered here. */
    val pickListTeams: List<Int> = emptyList(),
    /** Set when the event couldn't be loaded. */
    val error: String? = null,
    val updatedAt: Long? = null
)

@Serializable
data class EventCompareResponse(val events: List<EventCompareStats>)

/**
 * Compare Events (#50): field strength for up to 8 events side by side, from public data (Statbotics team_events EPA
 * for FRC, FTC Scout event OPR for FTC). Ratings are shared between teams in [EventStrengthCache] for 12 hours, and
 * each team can make 20 compare requests a minute.
 */
object EventCompareService {
    const val MAX_EVENTS = 8
    private val CACHE_FOR: Duration = Duration.ofHours(12)
    private val limiter = FixedWindowLimiter(20, 60_000L)

    /** Pure stats for one event, for tests and the service. */
    internal fun stats(eventKey: String, metric: String, ratings: List<EventTeamRating>, ourTeam: Int, pickTeams: Set<Int>, ourRating: Double?, updatedAt: Long?): EventCompareStats {
        val values = ratings.map { it.rating }.filter { it.isFinite() }.sortedDescending()
        if (values.isEmpty()) return EventCompareStats(eventKey, metric, ratings.size, error = "No ratings yet for this event.", updatedAt = updatedAt)
        val avg = values.average()
        val median = if (values.size % 2 == 1) values[values.size / 2] else (values[values.size / 2 - 1] + values[values.size / 2]) / 2.0
        val ours = ratings.firstOrNull { it.team == ourTeam }?.rating ?: ourRating
        val others = ratings.filter { it.team != ourTeam }.map { it.rating }
        return EventCompareStats(
            eventKey = eventKey,
            metric = metric,
            teamCount = ratings.size,
            average = avg,
            median = median,
            top8Average = values.take(8).average(),
            top24Average = values.take(24).average(),
            depth = values.count { it >= avg },
            ratings = values,
            ourRank = ours?.let { r -> others.count { it > r } + 1 },
            ourRating = ours,
            pickListTeams = ratings.map { it.team }.filter { it in pickTeams }.sorted(),
            updatedAt = updatedAt
        )
    }

    private fun readCache(eventKey: String, program: String): Pair<CachedEventStrength, Instant>? = readTransaction {
        EventStrengthCache.selectAll().where { (EventStrengthCache.eventKey eq eventKey) and (EventStrengthCache.program eq program) }
            .firstOrNull()?.let { row ->
                runCatching { JsonSupport.json.decodeFromString(CachedEventStrength.serializer(), row[EventStrengthCache.statsJson]) }
                    .getOrNull()?.let { it to row[EventStrengthCache.updatedAt] }
            }
    }

    private fun writeCache(eventKey: String, program: String, value: CachedEventStrength) {
        val json = JsonSupport.json.encodeToString(CachedEventStrength.serializer(), value)
        val now = Instant.now()
        fun update() = transaction {
            EventStrengthCache.update({ (EventStrengthCache.eventKey eq eventKey) and (EventStrengthCache.program eq program) }) {
                it[statsJson] = json
                it[updatedAt] = now
            }
        }
        if (update() > 0) return
        try {
            transaction {
                EventStrengthCache.insert {
                    it[id] = UUID.randomUUID()
                    it[EventStrengthCache.eventKey] = eventKey
                    it[EventStrengthCache.program] = program
                    it[statsJson] = json
                    it[updatedAt] = now
                }
            }
        } catch (e: Exception) {
            // Another request inserted the same event first (unique on event + program): ours is just as fresh.
            runCatching { update() }
        }
    }

    private suspend fun fetch(session: UserSession, eventKey: String, isFtc: Boolean): CachedEventStrength {
        if (isFtc) {
            val oprs = FtcIntegrationService.eventOprsForCompare(eventKey)
            return CachedEventStrength("OPR", oprs.map { (t, v) -> EventTeamRating(t, v) })
        }
        val settings = SettingsService.getSettings(session.teamNumber, session.program)
        val array = IntegrationService.statboticsGet(settings, "team_events?event=$eventKey&limit=1000") as? JsonArray
            ?: return CachedEventStrength("EPA", emptyList())
        val ratings = array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val team = obj["team"]?.jsonPrimitive?.intOrNull ?: return@mapNotNull null
            val epa = obj["epa"] as? JsonObject
            val value = epa?.get("total_points")?.let { runCatching { it.jsonPrimitive.doubleOrNull }.getOrNull() }
                ?: ((epa?.get("total_points") as? JsonObject)?.get("mean"))?.jsonPrimitive?.doubleOrNull
                ?: ((epa?.get("stats") as? JsonObject)?.get("mean"))?.jsonPrimitive?.doubleOrNull
                ?: ((epa?.get("breakdown") as? JsonObject)?.get("total_points"))?.jsonPrimitive?.doubleOrNull
                ?: return@mapNotNull null
            EventTeamRating(team, value)
        }
        return CachedEventStrength("EPA", ratings)
    }

    private fun wantTeams(session: UserSession): Set<Int> {
        val owner = AllianceSelectionService.pickListOwnerKey(session.teamNumber, session.program)
        return readTransaction {
            AllianceSelections.selectAll().where { AllianceSelections.ownerKey eq owner }.map { it[AllianceSelections.selectionJson] }
        }.flatMap { raw -> runCatching { JsonSupport.json.decodeFromString(PickLists.serializer(), raw).want }.getOrDefault(emptyList()) }.toSet()
    }

    suspend fun compare(session: UserSession, keysParam: String): EventCompareResponse = withContext(Dispatchers.IO) {
        val keys = keysParam.split(',').map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        if (keys.isEmpty()) throw ApiException(HttpStatusCode.BadRequest, "Pick at least one event")
        if (keys.size > MAX_EVENTS) throw ApiException(HttpStatusCode.BadRequest, "Compare at most $MAX_EVENTS events at a time")
        if (keys.any { !it.matches(Regex("^[a-z0-9_-]{3,40}$")) }) throw ApiException(HttpStatusCode.BadRequest, "Invalid event key")
        if (!limiter.tryAcquire("${session.program}:${session.teamNumber}", System.currentTimeMillis())) {
            throw ApiException(HttpStatusCode.TooManyRequests, "Too many comparisons; wait a minute and try again")
        }
        val program = session.program.uppercase()
        val isFtc = program == "FTC"
        // FRC field strength comes from Statbotics EPA, so it is off along with Statbotics.
        if (!isFtc && !com.obsidianscout.config.FeatureFlags.isOn(com.obsidianscout.config.FeatureFlags.STATBOTICS, session.teamNumber, session.program)) {
            throw ApiException(HttpStatusCode.ServiceUnavailable, "Compare Events for FRC uses Statbotics EPA, which is turned off on this server")
        }
        val pickTeams = wantTeams(session)
        val metric = if (isFtc) "OPR" else "EPA"
        // Per key: the ratings and when they were fetched, or an error message.
        val loaded: List<Triple<String, Pair<CachedEventStrength, Instant>?, String?>> = keys.map { key ->
            val cached = readCache(key, program)
            val fresh = cached?.takeIf { Duration.between(it.second, Instant.now()) < CACHE_FOR }
            if (fresh != null) return@map Triple(key, fresh, null)
            try {
                val v = fetch(session, key, isFtc)
                if (v.ratings.isNotEmpty()) writeCache(key, program, v)
                Triple(key, v to Instant.now(), null)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                // Stale data beats nothing.
                if (cached != null) Triple(key, cached, null)
                else Triple(key, null, "Couldn't load this event: ${e.message ?: "unknown error"}")
            }
        }
        // Our rating where we aren't entered: the best one we have in any compared event.
        val ours = loaded.mapNotNull { (_, v, _) -> v?.first?.ratings?.firstOrNull { it.team == session.teamNumber }?.rating }.maxOrNull()
        EventCompareResponse(loaded.map { (key, v, err) ->
            if (v == null) EventCompareStats(key, metric, 0, error = err)
            else stats(key, v.first.metric, v.first.ratings, session.teamNumber, pickTeams, ours, v.second.toEpochMilli())
        })
    }
}
