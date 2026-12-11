package com.obsidianscout.scouting

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.AllianceSelections
import com.obsidianscout.db.EntryResolutions
import com.obsidianscout.db.ScoutingAssignments
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.IntegrationService
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.core.lowerCase
import org.jetbrains.exposed.v1.core.neq
import org.jetbrains.exposed.v1.jdbc.andWhere
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Instant
import java.util.UUID

@Serializable
data class DoubleScoutPlanRequest(
    val eventKey: String,
    /** all | ours | playoffs | picklist | list */
    val scope: String = "ours",
    /** For scope "list". */
    val matchKeys: List<String> = emptyList(),
    /** Who can take the second seat. Empty = anyone who already has a match assignment at this event. */
    val scouterUserIds: List<String> = emptyList()
)

@Serializable
data class DoubleScoutPlanResponse(
    val created: Int,
    /** Robot-matches that matched the scope but had no free scout. */
    val skipped: Int,
    val message: String
)

@Serializable
data class DisagreementEntry(
    val id: String,
    val username: String? = null,
    val ownerTeamNumber: Int,
    val createdAt: String,
    val data: JsonObject
)

@Serializable
data class FieldDiff(val key: String, val values: List<JsonElement?>)

@Serializable
data class Disagreement(
    val eventKey: String,
    val matchKey: String,
    val matchNumber: Int? = null,
    val targetTeamNumber: Int,
    val entries: List<DisagreementEntry>,
    val diffs: List<FieldDiff>,
    /** keep | average | both_fine, or null while unreviewed. */
    val choice: String? = null,
    val chosenEntryId: String? = null,
    val resolvedBy: String? = null,
    val resolvedAt: String? = null
)

@Serializable
data class DisagreementsResponse(
    val eventKey: String,
    /** Whether analytics merge double entries (the double_scout_merge flag). */
    val mergeOn: Boolean,
    val items: List<Disagreement>
)

@Serializable
data class ResolveDisagreementRequest(
    val eventKey: String,
    val matchKey: String,
    val targetTeamNumber: Int,
    /** keep | average | both_fine; "clear" removes the decision. */
    val choice: String,
    val chosenEntryId: String? = null
)

/**
 * Planned double-scouting (#28).
 * - [plan] puts a second scout on chosen robot-matches; both rows get `double_scout`, which the assignment conflict
 *   checks skip ([ScoutingAssignmentService.isPlannedDouble]).
 * - [disagreements] lists robot-matches whose entries disagree, for the Data Validation review tab; [resolve] stores
 *   the reviewer's decision in [EntryResolutions].
 * - [mergeForAnalytics] turns several entries for one robot in one match into one (numbers averaged, choices by
 *   majority, yes/no as yes if anyone said yes), honouring a stored decision. Only while `double_scout_merge` is on.
 */
object DoubleScoutService {
    private val IGNORED_KEYS = setOf(
        "eventKey", "matchKey", "matchNumber", "targetTeamNumber", "scouterName", "scouter", "scoutName",
        "alliance", "id", "ownerTeamNumber", "createdAt", "isPrescout"
    )
    private val CHOICES = setOf("keep", "average", "both_fine")

    // ------------------------------------------------------------------ merge

    private fun comparable(value: JsonElement?): JsonElement? =
        if (value is JsonPrimitive && value.isString && PhotoHistoryService.isImageValue(value.content)) JsonPrimitive("<photo>") else value

    /** Fields whose values differ between the entries (photos compare by presence). */
    internal fun diffs(entries: List<JsonObject>): List<FieldDiff> {
        val keys = entries.flatMap { it.keys }.filter { it !in IGNORED_KEYS }.distinct().sorted()
        return keys.mapNotNull { key ->
            val values = entries.map { it[key] }
            if (values.map { comparable(it) }.distinct().size > 1) {
                FieldDiff(key, values.map { v -> if (v is JsonPrimitive && v.isString && PhotoHistoryService.isImageValue(v.content)) JsonPrimitive("<photo>") else v })
            } else null
        }
    }

    /** Merge rule for one field. [values] are oldest first, so the earlier entry wins a tie. */
    internal fun mergeValues(values: List<JsonElement?>): JsonElement? {
        val present = values.filterNotNull().filter { it !is kotlinx.serialization.json.JsonNull }
        if (present.isEmpty()) return null
        val prims = present.filterIsInstance<JsonPrimitive>()
        if (prims.size == present.size) {
            if (prims.all { !it.isString && it.booleanOrNull != null }) {
                return JsonPrimitive(prims.any { it.booleanOrNull == true })
            }
            if (prims.all { !it.isString && it.doubleOrNull != null }) {
                val avg = prims.mapNotNull { it.doubleOrNull }.average()
                return JsonPrimitive(avg)
            }
            // Choices: majority, earliest wins a tie.
            val counts = prims.groupingBy { it.content }.eachCount()
            val best = counts.values.maxOrNull() ?: 0
            return prims.first { counts[it.content] == best }
        }
        return present.first()
    }

    internal fun mergeData(oldestFirst: List<JsonObject>): JsonObject {
        val keys = LinkedHashSet<String>().apply { oldestFirst.forEach { addAll(it.keys) } }
        val merged = LinkedHashMap<String, JsonElement>()
        for (key in keys) {
            val v = if (key in IGNORED_KEYS) oldestFirst.firstNotNullOfOrNull { it[key] } else mergeValues(oldestFirst.map { it[key] })
            if (v != null) merged[key] = v
        }
        return JsonObject(merged)
    }

    internal data class Resolution(val choice: String, val chosenEntryId: String?, val by: String, val at: Instant)

    private fun resolutions(teamNumber: Int, program: String, eventKey: String?): Map<Pair<String, Int>, Resolution> = readTransaction {
        val q = EntryResolutions.selectAll().where { (EntryResolutions.ownerTeamNumber eq teamNumber) and (EntryResolutions.program eq program) }
        val rows = if (eventKey != null) q.andWhereEvent(eventKey) else q
        rows.associate {
            (it[EntryResolutions.matchKey].lowercase() to it[EntryResolutions.targetTeamNumber]) to
                Resolution(it[EntryResolutions.choice], it[EntryResolutions.chosenEntryId], it[EntryResolutions.resolvedBy], it[EntryResolutions.resolvedAt])
        }
    }

    private fun org.jetbrains.exposed.v1.jdbc.Query.andWhereEvent(eventKey: String) =
        apply { andWhere { EntryResolutions.eventKey eq eventKey.lowercase() } }

    /**
     * One record per robot per match, for analytics. Only the caller's own team's entries are merged: alliance
     * partners' entries pass through untouched, so the usual "prefer our own entry" rule still decides between
     * teams. Prescout entries and entries without a match pass through too. No change while the flag is off.
     */
    fun mergeForAnalytics(entries: List<ScoutingEntryRecord>, session: UserSession): List<ScoutingEntryRecord> {
        if (!FeatureFlags.isOn(FeatureFlags.DOUBLE_SCOUT_MERGE, session.teamNumber, session.program)) return entries
        return merge(entries, session.teamNumber, resolutions(session.teamNumber, session.program.uppercase(), null))
    }

    internal fun merge(entries: List<ScoutingEntryRecord>, ownTeam: Int, decided: Map<Pair<String, Int>, Resolution>): List<ScoutingEntryRecord> {
        val (single, groupable) = entries.partition {
            it.ownerTeamNumber != ownTeam || it.isPrescout || it.matchKey.isNullOrBlank() || it.targetTeamNumber == null
        }
        val merged = groupable.groupBy { Triple(it.eventKey?.lowercase(), it.matchKey!!.lowercase(), it.targetTeamNumber!!) }.map { (key, group) ->
            if (group.size == 1) return@map group.first()
            val oldestFirst = group.sortedBy { it.createdAt }
            val decision = decided[key.second to key.third]
            if (decision?.choice == "keep") {
                oldestFirst.firstOrNull { it.id == decision.chosenEntryId }?.let { return@map it }
            }
            oldestFirst.first().copy(data = mergeData(oldestFirst.map { it.data }))
        }
        return single + merged
    }

    // ------------------------------------------------------------------ review

    fun disagreements(session: UserSession, eventKey: String): DisagreementsResponse {
        val key = eventKey.trim().lowercase()
        val entries = ScoutingService.listEntries(session, includePrescout = false, all = true, eventKey = key)
            // Same rule as the merge: only our own team's entries are compared and resolved.
            .filter { it.ownerTeamNumber == session.teamNumber && !it.matchKey.isNullOrBlank() && it.targetTeamNumber != null }
        val decided = resolutions(session.teamNumber, session.program.uppercase(), key)
        val items = entries.groupBy { it.matchKey!!.lowercase() to it.targetTeamNumber!! }
            .filter { it.value.size > 1 }
            .mapNotNull { (slot, group) ->
                val oldestFirst = group.sortedBy { it.createdAt }
                val d = diffs(oldestFirst.map { it.data })
                if (d.isEmpty()) return@mapNotNull null
                val r = decided[slot]
                Disagreement(
                    eventKey = key,
                    matchKey = oldestFirst.first().matchKey!!,
                    matchNumber = oldestFirst.first().matchNumber,
                    targetTeamNumber = slot.second,
                    entries = oldestFirst.map { DisagreementEntry(it.id, it.username, it.ownerTeamNumber, it.createdAt, it.data) },
                    diffs = d,
                    choice = r?.choice,
                    chosenEntryId = r?.chosenEntryId,
                    resolvedBy = r?.by,
                    resolvedAt = r?.at?.toString()
                )
            }
            .sortedWith(compareBy<Disagreement> { it.choice != null }.thenBy { it.matchNumber ?: Int.MAX_VALUE }.thenBy { it.targetTeamNumber })
        return DisagreementsResponse(key, FeatureFlags.isOn(FeatureFlags.DOUBLE_SCOUT_MERGE, session.teamNumber, session.program), items)
    }

    fun resolve(session: UserSession, req: ResolveDisagreementRequest) {
        val program = session.program.uppercase()
        val eventKey = req.eventKey.trim().lowercase()
        // Stored lowercase so every reader (which compares lowercase) finds it; legacy mixed-case rows still match below.
        val matchKey = req.matchKey.trim().lowercase()
        if (eventKey.isBlank() || matchKey.isBlank()) throw ApiException(HttpStatusCode.BadRequest, "eventKey and matchKey are required")
        val where = { (EntryResolutions.ownerTeamNumber eq session.teamNumber) and (EntryResolutions.program eq program) and
            (EntryResolutions.eventKey eq eventKey) and (EntryResolutions.matchKey.lowerCase() eq matchKey) and
            (EntryResolutions.targetTeamNumber eq req.targetTeamNumber) }
        if (req.choice == "clear") {
            transaction { EntryResolutions.deleteWhere { where() } }
            return
        }
        if (req.choice !in CHOICES) throw ApiException(HttpStatusCode.BadRequest, "choice must be keep, average, both_fine or clear")
        if (req.choice == "keep") {
            val id = req.chosenEntryId ?: throw ApiException(HttpStatusCode.BadRequest, "Pick which entry to keep")
            val ok = ScoutingService.listEntries(session, includePrescout = false, all = true, eventKey = eventKey)
                .any { it.id == id && it.ownerTeamNumber == session.teamNumber && it.matchKey.equals(matchKey, true) && it.targetTeamNumber == req.targetTeamNumber }
            if (!ok) throw ApiException(HttpStatusCode.BadRequest, "That entry isn't part of this robot-match")
        }
        val now = Instant.now()
        val by = session.username.take(64)
        transaction {
            val updated = EntryResolutions.update({ where() }) {
                it[choice] = req.choice
                it[chosenEntryId] = if (req.choice == "keep") req.chosenEntryId else null
                it[resolvedBy] = by
                it[resolvedAt] = now
            }
            if (updated == 0) {
                EntryResolutions.insert {
                    it[id] = UUID.randomUUID()
                    it[ownerTeamNumber] = session.teamNumber
                    it[EntryResolutions.program] = program
                    it[EntryResolutions.eventKey] = eventKey
                    it[EntryResolutions.matchKey] = matchKey
                    it[targetTeamNumber] = req.targetTeamNumber
                    it[choice] = req.choice
                    it[chosenEntryId] = if (req.choice == "keep") req.chosenEntryId else null
                    it[resolvedBy] = by
                    it[resolvedAt] = now
                }
            }
        }
    }

    // ------------------------------------------------------------------ planning

    private fun wantTeams(session: UserSession, eventKey: String): Set<Int> {
        val owner = AllianceSelectionService.pickListOwnerKey(session.teamNumber, session.program)
        return readTransaction {
            AllianceSelections.selectAll().where { (AllianceSelections.ownerKey eq owner) and (AllianceSelections.eventKey eq eventKey) }
                .firstOrNull()?.get(AllianceSelections.selectionJson)
        }?.let { raw -> runCatching { JsonSupport.json.decodeFromString(PickLists.serializer(), raw).want.toSet() }.getOrNull() } ?: emptySet()
    }

    fun plan(session: UserSession, req: DoubleScoutPlanRequest): DoubleScoutPlanResponse {
        val eventKey = req.eventKey.trim().lowercase()
        if (eventKey.isBlank()) throw ApiException(HttpStatusCode.BadRequest, "Event key is required.")
        val program = session.program.uppercase()
        val scope = req.scope.trim().lowercase()
        if (scope !in setOf("all", "ours", "playoffs", "picklist", "list")) throw ApiException(HttpStatusCode.BadRequest, "Unknown scope")
        val owner = if (session.role == UserRole.SUPERADMIN && session.teamNumber == 0) 0 else session.teamNumber

        val matches = IntegrationService.listMatches(eventKey, program, session.teamNumber)
        val teamsByMatch = matches.associate { m ->
            m.matchKey.lowercase() to (m.redTeams + m.blueTeams).mapNotNull { it.filter(Char::isDigit).toIntOrNull() }.toSet()
        }
        val compByMatch = matches.associate { it.matchKey.lowercase() to it.compLevel.lowercase() }
        val picks = if (scope == "picklist") wantTeams(session, eventKey) else emptySet()
        val listed = req.matchKeys.map { it.trim().lowercase() }.toSet()

        return transaction {
            val rows = ScoutingAssignments.selectAll().where {
                (ScoutingAssignments.program eq program) and (ScoutingAssignments.eventKey eq eventKey) and
                    (ScoutingAssignments.ownerTeamNumber eq owner) and (ScoutingAssignments.assignmentType eq "MATCH") and
                    (ScoutingAssignments.status neq "SKIPPED") and (ScoutingAssignments.status neq "CANCELLED")
            }.toList()
            if (rows.isEmpty()) return@transaction DoubleScoutPlanResponse(0, 0, "Make the normal match assignments first, then add second scouts.")

            val requested = req.scouterUserIds.mapNotNull { runCatching { UUID.fromString(it) }.getOrNull() }.distinct()
            // Only people on this team and program can be given its assignments (superadmins may pick anyone in the program).
            val allowed = if (requested.isEmpty()) emptySet() else Users.select(Users.id).where {
                (Users.id inList requested) and (Users.program.lowerCase() eq program.lowercase()) and
                    (if (session.role == UserRole.SUPERADMIN) Users.teamNumber eq Users.teamNumber else Users.teamNumber eq owner)
            }.map { it[Users.id].value }.toSet()
            if (requested.isNotEmpty() && allowed.size < requested.size) {
                throw ApiException(HttpStatusCode.BadRequest, "Some of the chosen scouts aren't on your team.")
            }
            val pool = requested.ifEmpty {
                rows.map { it[ScoutingAssignments.assignedUserId].value }.distinct()
            }
            val load = pool.associateWith { id -> rows.count { it[ScoutingAssignments.assignedUserId].value == id } }.toMutableMap()
            val busy = rows.groupBy { it[ScoutingAssignments.matchKey]?.lowercase() ?: "" }
                .mapValues { (_, list) -> list.map { it[ScoutingAssignments.assignedUserId].value }.toMutableSet() }.toMutableMap()

            fun inScope(matchKey: String, target: Int?): Boolean = when (scope) {
                "all" -> true
                "ours" -> session.teamNumber in (teamsByMatch[matchKey] ?: emptySet())
                "playoffs" -> (compByMatch[matchKey] ?: "qm") !in setOf("qm", "qual", "pr", "practice")
                "picklist" -> target != null && target in picks
                else -> matchKey in listed
            }

            val slots = rows.filter { it[ScoutingAssignments.targetTeamNumber] != null && !it[ScoutingAssignments.matchKey].isNullOrBlank() }
                .groupBy { it[ScoutingAssignments.matchKey]!!.lowercase() to it[ScoutingAssignments.targetTeamNumber]!! }
                .filter { (k, v) -> v.size == 1 && inScope(k.first, k.second) }
            var created = 0
            var skipped = 0
            val now = Instant.now()
            val creator = runCatching { UUID.fromString(session.userId) }.getOrNull()
            for ((slot, list) in slots.entries.sortedBy { it.value.first()[ScoutingAssignments.matchNumber] ?: 0 }) {
                val original = list.first()
                val taken = busy.getOrPut(slot.first) { mutableSetOf() }
                val pick = pool.filter { it !in taken }.minByOrNull { load[it] ?: 0 }
                if (pick == null) { skipped++; continue }
                ScoutingAssignments.insertAndGetId {
                    it[ownerTeamNumber] = original[ScoutingAssignments.ownerTeamNumber]
                    it[ScoutingAssignments.program] = program
                    it[ScoutingAssignments.eventKey] = eventKey
                    it[assignedUserId] = pick
                    it[assignmentType] = "MATCH"
                    it[matchKey] = original[ScoutingAssignments.matchKey]
                    it[matchNumber] = original[ScoutingAssignments.matchNumber]
                    it[compLevel] = original[ScoutingAssignments.compLevel]
                    it[targetTeamNumber] = original[ScoutingAssignments.targetTeamNumber]
                    it[allianceColor] = original[ScoutingAssignments.allianceColor]
                    it[status] = "PENDING"
                    it[notes] = "Double-scout"
                    it[createdByUserId] = creator
                    it[createdAt] = now
                    it[updatedAt] = now
                    it[reminderMinutesBefore] = original[ScoutingAssignments.reminderMinutesBefore]
                    it[doubleScout] = true
                }
                ScoutingAssignments.update({ ScoutingAssignments.id eq original[ScoutingAssignments.id] }) {
                    it[doubleScout] = true
                    it[updatedAt] = now
                }
                taken += pick
                load[pick] = (load[pick] ?: 0) + 1
                created++
            }
            val msg = when {
                slots.isEmpty() -> "No single-scouted robot-matches matched that choice."
                skipped > 0 -> "Added $created second scouts; $skipped robot-matches had no free scout."
                else -> "Added $created second scouts."
            }
            DoubleScoutPlanResponse(created, skipped, msg)
        }
    }
}
