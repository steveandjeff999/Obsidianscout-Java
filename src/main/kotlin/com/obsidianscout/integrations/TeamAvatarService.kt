package com.obsidianscout.integrations

import com.obsidianscout.auth.UserSession
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.slf4j.LoggerFactory
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.LinkedHashMap

@Serializable
data class TeamAvatarsResponse(
    val eventKey: String,
    val avatars: Map<String, String>
)

/**
 * Fetches and caches official 40x40 FRC team avatars from the FIRST FRC API (bulk per event)
 * with a fallback to The Blue Alliance v3 `/team/frc{num}/media/{year}` endpoint.
 *
 * Results are kept in memory for 24 hours (LRU-bounded) so repeated page loads never spend API quota.
 */
object TeamAvatarService {
    private val logger = LoggerFactory.getLogger(TeamAvatarService::class.java)
    private const val CACHE_TTL_MS = 24L * 60L * 60L * 1000L
    private const val EMPTY_RETRY_MS = 5L * 60L * 1000L
    private const val TBA_CONCURRENCY = 6
    private const val MAX_AVATAR_PAGES = 20
    private const val MAX_CACHE_ENTRIES = 64

    private val EVENT_KEY_REGEX = Regex("^[a-z0-9_-]{2,32}$")
    private val EVENT_CODE_REGEX = Regex("^[a-z0-9_-]{1,24}$")
    private val SAFE_DATA_IMAGE_REGEX = Regex("^data:image/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$", RegexOption.IGNORE_CASE)
    private val BASE64_REGEX = Regex("^[A-Za-z0-9+/=]+$")

    private data class CacheEntry(
        val avatars: Map<String, String>,
        val expiresAtMs: Long
    )

    private val cacheLock = Any()
    private val eventCache = object : LinkedHashMap<String, CacheEntry>(MAX_CACHE_ENTRIES, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CacheEntry>?): Boolean {
            return size > MAX_CACHE_ENTRIES
        }
    }

    private fun getCached(key: String): CacheEntry? = synchronized(cacheLock) { eventCache[key] }

    private fun putCached(key: String, entry: CacheEntry, now: Long) = synchronized(cacheLock) {
        val it = eventCache.entries.iterator()
        while (it.hasNext()) {
            if (now >= it.next().value.expiresAtMs) it.remove()
        }
        eventCache[key] = entry
    }

    suspend fun getEventAvatars(
        eventKey: String,
        settings: ApiSettings,
        session: UserSession
    ): Map<String, String> {
        if (!session.program.equals("FRC", ignoreCase = true)) {
            return emptyMap()
        }
        val normalizedKey = eventKey.trim().lowercase()
        if (normalizedKey.isBlank() || !EVENT_KEY_REGEX.matches(normalizedKey)) return emptyMap()

        val year = normalizedKey.take(4).toIntOrNull() ?: settings.year
        val eventCode = if (normalizedKey.length > 4 && normalizedKey.take(4).all { it.isDigit() }) {
            normalizedKey.drop(4)
        } else {
            settings.eventCode.trim().lowercase()
        }
        val cacheKey = "$year:$normalizedKey"
        val now = System.currentTimeMillis()
        val cached = getCached(cacheKey)
        if (cached != null && now < cached.expiresAtMs) {
            return cached.avatars
        }

        // Public visitors only get already-cached avatars so they never spend the team's API keys.
        if (session.publicView) {
            return cached?.avatars ?: emptyMap()
        }

        val avatars = mutableMapOf<String, String>()

        var isComplete = true

        // 1. FIRST FRC API: every team avatar at the event, in more than one page if the API says there are more.
        val hasFirst = settings.apiKeys.firstUsername.isNotBlank() && settings.apiKeys.firstKey.isNotBlank()
        if (hasFirst && EVENT_CODE_REGEX.matches(eventCode)) {
            try {
                val encodedEventCode = URLEncoder.encode(eventCode, StandardCharsets.UTF_8)
                var page = 1
                var pageTotal = 1
                while (page <= pageTotal) {
                    val pageParam = if (page > 1) "&page=$page" else ""
                    val json = IntegrationService.fetchFirstJson(settings, year, "avatars?eventCode=$encodedEventCode$pageParam") as? JsonObject ?: break
                    pageTotal = (json["pageTotal"]?.jsonPrimitive?.intOrNull ?: 1).coerceAtMost(MAX_AVATAR_PAGES)
                    page++
                    val teamsArray = json["teams"] as? JsonArray
                    teamsArray?.forEach { elem ->
                        val obj = elem as? JsonObject ?: return@forEach
                        val num = obj["teamNumber"]?.jsonPrimitive?.intOrNull ?: return@forEach
                        val encoded = obj["encodedAvatar"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                        val dataUrl = normalizePngDataUrl(encoded)
                        if (dataUrl != null) {
                            avatars[num.toString()] = dataUrl
                        }
                    }
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                // Keep the pages that arrived, but ask again soon.
                if (avatars.isNotEmpty()) isComplete = false
                logger.debug("FIRST avatar fetch failed for $year/$eventCode: ${e.message}")
            }
        }

        // 2. Fallback to TBA v3 per-team media endpoint if FIRST didn't provide avatars.
        val hasTba = settings.apiKeys.tbaKey.isNotBlank()
        if (hasTba && avatars.isEmpty()) {
            val teamNumbers = try {
                IntegrationService.listTeams(normalizedKey, session)
                    .map { it.teamNumber }
                    .filter { it > 0 }
                    .distinct()
            } catch (_: Exception) {
                emptyList()
            }

            if (teamNumbers.isNotEmpty()) {
                val semaphore = Semaphore(TBA_CONCURRENCY)
                val fetched = coroutineScope {
                    teamNumbers.map { teamNum ->
                        async {
                            semaphore.withPermit {
                                teamNum to fetchTbaAvatar(settings, year, teamNum)
                            }
                        }
                    }.awaitAll()
                }
                fetched.forEach { (teamNum, dataUrl) ->
                    if (!dataUrl.isNullOrBlank()) {
                        avatars[teamNum.toString()] = dataUrl
                    }
                }
            }
        }

        val immutable = avatars.toMap()
        val ttl = if (immutable.isNotEmpty() && isComplete) CACHE_TTL_MS else EMPTY_RETRY_MS
        putCached(cacheKey, CacheEntry(immutable, now + ttl), now)
        return immutable
    }

    private suspend fun fetchTbaAvatar(settings: ApiSettings, year: Int, teamNumber: Int): String? {
        return try {
            val json = IntegrationService.tbaGet(settings, "team/frc$teamNumber/media/$year")
            val array = json as? JsonArray ?: return null
            for (elem in array) {
                val obj = elem as? JsonObject ?: continue
                val type = obj["type"]?.jsonPrimitive?.contentOrNull ?: continue
                if (!type.equals("avatar", ignoreCase = true)) continue
                val details = obj["details"] as? JsonObject ?: continue
                val base64 = details["base64Image"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                if (base64.isNotBlank()) {
                    return normalizePngDataUrl(base64)
                }
            }
            null
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
    }

    private fun normalizePngDataUrl(raw: String): String? {
        val cleaned = raw.replace("\\s".toRegex(), "")
        if (cleaned.isBlank()) return null
        if (cleaned.startsWith("data:", ignoreCase = true)) {
            return if (SAFE_DATA_IMAGE_REGEX.matches(cleaned)) cleaned else null
        }
        return if (BASE64_REGEX.matches(cleaned)) "data:image/png;base64,$cleaned" else null
    }
}
