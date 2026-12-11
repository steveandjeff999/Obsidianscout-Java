package com.obsidianscout.integrations

import com.obsidianscout.auth.UserSession
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.slf4j.LoggerFactory
import java.util.concurrent.ConcurrentHashMap

/** One team's line in the event's published qualification rankings. */
data class OfficialRank(
    val team: Int,
    val rank: Int,
    val wins: Int?,
    val losses: Int?,
    val ties: Int?,
    /** The first sort order when it's the ranking score (average RP), else null. */
    val rankingScore: Double?,
)

/** The published rankings and where they came from ("tba", "first" or "first-ftc"). */
data class OfficialRankings(val source: String, val teams: Map<Int, OfficialRank>)

/**
 * The event's published qualification rankings, as FIRST ranks teams (with each game's own tiebreakers), for the
 * widgets' Rankings section (WidgetSnapshotService). FRC: The Blue Alliance, then the FIRST API. FTC: the FIRST
 * FTC API. Null when no source has rankings yet (before quals) or none is configured; callers then fall back to
 * the server's own standings from played matches (RankingProjectionService).
 */
object OfficialRankingsService {
    private val log = LoggerFactory.getLogger(OfficialRankingsService::class.java)

    private data class Cached(val value: OfficialRankings?, val at: Long)
    private val cache = ConcurrentHashMap<String, Cached>()
    /** Rankings change only when a match is posted; the HTTP layer revalidates underneath this too. */
    private const val TTL_MS = 2 * 60_000L

    suspend fun fetch(session: UserSession, eventKey: String): OfficialRankings? {
        val cacheKey = "${session.program}-${session.teamNumber}-$eventKey"
        cache[cacheKey]?.takeIf { System.currentTimeMillis() - it.at < TTL_MS }?.let { return it.value }
        val settings = SettingsService.getSettings(session.teamNumber, session.program)
        val result = if (session.program.equals("FTC", ignoreCase = true)) ftc(settings, eventKey) else frc(settings, eventKey)
        cache[cacheKey] = Cached(result, System.currentTimeMillis())
        return result
    }

    /** The FIRST API's code for [eventKey]: the team's alternate code when it's their configured event. */
    private fun firstCode(settings: ApiSettings, eventKey: String): String {
        val isConfigured = settings.eventKey.equals(eventKey, ignoreCase = true) ||
            "${settings.year}${settings.eventCode}".equals(eventKey, ignoreCase = true)
        return (if (isConfigured) settings.alternateEventCode.ifBlank { null } else null) ?: eventKey.drop(4)
    }

    private suspend fun frc(settings: ApiSettings, eventKey: String): OfficialRankings? {
        if (settings.apiKeys.tbaKey.isNotBlank()) {
            attempt("TBA") { parseTba(IntegrationService.tbaGet(settings, "event/${eventKey.lowercase()}/rankings")) }
                ?.let { return OfficialRankings("tba", it) }
        }
        val year = eventKey.take(4).toIntOrNull() ?: return null
        return attempt("FIRST") { parseFirst(IntegrationService.fetchFirstJson(settings, year, "rankings/${firstCode(settings, eventKey)}")) }
            ?.let { OfficialRankings("first", it) }
    }

    private suspend fun ftc(settings: ApiSettings, eventKey: String): OfficialRankings? {
        if (settings.apiKeys.firstUsername.isBlank() || settings.apiKeys.firstKey.isBlank()) return null
        val year = eventKey.take(4).toIntOrNull() ?: return null
        return attempt("FIRST FTC") { parseFirst(FtcIntegrationService.firstFtcGet(settings, year, "rankings/${firstCode(settings, eventKey)}")) }
            ?.let { OfficialRankings("first-ftc", it) }
    }

    /** [block]'s rankings, or null when it fails or has none (a failure is logged and the next source is tried). */
    private suspend fun attempt(source: String, block: suspend () -> Map<Int, OfficialRank>): Map<Int, OfficialRank>? = try {
        block().takeIf { it.isNotEmpty() }
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        log.debug("[rankings] $source rankings unavailable: ${e.message}")
        null
    }

    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.contentOrNull?.let { it.toIntOrNull() ?: it.toDoubleOrNull()?.toInt() }
    private fun JsonObject.dbl(key: String): Double? = (this[key] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()?.takeIf { it.isFinite() }

    /** TBA `/event/{key}/rankings`: `rankings[]` with `team_key`, `rank`, `record`, `sort_orders`. */
    internal fun parseTba(root: JsonElement?): Map<Int, OfficialRank> {
        val obj = root as? JsonObject ?: return emptyMap()
        val firstSortIsRankingScore = ((obj["sort_order_info"] as? JsonArray)?.firstOrNull() as? JsonObject)
            ?.let { (it["name"] as? JsonPrimitive)?.contentOrNull }
            ?.contains("Ranking", ignoreCase = true) == true
        return (obj["rankings"] as? JsonArray).orEmpty().mapNotNull { el ->
            val r = el as? JsonObject ?: return@mapNotNull null
            val team = (r["team_key"] as? JsonPrimitive)?.contentOrNull?.removePrefix("frc")?.toIntOrNull() ?: return@mapNotNull null
            val rank = r.int("rank")?.takeIf { it > 0 } ?: return@mapNotNull null
            val record = r["record"] as? JsonObject
            val score = if (firstSortIsRankingScore) ((r["sort_orders"] as? JsonArray)?.firstOrNull() as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull() else null
            OfficialRank(team, rank, record?.int("wins"), record?.int("losses"), record?.int("ties"), score)
        }.associateBy { it.team }
    }

    /** FIRST (FRC and FTC) `/rankings/{code}`: `Rankings[]` (FRC) or `rankings[]` (FTC) with `teamNumber`, `rank`, `wins`... */
    internal fun parseFirst(root: JsonElement?): Map<Int, OfficialRank> {
        val obj = root as? JsonObject ?: return emptyMap()
        val list = (obj["Rankings"] as? JsonArray) ?: (obj["rankings"] as? JsonArray) ?: return emptyMap()
        return list.mapNotNull { el ->
            val r = el as? JsonObject ?: return@mapNotNull null
            val team = r.int("teamNumber") ?: return@mapNotNull null
            val rank = r.int("rank")?.takeIf { it > 0 } ?: return@mapNotNull null
            OfficialRank(team, rank, r.int("wins"), r.int("losses"), r.int("ties"), r.dbl("sortOrder1"))
        }.associateBy { it.team }
    }
}
