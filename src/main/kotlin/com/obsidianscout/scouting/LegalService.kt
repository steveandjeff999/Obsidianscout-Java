package com.obsidianscout.scouting

import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.JsonSupport
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.time.Instant

/** One accepted version of the terms and privacy policy. */
@Serializable
data class LegalAcceptance(
    val version: String,
    val acceptedAt: String,
    /** Whether a birth date was checked with it. Apps from before the age check can't send one. */
    val ageChecked: Boolean = false
)

/**
 * Who accepted which version of the Terms of Service and Privacy Policy (static/terms.html and static/privacy.html).
 * Kept as a user preference, so backups, snapshots, data exports and account deletion already cover it.
 */
object LegalService {
    /** Change this together with the version line on both pages: every user is then asked to accept again. */
    const val CURRENT_VERSION = "2026-12-26.5"
    const val PREF_KEY = "legal_acceptance"
    private const val ADULT_PREF_KEY = "external_ai_adult"
    const val ADULT_REQUIRED = "You must be 18 or older to use an external AI API key. Confirm this under AI models & external API key in your settings."
    private val serializer = ListSerializer(LegalAcceptance.serializer())

    fun acceptances(userId: String): List<LegalAcceptance> =
        UserPreferenceService.get(userId, PREF_KEY)
            ?.let { raw -> runCatching { JsonSupport.json.decodeFromString(serializer, raw) }.getOrNull() } ?: emptyList()

    /** Whether the user accepted [CURRENT_VERSION] and passed the age check with it. */
    fun hasAccepted(userId: String): Boolean = acceptances(userId).any { it.version == CURRENT_VERSION && it.ageChecked }

    /**
     * [hasAccepted] as an app should see it. Older apps can't ask for a birth date, so while a superadmin has
     * [FeatureFlags.APP_AGE_CHECK] off, accepting without one is enough there. A browser still asks the same person.
     */
    fun hasAcceptedInApp(session: UserSession): Boolean =
        if (appAgeCheckOn(session)) hasAccepted(session.userId) else acceptances(session.userId).any { it.version == CURRENT_VERSION }

    fun appAgeCheckOn(session: UserSession): Boolean = FeatureFlags.isOn(FeatureFlags.APP_AGE_CHECK, session.teamNumber, session.program)

    /** Whether an app may save things for this user. */
    fun appMayWrite(session: UserSession): Boolean = session.publicView || !appAgeCheckOn(session) || hasAcceptedCached(session.userId)

    /** Users known to have accepted [CURRENT_VERSION]. An acceptance is never taken back, so only a yes is remembered. */
    private val accepted = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    /** [hasAccepted] for checks on every request. Lets the user through when the database can't say. */
    fun hasAcceptedCached(userId: String): Boolean {
        if (userId in accepted) return true
        val yes = runCatching { hasAccepted(userId) }.getOrNull() ?: return true
        if (yes) accepted.add(userId)
        return yes
    }

    /** Whether the user said they are 18 or older, which outside AI services need (their own key or the team's). */
    fun isConfirmedAdult(userId: String): Boolean = 
        UserPreferenceService.get(userId, ADULT_PREF_KEY)?.let { runCatching { Instant.parse(it.removeSurrounding("\"")) }.isSuccess } == true

    /** Records, or takes back, the user's statement that they are 18 or older. Only the time of it is kept. */
    fun setConfirmedAdult(userId: String, confirmed: Boolean) {
        if (!confirmed) UserPreferenceService.remove(userId, ADULT_PREF_KEY)
        else if (!isConfirmedAdult(userId)) UserPreferenceService.set(userId, ADULT_PREF_KEY, "\"${Instant.now()}\"")
    }

    /** Records that the user accepted [version]. False when that isn't the version in force (an outdated page). */
    fun accept(userId: String, version: String, ageChecked: Boolean): Boolean {
        if (version != CURRENT_VERSION) return false
        val earlier = acceptances(userId)
        if (earlier.none { it.version == version && (it.ageChecked || !ageChecked) }) {
            val all = earlier.filter { it.version != version } + LegalAcceptance(version, Instant.now().toString(), ageChecked)
            UserPreferenceService.set(userId, PREF_KEY, JsonSupport.json.encodeToString(serializer, all))
        }
        return true
    }
}
