package com.obsidianscout.scouting

import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.ApiEvents
import com.obsidianscout.db.PitScoutingEntries
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.jdbc.andWhere
import org.jetbrains.exposed.v1.jdbc.selectAll

@Serializable
data class RobotPhoto(
    val entryId: String,
    val eventKey: String? = null,
    val eventName: String? = null,
    /** When the pit entry was saved (ISO-8601). */
    val takenAt: String,
    val fieldId: String,
    val fieldLabel: String,
    val scout: String? = null,
    val isPrescout: Boolean = false,
    /** Your team's entry, or an alliance partner's. */
    val fromPartner: Boolean = false,
    /** A /api/blobs/<uuid> link, or a data:image URL the blob sweep hasn't moved yet. */
    val src: String
)

@Serializable
data class LatestRobotPhoto(val teamNumber: Int, val takenAt: String, val src: String, val eventKey: String? = null)

/**
 * Robot photo history (#69): every photo of a robot in pit and prescout-pit entries the caller can see
 * (their own team's and alliance partners', the same rule as Pit Data), newest first.
 */
object PhotoHistoryService {
    private val dataUrl = Regex("^data:image/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\\s]+$", RegexOption.IGNORE_CASE)
    private val blobUrl = Regex("^/api/blobs/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
    const val MAX_PHOTOS = 300

    /** Same test as the site's isImageValue (js/components/modals.js). */
    fun isImageValue(value: String): Boolean = when {
        value.startsWith("/api/blobs/") -> blobUrl.matches(value)
        value.startsWith("data:image/") -> dataUrl.matches(value)
        else -> false
    }

    /** Image strings in one field value: a single photo, or a list of photos from a multi-photo field. */
    internal fun imagesIn(value: JsonElement?): List<String> = when (value) {
        is JsonPrimitive -> if (value.isString && isImageValue(value.content)) listOf(value.content) else emptyList()
        is JsonArray -> value.flatMap { imagesIn(it) }
        is JsonObject -> listOfNotNull(value["src"], value["url"], value["data"]).flatMap { imagesIn(it) }
        else -> emptyList()
    }

    private fun visibleOwners(session: UserSession): Collection<Int>? =
        if (session.role == UserRole.SUPERADMIN) null
        else AllianceService.getAlliancePartnerTeams(session.teamNumber, session.program) + session.teamNumber

    fun photosFor(session: UserSession, teamNumber: Int): List<RobotPhoto> = readTransaction {
        val owners = visibleOwners(session)
        val query = PitScoutingEntries.selectAll().where {
            (PitScoutingEntries.program eq session.program) and (PitScoutingEntries.targetTeamNumber eq teamNumber)
        }
        if (owners != null) query.andWhere { PitScoutingEntries.ownerTeamNumber inList owners }
        val rows = query.orderBy(PitScoutingEntries.createdAt, SortOrder.DESC).toList()
        if (rows.isEmpty()) return@readTransaction emptyList()

        val labels = runCatching { ConfigService.getPitConfig(session.teamNumber, session.program).fields.associate { it.id to it.label } }
            .getOrDefault(emptyMap())
        val eventKeys = rows.mapNotNull { it[PitScoutingEntries.eventKey]?.lowercase() }.distinct()
        val eventNames = if (eventKeys.isEmpty()) emptyMap() else
            ApiEvents.selectAll().where { ApiEvents.eventKey inList eventKeys }.associate { it[ApiEvents.eventKey].lowercase() to it[ApiEvents.name] }
        val userIds = rows.map { it[PitScoutingEntries.submittedByUserId].value }.distinct()
        val usernames = Users.selectAll().where { Users.id inList userIds }.associate { it[Users.id].value to it[Users.username] }

        val out = mutableListOf<RobotPhoto>()
        for (row in rows) {
            val data = runCatching { JsonSupport.json.parseToJsonElement(row[PitScoutingEntries.dataJson]) as? JsonObject }.getOrNull() ?: continue
            val event = row[PitScoutingEntries.eventKey]
            val owner = row[PitScoutingEntries.ownerTeamNumber]
            for ((fieldId, value) in data) {
                for (src in imagesIn(value)) {
                    out += RobotPhoto(
                        entryId = row[PitScoutingEntries.id].value.toString(),
                        eventKey = event,
                        eventName = event?.let { eventNames[it.lowercase()] },
                        takenAt = row[PitScoutingEntries.createdAt].toString(),
                        fieldId = fieldId,
                        fieldLabel = labels[fieldId] ?: fieldId.replace('_', ' ').replaceFirstChar { it.uppercase() },
                        // Partner scouts stay anonymous, like Pit Data.
                        scout = if (owner == session.teamNumber) usernames[row[PitScoutingEntries.submittedByUserId].value] else null,
                        isPrescout = row[PitScoutingEntries.isPrescout],
                        fromPartner = owner != session.teamNumber,
                        src = src
                    )
                    if (out.size >= MAX_PHOTOS) return@readTransaction out
                }
            }
        }
        out
    }

    /** The newest photo of each team, for badges on Pick List and Compare Teams. */
    fun latestFor(session: UserSession, teams: List<Int>): List<LatestRobotPhoto> = readTransaction {
        if (teams.isEmpty()) return@readTransaction emptyList()
        val owners = visibleOwners(session)
        val query = PitScoutingEntries.selectAll().where {
            (PitScoutingEntries.program eq session.program) and (PitScoutingEntries.targetTeamNumber inList teams)
        }
        if (owners != null) query.andWhere { PitScoutingEntries.ownerTeamNumber inList owners }
        val found = linkedMapOf<Int, LatestRobotPhoto>()
        for (row in query.orderBy(PitScoutingEntries.createdAt, SortOrder.DESC)) {
            val team = row[PitScoutingEntries.targetTeamNumber] ?: continue
            if (team in found) continue
            val data = runCatching { JsonSupport.json.parseToJsonElement(row[PitScoutingEntries.dataJson]) as? JsonObject }.getOrNull() ?: continue
            val src = data.values.firstNotNullOfOrNull { imagesIn(it).firstOrNull() } ?: continue
            found[team] = LatestRobotPhoto(team, row[PitScoutingEntries.createdAt].toString(), src, row[PitScoutingEntries.eventKey])
            if (found.size == teams.size) break
        }
        found.values.toList()
    }
}
