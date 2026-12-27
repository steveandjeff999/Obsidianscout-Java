package com.obsidianscout.guest

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.config.ScoutingField
import com.obsidianscout.integrations.IntegrationService
import com.obsidianscout.integrations.TeamCacheOverrideService
import com.obsidianscout.db.readTransaction
import com.obsidianscout.db.ApiTeams
import com.obsidianscout.routes.ScoutingEntryRequest
import com.obsidianscout.scouting.AllianceService
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull

/** Which form fields a guest can answer. A field type that isn't here is closed to guests until someone adds it. */
object GuestFields {
    private val NUMBERS = setOf("counter", "number", "rating", "slider", "range", "timer")
    private val YES_NO = setOf("checkbox", "boolean", "toggle")
    private val ONE_CHOICE = setOf("select", "radio", "dropdown")
    private val MANY_CHOICES = setOf("multiselect", "multi-select", "checkboxes")
    private val ALLOWED = NUMBERS + YES_NO + ONE_CHOICE + MANY_CHOICES

    /** Parts of a form nobody answers. A "text" field is one of them for the required check, but does take typed text. */
    private val DECORATION = setOf("label", "divider", "section", "header", "static_text", "info")

    /** Numbers no field sets limits for. Wide enough for any count or time, too narrow for a phone number. */
    private const val MAX_NUMBER = 100_000.0

    fun isInput(field: ScoutingField) = field.type.lowercase() !in DECORATION
    fun canAnswer(field: ScoutingField, excluded: Set<String>) = field.type.lowercase() in ALLOWED && field.id !in excluded

    /** [value] if it is a proper answer to [field], else null. Never returns text that isn't one of the field's options. */
    fun answer(field: ScoutingField, value: JsonElement?): JsonElement? {
        if (value == null || value is JsonNull) return null
        val options by lazy { field.options.mapTo(HashSet()) { it.value } }
        return when (field.type.lowercase()) {
            in NUMBERS -> {
                val number = (value as? JsonPrimitive)?.doubleOrNull?.takeIf { it.isFinite() } ?: return null
                val low = field.min?.toDouble() ?: -MAX_NUMBER
                val high = field.max?.toDouble() ?: MAX_NUMBER
                if (number < low || number > high) null
                else if (number % 1.0 == 0.0) JsonPrimitive(number.toLong()) else JsonPrimitive(number)
            }
            in YES_NO -> (value as? JsonPrimitive)?.booleanOrNull?.let { JsonPrimitive(it) }
            in ONE_CHOICE -> (value as? JsonPrimitive)?.contentOrNull?.takeIf { it in options }?.let { JsonPrimitive(it) }
            in MANY_CHOICES -> (value as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.takeIf { v -> v in options } }
                ?.distinct()?.takeIf { it.isNotEmpty() }?.let { list -> JsonArray(list.map { JsonPrimitive(it) }) }
            else -> null
        }
    }
}

/** [session] and [request] an entry is saved with; for a guest's entry, cleaned and in the link's name. */
class PreparedEntry(val session: UserSession, val request: ScoutingEntryRequest, val config: ScoutingConfig, val fromGuest: Boolean)

/**
 * First step of saving any entry, called by all three scouting services so no upload route can skip it. Entries from
 * members pass through untouched. A guest's entry, sent by the guest or scanned from their QR code by a member, is
 * rebuilt from the answers that pass; nothing else in it is ever stored.
 */
object GuestEntrySanitizer {
    /** Guest QR codes carry the id of their link under this key. */
    const val LINK_KEY = "guestLinkId"

    private val ENTRY_TYPES = setOf("scout", "match", "pit", "pit-scout", "qual", "qual-scout", "qual-alliance", "qualitative")
    private val ROBOT_ROLES = setOf("Cycling", "Stealing", "Scoring", "Feeding", "Defending", "N/C")
    private val EVENT_KEY = Regex("[a-z0-9_-]{4,32}")
    private const val MATCH_LEVEL = "[a-z]{1,4}[0-9]{1,3}(?:m[0-9]{1,3})?"

    fun prepare(session: UserSession, request: ScoutingEntryRequest, config: ScoutingConfig, form: String, isPrescout: Boolean): PreparedEntry {
        val scannedFrom = (request.data[LINK_KEY] as? JsonPrimitive)?.contentOrNull
        val guest = session.guest ?: scannedFrom?.let { GuestLinkService.forScannedEntry(it, session) }
            ?: return PreparedEntry(session, request, config, fromGuest = false)
        if (isPrescout) throw bad("Guests can't prescout.")
        if (form !in guest.forms) throw bad("This guest link doesn't include that form.")
        val excluded = guest.excludedFields[form].orEmpty()
        val answerable = config.copy(fields = config.fields.filter { GuestFields.canAnswer(it, excluded) })
        val data = clean(request.data, answerable, form, guest, scanned = session.guest == null)
        val clientId = request.clientId?.trim()?.takeIf { it.isNotEmpty() }?.let { "guest:${guest.linkId}:${it.take(80)}" }
        return PreparedEntry(guest.session(), ScoutingEntryRequest(data, clientId), answerable, fromGuest = true)
    }

    private fun clean(data: JsonObject, config: ScoutingConfig, form: String, guest: GuestContext, scanned: Boolean): JsonObject {
        val out = LinkedHashMap<String, JsonElement>()
        for (field in config.fields) GuestFields.answer(field, data[field.id])?.let { out[field.id] = it }
        if (form == GuestForm.QUAL && config.enableRobotRoleCollection) {
            (data["robotRoles"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.takeIf { r -> r in ROBOT_ROLES } }
                ?.distinct()?.let { roles -> out["robotRoles"] = JsonArray(roles.map { JsonPrimitive(it) }) }
        }
        // Written last, so a field that shares one of these names can't replace it.
        val event = eventKey(text(data, "eventKey"), guest, scanned)
        out["eventKey"] = JsonPrimitive(event)
        out["targetTeamNumber"] = JsonPrimitive(team(data, event, guest))
        text(data, "type")?.takeIf { it in ENTRY_TYPES }?.let { out["type"] = JsonPrimitive(it) } ?: out.remove("type")
        if (form != GuestForm.PIT) {
            out["matchKey"] = JsonPrimitive(matchKey(text(data, "matchKey"), event, guest))
            (data["matchNumber"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..999 }?.let { out["matchNumber"] = JsonPrimitive(it) } ?: out.remove("matchNumber")
        }
        out.remove(LINK_KEY)
        return JsonObject(out)
    }

    private fun eventKey(sent: String?, guest: GuestContext, scanned: Boolean): String {
        val event = sent?.lowercase()?.takeIf { EVENT_KEY.matches(it) } ?: throw bad("Missing or unknown event.")
        val current = AllianceService.getEffectiveSettings(guest.teamNumber, guest.program).resolvedEventKey().lowercase()
        if (event == current) return event
        // A member may still scan a code from before the team moved on to its next event.
        if (scanned && IntegrationService.getEvent(event, guest.teamNumber, guest.program) != null) return event
        throw ApiException(HttpStatusCode.Conflict, "The team has moved on to another event. A team member can still scan this entry's QR code.", "GUEST_EVENT_CHANGED")
    }

    private fun team(data: JsonObject, event: String, guest: GuestContext): Int {
        val team = (data["targetTeamNumber"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 1..99_999 } ?: throw bad("Team is required")
        val listed = readTransaction { TeamCacheOverrideService.teamRows(event, guest.teamNumber, guest.program).map { it[ApiTeams.teamNumber] } }
        // Before an event's team list is out there is nothing to compare with.
        if (listed.isNotEmpty() && team !in listed) throw bad("Team $team isn't at this event.")
        return team
    }

    private fun matchKey(sent: String?, event: String, guest: GuestContext): String {
        val key = sent?.trim()?.lowercase()?.takeIf { it.length <= 64 } ?: throw bad("Team and match are required")
        // Practice matches often aren't on the schedule; the pattern leaves no room for words.
        if (Regex(Regex.escape(event) + "_" + MATCH_LEVEL).matches(key)) return key
        val stored = readTransaction { TeamCacheOverrideService.matchRow(key, guest.teamNumber, guest.program) }
        if (stored == null || !key.startsWith(event)) throw bad("That match isn't at this event.")
        return key
    }

    private fun text(data: JsonObject, key: String): String? = (data[key] as? JsonPrimitive)?.contentOrNull?.trim()
    private fun bad(message: String) = ApiException(HttpStatusCode.BadRequest, message)
}
