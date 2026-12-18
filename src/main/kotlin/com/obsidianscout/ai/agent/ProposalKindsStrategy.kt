package com.obsidianscout.ai.agent

import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.scouting.BatteryEventPlanRequest
import com.obsidianscout.scouting.BatteryTrackerService
import com.obsidianscout.scouting.MatchChecklistService
import com.obsidianscout.scouting.MatchChecklistTemplateRequest
import com.obsidianscout.scouting.MatchChecklistUpdateRequest
import com.obsidianscout.scouting.MatchPlanUpdateRequest
import com.obsidianscout.scouting.MatchPlanningService
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.util.UUID

// ======================================================================= match plan notes (C1-C3)

@Serializable
data class MatchPlanNote(val matchKey: String, val notes: String)

@Serializable
data class MatchPlanNotesPayload(val eventKey: String, val plans: List<MatchPlanNote>)

/**
 * Written strategy for one or more matches, stored as the plan's notes next to the drawings on the Match Planning page
 * (catalog C1-C3). The drawings are never touched.
 */
object MatchPlanNotesKind : ProposalKind {
    override val id = "match_plan.notes"
    override val label = "Match plan notes"
    override val description = "Writes the strategy notes for a match plan (roles, auto paths, defense targets). The drawings are left as they are."
    override val access = AccessRule.AnyMember
    override val icon = "strategy"
    override val group = "strategy"
    override val examples = listOf(
        "Draft a plan for our next match",
        "Write plans for all our remaining matches today",
        "Who should we defend in Q32? Put it in the plan"
    )

    const val MAX_NOTES = 4000
    private const val MAX_PLANS = 12

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<MatchPlanNotesPayload>(payload, "match plan")
        val eventKey = cleanEventKey(p.eventKey)
        if (p.plans.isEmpty()) bad("The draft has no plans.")
        if (p.plans.size > MAX_PLANS) bad("At most $MAX_PLANS match plans in one draft.")
        val schedule = AgentSchedule.matches(eventKey)
        val seen = mutableSetOf<String>()
        val plans = p.plans.map { plan ->
            val m = AgentSchedule.requireMatch(schedule, plan.matchKey)
            if (!seen.add(m.key)) bad("${m.label} appears twice in the draft.")
            MatchPlanNote(m.key, AgentSchedule.text(plan.notes, MAX_NOTES, "The plan for ${m.label}"))
        }
        return encode(MatchPlanNotesPayload(eventKey, plans))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(MatchPlanNotesPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String {
        val p = decode(payload)
        val schedule = AgentSchedule.matches(p.eventKey)
        return "Match plan: ${p.plans.joinToString(", ") { AgentSchedule.keyLabel(it.matchKey, schedule) }}"
    }

    private fun currentNotes(session: UserSession, eventKey: String, matchKey: String): String =
        AgentSchedule.str(AgentSchedule.parseObject(MatchPlanningService.getPlan(session, eventKey, matchKey).planJson), "notes").orEmpty()

    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = decode(payload)
        return sha256(p.plans.joinToString("\n") { "${it.matchKey}|${currentNotes(session, p.eventKey, it.matchKey)}" })
    }

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val schedule = AgentSchedule.matches(p.eventKey)
        val warnings = mutableListOf<PreviewWarning>()
        var added = 0; var changed = 0
        val docs = p.plans.map { plan ->
            val m = schedule[plan.matchKey]
            val label = AgentSchedule.keyLabel(plan.matchKey, schedule)
            val before = currentNotes(session, p.eventKey, plan.matchKey)
            if (before.isBlank()) added++ else if (before != plan.notes) changed++
            if (m?.played == true) warnings += PreviewWarning("warn", "$label has already been played.", plan.matchKey)
            if (before.isNotBlank() && before != plan.notes) warnings += PreviewWarning("info", "$label already has notes; they would be replaced.", plan.matchKey)
            val meta = buildList {
                if (m != null) {
                    add("Red" to m.red.joinToString(", "))
                    add("Blue" to m.blue.joinToString(", "))
                }
            }
            AgentSchedule.documentBlock("$label plan", "Match Planning", before, plan.notes, meta)
        }
        return ProposalPreview(
            summary = "Writes the plan notes for ${p.plans.size} match${if (p.plans.size == 1) "" else "es"}",
            counts = mapOf("added" to added, "changed" to changed, "removed" to 0),
            warnings = warnings,
            view = "document",
            data = buildJsonObject { putJsonArray("docs") { docs.forEach { add(it) } } }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        transaction {
            p.plans.forEach { plan ->
                val doc = AgentSchedule.parseObject(MatchPlanningService.getPlan(session, p.eventKey, plan.matchKey).planJson)
                val updated = JsonObject(doc + ("notes" to JsonPrimitive(plan.notes)))
                MatchPlanningService.updatePlan(session, MatchPlanUpdateRequest(p.eventKey, plan.matchKey, strictJson.encodeToString(JsonObject.serializer(), updated)))
            }
        }
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("match-planning"))
        return buildJsonObject {
            put("plans", p.plans.size)
            put("link", "/match-planning?match=${p.plans.first().matchKey}")
        }
    }
}

// ======================================================================= drive-team checklist (C4)

@Serializable
data class ChecklistItemDraft(
    /** The list's title (or id); a title that doesn't exist yet adds a new every-match list. */
    val list: String,
    val text: String,
    val priority: String = "normal"
)

@Serializable
data class ChecklistItemEdit(
    val id: String? = null,
    val list: String? = null,
    val oldText: String? = null,
    val text: String? = null,
    val priority: String? = null,
    val newList: String? = null
)

@Serializable
data class ChecklistItemRemove(
    val id: String? = null,
    val list: String? = null,
    val text: String? = null
)

@Serializable
data class ChecklistPayload(
    val eventKey: String,
    /** Needed for [matchNotes]. */
    val matchKey: String? = null,
    val addItems: List<ChecklistItemDraft> = emptyList(),
    val editItems: List<ChecklistItemEdit> = emptyList(),
    val removeItems: List<ChecklistItemRemove> = emptyList(),
    /** Notes for that match's checklist (replace what is there). */
    val matchNotes: String? = null
)

/** Adds, edits, or removes items on the drive-team checklist and writes a match's checklist notes (catalog C4). */
object ChecklistKind : ProposalKind {
    override val id = "checklist.update"
    override val label = "Drive-team checklist"
    override val description = "Adds, edits, or removes items on the drive-team checklists and writes the notes for a match's checklist."
    override val access = AccessRule.AnyMember
    override val icon = "checklist"
    override val group = "strategy"
    override val features = listOf(FeatureFlags.MATCH_CHECKLIST)
    override val examples = listOf(
        "Add a check for the new intake to the pre-match list",
        "Change 'Wipe bumpers' to high priority or remove an old check",
        "Put reminders for Q41 in that match's checklist notes"
    )

    private val PRIORITIES = listOf("critical", "high", "normal", "low")
    private const val MAX_ITEMS = 30
    private val LEGACY = listOf("pre" to "Pre-Match", "field" to "On the Field")

    private data class ListInfo(val id: String, val title: String, val order: Int)

    private fun lists(doc: JsonObject): List<ListInfo> {
        val lists = doc["lists"] as? JsonObject
        if (lists != null) return lists.entries.mapNotNull { (id, v) ->
            val o = v as? JsonObject ?: return@mapNotNull null
            ListInfo(id, AgentSchedule.str(o, "title").orEmpty(), (o["order"] as? JsonPrimitive)?.content?.toDoubleOrNull()?.toInt() ?: 0)
        }.sortedWith(compareBy({ it.order }, { it.id }))
        val sections = doc["sections"] as? JsonObject
        return LEGACY.mapIndexed { i, (id, fallback) ->
            ListInfo(id, AgentSchedule.str(sections?.get(id) as? JsonObject, "title")?.ifBlank { null } ?: fallback, i)
        }
    }

    private fun displayTitle(l: ListInfo) = l.title.ifBlank { LEGACY.firstOrNull { it.first == l.id }?.second ?: "Checklist" }

    private fun template(session: UserSession) = AgentSchedule.parseObject(MatchChecklistService.getTemplate(session).dataJson)

    private fun resolveField(
        fields: List<JsonObject>,
        byTitle: Map<String, ListInfo>,
        id: String?,
        listRef: String?,
        textRef: String?,
        action: String
    ): JsonObject {
        val cleanId = id?.trim()?.ifBlank { null }
        if (cleanId != null) {
            return fields.firstOrNull { AgentSchedule.str(it, "id") == cleanId }
                ?: bad("Checklist item $cleanId was not found.")
        }
        val cleanText = textRef?.trim()?.ifBlank { null } ?: bad("Checklist $action needs an item id or text.")
        val cleanList = listRef?.trim()?.ifBlank { null }
        val targetList = cleanList?.let { byTitle[it.lowercase()] ?: bad("Checklist list \"$it\" was not found.") }
        val inList = if (targetList != null) {
            fields.filter { (AgentSchedule.str(it, "section") ?: "pre") == targetList.id }
        } else fields

        val exactInList = inList.filter { AgentSchedule.str(it, "text")?.trim()?.equals(cleanText, ignoreCase = true) == true }
        val candidates = when {
            exactInList.isNotEmpty() -> exactInList
            targetList != null -> {
                val exactAll = fields.filter { AgentSchedule.str(it, "text")?.trim()?.equals(cleanText, ignoreCase = true) == true }
                exactAll.ifEmpty {
                    val subInList = inList.filter { AgentSchedule.str(it, "text")?.trim()?.contains(cleanText, ignoreCase = true) == true }
                    subInList.ifEmpty { fields.filter { AgentSchedule.str(it, "text")?.trim()?.contains(cleanText, ignoreCase = true) == true } }
                }
            }
            else -> fields.filter { AgentSchedule.str(it, "text")?.trim()?.contains(cleanText, ignoreCase = true) == true }
        }
        if (candidates.isEmpty()) {
            val sample = fields.mapNotNull { AgentSchedule.str(it, "text")?.trim()?.ifBlank { null } }.take(8).joinToString("; ")
            bad("Checklist item \"$cleanText\"${if (cleanList != null) " on \"$cleanList\"" else ""} was not found.${if (sample.isNotEmpty()) " Existing items: $sample" else ""}")
        }
        if (candidates.size > 1) bad("More than one checklist item matches \"$cleanText\"; specify the list or item id.")
        return candidates.first()
    }

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<ChecklistPayload>(payload, "checklist")
        val eventKey = cleanEventKey(p.eventKey)
        val totalOps = p.addItems.size + p.editItems.size + p.removeItems.size
        if (totalOps == 0 && p.matchNotes.isNullOrBlank()) bad("The draft has no changes.")
        if (totalOps > MAX_ITEMS) bad("At most $MAX_ITEMS checklist items in one draft.")
        val items = p.addItems.map {
            val priority = it.priority.trim().lowercase().ifBlank { "normal" }
            if (priority !in PRIORITIES) bad("Priority must be one of ${PRIORITIES.joinToString(", ")}.")
            ChecklistItemDraft(AgentSchedule.text(it.list, 64, "A list name"), AgentSchedule.text(it.text, 200, "A checklist item"), priority)
        }
        val tpl = template(session)
        val existingLists = lists(tpl)
        val fields = (tpl["fields"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
        val byTitle = existingLists.associateBy { displayTitle(it).lowercase() } + existingLists.associateBy { it.id.lowercase() }
        val byId = existingLists.associateBy { it.id }
        val touchedIds = mutableSetOf<String>()

        val edits = p.editItems.map { e ->
            val target = resolveField(fields, byTitle, e.id, e.list, e.oldText ?: e.text, "edit")
            val fid = AgentSchedule.str(target, "id")?.ifBlank { null } ?: bad("Checklist item has no id.")
            if (!touchedIds.add(fid)) bad("Checklist item $fid appears more than once in the draft.")
            val curSec = AgentSchedule.str(target, "section") ?: "pre"
            val curListTitle = byId[curSec]?.let(::displayTitle) ?: curSec
            val curText = AgentSchedule.str(target, "text").orEmpty()
            val newText = e.text?.trim()?.ifBlank { null }?.let { AgentSchedule.text(it, 200, "A checklist item") }
            val newPriority = e.priority?.trim()?.lowercase()?.ifBlank { null }?.also {
                if (it !in PRIORITIES) bad("Priority must be one of ${PRIORITIES.joinToString(", ")}.")
            }
            val newList = e.newList?.trim()?.ifBlank { null }?.let { AgentSchedule.text(it, 64, "A list name") }
            if (newText == null && newPriority == null && newList == null) {
                bad("Edit for \"$curText\" needs a new text, priority, or list.")
            }
            ChecklistItemEdit(id = fid, list = curListTitle, oldText = curText, text = newText, priority = newPriority, newList = newList)
        }

        val removes = p.removeItems.map { r ->
            val target = resolveField(fields, byTitle, r.id, r.list, r.text, "remove")
            val fid = AgentSchedule.str(target, "id")?.ifBlank { null } ?: bad("Checklist item has no id.")
            if (!touchedIds.add(fid)) bad("Checklist item $fid appears more than once in the draft.")
            val curSec = AgentSchedule.str(target, "section") ?: "pre"
            val curListTitle = byId[curSec]?.let(::displayTitle) ?: curSec
            val curText = AgentSchedule.str(target, "text").orEmpty()
            ChecklistItemRemove(id = fid, list = curListTitle, text = curText)
        }

        var matchKey: String? = null
        val notes = p.matchNotes?.trim()?.ifBlank { null }?.let { AgentSchedule.text(it, 2000, "The match notes") }
        if (notes != null) {
            val schedule = AgentSchedule.matches(eventKey)
            matchKey = AgentSchedule.requireMatch(schedule, p.matchKey ?: bad("Match notes need a match.")).key
        }
        return encode(ChecklistPayload(eventKey, matchKey, items, edits, removes, notes))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(ChecklistPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String {
        val p = decode(payload)
        val parts = buildList {
            if (p.addItems.isNotEmpty()) add("add ${p.addItems.size}")
            if (p.editItems.isNotEmpty()) add("edit ${p.editItems.size}")
            if (p.removeItems.isNotEmpty()) add("remove ${p.removeItems.size}")
            if (p.matchNotes != null) add("notes for ${p.matchKey?.substringAfter('_')?.uppercase()}")
        }
        return "Checklist: ${parts.joinToString(", ")}"
    }

    private fun matchDoc(session: UserSession, eventKey: String, matchKey: String) =
        AgentSchedule.parseObject(MatchChecklistService.getMatch(session, eventKey, matchKey).dataJson)

    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = decode(payload)
        val notes = p.matchKey?.let { AgentSchedule.str(matchDoc(session, p.eventKey, it), "notes") }.orEmpty()
        val tpl = template(session)
        val fieldSig = (tpl["fields"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.joinToString(",") { f ->
            "${AgentSchedule.str(f, "id")}|${AgentSchedule.str(f, "section")}|${AgentSchedule.str(f, "text")}|${AgentSchedule.str(f, "priority")}"
        }
        return sha256("${lists(tpl).map { it.id to it.title }}|$fieldSig|$notes")
    }

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val tpl = template(session)
        val existingLists = lists(tpl)
        val fields = (tpl["fields"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
        val warnings = mutableListOf<PreviewWarning>()
        val byTitle = existingLists.associateBy { displayTitle(it).lowercase() } + existingLists.associateBy { it.id.lowercase() }
        val byId = existingLists.associateBy { it.id }

        val resolvedTitle = { ref: String -> byTitle[ref.lowercase()]?.let(::displayTitle) ?: ref }
        val newLists = (p.addItems.map { it.list } + p.editItems.mapNotNull { it.newList })
            .filter { byTitle[it.lowercase()] == null }
            .distinctBy { it.lowercase() }
        newLists.forEach { warnings += PreviewWarning("info", "Adds a new list \"$it\", filled out every match.") }

        p.addItems.forEach { item ->
            val list = byTitle[item.list.lowercase()]
            val dup = list != null && fields.any { (AgentSchedule.str(it, "section") ?: "pre") == list.id && AgentSchedule.str(it, "text")?.trim()?.equals(item.text, true) == true }
            if (dup) warnings += PreviewWarning("warn", "\"${item.text}\" is already on ${displayTitle(list!!)}.")
        }

        val editById = p.editItems.mapNotNull { e -> e.id?.let { it to e } }.toMap()
        val removeIds = p.removeItems.mapNotNull { it.id }.toSet()
        editById.keys.filter { id -> fields.none { AgentSchedule.str(it, "id") == id } }.forEach { id ->
            warnings += PreviewWarning("warn", "Item $id to edit no longer exists.")
        }
        removeIds.filter { id -> fields.none { AgentSchedule.str(it, "id") == id } }.forEach { id ->
            warnings += PreviewWarning("warn", "Item $id to remove no longer exists.")
        }

        val touched = (
            p.addItems.map { resolvedTitle(it.list) } +
                p.editItems.flatMap { e -> listOfNotNull(e.list?.let(resolvedTitle), e.newList?.let(resolvedTitle)) } +
                p.removeItems.mapNotNull { it.list?.let(resolvedTitle) }
            ).distinct()

        val schedule = if (p.matchKey != null) AgentSchedule.matches(p.eventKey) else emptyMap()
        val beforeNotes = p.matchKey?.let { AgentSchedule.str(matchDoc(session, p.eventKey, it), "notes") }.orEmpty()
        val summaryParts = listOfNotNull(
            if (p.addItems.isNotEmpty()) "adds ${p.addItems.size} checklist item${if (p.addItems.size == 1) "" else "s"}" else null,
            if (p.editItems.isNotEmpty()) "edits ${p.editItems.size}" else null,
            if (p.removeItems.isNotEmpty()) "removes ${p.removeItems.size}" else null,
            if (p.matchNotes != null) "writes the notes for ${AgentSchedule.keyLabel(p.matchKey!!, schedule)}" else null
        )
        return ProposalPreview(
            summary = summaryParts.joinToString(", ").replaceFirstChar { it.uppercase() } +
                if (touched.isNotEmpty()) " (${touched.joinToString(", ")})" else "",
            counts = mapOf(
                "added" to p.addItems.size,
                "changed" to p.editItems.size + (if (p.matchNotes != null && beforeNotes.isNotBlank()) 1 else 0),
                "removed" to p.removeItems.size
            ),
            warnings = warnings,
            view = "checklist_diff",
            data = buildJsonObject {
                putJsonArray("lists") {
                    touched.forEach { title ->
                        val list = byTitle[title.lowercase()]
                        addJsonObject {
                            put("title", title)
                            putJsonArray("items") {
                                if (list != null) fields.filter { (AgentSchedule.str(it, "section") ?: "pre") == list.id }.forEach { f ->
                                    val fid = AgentSchedule.str(f, "id")
                                    val curText = AgentSchedule.str(f, "text").orEmpty()
                                    val curPri = AgentSchedule.str(f, "priority") ?: "normal"
                                    val edit = fid?.let { editById[it] }
                                    when {
                                        fid != null && fid in removeIds -> addJsonObject {
                                            put("text", curText)
                                            put("priority", curPri)
                                            put("change", "remove")
                                        }
                                        edit != null && edit.newList != null && !resolvedTitle(edit.newList).equals(title, true) -> addJsonObject {
                                            put("text", curText)
                                            put("priority", curPri)
                                            put("change", "remove")
                                        }
                                        edit != null -> addJsonObject {
                                            val newText = edit.text ?: curText
                                            val newPri = edit.priority ?: curPri
                                            put("text", newText)
                                            if (newText != curText) put("from", curText)
                                            put("priority", newPri)
                                            if (newPri != curPri) put("fromPriority", curPri)
                                            put("change", "change")
                                        }
                                        else -> addJsonObject {
                                            put("text", curText)
                                            put("priority", curPri)
                                            put("change", "same")
                                        }
                                    }
                                }
                                // Items moved INTO this list from another list
                                p.editItems.filter { e -> e.newList != null && resolvedTitle(e.newList).equals(title, true) }.forEach { e ->
                                    val f = fields.firstOrNull { AgentSchedule.str(it, "id") == e.id } ?: return@forEach
                                    val srcSec = AgentSchedule.str(f, "section") ?: "pre"
                                    val srcTitle = byId[srcSec]?.let(::displayTitle) ?: srcSec
                                    if (srcTitle.equals(title, true)) return@forEach
                                    val curText = AgentSchedule.str(f, "text").orEmpty()
                                    val curPri = AgentSchedule.str(f, "priority") ?: "normal"
                                    val newText = e.text ?: curText
                                    val newPri = e.priority ?: curPri
                                    addJsonObject {
                                        put("text", newText)
                                        if (newText != curText) put("from", curText)
                                        put("priority", newPri)
                                        if (newPri != curPri) put("fromPriority", curPri)
                                        put("change", "change")
                                    }
                                }
                                p.addItems.filter { resolvedTitle(it.list).equals(title, true) }.forEach { item ->
                                    addJsonObject {
                                        put("text", item.text)
                                        put("priority", item.priority)
                                        put("change", "add")
                                    }
                                }
                            }
                        }
                    }
                }
                if (p.matchNotes != null) putJsonObject("notes") {
                    put("label", AgentSchedule.keyLabel(p.matchKey!!, schedule))
                    if (beforeNotes.isNotBlank()) put("before", beforeNotes)
                    put("after", p.matchNotes)
                }
            }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        transaction {
            if (p.addItems.isNotEmpty() || p.editItems.isNotEmpty() || p.removeItems.isNotEmpty()) {
                val tpl = template(session)
                val existing = lists(tpl)
                val listsObj = (tpl["lists"] as? JsonObject)?.toMutableMap()
                    ?: existing.associate { it.id to (buildJsonObject { put("title", it.title); put("order", it.order); put("frequency", "match"); put("every", 2) } as kotlinx.serialization.json.JsonElement) }.toMutableMap()
                val byTitle = existing.associateBy { displayTitle(it).lowercase() } + existing.associateBy { it.id.lowercase() }
                val created = mutableMapOf<String, String>()
                var nextOrder = (existing.maxOfOrNull { it.order } ?: -1) + 1
                fun ensureListId(name: String): String = byTitle[name.lowercase()]?.id ?: created.getOrPut(name.lowercase()) {
                    val id = UUID.randomUUID().toString().replace("-", "").take(8)
                    listsObj[id] = buildJsonObject { put("title", name); put("order", nextOrder++); put("frequency", "match"); put("every", 2) }
                    id
                }
                val removeIds = p.removeItems.mapNotNull { it.id }.toSet()
                val editById = p.editItems.mapNotNull { e -> e.id?.let { it to e } }.toMap()
                val keptAndEdited = (tpl["fields"] as? JsonArray).orEmpty().mapNotNull { el ->
                    val f = el as? JsonObject ?: return@mapNotNull el
                    val fid = AgentSchedule.str(f, "id")
                    if (fid != null && fid in removeIds) return@mapNotNull null
                    val edit = fid?.let { editById[it] } ?: return@mapNotNull f
                    val mut = f.toMutableMap()
                    edit.text?.let { mut["text"] = JsonPrimitive(it) }
                    edit.priority?.let { mut["priority"] = JsonPrimitive(it) }
                    edit.newList?.let { mut["section"] = JsonPrimitive(ensureListId(it)) }
                    JsonObject(mut)
                }
                val newFields = p.addItems.map { item ->
                    val listId = ensureListId(item.list)
                    buildJsonObject {
                        put("id", UUID.randomUUID().toString().replace("-", "").take(8))
                        put("section", listId)
                        put("text", item.text)
                        put("priority", item.priority)
                    }
                }
                val updated = JsonObject(tpl + mapOf("lists" to JsonObject(listsObj), "fields" to JsonArray(keptAndEdited + newFields)))
                MatchChecklistService.saveTemplate(session, MatchChecklistTemplateRequest(strictJson.encodeToString(JsonObject.serializer(), updated)))
            }
            if (p.matchNotes != null && p.matchKey != null) {
                val doc = matchDoc(session, p.eventKey, p.matchKey)
                val updated = JsonObject(doc + ("notes" to JsonPrimitive(p.matchNotes)))
                MatchChecklistService.saveMatch(session, MatchChecklistUpdateRequest(p.eventKey, p.matchKey, strictJson.encodeToString(JsonObject.serializer(), updated)))
            }
        }
        return buildJsonObject {
            put("added", p.addItems.size)
            put("edited", p.editItems.size)
            put("removed", p.removeItems.size)
            put("notes", p.matchNotes != null)
            put("link", "/match-checklist")
        }
    }
}

// ======================================================================= battery plan (C5)

@Serializable
data class BatteryPin(val matchKey: String, /** Battery id or name; stored as the id. */ val battery: String)

@Serializable
data class BatteryPlanPayload(
    val eventKey: String,
    val pins: List<BatteryPin> = emptyList(),
    /** Matches whose pinned battery is cleared (back to the automatic rotation). */
    val unpin: List<String> = emptyList()
)

/** Pins batteries to matches in the event's battery plan (catalog C5). */
object BatteryPlanKind : ProposalKind {
    override val id = "battery.plan"
    override val label = "Battery plan"
    override val description = "Pins batteries to matches in the Battery Tracker, or returns matches to the automatic rotation."
    override val access = AccessRule.AnyMember
    override val icon = "battery_charging_full"
    override val group = "strategy"
    override val features = listOf(FeatureFlags.BATTERY_TRACKER)
    override val examples = listOf(
        "Put our two newest batteries on today's playoff matches",
        "Use battery 7 in Q40 and Q44"
    )

    private const val MAX_PINS = 60

    private data class Battery(val id: String, val name: String, val retired: Boolean)

    private fun inventory(session: UserSession): List<Battery> {
        val doc = AgentSchedule.parseObject(BatteryTrackerService.getInventory(session).dataJson)
        return ((doc["batteries"] as? JsonObject) ?: JsonObject(emptyMap())).entries.mapNotNull { (id, v) ->
            val o = v as? JsonObject ?: return@mapNotNull null
            Battery(id, AgentSchedule.str(o, "name")?.ifBlank { null } ?: id, (o["retired"] as? JsonPrimitive)?.content == "true")
        }
    }

    private fun plan(session: UserSession, eventKey: String) = AgentSchedule.parseObject(BatteryTrackerService.getEventPlan(session, eventKey).dataJson)

    private fun pinned(plan: JsonObject): Map<String, String> =
        ((plan["matches"] as? JsonObject) ?: JsonObject(emptyMap())).mapNotNull { (k, v) -> AgentSchedule.str(v as? JsonObject, "pinned")?.let { k to it } }.toMap()

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<BatteryPlanPayload>(payload, "battery plan")
        val eventKey = cleanEventKey(p.eventKey)
        if (p.pins.isEmpty() && p.unpin.isEmpty()) bad("The draft has no changes.")
        if (p.pins.size + p.unpin.size > MAX_PINS) bad("At most $MAX_PINS matches in one draft.")
        val schedule = AgentSchedule.matches(eventKey)
        val batteries = inventory(session)
        if (p.pins.isNotEmpty() && batteries.isEmpty()) bad("The team has no batteries in the Battery Tracker yet.")
        val seen = mutableSetOf<String>()
        val pins = p.pins.map { pin ->
            val m = AgentSchedule.requireMatch(schedule, pin.matchKey)
            if (!seen.add(m.key)) bad("${m.label} appears twice in the draft.")
            val q = pin.battery.trim()
            val b = batteries.firstOrNull { it.id == q } ?: batteries.firstOrNull { it.name.equals(q, true) }
                ?: bad("No battery called \"$q\". Batteries: ${batteries.filter { !it.retired }.joinToString(", ") { it.name }}.")
            if (b.retired) bad("Battery ${b.name} is retired.")
            BatteryPin(m.key, b.id)
        }
        val unpin = p.unpin.map { AgentSchedule.requireMatch(schedule, it).key }.onEach { if (!seen.add(it)) bad("Match $it appears twice in the draft.") }
        return encode(BatteryPlanPayload(eventKey, pins, unpin))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(BatteryPlanPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()

    override fun title(payload: JsonObject): String {
        val p = decode(payload)
        return "Battery plan: ${p.pins.size + p.unpin.size} match${if (p.pins.size + p.unpin.size == 1) "" else "es"}"
    }

    override fun fingerprint(session: UserSession, payload: JsonObject): String {
        val p = decode(payload)
        val keys = (p.pins.map { it.matchKey } + p.unpin).toSet()
        return sha256(pinned(plan(session, p.eventKey)).filterKeys { it in keys }.toSortedMap().toString() + inventory(session).map { it.id }.sorted())
    }

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val schedule = AgentSchedule.matches(p.eventKey)
        val names = inventory(session).associate { it.id to it.name }
        val current = pinned(plan(session, p.eventKey))
        val warnings = mutableListOf<PreviewWarning>()
        val rows = (p.pins.map { it.matchKey to it.battery } + p.unpin.map { it to null })
            .sortedWith(compareBy({ AgentSchedule.levelRank(schedule[it.first]?.compLevel) }, { schedule[it.first]?.setNumber ?: 0 }, { schedule[it.first]?.number ?: 0 }))
        rows.forEach { (key, battery) ->
            if (schedule[key]?.played == true) warnings += PreviewWarning("warn", "${AgentSchedule.keyLabel(key, schedule)} has already been played.", key)
        }
        // The same battery in matches close together may not be charged in time.
        val after = current.toMutableMap().apply { p.unpin.forEach { remove(it) }; p.pins.forEach { put(it.matchKey, it.battery) } }
        after.entries.groupBy({ it.value }, { it.key }).forEach { (battery, keys) ->
            val ordered = keys.mapNotNull { schedule[it] }.sortedWith(AgentSchedule.matchOrder)
            ordered.zipWithNext().forEach { (a, b) ->
                if (a.compLevel == b.compLevel && a.compLevel == "qm" && (b.number ?: 0) - (a.number ?: 0) in 1..6 && (a.key in after.keys && b.key in after.keys) && (p.pins.any { it.matchKey == a.key || it.matchKey == b.key })) {
                    warnings += PreviewWarning("warn", "Battery ${names[battery] ?: battery} is in ${a.label} and ${b.label}, only ${(b.number ?: 0) - (a.number ?: 0)} matches apart; it may not be charged.")
                }
            }
        }
        val changed = rows.count { (k, b) -> current[k] != null && current[k] != b }
        return ProposalPreview(
            summary = "Sets the battery for ${rows.size} match${if (rows.size == 1) "" else "es"}",
            counts = mapOf("added" to rows.count { (k, b) -> current[k] == null && b != null }, "changed" to changed, "removed" to p.unpin.count { current[it] != null }),
            warnings = warnings.distinctBy { it.text },
            view = "checklist_diff",
            data = buildJsonObject {
                putJsonArray("batteries") {
                    rows.forEach { (key, battery) ->
                        addJsonObject {
                            put("match", AgentSchedule.keyLabel(key, schedule))
                            current[key]?.let { put("before", names[it] ?: it) }
                            put("after", battery?.let { names[it] ?: it } ?: "Automatic rotation")
                            put("change", when { battery == null -> "remove"; current[key] == null -> "add"; current[key] == battery -> "same"; else -> "change" })
                        }
                    }
                }
            }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        transaction {
            val doc = plan(session, p.eventKey)
            val matches = ((doc["matches"] as? JsonObject) ?: JsonObject(emptyMap())).toMutableMap()
            p.unpin.forEach { key ->
                val entry = matches[key] as? JsonObject ?: return@forEach
                matches[key] = JsonObject(entry - "pinned")
            }
            p.pins.forEach { pin ->
                val entry = (matches[pin.matchKey] as? JsonObject) ?: JsonObject(emptyMap())
                matches[pin.matchKey] = JsonObject(entry + ("pinned" to JsonPrimitive(pin.battery)))
            }
            val updated = JsonObject(doc + ("matches" to JsonObject(matches)))
            BatteryTrackerService.saveEventPlan(session, BatteryEventPlanRequest(p.eventKey, strictJson.encodeToString(JsonObject.serializer(), updated)))
        }
        return buildJsonObject {
            put("matches", p.pins.size + p.unpin.size)
            put("link", "/battery-tracker")
        }
    }
}
