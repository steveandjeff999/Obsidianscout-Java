package com.obsidianscout.ai.agent

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.ApiMatches
import com.obsidianscout.db.ApiTeams
import com.obsidianscout.db.ScoutingAssignments
import com.obsidianscout.db.readTransaction
import com.obsidianscout.scouting.AllianceSelectionService
import com.obsidianscout.scouting.BulkAssignmentItem
import com.obsidianscout.scouting.BulkCreateAssignmentsRequest
import com.obsidianscout.scouting.DoNotPickUpdateRequest
import com.obsidianscout.scouting.RankedPickListUpdateRequest
import com.obsidianscout.scouting.ScoutingAssignmentService
import com.obsidianscout.scouting.UpdateAssignmentRequest
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.security.MessageDigest

@Serializable
data class PreviewWarning(val level: String = "warn", val text: String, val ref: String? = null)

/** Every preview has the same frame (summary, counts, warnings) around a renderer-specific [data] block. */
@Serializable
data class ProposalPreview(
    val summary: String,
    val counts: Map<String, Int> = emptyMap(),
    val warnings: List<PreviewWarning> = emptyList(),
    val view: String,
    val data: JsonObject = JsonObject(emptyMap())
)

/**
 * One kind of change the assistant can draft. [session] is always the *acting* session of the user who asked (see
 * [AgentAccess.acting]), so validation, previews and the change itself see exactly what that user may see and do.
 */
interface ProposalKind {
    val id: String
    val label: String
    val description: String
    val access: AccessRule
    /** Material Symbols icon name. */
    val icon: String
    val examples: List<String>
    /** Feature flags the normal route requires (`requireFeature`); the kind is hidden and refused while any is off. */
    val features: List<String> get() = emptyList()
    /** Catalog group on the Features page: ops, picks, strategy, quality, comms, reports. */
    val group: String get() = "ops"

    fun featureOn(team: Int, program: String): Boolean =
        features.all { com.obsidianscout.config.FeatureFlags.isOn(it, team, program) }

    /** Strict parse and validation. Returns the canonical payload to store; throws [ApiException] (400) when invalid. */
    fun normalize(session: UserSession, payload: JsonObject): JsonObject
    fun eventKey(payload: JsonObject): String?
    fun title(payload: JsonObject): String
    /** Hash of the data the change depends on; a different value later means the draft is out of date. */
    fun fingerprint(session: UserSession, payload: JsonObject): String
    fun preview(session: UserSession, payload: JsonObject): ProposalPreview
    /** Makes the change through the normal service. Returns a small result for the history. */
    fun apply(session: UserSession, payload: JsonObject): JsonObject
}

object ProposalKinds {
    val all: List<ProposalKind> = listOf(
        // Scouting operations
        AssignmentsKind, ShiftsKind, PitGroupsKind,
        // Match strategy
        MatchPlanNotesKind, ChecklistKind, BatteryPlanKind,
        // Alliance selection
        PickListRankKind, PickListCommentsKind,
        // Data quality
        DoubleScoutResolveKind, EntryCorrectionsKind,
        // Communication
        EventInfoKind, ChatPostKind, PushNotifyKind, ScoutRemindersKind, BannerKind, SlackPostKind,
        // Reports and setup
        AnalyticsReportKind, ShareLinkKind, ScheduleImportKind
    )
    fun byId(id: String): ProposalKind? = all.firstOrNull { it.id == id }
}

internal val strictJson = Json { ignoreUnknownKeys = false; encodeDefaults = true; explicitNulls = false }

internal fun bad(message: String): Nothing = throw ApiException(HttpStatusCode.BadRequest, message)

internal fun sha256(text: String): String =
    MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

internal inline fun <reified T> decodeStrict(payload: JsonObject, what: String): T =
    runCatching { strictJson.decodeFromJsonElement(kotlinx.serialization.serializer<T>(), payload) }
        .getOrElse { bad("The $what draft is not in the expected shape: ${it.message?.lineSequence()?.firstOrNull()?.take(200)}") }

internal inline fun <reified T> encode(value: T): JsonObject =
    strictJson.encodeToJsonElement(kotlinx.serialization.serializer<T>(), value).jsonObject

internal fun cleanEventKey(raw: String): String {
    val key = raw.trim().lowercase()
    if (key.isBlank()) bad("Event key is required.")
    if (key.length > 64 || !Regex("^[a-z0-9_\\-]+$").matches(key)) bad("Invalid event key.")
    return key
}

// ======================================================================= assignments

@Serializable
data class AssignmentAdd(
    val assignedUserId: String,
    val assignmentType: String = "MATCH",
    val matchKey: String? = null,
    val targetTeamNumber: Int? = null,
    val allianceColor: String? = null,
    val notes: String? = null,
    val scoutGroup: String? = null,
    val doubleScout: Boolean = false,
    /** Filled in by the server from the schedule; anything sent is replaced. */
    val matchNumber: Int? = null,
    val compLevel: String? = null
)

@Serializable
data class AssignmentChange(val assignmentId: String, val assignedUserId: String)

@Serializable
data class AssignmentsPayload(
    val eventKey: String,
    val add: List<AssignmentAdd> = emptyList(),
    val change: List<AssignmentChange> = emptyList(),
    val remove: List<String> = emptyList(),
    val reminderMinutesBefore: Int? = null
)

/** Create, reassign and remove scouting assignments in one reviewed change (catalog A1-A4, A8). */
object AssignmentsKind : ProposalKind {
    override val id = "assignments"
    override val label = "Scouting assignments"
    override val description = "Adds, reassigns and removes scouting assignments: new coverage, filling gaps, covering for an absent scout, evening out workload."
    override val access = AccessRule.AdminOrPage("assignments")
    override val icon = "assignment_ind"
    override val examples = listOf(
        "Assign quals 20-45, no one scouts more than 4 in a row",
        "Fill the gaps in this afternoon's assignments",
        "Alex is sick, cover all of their remaining matches",
        "Even out the workload so nobody has many more matches than the others"
    )

    const val MAX_OPERATIONS = 300
    private const val LONG_STREAK = 6

    private val TYPES = setOf("MATCH", "PIT", "QUALITATIVE")

    private data class MatchInfo(val key: String, val compLevel: String, val setNumber: Int?, val number: Int?, val red: List<Int>, val blue: List<Int>, val played: Boolean)

    private data class Row(
        val id: String, val userId: String, val type: String, val matchKey: String?, val matchNumber: Int?, val compLevel: String?,
        val team: Int?, val alliance: String?, val status: String, val doubleScout: Boolean
    )

    /** Team numbers from a stored alliance: a JSON array (["frc254", ...], as sync writes it) or "frc254,frc1678". */
    private fun teamsOf(raw: String): List<Int> {
        val keys = runCatching { Json.parseToJsonElement(raw).jsonArray.map { it.jsonPrimitive.content } }
            .getOrElse { raw.split(",") }
        return keys.mapNotNull(::teamNumberOf)
    }

    /** "frc254" / "254" / "frc254/9254" (the second number wins), the same rule as EventReadinessService. */
    private fun teamNumberOf(key: String): Int? {
        val parts = key.split("/")
        parts.getOrNull(1)?.trim()?.toIntOrNull()?.let { return it }
        return parts[0].trim().lowercase().removePrefix("frc").removePrefix("ftc").toIntOrNull()
    }

    private fun matches(eventKey: String): Map<String, MatchInfo> = readTransaction {
        ApiMatches.selectAll().where { ApiMatches.eventKey eq eventKey }.associate { m ->
            val key = m[ApiMatches.matchKey]
            key to MatchInfo(
                key = key,
                compLevel = m[ApiMatches.compLevel].lowercase(),
                setNumber = m[ApiMatches.setNumber],
                number = m[ApiMatches.matchNumber],
                red = teamsOf(m[ApiMatches.redTeams]),
                blue = teamsOf(m[ApiMatches.blueTeams]),
                played = m[ApiMatches.actualTime] != null
            )
        }
    }

    private fun rows(session: UserSession, eventKey: String): List<Row> = readTransaction {
        ScoutingAssignments.selectAll().where {
            (ScoutingAssignments.ownerTeamNumber eq session.teamNumber) and
                (ScoutingAssignments.program eq session.program.uppercase()) and
                (ScoutingAssignments.eventKey eq eventKey)
        }.map {
            Row(
                id = it[ScoutingAssignments.id].value.toString(),
                userId = it[ScoutingAssignments.assignedUserId].value.toString(),
                type = it[ScoutingAssignments.assignmentType].uppercase(),
                matchKey = it[ScoutingAssignments.matchKey],
                matchNumber = it[ScoutingAssignments.matchNumber],
                compLevel = it[ScoutingAssignments.compLevel],
                team = it[ScoutingAssignments.targetTeamNumber],
                alliance = it[ScoutingAssignments.allianceColor]?.uppercase(),
                status = it[ScoutingAssignments.status].uppercase(),
                doubleScout = it[ScoutingAssignments.doubleScout]
            )
        }
    }

    private fun names(session: UserSession): Map<String, String> =
        AgentAccess.teamMembers(session.teamNumber, session.program).associate { it.userId to it.username }

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<AssignmentsPayload>(payload, "assignments")
        val eventKey = cleanEventKey(p.eventKey)
        val total = p.add.size + p.change.size + p.remove.size
        if (total == 0) bad("The draft has no changes.")
        if (total > MAX_OPERATIONS) bad("Too many changes in one draft (max $MAX_OPERATIONS). Split it into smaller drafts.")
        if (p.reminderMinutesBefore != null && p.reminderMinutesBefore !in 0..240) bad("Reminder must be 0-240 minutes.")

        val members = names(session)
        fun checkUser(id: String) {
            if (id !in members) bad("Scout $id is not on your team.")
        }
        val schedule = matches(eventKey)
        val existing = rows(session, eventKey).associateBy { it.id }

        val adds = p.add.map { a ->
            checkUser(a.assignedUserId)
            val type = a.assignmentType.trim().uppercase()
            if (type !in TYPES) bad("Assignment type must be MATCH, PIT or QUALITATIVE.")
            val notes = a.notes?.trim()?.take(500)?.ifBlank { null }
            when (type) {
                "PIT" -> {
                    val team = a.targetTeamNumber?.takeIf { it > 0 } ?: bad("A pit assignment needs a team number.")
                    a.copy(assignmentType = type, matchKey = null, matchNumber = null, compLevel = null, allianceColor = null, targetTeamNumber = team, notes = notes, doubleScout = false)
                }
                else -> {
                    val key = a.matchKey?.trim()?.lowercase()?.takeIf { it.isNotBlank() } ?: bad("A $type assignment needs a match.")
                    val m = schedule[key]
                    if (m == null && !key.startsWith("${eventKey}_")) bad("Match $key is not in this event's schedule.")
                    val team = a.targetTeamNumber?.takeIf { it > 0 }
                    if (type == "MATCH" && team == null) bad("A match assignment needs the robot (team number) to scout in $key.")
                    var alliance = a.allianceColor?.trim()?.uppercase()?.ifBlank { null }
                    if (m != null && team != null) {
                        alliance = when (team) {
                            in m.red -> "RED"
                            in m.blue -> "BLUE"
                            else -> bad("Team $team is not playing in ${matchLabel(m)}.")
                        }
                    }
                    if (alliance != null && alliance !in setOf("RED", "BLUE")) bad("Alliance must be RED or BLUE.")
                    a.copy(
                        assignmentType = type, matchKey = key, targetTeamNumber = team, allianceColor = alliance, notes = notes,
                        matchNumber = m?.number, compLevel = m?.compLevel, doubleScout = a.doubleScout && type == "MATCH"
                    )
                }
            }.copy(scoutGroup = a.scoutGroup?.trim()?.take(64)?.ifBlank { null })
        }

        val seenIds = mutableSetOf<String>()
        val changes = p.change.map { c ->
            val id = c.assignmentId.trim()
            if (existing[id] == null) bad("Assignment $id was not found for this event.")
            if (!seenIds.add(id)) bad("Assignment $id appears more than once in the draft.")
            checkUser(c.assignedUserId)
            c.copy(assignmentId = id)
        }
        val removes = p.remove.map { raw ->
            val id = raw.trim()
            if (existing[id] == null) bad("Assignment $id was not found for this event.")
            if (!seenIds.add(id)) bad("Assignment $id appears more than once in the draft.")
            id
        }
        return encode(AssignmentsPayload(eventKey, adds, changes, removes, p.reminderMinutesBefore))
    }

    override fun eventKey(payload: JsonObject): String? =
        runCatching { strictJson.decodeFromJsonElement(AssignmentsPayload.serializer(), payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String {
        val p = strictJson.decodeFromJsonElement(AssignmentsPayload.serializer(), payload)
        val parts = buildList {
            if (p.add.isNotEmpty()) add("add ${p.add.size}")
            if (p.change.isNotEmpty()) add("reassign ${p.change.size}")
            if (p.remove.isNotEmpty()) add("remove ${p.remove.size}")
        }
        return "Assignments: ${parts.joinToString(", ")}".replaceFirstChar { it.uppercase() }
    }

    /** Only the rows this draft touches or sits next to, so unrelated edits elsewhere don't make it stale. */
    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = strictJson.decodeFromJsonElement(AssignmentsPayload.serializer(), payload)
        val ids = (p.change.map { it.assignmentId } + p.remove).toSet()
        val matchKeys = p.add.mapNotNull { it.matchKey }.toSet()
        val pitTeams = p.add.filter { it.assignmentType == "PIT" }.mapNotNull { it.targetTeamNumber }.toSet()
        val scope = rows(session, p.eventKey).filter {
            it.id in ids || (it.matchKey != null && it.matchKey in matchKeys) || (it.type == "PIT" && it.team in pitTeams)
        }
        return sha256(scope.sortedBy { it.id }.joinToString("\n") { "${it.id}|${it.userId}|${it.status}|${it.matchKey}|${it.team}|${it.type}" })
    }

    private fun levelRank(level: String?): Int = when (level?.lowercase()) {
        "qm" -> 1; "ef" -> 2; "qf" -> 3; "sf" -> 4; "f" -> 5; else -> 0
    }

    private fun matchLabel(m: MatchInfo): String = when (m.compLevel) {
        "qm" -> "Q${m.number ?: "?"}"
        else -> "${m.compLevel.uppercase()}${m.setNumber ?: ""}-${m.number ?: "?"}"
    }

    private fun keyLabel(key: String, schedule: Map<String, MatchInfo>): String =
        schedule[key]?.let(::matchLabel) ?: key.substringAfter('_').uppercase()

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = strictJson.decodeFromJsonElement(AssignmentsPayload.serializer(), payload)
        val schedule = matches(p.eventKey)
        val before = rows(session, p.eventKey)
        val nameOf = names(session).let { m -> { id: String -> m[id] ?: "Unknown scout" } }
        val changed = p.change.associateBy { it.assignmentId }
        val removed = p.remove.toSet()
        val warnings = mutableListOf<PreviewWarning>()

        // After-state for every MATCH row, used for conflicts, load and streaks.
        data class Slot(val userId: String, val type: String, val matchKey: String?, val team: Int?, val alliance: String?, val doubleScout: Boolean, val change: String, val fromUserId: String? = null, val status: String = "PENDING")
        val afterSlots = before.filter { it.id !in removed }.map { r ->
            val c = changed[r.id]
            Slot(c?.assignedUserId ?: r.userId, r.type, r.matchKey, r.team, r.alliance, r.doubleScout, if (c != null && c.assignedUserId != r.userId) "change" else "same", if (c != null) r.userId else null, r.status)
        } + p.add.map { a -> Slot(a.assignedUserId, a.assignmentType, a.matchKey, a.targetTeamNumber, a.allianceColor, a.doubleScout, "add") }
        val removedSlots = before.filter { it.id in removed }.map { r -> Slot(r.userId, r.type, r.matchKey, r.team, r.alliance, r.doubleScout, "remove", status = r.status) }

        before.filter { (it.id in removed || it.id in changed) && it.status == "COMPLETED" }.forEach { r ->
            warnings += PreviewWarning("warn", "${nameOf(r.userId)}'s assignment in ${r.matchKey?.let { keyLabel(it, schedule) } ?: "pit team ${r.team}"} is already completed.", r.matchKey)
        }

        // Matches the draft touches, with every seat shown so the reviewer sees the whole match.
        val touchedKeys = (p.add.mapNotNull { it.matchKey } + before.filter { it.id in removed || it.id in changed }.mapNotNull { it.matchKey }).toSet()
        val orderedKeys = touchedKeys.sortedWith(compareBy({ levelRank(schedule[it]?.compLevel) }, { schedule[it]?.setNumber ?: 0 }, { schedule[it]?.number ?: 0 }, { it }))

        val matchRows = orderedKeys.map { key ->
                val m = schedule[key]
                val label = keyLabel(key, schedule)
                val inMatch = (afterSlots + removedSlots).filter { it.matchKey == key && it.type == "MATCH" }
                val seats = buildList {
                    m?.red?.forEachIndexed { i, t -> add(Triple("R${i + 1}", t, "RED")) }
                    m?.blue?.forEachIndexed { i, t -> add(Triple("B${i + 1}", t, "BLUE")) }
                    inMatch.mapNotNull { it.team }.distinct().filter { t -> none { it.second == t } }.forEach { t -> add(Triple("?", t, inMatch.first { it.team == t }.alliance ?: "")) }
                }
                if (m?.played == true && inMatch.any { it.change == "add" || it.change == "change" }) {
                    warnings += PreviewWarning("warn", "$label has already been played.", key)
                }
                // Same scout twice in one match.
                inMatch.filter { it.change != "remove" }.groupBy { it.userId }.filter { it.value.size > 1 }.forEach { (uid, _) ->
                    warnings += PreviewWarning("error", "${nameOf(uid)} would scout two robots at once in $label.", key)
                }
                buildJsonObject {
                    put("matchKey", key)
                    put("label", label)
                    put("played", m?.played == true)
                    putJsonArray("cells") {
                        seats.forEach { (seat, team, alliance) ->
                            val here = inMatch.filter { it.team == team }
                            val active = here.filter { it.change != "remove" }
                            val planned = active.size == 2 && active.any { it.doubleScout } && active.map { it.userId }.distinct().size == 2
                            if (active.size > 1 && !planned) {
                                warnings += PreviewWarning("error", "$label $seat (team $team) would have ${active.size} scouts: ${active.joinToString(" and ") { nameOf(it.userId) }}.", key)
                            }
                            addJsonObject {
                                put("seat", seat)
                                put("team", team)
                                put("alliance", alliance)
                                putJsonArray("scouts") {
                                    here.forEach { s ->
                                        addJsonObject {
                                            put("name", nameOf(s.userId))
                                            put("change", s.change)
                                            s.fromUserId?.takeIf { s.change == "change" }?.let { put("from", nameOf(it)) }
                                            if (s.doubleScout) put("double", true)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

        // Pit and qualitative rows (not in the match grid).
        val otherRows = (afterSlots + removedSlots).filter { it.change != "same" && (it.type != "MATCH") }.map { s ->
            buildJsonObject {
                put("type", s.type)
                put("label", if (s.type == "PIT") "Pit: team ${s.team}" else "${s.matchKey?.let { keyLabel(it, schedule) } ?: ""} ${s.alliance ?: ""} qualitative".trim())
                put("name", nameOf(s.userId))
                put("change", s.change)
                s.fromUserId?.let { put("from", nameOf(it)) }
            }
        }

        // Workload for the scouts this draft touches.
        val touchedUsers = (p.add.map { it.assignedUserId } + p.change.flatMap { listOf(it.assignedUserId) } +
            before.filter { it.id in removed || it.id in changed }.map { it.userId }).toSet()
        val loadRows = touchedUsers.map { uid ->
            val beforeCount = before.count { it.userId == uid && it.type == "MATCH" }
            val afterQuals = afterSlots.filter { it.userId == uid && it.type == "MATCH" }
            val numbers = afterQuals.mapNotNull { s -> s.matchKey?.let { schedule[it] }?.takeIf { it.compLevel == "qm" }?.number }.distinct().sorted()
            var longest = if (numbers.isEmpty()) 0 else 1
            var run = 1
            for (i in 1 until numbers.size) {
                run = if (numbers[i] == numbers[i - 1] + 1) run + 1 else 1
                if (run > longest) longest = run
            }
            if (longest >= LONG_STREAK) warnings += PreviewWarning("warn", "${nameOf(uid)} would scout $longest qualification matches in a row.")
            Triple(uid, beforeCount to afterQuals.size, longest)
        }.sortedByDescending { it.second.second }

        val counts = mapOf("added" to p.add.size, "changed" to p.change.count { c -> before.firstOrNull { it.id == c.assignmentId }?.userId != c.assignedUserId }, "removed" to p.remove.size)
        val summary = buildList {
            if (counts["added"]!! > 0) add("adds ${counts["added"]} assignment${if (counts["added"] == 1) "" else "s"}")
            if (counts["changed"]!! > 0) add("reassigns ${counts["changed"]}")
            if (counts["removed"]!! > 0) add("removes ${counts["removed"]}")
        }.joinToString(", ").replaceFirstChar { it.uppercase() } +
            if (orderedKeys.isNotEmpty()) " across ${orderedKeys.size} match${if (orderedKeys.size == 1) "" else "es"}" else ""

        return ProposalPreview(
            summary = summary.ifBlank { "No changes" },
            counts = counts,
            warnings = warnings.distinctBy { it.text },
            view = "assignment_grid",
            data = buildJsonObject {
                put("eventKey", p.eventKey)
                putJsonArray("matches") { matchRows.forEach { add(it) } }
                putJsonArray("others") { otherRows.forEach { add(it) } }
                putJsonArray("load") {
                    loadRows.forEach { (uid, beforeAfter, streak) ->
                        addJsonObject {
                            put("name", nameOf(uid))
                            put("before", beforeAfter.first)
                            put("after", beforeAfter.second)
                            put("streak", streak)
                        }
                    }
                }
            }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = strictJson.decodeFromJsonElement(AssignmentsPayload.serializer(), payload)
        // One transaction: the services' own transactions join it, so a failure part-way changes nothing.
        val created = transaction {
            p.remove.forEach { id ->
                if (!ScoutingAssignmentService.deleteAssignment(session, id)) bad("Assignment $id no longer exists.")
            }
            p.change.forEach { c -> ScoutingAssignmentService.updateAssignment(session, c.assignmentId, UpdateAssignmentRequest(assignedUserId = c.assignedUserId)) }
            val items = p.add.map { a ->
                BulkAssignmentItem(
                    assignedUserId = a.assignedUserId, assignmentType = a.assignmentType, matchKey = a.matchKey, matchNumber = a.matchNumber,
                    compLevel = a.compLevel, targetTeamNumber = a.targetTeamNumber, allianceColor = a.allianceColor, notes = a.notes,
                    scoutGroup = a.scoutGroup, doubleScout = a.doubleScout
                )
            }
            val made = if (items.isEmpty()) emptyList() else ScoutingAssignmentService.bulkCreateAssignments(session, BulkCreateAssignmentsRequest(p.eventKey, items, p.reminderMinutesBefore))
            if (made.size != items.size) bad("Only ${made.size} of ${items.size} new assignments could be created; nothing was changed.")
            made.size
        }
        com.obsidianscout.widgets.WidgetPushService.notifyTeam(session.teamNumber, session.program, "assignments")
        return buildJsonObject {
            put("added", created)
            put("changed", p.change.size)
            put("removed", p.remove.size)
            put("link", "/assignments")
        }
    }
}

// ======================================================================= ranked pick list

@Serializable
data class PickListRankPayload(
    val eventKey: String,
    val ranking: List<Int>,
    val dnpAdd: List<Int> = emptyList(),
    val dnpRemove: List<Int> = emptyList(),
    /** Team number (as text) -> one-line reason, shown in the preview and kept in the history. */
    val reasons: Map<String, String> = emptyMap()
)

/** Reorders the ranked pick list and updates Do Not Pick (catalog D1, D2). */
object PickListRankKind : ProposalKind {
    override val id = "picklist.rank"
    override val label = "Ranked pick list"
    override val description = "Reorders your ranked pick list and adds or removes Do Not Pick teams, with a reason for each team."
    override val access = AccessRule.AnalyticsOrAbove
    override val icon = "format_list_numbered"
    override val group = "picks"
    override val examples = listOf(
        "Draft our pick list for second picks, favour consistent climbers",
        "Move the strongest defensive robots up the pick list",
        "Put teams with frequent breakdowns on Do Not Pick"
    )

    private const val MAX_TEAMS = 100

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<PickListRankPayload>(payload, "pick list")
        val eventKey = cleanEventKey(p.eventKey)
        if (p.ranking.isEmpty() && p.dnpAdd.isEmpty() && p.dnpRemove.isEmpty()) bad("The draft has no changes.")
        if (p.ranking.size > MAX_TEAMS) bad("A ranking can have at most $MAX_TEAMS teams.")
        if (p.ranking.any { it <= 0 } || p.dnpAdd.any { it <= 0 } || p.dnpRemove.any { it <= 0 }) bad("Team numbers must be positive.")
        if (p.ranking.toSet().size != p.ranking.size) bad("A team appears twice in the ranking.")
        val both = p.dnpAdd.toSet() intersect p.dnpRemove.toSet()
        if (both.isNotEmpty()) bad("Team ${both.first()} is both added to and removed from Do Not Pick.")
        val known = (p.ranking + p.dnpAdd + p.dnpRemove).map { it.toString() }.toSet()
        val reasons = p.reasons.filterKeys { it in known }.mapValues { it.value.trim().take(300) }.filterValues { it.isNotEmpty() }
        return encode(PickListRankPayload(eventKey, p.ranking, p.dnpAdd.distinct(), p.dnpRemove.distinct(), reasons))
    }

    override fun eventKey(payload: JsonObject): String? =
        runCatching { strictJson.decodeFromJsonElement(PickListRankPayload.serializer(), payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String {
        val p = strictJson.decodeFromJsonElement(PickListRankPayload.serializer(), payload)
        val parts = buildList {
            if (p.ranking.isNotEmpty()) add("rank ${p.ranking.size} teams")
            if (p.dnpAdd.isNotEmpty()) add("${p.dnpAdd.size} to Do Not Pick")
            if (p.dnpRemove.isNotEmpty()) add("${p.dnpRemove.size} off Do Not Pick")
        }
        return "Pick list: ${parts.joinToString(", ")}"
    }

    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = strictJson.decodeFromJsonElement(PickListRankPayload.serializer(), payload)
        val current = AllianceSelectionService.getRankedPickList(session, p.eventKey)
        return sha256("${current.ranking}|${current.dnp.sorted()}")
    }

    private fun teamNames(eventKey: String, teams: Collection<Int>): Map<Int, String> = if (teams.isEmpty()) emptyMap() else readTransaction {
        ApiTeams.selectAll().where { (ApiTeams.eventKey eq eventKey) and (ApiTeams.teamNumber inList teams.toList()) }
            .associate { it[ApiTeams.teamNumber] to (it[ApiTeams.nickname] ?: it[ApiTeams.name] ?: "") }
    }

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = strictJson.decodeFromJsonElement(PickListRankPayload.serializer(), payload)
        val current = AllianceSelectionService.getRankedPickList(session, p.eventKey)
        val dnpAfter = (current.dnp.toSet() + p.dnpAdd) - p.dnpRemove.toSet()
        val proposed = if (p.ranking.isNotEmpty()) p.ranking.filter { it !in dnpAfter } else current.ranking.filter { it !in dnpAfter }
        val names = teamNames(p.eventKey, current.ranking + proposed + p.dnpAdd + p.dnpRemove)
        val oldRank = current.ranking.withIndex().associate { it.value to it.index + 1 }
        val warnings = mutableListOf<PreviewWarning>()
        p.ranking.filter { it in dnpAfter }.forEach { warnings += PreviewWarning("warn", "Team $it is on Do Not Pick, so it is left out of the ranking.") }
        val dropped = current.ranking.filter { it !in proposed && it !in dnpAfter }
        if (p.ranking.isNotEmpty() && dropped.isNotEmpty()) {
            warnings += PreviewWarning("info", "${dropped.size} team${if (dropped.size == 1) "" else "s"} would leave the ranking: ${dropped.take(12).joinToString(", ")}${if (dropped.size > 12) "..." else ""}.")
        }
        val moved = proposed.withIndex().count { (i, t) -> oldRank[t] != null && oldRank[t] != i + 1 }
        val added = proposed.count { oldRank[it] == null }
        val counts = mapOf("added" to added + p.dnpAdd.size, "changed" to moved, "removed" to dropped.size + p.dnpRemove.size)
        val summary = buildList {
            if (moved > 0) add("moves $moved team${if (moved == 1) "" else "s"}")
            if (added > 0) add("adds $added to the ranking")
            if (p.ranking.isNotEmpty() && dropped.isNotEmpty()) add("drops ${dropped.size}")
            if (p.dnpAdd.isNotEmpty()) add("puts ${p.dnpAdd.size} on Do Not Pick")
            if (p.dnpRemove.isNotEmpty()) add("takes ${p.dnpRemove.size} off Do Not Pick")
        }.joinToString(", ").replaceFirstChar { it.uppercase() }.ifBlank { "No changes to the order" }

        fun team(n: Int) = buildJsonObject { put("team", n); put("name", names[n].orEmpty()) }
        return ProposalPreview(
            summary = summary,
            counts = counts,
            warnings = warnings,
            view = "ranked_list_diff",
            data = buildJsonObject {
                putJsonArray("current") { current.ranking.forEachIndexed { i, n -> add(buildJsonObject { put("team", n); put("name", names[n].orEmpty()); put("rank", i + 1) }) } }
                putJsonArray("proposed") {
                    proposed.forEachIndexed { i, n ->
                        add(buildJsonObject {
                            put("team", n); put("name", names[n].orEmpty()); put("rank", i + 1)
                            oldRank[n]?.let { put("from", it) }
                            p.reasons[n.toString()]?.let { put("reason", it) }
                        })
                    }
                }
                putJsonArray("dnpAdd") {
                    p.dnpAdd.forEach { n ->
                        add(buildJsonObject { put("team", n); put("name", names[n].orEmpty()); p.reasons[n.toString()]?.let { put("reason", it) } })
                    }
                }
                putJsonArray("dnpRemove") { p.dnpRemove.forEach { add(team(it)) } }
                putJsonArray("dropped") { if (p.ranking.isNotEmpty()) dropped.forEach { add(team(it)) } }
            }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = strictJson.decodeFromJsonElement(PickListRankPayload.serializer(), payload)
        transaction {
            p.dnpAdd.forEach { AllianceSelectionService.setDoNotPick(session, DoNotPickUpdateRequest(p.eventKey, it, true)) }
            p.dnpRemove.forEach { AllianceSelectionService.setDoNotPick(session, DoNotPickUpdateRequest(p.eventKey, it, false)) }
            if (p.ranking.isNotEmpty()) AllianceSelectionService.updateRankedPickList(session, RankedPickListUpdateRequest(p.eventKey, p.ranking))
        }
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("alliance-selection"))
        return buildJsonObject {
            put("ranked", p.ranking.size)
            put("dnpAdded", p.dnpAdd.size)
            put("dnpRemoved", p.dnpRemove.size)
            put("link", "/pick-list")
        }
    }
}
