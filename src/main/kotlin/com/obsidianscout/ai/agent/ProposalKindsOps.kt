package com.obsidianscout.ai.agent

import com.obsidianscout.auth.UserSession
import com.obsidianscout.integrations.AssignmentShift
import com.obsidianscout.integrations.PitScoutGroup
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.scouting.SaveAssignmentShiftRequest
import com.obsidianscout.scouting.ScoutingAssignmentService
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.time.LocalDate

// ======================================================================= shifts (A5)

@Serializable
data class ShiftDraft(
    /** Set to change an existing shift; blank adds a new one. */
    val id: String? = null,
    val name: String,
    /** YYYY-MM-DD in the event's timezone. */
    val day: String,
    /** HH:MM, event local time. */
    val startTime: String,
    val endTime: String,
    val stageFilter: String = "all",
    /** One scout per robot station, red 1-3 then blue 1-3; "" leaves a station open. */
    val matchScouterIds: List<String> = emptyList(),
    val qualMode: String = "TEAMS",
    val qualScouterIds: List<String> = emptyList()
)

@Serializable
data class ShiftsPayload(val eventKey: String, val shifts: List<ShiftDraft>)

/** Plans scouting shifts: who sits at which seat between two times on a day (catalog A5). */
object ShiftsKind : ProposalKind {
    override val id = "assignments.shifts"
    override val label = "Scouting shifts"
    override val description = "Plans scouting shifts for a day: who sits at each seat between two times. Each sync gives the seat's scout the matches in that window."
    override val access = AccessRule.AdminOrPage("assignments")
    override val icon = "schedule"
    override val examples = listOf(
        "Plan Saturday's shifts: morning 8:30-12:00 and afternoon 13:00-17:00, nobody in both",
        "Move Sam to the afternoon shift"
    )

    private const val MAX_SHIFTS = 12
    private const val MAX_SEATS = 6
    private val STAGES = setOf("all", "qm", "qf", "sf", "f", "pr")
    private val TIME = Regex("^([01]?\\d|2[0-3]):([0-5]\\d)$")

    private fun minutes(raw: String): Int? = TIME.matchEntire(raw.trim())?.let { it.groupValues[1].toInt() * 60 + it.groupValues[2].toInt() }

    private fun existing(session: UserSession, eventKey: String): List<AssignmentShift> =
        SettingsService.getSettings(session.teamNumber, session.program).assignmentShifts.filter { it.eventKey.lowercase() == eventKey }

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<ShiftsPayload>(payload, "shifts")
        val eventKey = cleanEventKey(p.eventKey)
        if (p.shifts.isEmpty()) bad("The draft has no shifts.")
        if (p.shifts.size > MAX_SHIFTS) bad("At most $MAX_SHIFTS shifts in one draft.")
        val members = AgentSchedule.memberNames(session)
        val known = existing(session, eventKey).associateBy { it.id }
        val seenIds = mutableSetOf<String>()
        val cleaned = p.shifts.map { s ->
            val name = AgentSchedule.text(s.name, 64, "A shift name")
            val day = runCatching { LocalDate.parse(s.day.trim()) }.getOrNull()?.toString() ?: bad("Shift \"$name\": the day must be YYYY-MM-DD.")
            val start = minutes(s.startTime) ?: bad("Shift \"$name\": start time must be HH:MM.")
            val end = minutes(s.endTime) ?: bad("Shift \"$name\": end time must be HH:MM.")
            if (end <= start) bad("Shift \"$name\": the end must be after the start.")
            val stage = s.stageFilter.trim().lowercase().ifBlank { "all" }
            if (stage !in STAGES) bad("Shift \"$name\": stage must be one of ${STAGES.joinToString(", ")}.")
            val qualMode = if (s.qualMode.trim().uppercase() == "ALLIANCE") "ALLIANCE" else "TEAMS"
            fun seats(ids: List<String>, max: Int, what: String): List<String> {
                val list = ids.map { it.trim() }.dropLastWhile { it.isEmpty() }
                if (list.size > max) bad("Shift \"$name\": $what takes at most $max scouts.")
                list.filter { it.isNotEmpty() }.forEach { if (it !in members) bad("Shift \"$name\": scout $it is not on your team.") }
                return list
            }
            val matchSeats = seats(s.matchScouterIds, MAX_SEATS, "match scouting")
            val qualSeats = seats(s.qualScouterIds, if (qualMode == "ALLIANCE") 2 else MAX_SEATS, "qualitative scouting")
            val picked = (matchSeats + qualSeats).filter { it.isNotEmpty() }
            if (picked.isEmpty()) bad("Shift \"$name\" has no scouts.")
            if (picked.size != picked.distinct().size) bad("Shift \"$name\": each scout can only have one seat.")
            val id = s.id?.trim()?.ifBlank { null }
            if (id != null) {
                if (id !in known) bad("Shift $id was not found for this event.")
                if (!seenIds.add(id)) bad("Shift $id appears twice in the draft.")
            }
            ShiftDraft(id, name, day, "%02d:%02d".format(start / 60, start % 60), "%02d:%02d".format(end / 60, end % 60), stage, matchSeats, qualMode, qualSeats)
        }
        return encode(ShiftsPayload(eventKey, cleaned))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(ShiftsPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String {
        val p = decode(payload)
        val days = p.shifts.map { it.day }.distinct()
        return "Shifts: ${p.shifts.size} shift${if (p.shifts.size == 1) "" else "s"} on ${days.joinToString(", ")}"
    }

    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = decode(payload)
        val days = p.shifts.map { it.day }.toSet()
        return sha256(existing(session, p.eventKey).filter { it.day in days || p.shifts.any { s -> s.id == it.id } }
            .sortedBy { it.id }.joinToString("\n") { "${it.id}|${it.day}|${it.startTime}|${it.endTime}|${it.matchScouterIds}|${it.qualScouterIds}" })
    }

    private val SEAT_NAMES = listOf("Red 1", "Red 2", "Red 3", "Blue 1", "Blue 2", "Blue 3")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val names = AgentSchedule.memberNames(session)
        val nameOf = { id: String -> names[id] ?: "Unknown scout" }
        val current = existing(session, p.eventKey)
        val byId = current.associateBy { it.id }
        val warnings = mutableListOf<PreviewWarning>()
        val replacedIds = p.shifts.mapNotNull { it.id }.toSet()

        data class Block(val id: String?, val name: String, val day: String, val start: String, val end: String, val change: String, val seats: List<Triple<String, String, String?>>, val people: Set<String>)
        fun seatsOf(match: List<String>, qualMode: String, qual: List<String>, old: AssignmentShift?): List<Triple<String, String, String?>> {
            val oldMatch = old?.matchScouterIds.orEmpty()
            val oldQual = old?.qualScouterIds.orEmpty()
            val qualNames = if (qualMode == "ALLIANCE") listOf("Red qualitative", "Blue qualitative") else SEAT_NAMES.map { "$it qualitative" }
            return buildList {
                SEAT_NAMES.forEachIndexed { i, seat ->
                    val now = match.getOrNull(i).orEmpty()
                    val was = oldMatch.getOrNull(i).orEmpty()
                    if (now.isNotEmpty() || was.isNotEmpty()) add(Triple(seat, if (now.isEmpty()) "" else nameOf(now), if (old != null && was != now) (if (was.isEmpty()) "" else nameOf(was)) else null))
                }
                qualNames.forEachIndexed { i, seat ->
                    val now = qual.getOrNull(i).orEmpty()
                    val was = oldQual.getOrNull(i).orEmpty()
                    if (now.isNotEmpty() || was.isNotEmpty()) add(Triple(seat, if (now.isEmpty()) "" else nameOf(now), if (old != null && was != now) (if (was.isEmpty()) "" else nameOf(was)) else null))
                }
            }
        }
        val proposed = p.shifts.map { s ->
            val old = s.id?.let { byId[it] }
            Block(s.id, s.name, s.day, s.startTime, s.endTime, if (old == null) "add" else "change",
                seatsOf(s.matchScouterIds, s.qualMode, s.qualScouterIds, old), (s.matchScouterIds + s.qualScouterIds).filter { it.isNotEmpty() }.toSet())
        }
        val days = p.shifts.map { it.day }.toSet()
        val kept = current.filter { it.day in days && it.id !in replacedIds }.map { s ->
            Block(s.id, s.name, s.day, s.startTime, s.endTime, "same", seatsOf(s.matchScouterIds, s.qualMode, s.qualScouterIds, null), (s.matchScouterIds + s.qualScouterIds).filter { it.isNotEmpty() }.toSet())
        }
        val all = proposed + kept
        // A scout in two overlapping shifts on the same day.
        for (i in all.indices) for (j in i + 1 until all.size) {
            val a = all[i]; val b = all[j]
            if (a.day != b.day || (a.change == "same" && b.change == "same")) continue
            val overlap = (minutes(a.start) ?: 0) < (minutes(b.end) ?: 0) && (minutes(b.start) ?: 0) < (minutes(a.end) ?: 0)
            if (!overlap) continue
            (a.people intersect b.people).forEach { uid ->
                warnings += PreviewWarning("error", "${nameOf(uid)} would be in \"${a.name}\" and \"${b.name}\" at the same time on ${a.day}.")
            }
        }
        // Back-to-back shifts for one scout on one day with no break.
        all.groupBy { it.day }.forEach { (day, blocks) ->
            val people = blocks.flatMap { it.people }.toSet()
            people.forEach { uid ->
                val mine = blocks.filter { uid in it.people }.sortedBy { minutes(it.start) }
                val total = mine.sumOf { (minutes(it.end) ?: 0) - (minutes(it.start) ?: 0) }
                if (total > 6 * 60 && mine.any { it.change != "same" }) warnings += PreviewWarning("warn", "${nameOf(uid)} would scout more than 6 hours on $day.")
            }
        }
        val added = proposed.count { it.change == "add" }
        val changed = proposed.count { it.change == "change" }
        return ProposalPreview(
            summary = listOfNotNull(
                if (added > 0) "adds $added shift${if (added == 1) "" else "s"}" else null,
                if (changed > 0) "changes $changed" else null
            ).joinToString(", ").replaceFirstChar { it.uppercase() } + " on ${days.sorted().joinToString(", ")}",
            counts = mapOf("added" to added, "changed" to changed, "removed" to 0),
            warnings = warnings.distinctBy { it.text },
            view = "schedule_timeline",
            data = buildJsonObject {
                putJsonArray("days") {
                    all.groupBy { it.day }.toSortedMap().forEach { (day, blocks) ->
                        addJsonObject {
                            put("day", day)
                            putJsonArray("blocks") {
                                blocks.sortedBy { minutes(it.start) }.forEach { b ->
                                    addJsonObject {
                                        put("title", b.name)
                                        put("start", b.start)
                                        put("end", b.end)
                                        put("change", b.change)
                                        putJsonArray("rows") {
                                            b.seats.forEach { (seat, who, from) ->
                                                addJsonObject {
                                                    put("label", seat)
                                                    put("value", who)
                                                    from?.let { put("from", it) }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val created = transaction {
            p.shifts.sumOf { s ->
                ScoutingAssignmentService.saveShift(session, SaveAssignmentShiftRequest(
                    id = s.id, eventKey = p.eventKey, name = s.name, day = s.day, startTime = s.startTime, endTime = s.endTime,
                    stageFilter = s.stageFilter, matchScouterIds = s.matchScouterIds, qualMode = s.qualMode, qualScouterIds = s.qualScouterIds
                )).createdCount
            }
        }
        com.obsidianscout.widgets.WidgetPushService.notifyTeam(session.teamNumber, session.program, "assignments")
        return buildJsonObject {
            put("shifts", p.shifts.size)
            put("assignmentsCreated", created)
            put("link", "/assignments")
        }
    }
}

// ======================================================================= pit groups (A6, B6)

@Serializable
data class PitGroupDraft(val name: String, val memberIds: List<String> = emptyList())

@Serializable
data class PitGroupsPayload(
    /** The complete new list of groups (replaces the saved list, like the Assignments page does). */
    val groups: List<PitGroupDraft>
)

/** Replaces the team's pit scouting groups (catalog A6, B6). */
object PitGroupsKind : ProposalKind {
    override val id = "pit_groups"
    override val label = "Pit scouting groups"
    override val description = "Sets the team's pit scouting groups: who scouts pits together."
    override val access = AccessRule.AdminOrPage("assignments")
    override val icon = "groups"
    override val group = "ops"
    override val examples = listOf(
        "Split the scouts into three pit groups, mix new and experienced scouts",
        "Add Jo to the pit group with Sam"
    )

    private const val MAX_GROUPS = 20

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<PitGroupsPayload>(payload, "pit groups")
        if (p.groups.size > MAX_GROUPS) bad("At most $MAX_GROUPS pit groups.")
        val members = AgentSchedule.memberNames(session)
        val seen = mutableSetOf<String>()
        val groups = p.groups.map { g ->
            val name = AgentSchedule.text(g.name, 64, "A group name")
            if (!seen.add(name.lowercase())) bad("Group name \"$name\" is used more than once.")
            val ids = g.memberIds.map { it.trim().lowercase() }.distinct()
            if (ids.isEmpty()) bad("Group \"$name\" has no members.")
            ids.forEach { if (it !in members) bad("Group \"$name\": $it is not on your team.") }
            PitGroupDraft(name, ids)
        }
        return encode(PitGroupsPayload(groups))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(PitGroupsPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = null

    override fun title(payload: JsonObject): String = "Pit groups: ${decode(payload).groups.size} group${if (decode(payload).groups.size == 1) "" else "s"}"

    private fun current(session: UserSession): List<PitScoutGroup> = ScoutingAssignmentService.getPitGroups(session)

    override fun fingerprint(session: UserSession, payload: JsonObject): String =
        sha256(current(session).joinToString("\n") { "${it.name}|${it.memberIds.sorted()}" })

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val names = AgentSchedule.memberNames(session)
        val nameOf = { id: String -> names[id] ?: "Unknown scout" }
        val before = current(session).associateBy { it.name.lowercase() }
        val after = p.groups.associateBy { it.name.lowercase() }
        val rows = mutableListOf<JsonObject>()
        var added = 0; var changed = 0; var removed = 0
        p.groups.forEach { g ->
            val old = before[g.name.lowercase()]
            val now = g.memberIds.map(nameOf).sorted().joinToString(", ")
            val was = old?.memberIds?.map(nameOf)?.sorted()?.joinToString(", ")
            val change = when { old == null -> "add"; was == now -> "same"; else -> "change" }
            if (change == "add") added++
            if (change == "change") changed++
            rows += AgentSchedule.fieldRow(g.name, "${g.memberIds.size} member${if (g.memberIds.size == 1) "" else "s"}", "Members", was, now, change = change)
        }
        before.values.filter { it.name.lowercase() !in after }.forEach { g ->
            removed++
            rows += AgentSchedule.fieldRow(g.name, "", "Members", g.memberIds.map(nameOf).sorted().joinToString(", "), null, change = "remove")
        }
        val warnings = mutableListOf<PreviewWarning>()
        p.groups.flatMap { g -> g.memberIds.map { it to g.name } }.groupBy({ it.first }, { it.second }).filter { it.value.size > 1 }.forEach { (uid, groups) ->
            warnings += PreviewWarning("info", "${nameOf(uid)} is in ${groups.size} groups: ${groups.joinToString(", ")}.")
        }
        return ProposalPreview(
            summary = listOfNotNull(
                if (added > 0) "adds $added group${if (added == 1) "" else "s"}" else null,
                if (changed > 0) "changes $changed" else null,
                if (removed > 0) "removes $removed" else null
            ).joinToString(", ").replaceFirstChar { it.uppercase() }.ifBlank { "No changes to the groups" },
            counts = mapOf("added" to added, "changed" to changed, "removed" to removed),
            warnings = warnings,
            view = "field_table",
            data = buildJsonObject { putJsonArray("rows") { rows.forEach { add(it) } } }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        // Groups keep their id when the name stays, so anything that points at a group still finds it.
        val ids = current(session).associate { it.name.lowercase() to it.id }
        val saved = ScoutingAssignmentService.savePitGroups(session, p.groups.map { PitScoutGroup(id = ids[it.name.lowercase()].orEmpty(), name = it.name, memberIds = it.memberIds) })
        com.obsidianscout.widgets.WidgetPushService.notifyTeam(session.teamNumber, session.program, "assignments")
        return buildJsonObject {
            put("groups", saved.size)
            put("link", "/assignments")
        }
    }
}
