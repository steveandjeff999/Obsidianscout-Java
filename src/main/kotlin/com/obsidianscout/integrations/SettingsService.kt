@file:OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)

package com.obsidianscout.integrations

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.AppSettings
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import com.obsidianscout.db.readTransaction
import org.jetbrains.exposed.v1.jdbc.update
import org.jetbrains.exposed.v1.core.and
import java.time.Instant
import java.time.Year

private val OFFICIAL_STATBOTICS_HOSTS = setOf("api.statbotics.io")
private val OFFICIAL_MATCH13_HOSTS = setOf("actions.match13.com", "api.match13.com")

fun isOfficialMatch13BaseUrl(raw: String?): Boolean {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty()) return true
    return try {
        val uri = java.net.URI(trimmed)
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase()
        val port = uri.port
        scheme == "https" &&
            host != null &&
            OFFICIAL_MATCH13_HOSTS.contains(host) &&
            (port == -1 || port == 443) &&
            uri.userInfo == null
    } catch (_: Exception) {
        false
    }
}

private fun isBlockedSsrfAddress(addr: java.net.InetAddress): Boolean {
    if (addr.isLoopbackAddress ||
        addr.isSiteLocalAddress ||
        addr.isLinkLocalAddress ||
        addr.isAnyLocalAddress ||
        addr.isMulticastAddress
    ) {
        return true
    }
    val bytes = addr.address
    if (bytes.size == 4) {
        val b0 = bytes[0].toInt() and 0xFF
        val b1 = bytes[1].toInt() and 0xFF
        return isBlockedIpv4Bytes(b0, b1)
    }
    if (bytes.size == 16) {
        val b0 = bytes[0].toInt() and 0xFF
        // Unique Local Addresses fc00::/7 (includes fd00::/8)
        if ((b0 and 0xFE) == 0xFC) return true
        // IPv4-mapped IPv6 ::ffff:0:0/96
        val isIpv4Mapped = (0..9).all { bytes[it].toInt() == 0 } &&
            (bytes[10].toInt() and 0xFF) == 0xFF &&
            (bytes[11].toInt() and 0xFF) == 0xFF
        if (isIpv4Mapped) {
            val v4b0 = bytes[12].toInt() and 0xFF
            val v4b1 = bytes[13].toInt() and 0xFF
            return isBlockedIpv4Bytes(v4b0, v4b1)
        }
    }
    return false
}

private fun isBlockedIpv4Bytes(b0: Int, b1: Int): Boolean {
    if (b0 == 0 || b0 == 10 || b0 == 127) return true
    if (b0 == 100 && b1 in 64..127) return true // CGNAT / Tailscale 100.64.0.0/10
    if (b0 == 169 && b1 == 254) return true     // Link-local / cloud metadata 169.254.0.0/16
    if (b0 == 172 && b1 in 16..31) return true  // RFC1918 172.16.0.0/12
    if (b0 == 192 && b1 == 168) return true     // RFC1918 192.168.0.0/16
    if (b0 == 198 && b1 in 18..19) return true  // Benchmarking 198.18.0.0/15
    if (b0 >= 224) return true                  // Multicast / reserved
    return false
}

private fun isIpLiteralHost(host: String): Boolean {
    val clean = host.removeSurrounding("[", "]")
    return clean.matches(Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")) || clean.contains(':')
}

fun validateExternalApiBaseUrl(
    raw: String?,
    defaultUrl: String,
    stripSuffix: String? = null,
    resolveDns: Boolean = true
): String {
    var trimmed = raw?.trim().orEmpty().trimEnd('/')
    if (!stripSuffix.isNullOrEmpty() && trimmed.lowercase().endsWith(stripSuffix.lowercase())) {
        trimmed = trimmed.dropLast(stripSuffix.length).trimEnd('/')
    }
    if (trimmed.isEmpty()) return defaultUrl

    val uri = try {
        java.net.URI(trimmed)
    } catch (_: Exception) {
        throw IllegalArgumentException("External API base URL is not a valid URI.")
    }
    if (!uri.scheme.equals("https", ignoreCase = true)) {
        throw IllegalArgumentException("External API base URL must use HTTPS.")
    }
    val host = uri.host?.trim()?.lowercase()
        ?: throw IllegalArgumentException("External API base URL must include a hostname.")
    if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
        throw IllegalArgumentException("External API base URL host '$host' is not allowed.")
    }
    if (uri.userInfo != null) {
        throw IllegalArgumentException("External API base URL must not contain embedded credentials.")
    }
    if (uri.rawQuery != null || uri.rawFragment != null) {
        throw IllegalArgumentException("External API base URL must not include a query string or fragment.")
    }
    val port = uri.port
    if (port != -1 && port !in 1..65535) {
        throw IllegalArgumentException("External API base URL contains an invalid port.")
    }

    if (resolveDns || isIpLiteralHost(host)) {
        val addresses = try {
            java.net.InetAddress.getAllByName(host)
        } catch (_: Exception) {
            throw IllegalArgumentException("Could not resolve host '$host' for external API URL.")
        }
        if (addresses.isEmpty() || addresses.any { isBlockedSsrfAddress(it) }) {
            throw IllegalArgumentException("External API base URL host '$host' resolves to a disallowed private, loopback, link-local, or Tailscale address.")
        }
    }

    val hostPort = if (port != -1 && port != 443) "$host:$port" else host
    val cleanPath = uri.rawPath?.trimEnd('/').orEmpty()
    return "https://$hostPort$cleanPath"
}

fun normalizeStatboticsBaseUrl(raw: String?): String =
    runCatching {
        validateExternalApiBaseUrl(raw, "https://api.statbotics.io", stripSuffix = "/v3", resolveDns = false)
    }.getOrDefault("https://api.statbotics.io")

fun normalizeMatch13BaseUrl(raw: String?): String =
    runCatching {
        validateExternalApiBaseUrl(raw, "https://actions.match13.com", stripSuffix = "/v1", resolveDns = false)
    }.getOrDefault("https://actions.match13.com")

@Serializable
data class ApiKeys(
    val tbaKey: String = "",
    val firstUsername: String = "",
    val firstKey: String = "",
    val match13Key: String = ""
)

@Serializable
data class SmtpSettings(
    val host: String = "",
    val port: Int = 587,
    val username: String = "",
    val passwordPlain: String = "",
    val fromAddress: String = "",
    val encryption: String = "STARTTLS" // SSL_TLS, STARTTLS, NONE
)

@Serializable
data class CloudflaredSettings(
    val enabled: Boolean = false,
    val tunnelId: String = "",
    val tunnelToken: String = "",
    val targetUrl: String = "http://localhost:8080",
    val customHostname: String = ""
)

@Serializable
data class LoadBalancerSettings(
    val enabled: Boolean = false,
    val probeIntervalSeconds: Long = 15,      // how often to refresh peer load cache
    val forwardTimeoutSeconds: Long = 30,     // upstream proxy read timeout
    val localPreferenceMargin: Double = 0.1,  // peer must beat local score by this much to win
    val maxExpectedLatencyMs: Double = 150.0, // latency ceiling for normalization (LAN ≈ 1–20 ms)
    val excludedPathPrefixes: List<String> = listOf(
        "/api/admin",
        "/api/auth",
        "/api/session",
        "/api/cluster",
        "/api/health",
        "/health",
        "/api/version",
        "/version",
        "/cluster-management"
    )
)

/** Roles a new user may pick on the create-account page. All are allowed unless a team admin changes it. */
val DEFAULT_SELF_REGISTER_ROLES = listOf("ADMIN", "ANALYTICS", "SCOUT")

/** Keeps only valid self-registration roles, uppercased, de-duplicated and in a stable order. */
fun normalizeSelfRegisterRoles(roles: List<String>): List<String> {
    val requested = roles.map { it.trim().uppercase() }.toSet()
    return DEFAULT_SELF_REGISTER_ROLES.filter { it in requested }
}

val DEFAULT_SCOUT_PAGES = listOf(
    "dashboard", "my-assignments", "event-info", "chat", "scout", "pit-scout", "qual-scout", "qr-scanner", "contact", "scout-history"
)

val DEFAULT_ANALYTICS_PAGES = listOf(
    "dashboard", "my-assignments", "event-info", "events", "scout", "pit-scout", "qual-scout", "qr-scanner",
    "all-data", "match-data", "qual-data", "pit-data", "analytics", "compare", "custom-analytics", "data-validation", "graphs",
    "teams", "rankings", "projected-rankings", "qual-rankings", "matches", "predictor",
    "event-predictor", "alliances", "alliance-selection", "playoff-bracket", "pick-list", "match-briefing", "match-planning", "chat", "backup", "shared-links", "docs", "contact", "scout-history"
)

val DEFAULT_ADMIN_PAGES = listOf(
    "dashboard", "my-assignments", "event-info", "assignments", "admin-settings", "users", "scouter-report", "banners", "scout", "pit-scout", "qual-scout", "qr-scanner",
    "all-data", "match-data", "qual-data", "pit-data", "analytics", "compare", "custom-analytics", "data-validation", "graphs",
    "events", "teams", "rankings", "projected-rankings", "qual-rankings", "matches", "predictor",
    "event-predictor", "alliances", "alliance-selection", "playoff-bracket", "pick-list", "match-briefing", "match-planning", "chat", "backup", "shared-links", "docs", "contact", "scout-history"
)

/**
 * Pages added after teams already had saved page lists. Each is granted once to the listed roles
 * when a team's saved settings predate it (see [ApiSettings.pageDefaultsVersion]); after that,
 * admins can remove it like any other page.
 */
private val PAGES_ADDED_BY_VERSION: List<Pair<Int, List<Pair<String, Set<String>>>>> = listOf(
    1 to listOf("projected-rankings" to setOf("ANALYTICS", "ADMIN")),
    2 to listOf("pick-list" to setOf("ANALYTICS", "ADMIN")),
    3 to listOf("scouter-report" to setOf("ADMIN")),
    4 to listOf("event-info" to setOf("SCOUT", "ANALYTICS", "ADMIN")),
    5 to listOf("compare" to setOf("ANALYTICS", "ADMIN")),
    6 to listOf("shared-links" to setOf("ANALYTICS", "ADMIN")),
    7 to listOf("playoff-bracket" to setOf("ANALYTICS", "ADMIN"), "match-briefing" to setOf("ANALYTICS", "ADMIN"))
)

val CURRENT_PAGE_DEFAULTS_VERSION: Int = PAGES_ADDED_BY_VERSION.maxOf { it.first }

/** Pages every CUSTOM user has, whatever was picked for them. */
val CUSTOM_ROLE_BASE_PAGES = listOf("dashboard", "my-assignments")

/** Team admin pages a CUSTOM user can be given; their routes check [com.obsidianscout.auth.requireAdminOrPage]. */
val CUSTOM_ROLE_ADMIN_PAGES = listOf("assignments", "admin-settings", "users", "scouter-report", "banners")

/** Pages an admin may give a CUSTOM user. Superadmin-only pages are never among them. */
val CUSTOM_ROLE_GRANTABLE_PAGES: Set<String> =
    (DEFAULT_SCOUT_PAGES + DEFAULT_ANALYTICS_PAGES + "prescout" + CUSTOM_ROLE_ADMIN_PAGES).toSet()

fun normalizeCustomPages(pages: List<String>): List<String> =
    (CUSTOM_ROLE_BASE_PAGES + pages.map { it.trim() }.filter { it in CUSTOM_ROLE_GRANTABLE_PAGES }).distinct()

fun canonicalTbaEventCode(code: String): String = code.trim().lowercase().removePrefix("frc")

fun canonicalTbaEventKey(year: Int, codeOrKey: String): String {
    val clean = canonicalTbaEventCode(codeOrKey)
    if (clean.isBlank()) return ""
    val stripped = if (clean.length > 4 && clean.take(4).all { it.isDigit() }) clean.drop(4) else clean
    val yearStr = year.toString()
    return if (stripped.startsWith(yearStr)) stripped else "$yearStr$stripped"
}

fun canonicalStoredEventKey(year: Int, key: String): String = canonicalTbaEventKey(year, key)


@Serializable
data class ThemeSettings(
    val name: String = "Default",
    val lightAccent: String = "",
    val lightAccent2: String = "",
    val lightAccent3: String = "",
    val lightBg: String = "",
    val lightInk: String = "",
    val lightMuted: String = "",
    val lightRadius: String = "4px",
    val darkAccent: String = "",
    val darkAccent2: String = "",
    val darkAccent3: String = "",
    val darkBg: String = "",
    val darkInk: String = "",
    val darkMuted: String = "",
    val darkRadius: String = "4px",
    val btnRadius: String = "4px",
    val lightCard: String = "",
    val darkCard: String = ""
)

/**
 * Weights recent scouted matches more heavily when averaging a team's performance.
 * Off by default, in which case every match counts equally.
 */
@Serializable
data class RecencyBiasSettings(
    val enabled: Boolean = false,
    /** "exponential" (weight halves every [halfLifeMatches]) or "lastN" (only the last [windowSize] matches count). */
    val mode: String = MODE_EXPONENTIAL,
    val halfLifeMatches: Double = 4.0,
    val windowSize: Int = 6,
    /** Teams with fewer distinct scouted matches than this get a plain average. */
    val minMatches: Int = 4,
    /** Multiplier applied to prescout entries when they're mixed in with event data. */
    val prescoutWeight: Double = 0.5
) {
    fun normalized(): RecencyBiasSettings = copy(
        mode = if (mode == MODE_LAST_N) MODE_LAST_N else MODE_EXPONENTIAL,
        halfLifeMatches = halfLifeMatches.takeIf { it.isFinite() }?.coerceIn(1.0, 20.0) ?: 4.0,
        windowSize = windowSize.coerceIn(1, 30),
        minMatches = minMatches.coerceIn(1, 15),
        prescoutWeight = prescoutWeight.takeIf { it.isFinite() }?.coerceIn(0.0, 1.0) ?: 0.5
    )

    companion object {
        const val MODE_EXPONENTIAL = "exponential"
        const val MODE_LAST_N = "lastN"
    }
}

@Serializable
data class PitScoutGroup(
    val id: String = "",
    val name: String = "",
    val memberIds: List<String> = emptyList()
)

/**
 * A scouting shift planned ahead of the event: who sits at which seat for the matches between [startTime]
 * and [endTime] on [day]. It can be saved before the match schedule exists; every schedule sync gives each
 * seat's scout the open slots of the matches that land in the window. Scouts keep their seat for the whole
 * shift, there is no rotation.
 */
@Serializable
data class AssignmentShift(
    val id: String = "",
    val eventKey: String = "",
    val name: String = "",
    /** YYYY-MM-DD in the event's timezone. */
    val day: String = "",
    /**
     * HH:MM, event local time; matches expected to start at or after this are in the shift. Expected start is the
     * schedule shifted by how far ahead or behind the event is running, so seats follow drift between shifts.
     */
    val startTime: String = "",
    /** HH:MM, event local time; matches expected to start before this are in the shift. */
    val endTime: String = "",
    val stageFilter: String = "all",
    /** Match scouting, one scout per robot station in order red 1-3 then blue 1-3. Blank leaves a station open. */
    val matchScouterIds: List<String> = emptyList(),
    /** TEAMS: one qualitative scout per robot station, ordered like [matchScouterIds]. ALLIANCE: red, then blue. */
    val qualMode: String = "TEAMS",
    val qualScouterIds: List<String> = emptyList(),
    val createdByUserId: String? = null,
    val lastAppliedAt: String? = null,
    /** Assignments this shift has created so far, across every sync. */
    val appliedCount: Int = 0
)

@Serializable
data class ApiSettings(
    val year: Int = Year.now().value,
    val eventCode: String = "",
    /**
     * The FIRST API's code for the configured event when it differs from the TBA / Match 13 code
     * (some offseason events: TBA "cttd", FIRST "MOLEE"). Blank means FIRST uses [eventCode].
     */
    val alternateEventCode: String = "",
    /** Computed from year + eventCode; kept for API responses and legacy stored JSON. */
    val eventKey: String = "",
    val timezone: String = "UTC",
    val useStatboticsEpa: Boolean = false,
    /**
     * False when the server's [com.obsidianscout.config.FeatureFlags.STATBOTICS] flag is off for this team: no
     * Statbotics request is made. Set on read by [SettingsService.getSettingsRaw]; never stored or sent.
     */
    @kotlinx.serialization.Transient
    val statboticsAvailable: Boolean = true,
    val useTbaOpr: Boolean = false,
    @kotlinx.serialization.json.JsonNames("useMatch13Exp", "use_match13_exp", "use_match13_xP")
    val useMatch13xP: Boolean = false,
    val recencyBias: RecencyBiasSettings = RecencyBiasSettings(),
    val chatEnabled: Boolean = true,
    /** Match predictions game: scouts call each match's winner and compete on a leaderboard. Off until an admin enables it. */
    val matchPredictionsEnabled: Boolean = false,
    /** Anyone can browse and analyze this team's own scouting data on the Public Data page. Off until an admin enables it. */
    val dataPublic: Boolean = false,
    /** With [dataPublic], also show free-text notes and comments instead of redacting them. */
    val dataPublicIncludeNotes: Boolean = false,
    val apiKeys: ApiKeys = ApiKeys(),
    val scoutPages: List<String> = DEFAULT_SCOUT_PAGES,
    val analyticsPages: List<String> = DEFAULT_ANALYTICS_PAGES,
    val adminPages: List<String> = DEFAULT_ADMIN_PAGES,
    /** User id -> pages, for this team's CUSTOM-role users. Only changed through [SettingsService.setCustomUserPages]. */
    val customUserPages: Map<String, List<String>> = emptyMap(),
    val theme: ThemeSettings = ThemeSettings(),
    val themes: List<ThemeSettings> = emptyList(),
    val activeThemeName: String = "",
    val setupWizardCompleted: Boolean = false,
    val registrationLocked: Boolean = false,
    val selfRegisterRoles: List<String> = DEFAULT_SELF_REGISTER_ROLES,
    val program: String = "FRC",
    val statboticsBaseUrl: String = "https://api.statbotics.io",
    val match13BaseUrl: String = "https://actions.match13.com",
    val assignmentReminderMinutes: Int = 15,
    val enableAssignmentPushReminders: Boolean = true,
    val enableAssignmentEmailReminders: Boolean = true,
    /** Saved pit scouting groups: kids who walk the pits together and share each team assignment. */
    val pitScoutGroups: List<PitScoutGroup> = emptyList(),
    /** Scouting shifts planned by time, applied to matches as the schedule syncs. */
    val assignmentShifts: List<AssignmentShift> = emptyList(),
    /** Which [PAGES_ADDED_BY_VERSION] entries have been applied to this team's page lists. */
    val pageDefaultsVersion: Int = 0,
    /** My Stats (#14): scouts see their own accuracy numbers. */
    val scoutsSeeOwnAccuracy: Boolean = true,
    /** Device warnings (#76): scout devices report battery / storage / unsent entries, shown on Scout Assignments. */
    val showScoutDeviceStatus: Boolean = false,
    /** Defense targets (#42): id of the match-form field that records "played defense" (blank = not set). */
    val defensePlayedField: String = "",
    /** Defense targets (#42): id of the match-form field that records "was defended" (blank = not set). */
    val defendedField: String = "",
    /** Team-wide External AI fallback key for background automations & members without a personal key. */
    val teamAiProvider: String = "",
    val teamAiBaseUrl: String = "",
    val teamAiModel: String = "",
    val teamAiApiKeyEnc: String = "",
    val teamAiKeyHint: String = "",
    /** Opt-in daily automation digest push notification (0 AI credits; only runs when automations exist). */
    val automationDigestEnabled: Boolean = false
) {
    fun resolvedEventKey(): String {
        val code = eventCode.trim()
        if (code.isNotBlank()) {
            return canonicalTbaEventKey(year, code)
        }
        return canonicalStoredEventKey(year, eventKey)
    }
}

object SettingsService {

    fun ensureDefaultSettings() {
        transaction {
            listOf("FRC", "FTC").forEach { prog ->
                val existing = AppSettings
                    .selectAll().where { (AppSettings.teamNumber eq 0) and (AppSettings.program eq prog) }
                    .limit(1)
                    .firstOrNull() != null
                if (!existing) {
                    val jsonText = JsonSupport.json.encodeToString(ApiSettings.serializer(), ApiSettings(program = prog))
                    AppSettings.insert {
                        it[teamNumber] = 0
                        it[program] = prog
                        it[settingsJson] = jsonText
                        it[updatedAt] = Instant.now()
                    }
                }
            }
        }
    }

    /**
     * The team's settings. On a public data request for this team, the event is the one the visitor picked
     * (see [com.obsidianscout.publicdata.PublicViewContext]).
     */
    fun getSettings(teamNumber: Int, program: String = "FRC"): ApiSettings {
        val settings = getSettingsRaw(teamNumber, program)
        val publicView = com.obsidianscout.publicdata.PublicViewContext.current() ?: return settings
        return publicView.applyEvent(teamNumber, program, settings)
    }

    /**
     * The team's stored settings, never adjusted for a public data request. Use this for anything that is cached or saved.
     * With the Statbotics flag off, [ApiSettings.useStatboticsEpa] reads as false (the stored choice is kept by saves).
     */
    fun getSettingsRaw(teamNumber: Int, program: String = "FRC"): ApiSettings =
        applyStatboticsFlag(loadStoredSettings(teamNumber, program), teamNumber, program)

    internal fun applyStatboticsFlag(settings: ApiSettings, teamNumber: Int, program: String): ApiSettings =
        if (com.obsidianscout.config.FeatureFlags.isOn(com.obsidianscout.config.FeatureFlags.STATBOTICS, teamNumber, program)) settings
        else settings.copy(useStatboticsEpa = false, statboticsAvailable = false)

    private fun loadStoredSettings(teamNumber: Int, program: String): ApiSettings {
        val cacheKey = "obsidian:settings:$teamNumber:$program"
        if (com.obsidianscout.cache.RedisClusterCoordinator.isReady) {
            val cached = com.obsidianscout.cache.RedisCache.readFromRedis<ApiSettings>(cacheKey)
            if (cached != null) {
                // A cached computation built on these settings must be retired when they change.
                com.obsidianscout.db.DataVersion.noteRead(AppSettings)
                return cached
            }
        }

        val (jsonText, isTeamSpecific) = readTransaction {
            // Try team-specific settings first
            val teamSettings = AppSettings
                .selectAll().where { (AppSettings.teamNumber eq teamNumber) and (AppSettings.program eq program) }
                .limit(1)
                .firstOrNull()
                ?.get(AppSettings.settingsJson)

            if (teamSettings != null) {
                return@readTransaction Pair(teamSettings, true)
            }

            // Fall back to team 0 (global default)
            val defaultSettings = AppSettings
                .selectAll().where { (AppSettings.teamNumber eq 0) and (AppSettings.program eq program) }
                .limit(1)
                .firstOrNull()
                ?.get(AppSettings.settingsJson)

            Pair(defaultSettings, false)
        }
        val parsed = if (jsonText.isNullOrBlank()) {
            ApiSettings(program = program)
        } else {
            JsonSupport.json.decodeFromString(ApiSettings.serializer(), jsonText)
        }
        val normalized = normalize(parsed)
        val result = if (teamNumber != 0 && !isTeamSpecific) {
            normalized.copy(
                eventCode = "",
                alternateEventCode = "",
                eventKey = "",
                teamAiProvider = "",
                teamAiBaseUrl = "",
                teamAiModel = "",
                teamAiApiKeyEnc = "",
                teamAiKeyHint = "",
                automationDigestEnabled = false
            )
        } else {
            normalized
        }
        if (com.obsidianscout.cache.RedisClusterCoordinator.isReady) {
            com.obsidianscout.cache.RedisCache.writeToRedis(cacheKey, 300L, result)
        }
        return result
    }

    fun updateSettings(teamNumber: Int, settings: ApiSettings): ApiSettings {
        val prev = runCatching { getSettings(teamNumber, settings.program) }.getOrNull()
        val updated = writeSettings(teamNumber, settings, keepCustomUserPages = true, keepTeamAgentSettings = true)
        val oldKey = prev?.let { it.eventKey.ifBlank { canonicalTbaEventKey(it.year, it.eventCode) } }?.trim()?.lowercase().orEmpty()
        val newKey = updated.eventKey.ifBlank { canonicalTbaEventKey(updated.year, updated.eventCode) }.trim().lowercase()
        if (newKey.isNotBlank() && newKey != oldKey) {
            runCatching {
                com.obsidianscout.ai.agent.AgentAutomationService.emitEvent(
                    triggerType = "event_changed",
                    teamNumber = teamNumber,
                    program = updated.program,
                    eventKey = newKey,
                    reason = "Active event changed from ${oldKey.ifBlank { "none" }} to $newKey",
                    context = mapOf("old_event" to oldKey, "new_event" to newKey)
                )
            }
        }
        return updated
    }

    /** The pages a CUSTOM user on this team was given (always including [CUSTOM_ROLE_BASE_PAGES]). */
    fun customPagesFor(teamNumber: Int, program: String, userId: String): List<String> =
        normalizeCustomPages(getSettingsRaw(teamNumber, program).customUserPages[userId].orEmpty())

    /**
     * One lock per team and program around every settings read-modify-write, so a custom page change and a settings
     * save running at the same time can't overwrite each other.
     */
    private val writeLocks = java.util.concurrent.ConcurrentHashMap<Pair<Int, String>, Any>()

    private fun writeLock(teamNumber: Int, program: String): Any = writeLocks.computeIfAbsent(teamNumber to program) { Any() }

    /** Replaces one user's custom pages; null removes the user's entry. */
    fun setCustomUserPages(teamNumber: Int, program: String, userId: String, pages: List<String>?): List<String> =
        synchronized(writeLock(teamNumber, program)) {
            val existing = getSettingsRaw(teamNumber, program)
            val normalized = pages?.let { normalizeCustomPages(it) }
            val updatedMap = if (normalized == null) existing.customUserPages - userId else existing.customUserPages + (userId to normalized)
            if (updatedMap != existing.customUserPages) {
                writeSettings(teamNumber, existing.copy(program = program, customUserPages = updatedMap), keepCustomUserPages = false, keepTeamAgentSettings = true)
            }
            normalized ?: emptyList()
        }

    /** Updates only the team-level External AI fallback key & opt-in automation digest under [writeLock]. */
    fun updateTeamAgentSettings(teamNumber: Int, program: String, updater: (ApiSettings) -> ApiSettings): ApiSettings =
        synchronized(writeLock(teamNumber, program)) {
            val existing = loadStoredSettings(teamNumber, program)
            val next = updater(existing).copy(program = program)
            writeSettingsLocked(teamNumber, next, keepCustomUserPages = true, keepTeamAgentSettings = false)
        }

    internal fun mergeTeamAgentSettings(existing: ApiSettings, incoming: ApiSettings, keepTeamAgentSettings: Boolean): ApiSettings =
        if (!keepTeamAgentSettings) incoming
        else incoming.copy(
            teamAiProvider = existing.teamAiProvider,
            teamAiBaseUrl = existing.teamAiBaseUrl,
            teamAiModel = existing.teamAiModel,
            teamAiApiKeyEnc = existing.teamAiApiKeyEnc,
            teamAiKeyHint = existing.teamAiKeyHint,
            automationDigestEnabled = existing.automationDigestEnabled
        )

    private fun writeSettings(
        teamNumber: Int,
        incoming: ApiSettings,
        keepCustomUserPages: Boolean,
        keepTeamAgentSettings: Boolean = true
    ): ApiSettings =
        synchronized(writeLock(teamNumber, incoming.program)) {
            writeSettingsLocked(teamNumber, incoming, keepCustomUserPages, keepTeamAgentSettings)
        }

    private fun writeSettingsLocked(
        teamNumber: Int,
        incoming: ApiSettings,
        keepCustomUserPages: Boolean,
        keepTeamAgentSettings: Boolean = true
    ): ApiSettings {
        val program = incoming.program
        val existing = loadStoredSettings(teamNumber, program)
        // The settings form never sends per-user grants, so a normal save keeps the stored ones.
        val withPages = if (keepCustomUserPages) incoming.copy(customUserPages = existing.customUserPages) else incoming
        val withTeamAi = mergeTeamAgentSettings(existing, withPages, keepTeamAgentSettings)
        // With Statbotics flagged off the form can't show the EPA switch, so keep the stored choice for when it returns.
        val statboticsOn = com.obsidianscout.config.FeatureFlags.isOn(com.obsidianscout.config.FeatureFlags.STATBOTICS, teamNumber, program)
        val settings = if (statboticsOn) withTeamAi else withTeamAi.copy(useStatboticsEpa = existing.useStatboticsEpa)
        val mergedKeys = settings.apiKeys.copy(
            tbaKey = if (settings.apiKeys.tbaKey == "********") existing.apiKeys.tbaKey else settings.apiKeys.tbaKey,
            firstKey = if (settings.apiKeys.firstKey == "********") existing.apiKeys.firstKey else settings.apiKeys.firstKey,
            match13Key = if (settings.apiKeys.match13Key == "********") existing.apiKeys.match13Key else settings.apiKeys.match13Key
        )
        // Saving page lists counts as having seen every page added so far, so a page an admin
        // unchecks isn't granted again on the next load.
        // The alternate code belongs to one event. If the event changes and the alternate was not
        // edited alongside it, drop it so FIRST isn't queried with the old event's code.
        val eventChanged = !settings.resolvedEventKey().equals(existing.resolvedEventKey(), ignoreCase = true)
        val alternateCarriedOver = settings.alternateEventCode.trim().equals(existing.alternateEventCode.trim(), ignoreCase = true)
        val settingsWithMergedKeys = settings.copy(
            alternateEventCode = if (eventChanged && alternateCarriedOver) "" else settings.alternateEventCode,
            apiKeys = mergedKeys,
            pageDefaultsVersion = maxOf(settings.pageDefaultsVersion, existing.pageDefaultsVersion)
        )
        val normalized = normalize(settingsWithMergedKeys)
        val jsonText = JsonSupport.json.encodeToString(ApiSettings.serializer(), normalized)
        transaction {
            val row = AppSettings
                .selectAll().where { (AppSettings.teamNumber eq teamNumber) and (AppSettings.program eq program) }
                .limit(1)
                .firstOrNull()
            if (row == null) {
                AppSettings.insert {
                    it[AppSettings.teamNumber] = teamNumber
                    it[AppSettings.program] = program
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            } else {
                AppSettings.update({ AppSettings.id eq row[AppSettings.id] }) {
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            }
        }
        com.obsidianscout.db.PostCommitHook.afterCommit {
            if (teamNumber == 0) {
                com.obsidianscout.cache.RedisCache.deleteByPattern("obsidian:settings:*")
            } else {
                com.obsidianscout.cache.RedisCache.evictAndBroadcast(
                    "obsidian:settings:$teamNumber:$program",
                    "obsidian:settings:0:$program"
                )
            }
        }
        com.obsidianscout.scouting.AllianceService.clearEffectiveSettingsCache()
        if (normalized.dataPublic != existing.dataPublic || normalized.dataPublicIncludeNotes != existing.dataPublicIncludeNotes) {
            com.obsidianscout.publicdata.PublicDataService.clearDirectoryCache()
        }
        // Page permissions or the chat switch may have changed what widgets the team may have.
        com.obsidianscout.widgets.WidgetPushService.notifyTeam(teamNumber, program, "access")
        return applyStatboticsFlag(normalized, teamNumber, program)
    }

    /**
     * Whether [role] may use [page] under the team's page permissions. Superadmins always may.
     * A CUSTOM user goes by their own page list, so [userId] is needed for that role.
     */
    fun canAccessPage(teamNumber: Int, program: String, role: com.obsidianscout.auth.UserRole, page: String, userId: String? = null): Boolean {
        val settings = getSettings(teamNumber, program)
        return when (role) {
            com.obsidianscout.auth.UserRole.SUPERADMIN -> true
            com.obsidianscout.auth.UserRole.ADMIN -> page in settings.adminPages
            com.obsidianscout.auth.UserRole.ANALYTICS -> page in settings.analyticsPages
            com.obsidianscout.auth.UserRole.CUSTOM -> userId != null && page in normalizeCustomPages(settings.customUserPages[userId].orEmpty())
            com.obsidianscout.auth.UserRole.SCOUT -> page in settings.scoutPages
        }
    }

    fun dismissSetupWizard(teamNumber: Int, program: String = "FRC"): ApiSettings {
        val current = getSettings(teamNumber, program)
        val updated = current.copy(setupWizardCompleted = true)
        return updateSettings(teamNumber, updated)
    }

    /** Admins may paste a full key ("2026molee"); FIRST only wants the code part. */
    internal fun normalizeAlternateEventCode(raw: String): String {
        val trimmed = raw.trim()
        val code = if (trimmed.length > 4 && trimmed.take(4).all { it.isDigit() }) trimmed.drop(4) else trimmed
        return code.take(32)
    }

    private fun normalize(settings: ApiSettings): ApiSettings {
        val eventCode = resolveEventCode(settings)
        val resolvedKey = if (eventCode.isNotBlank()) {
            canonicalTbaEventKey(settings.year, eventCode)
        } else {
            canonicalStoredEventKey(settings.year, settings.eventKey)
        }
        val pending = PAGES_ADDED_BY_VERSION.filter { it.first > settings.pageDefaultsVersion }.flatMap { it.second }
        fun grantNewPages(pages: MutableList<String>, role: String) {
            pending.filter { role in it.second && it.first !in pages }.forEach { pages.add(it.first) }
        }
        val normalizedScoutPages = settings.scoutPages.toMutableList().apply {
            grantNewPages(this, "SCOUT")
            if ("dashboard" !in this) add("dashboard")
            if ("my-assignments" !in this) add("my-assignments")
        }
        val normalizedAnalyticsPages = settings.analyticsPages.toMutableList().apply {
            grantNewPages(this, "ANALYTICS")
            if ("dashboard" !in this) add("dashboard")
            if ("events" !in this) add("events")
            if ("custom-analytics" !in this) add("custom-analytics")
            if ("data-validation" !in this) add("data-validation")
            if ("my-assignments" !in this) add("my-assignments")
        }
        val normalizedAdminPages = settings.adminPages.toMutableList().apply {
            grantNewPages(this, "ADMIN")
            if ("dashboard" !in this) add("dashboard")
            if ("admin-settings" !in this) add("admin-settings")
            if ("events" !in this) add("events")
            if ("custom-analytics" !in this) add("custom-analytics")
            if ("data-validation" !in this) add("data-validation")
            if ("assignments" !in this) add("assignments")
            if ("my-assignments" !in this) add("my-assignments")
        }
        val isFtc = settings.program.equals("FTC", ignoreCase = true)
        val normalizedUseStatboticsEpa = if (isFtc) false else settings.useStatboticsEpa
        val normalizedUseMatch13xP = if (isFtc) false else settings.useMatch13xP
        val statboticsUrl = normalizeStatboticsBaseUrl(settings.statboticsBaseUrl)
        val match13Url = normalizeMatch13BaseUrl(settings.match13BaseUrl)
        return settings.copy(
            eventCode = canonicalTbaEventCode(eventCode),
            alternateEventCode = normalizeAlternateEventCode(settings.alternateEventCode),
            eventKey = resolvedKey,
            timezone = settings.timezone.ifBlank { "UTC" },
            useStatboticsEpa = normalizedUseStatboticsEpa,
            useMatch13xP = normalizedUseMatch13xP,
            recencyBias = settings.recencyBias.normalized(),
            scoutPages = normalizedScoutPages,
            analyticsPages = normalizedAnalyticsPages,
            adminPages = normalizedAdminPages,
            selfRegisterRoles = normalizeSelfRegisterRoles(settings.selfRegisterRoles),
            statboticsBaseUrl = statboticsUrl,
            match13BaseUrl = match13Url,
            pageDefaultsVersion = maxOf(settings.pageDefaultsVersion, CURRENT_PAGE_DEFAULTS_VERSION)
        )
    }

    fun teamNumbersEligibleForAutoSync(): List<Pair<Int, String>> =
        autoSyncTeamSettings().map { (teamNumber, program, _) -> Pair(teamNumber, program) }

    /** Every team and program the automatic sync covers, with the effective settings it syncs with. */
    private fun autoSyncTeamSettings(): List<Triple<Int, String, ApiSettings>> {
        return readTransaction {
            AppSettings.selectAll().where { AppSettings.teamNumber greaterEq 0 }
                .map { Pair(it[AppSettings.teamNumber], it[AppSettings.program]) }
                .distinct()
                .mapNotNull { (teamNumber, program) ->
                    val settings = com.obsidianscout.scouting.AllianceService.getEffectiveSettings(teamNumber, program)
                    if (settings.resolvedEventKey().isBlank()) {
                        return@mapNotNull null
                    }
                    // FTC Scout needs no key, so every FTC team with an event is synced.
                    val isFtc = program.equals("FTC", ignoreCase = true)
                    if (!isFtc && !hasOwnApiCredentials(program, settings.apiKeys)) {
                        return@mapNotNull null
                    }
                    Triple(teamNumber, program, settings)
                }
        }
    }

    /**
     * Whether [keys] hold credentials for a source that needs a key: The Blue Alliance or FIRST for FRC, FIRST for
     * FTC (FTC Scout needs no key, and TBA has no FTC data).
     */
    fun hasOwnApiCredentials(program: String, keys: ApiKeys): Boolean {
        val first = keys.firstUsername.isNotBlank() && keys.firstKey.isNotBlank()
        return if (program.equals("FTC", ignoreCase = true)) first else first || keys.tbaKey.isNotBlank()
    }

    private const val SYNCED_EVENTS_TTL_MS = 60_000L

    private class SyncedEvents(val builtAt: Long, val teamsByEvent: Map<Pair<String, String>, Set<Int>>)

    @Volatile
    private var syncedEvents: SyncedEvents? = null
    private val syncedEventsGeneration = java.util.concurrent.atomic.AtomicLong()

    /**
     * Whether a team other than [teamNumber] is synced automatically for [eventKey] in [program] with its own API
     * credentials ([hasOwnApiCredentials]). The synced event, team and match rows are shared by every team, so a team
     * without those credentials at that event reads what the other team's sync writes: for FTC, FIRST's data on top
     * of FTC Scout's.
     *
     * Answering reads every team's settings, so the answer is kept for [SYNCED_EVENTS_TTL_MS] and dropped
     * whenever effective settings change ([clearSyncedEventsCache]).
     */
    suspend fun isEventSyncedByAnotherTeam(teamNumber: Int, program: String, eventKey: String): Boolean {
        val key = eventKey.trim().lowercase()
        if (key.isBlank()) return false
        val current = freshSyncedEvents() ?: run {
            val generation = syncedEventsGeneration.get()
            // Every banner load after a settings change lands here at once: they share one rebuild instead of each
            // reading every team's settings. The generation is in the key so a load after a newer change rebuilds.
            com.obsidianscout.cache.SingleFlight.execute("obsidian:synced-events:$generation") {
                freshSyncedEvents() ?: kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    buildSyncedEvents(generation)
                }
            }
        }
        return current.teamsByEvent[program.uppercase() to key].orEmpty().any { it != teamNumber }
    }

    private fun freshSyncedEvents(): SyncedEvents? =
        syncedEvents?.takeIf { System.currentTimeMillis() - it.builtAt < SYNCED_EVENTS_TTL_MS }

    private fun buildSyncedEvents(generation: Long): SyncedEvents {
        syncedEventsBuilds.incrementAndGet()
        val startedAt = System.currentTimeMillis()
        val teamsByEvent = autoSyncTeamSettings()
            .filter { (_, prog, settings) -> hasOwnApiCredentials(prog, settings.apiKeys) }
            .groupBy(
                { (_, prog, settings) -> prog.uppercase() to settings.resolvedEventKey().lowercase() },
                { (team, _, _) -> team }
            )
            .mapValues { it.value.toSet() }
        val built = SyncedEvents(startedAt, teamsByEvent)
        // A settings change while building would leave this out of date, so only keep it if none happened.
        if (syncedEventsGeneration.get() == generation) syncedEvents = built
        return built
    }

    /** How many times [isEventSyncedByAnotherTeam] has read every team's settings. For tests. */
    internal val syncedEventsBuilds = java.util.concurrent.atomic.AtomicInteger()

    /** Drops the cached [isEventSyncedByAnotherTeam] answers. Called whenever effective settings change. */
    fun clearSyncedEventsCache() {
        syncedEventsGeneration.incrementAndGet()
        syncedEvents = null
    }

    private fun resolveEventCode(settings: ApiSettings): String {
        val trimmed = settings.eventCode.trim()
        if (trimmed.isNotBlank()) {
            return trimmed
        }
        val legacyKey = settings.eventKey.trim()
        if (legacyKey.length > 4 && legacyKey.take(4).all { it.isDigit() }) {
            return canonicalTbaEventCode(legacyKey.drop(4))
        }
        return ""
    }

    fun getSmtpSettings(): SmtpSettings {
        val jsonText = readTransaction {
            AppSettings
                .selectAll().where { AppSettings.teamNumber eq -1 }
                .limit(1)
                .firstOrNull()
                ?.get(AppSettings.settingsJson)
        }
        return if (jsonText.isNullOrBlank()) {
            SmtpSettings()
        } else {
            JsonSupport.json.decodeFromString(SmtpSettings.serializer(), jsonText)
        }
    }

    fun updateSmtpSettings(settings: SmtpSettings): SmtpSettings {
        val jsonText = JsonSupport.json.encodeToString(SmtpSettings.serializer(), settings)
        transaction {
            val row = AppSettings
                .selectAll().where { AppSettings.teamNumber eq -1 }
                .limit(1)
                .firstOrNull()
            if (row == null) {
                AppSettings.insert {
                    it[AppSettings.teamNumber] = -1
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            } else {
                AppSettings.update({ AppSettings.id eq row[AppSettings.id] }) {
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            }
        }
        return settings
    }

    fun getCloudflaredSettings(): CloudflaredSettings {
        val jsonText = try {
            readTransaction {
                AppSettings
                    .selectAll().where { AppSettings.teamNumber eq -2 }
                    .limit(1)
                    .firstOrNull()
                    ?.get(AppSettings.settingsJson)
            }
        } catch (e: Throwable) {
            null
        }
        return if (jsonText.isNullOrBlank()) {
            CloudflaredSettings()
        } else {
            try {
                JsonSupport.json.decodeFromString(CloudflaredSettings.serializer(), jsonText)
            } catch (e: Throwable) {
                CloudflaredSettings()
            }
        }
    }

    fun updateCloudflaredSettings(settings: CloudflaredSettings): CloudflaredSettings {
        val jsonText = JsonSupport.json.encodeToString(CloudflaredSettings.serializer(), settings)
        transaction {
            val row = AppSettings
                .selectAll().where { AppSettings.teamNumber eq -2 }
                .limit(1)
                .firstOrNull()
            if (row == null) {
                AppSettings.insert {
                    it[AppSettings.teamNumber] = -2
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            } else {
                AppSettings.update({ AppSettings.id eq row[AppSettings.id] }) {
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            }
        }
        return settings
    }

    fun getLoadBalancerSettings(): LoadBalancerSettings {
        val jsonText = try {
            readTransaction {
                AppSettings
                    .selectAll().where { AppSettings.teamNumber eq -3 }
                    .limit(1)
                    .firstOrNull()
                    ?.get(AppSettings.settingsJson)
            }
        } catch (e: Throwable) {
            null
        }
        return if (jsonText.isNullOrBlank()) {
            LoadBalancerSettings()
        } else {
            try {
                JsonSupport.json.decodeFromString(LoadBalancerSettings.serializer(), jsonText)
            } catch (e: Throwable) {
                LoadBalancerSettings()
            }
        }
    }

    fun updateLoadBalancerSettings(settings: LoadBalancerSettings): LoadBalancerSettings {
        val jsonText = JsonSupport.json.encodeToString(LoadBalancerSettings.serializer(), settings)
        transaction {
            val row = AppSettings
                .selectAll().where { AppSettings.teamNumber eq -3 }
                .limit(1)
                .firstOrNull()
            if (row == null) {
                AppSettings.insert {
                    it[AppSettings.teamNumber] = -3
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            } else {
                AppSettings.update({ AppSettings.id eq row[AppSettings.id] }) {
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            }
        }
        return settings
    }

    @Volatile
    private var cachedErrorAlertSettings: Pair<com.obsidianscout.routes.ErrorAlertSettings, Long>? = null

    fun getErrorAlertSettings(): com.obsidianscout.routes.ErrorAlertSettings {
        val now = System.currentTimeMillis()
        val cached = cachedErrorAlertSettings
        if (cached != null && (now - cached.second) < 15_000) {
            return cached.first
        }
        val jsonText = try {
            readTransaction {
                AppSettings
                    .selectAll().where { AppSettings.teamNumber eq -4 }
                    .limit(1)
                    .firstOrNull()
                    ?.get(AppSettings.settingsJson)
            }
        } catch (e: Throwable) {
            null
        }
        val settings = if (jsonText.isNullOrBlank()) {
            com.obsidianscout.routes.ErrorAlertSettings()
        } else {
            try {
                JsonSupport.json.decodeFromString(com.obsidianscout.routes.ErrorAlertSettings.serializer(), jsonText)
            } catch (e: Throwable) {
                com.obsidianscout.routes.ErrorAlertSettings()
            }
        }
        cachedErrorAlertSettings = Pair(settings, now)
        return settings
    }

    fun updateErrorAlertSettings(settings: com.obsidianscout.routes.ErrorAlertSettings): com.obsidianscout.routes.ErrorAlertSettings {
        val jsonText = JsonSupport.json.encodeToString(com.obsidianscout.routes.ErrorAlertSettings.serializer(), settings)
        transaction {
            val row = AppSettings
                .selectAll().where { AppSettings.teamNumber eq -4 }
                .limit(1)
                .firstOrNull()
            if (row == null) {
                AppSettings.insert {
                    it[AppSettings.teamNumber] = -4
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            } else {
                AppSettings.update({ AppSettings.id eq row[AppSettings.id] }) {
                    it[settingsJson] = jsonText
                    it[updatedAt] = Instant.now()
                }
            }
        }
        cachedErrorAlertSettings = Pair(settings, System.currentTimeMillis())
        return settings
    }
}

