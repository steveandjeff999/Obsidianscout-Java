package com.obsidianscout.scouting

import com.obsidianscout.config.JsonSupport
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.time.Instant

/** One accepted version of the terms and privacy policy. */
@Serializable
data class LegalAcceptance(val version: String, val acceptedAt: String)

/**
 * Who accepted which version of the Terms of Service and Privacy Policy (static/terms.html and static/privacy.html).
 * Kept as a user preference, so backups, snapshots, data exports and account deletion already cover it.
 */
object LegalService {
    /** Change this together with the version line on both pages: every user is then asked to accept again. */
    const val CURRENT_VERSION = "2026-12-26.1"
    const val PREF_KEY = "legal_acceptance"
    private const val ADULT_PREF_KEY = "external_ai_adult"
    const val ADULT_REQUIRED = "You must be 18 or older to use an external AI API key. Confirm this under AI models & external API key in your settings."
    private val serializer = ListSerializer(LegalAcceptance.serializer())

    fun acceptances(userId: String): List<LegalAcceptance> =
        UserPreferenceService.get(userId, PREF_KEY)
            ?.let { raw -> runCatching { JsonSupport.json.decodeFromString(serializer, raw) }.getOrNull() } ?: emptyList()

    fun hasAccepted(userId: String): Boolean = acceptances(userId).any { it.version == CURRENT_VERSION }

    /** Whether the user said they are 18 or older, which outside AI services need (their own key or the team's). */
    fun isConfirmedAdult(userId: String): Boolean = 
        UserPreferenceService.get(userId, ADULT_PREF_KEY)?.let { runCatching { Instant.parse(it.removeSurrounding("\"")) }.isSuccess } == true

    /** Records, or takes back, the user's statement that they are 18 or older. Only the time of it is kept. */
    fun setConfirmedAdult(userId: String, confirmed: Boolean) {
        if (!confirmed) UserPreferenceService.remove(userId, ADULT_PREF_KEY)
        else if (!isConfirmedAdult(userId)) UserPreferenceService.set(userId, ADULT_PREF_KEY, "\"${Instant.now()}\"")
    }

    /** Records that the user accepted [version]. False when that isn't the version in force (an outdated page). */
    fun accept(userId: String, version: String): Boolean {
        if (version != CURRENT_VERSION) return false
        val earlier = acceptances(userId)
        if (earlier.none { it.version == version }) {
            val all = earlier + LegalAcceptance(version, Instant.now().toString())
            UserPreferenceService.set(userId, PREF_KEY, JsonSupport.json.encodeToString(serializer, all))
        }
        return true
    }
}
