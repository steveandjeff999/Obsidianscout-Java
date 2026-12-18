package com.obsidianscout.ai.agent

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.db.AgentProposalEvents
import com.obsidianscout.db.AgentProposals
import com.obsidianscout.db.readTransaction
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.jetbrains.exposed.v1.core.ResultRow
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.greaterEq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.core.less
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import org.slf4j.LoggerFactory
import java.time.Duration
import java.time.Instant
import java.util.UUID

@Serializable
data class CreateProposalRequest(
    val kind: String,
    val payload: JsonObject,
    val rationale: String = "",
    val model: String = "",
    /** true: straight to the review queue. false: a draft only the requester sees until they submit it. */
    val submit: Boolean = false,
    val threadId: String? = null,
    val source: String = "assistant_chat"
)

@Serializable
data class UpdateProposalRequest(val payload: JsonObject, val rationale: String? = null)

@Serializable
data class ReviewProposalRequest(
    val note: String? = null,
    /** The fingerprint of the preview the reviewer looked at; approval is refused if the data has moved on since. */
    val fingerprint: String? = null
)

@Serializable
data class ProposalEventDto(val action: String, val actorName: String, val detail: String, val at: Long)

@Serializable
data class AgentProposalDto(
    val id: String,
    val kind: String,
    val kindLabel: String,
    val icon: String,
    val title: String,
    val rationale: String,
    val status: String,
    val eventKey: String? = null,
    val createdBy: String,
    val createdByName: String,
    val threadId: String? = null,
    val createdAt: Long,
    val updatedAt: Long,
    val expiresAt: Long,
    val reviewedByName: String? = null,
    val reviewedAt: Long? = null,
    val reviewNote: String? = null,
    val source: String,
    val model: String,
    val payload: JsonObject,
    val preview: ProposalPreview? = null,
    val previewError: String? = null,
    /** Current fingerprint; send it back with approve. */
    val fingerprint: String = "",
    val stale: Boolean = false,
    val mine: Boolean = false,
    val canReview: Boolean = false,
    val canEdit: Boolean = false,
    val result: JsonObject? = null,
    val history: List<ProposalEventDto> = emptyList()
)

@Serializable
data class AgentProposalListDto(val proposals: List<AgentProposalDto>, val pendingReviewCount: Int)

@Serializable
data class AgentKindDto(
    val id: String,
    val label: String,
    val description: String,
    val icon: String,
    val access: String,
    val examples: List<String>,
    /** The signed-in user's role lets them make this change, so the assistant can draft it for them. */
    val canDraft: Boolean,
    /** Catalog group on the Features page: ops, picks, strategy, quality, comms, reports. */
    val group: String = "ops"
)

@Serializable
data class AgentMemberDto(val id: String, val name: String, val role: String)

object AgentProposalService {
    private val log = LoggerFactory.getLogger("com.obsidianscout.ai.agent.AgentProposalService")

    const val MAX_PAYLOAD_CHARS = 256_000
    const val DAILY_CAP = 60
    private val EXPIRY: Duration = Duration.ofHours(24)
    private val OPEN = listOf("draft", "pending")
    private val EMOJI = Regex("[\\x{1F000}-\\x{1FFFF}\\x{2600}-\\x{27BF}\\x{FE0F}\\x{200D}]")

    private fun clean(text: String, max: Int) = text.replace(EMOJI, "").trim().take(max)

    private fun kindOf(id: String): ProposalKind =
        ProposalKinds.byId(id) ?: throw ApiException(HttpStatusCode.BadRequest, "Unknown proposal kind '$id'.")

    private fun forbidden(kind: ProposalKind): Nothing = throw ApiException(
        HttpStatusCode.Forbidden,
        "Your account can't change ${kind.label.lowercase()} (${kind.access.describe().lowercase()} can), so the assistant can't do it for you either."
    )

    fun kinds(session: UserSession): List<AgentKindDto> = ProposalKinds.all
        .filter { it.featureOn(session.teamNumber, session.program) }
        .map { k ->
            AgentKindDto(k.id, k.label, k.description, k.icon, k.access.describe(), k.examples, AgentAccess.forKind(session, k) != null, k.group)
        }

    /** Team members for the assistant's scout picker; only for users who may draft assignments. */
    fun members(session: UserSession): List<AgentMemberDto> {
        if (AgentAccess.forKind(session, AssignmentsKind) == null) forbidden(AssignmentsKind)
        return AgentAccess.teamMembers(session.teamNumber, session.program)
            .sortedBy { it.username.lowercase() }
            .map { AgentMemberDto(it.userId, it.username, it.role.name) }
    }

    // ------------------------------------------------------------------ create / edit

    fun create(session: UserSession, req: CreateProposalRequest): AgentProposalDto {
        if (!com.obsidianscout.config.FeatureFlags.isOn(com.obsidianscout.config.FeatureFlags.AGENT_PROPOSALS, session.teamNumber, session.program)) {
            throw ApiException(HttpStatusCode.Forbidden, "Assistant proposals are disabled for this team.")
        }
        val kind = kindOf(req.kind)
        val acting = AgentAccess.forKind(session, kind) ?: forbidden(kind)
        if (req.payload.toString().length > MAX_PAYLOAD_CHARS) throw ApiException(HttpStatusCode.BadRequest, "The draft is too large.")
        val since = Instant.now().minus(Duration.ofHours(24))
        val recent = readTransaction {
            AgentProposals.selectAll().where { (AgentProposals.createdByUserId eq session.userId) and (AgentProposals.createdAt greaterEq since) }.count()
        }
        if (recent >= DAILY_CAP) throw ApiException(HttpStatusCode.TooManyRequests, "You've made $DAILY_CAP assistant drafts in the last 24 hours. Try again later.")

        val payload = kind.normalize(acting, req.payload)
        val now = Instant.now()
        val status = if (req.submit) "pending" else "draft"
        val id = transaction {
            val newId = AgentProposals.insertAndGetId {
                it[ownerTeamNumber] = session.teamNumber
                it[program] = session.program.uppercase()
                it[eventKey] = kind.eventKey(payload)
                it[AgentProposals.kind] = kind.id
                it[title] = kind.title(payload).take(200)
                it[rationale] = clean(req.rationale, 2000)
                it[payloadJson] = payload.toString()
                it[baseFingerprint] = kind.fingerprint(acting, payload)
                it[AgentProposals.status] = status
                it[createdByUserId] = session.userId
                it[createdByName] = session.username.take(64)
                it[threadId] = req.threadId?.trim()?.take(36)?.ifBlank { null }
                it[origin] = req.source.trim().ifBlank { "assistant_chat" }.take(48)
                it[model] = req.model.trim().take(160)
                it[createdAt] = now
                it[updatedAt] = now
                it[expiresAt] = now.plus(EXPIRY)
            }.value
            event(newId, session, "created", if (req.submit) "Submitted for review" else "Draft")
            newId
        }
        if (req.submit) notifyReviewers(id)
        changed(session)
        return get(session, id.toString())
    }

    fun update(session: UserSession, id: String, req: UpdateProposalRequest): AgentProposalDto {
        val row = load(session, id)
        val kind = kindOf(row[AgentProposals.kind])
        if (row[AgentProposals.status] !in OPEN) throw ApiException(HttpStatusCode.Conflict, "This proposal was already ${row[AgentProposals.status]}.")
        val mine = row[AgentProposals.createdByUserId] == session.userId
        if (!mine && AgentAccess.forKind(session, kind) == null) forbidden(kind)
        // Always validated with the requester's own access: an editor can't widen what the draft may do.
        val requester = requesterSession(row) ?: throw ApiException(HttpStatusCode.Conflict, "The person who asked for this no longer has access to make it.")
        if (req.payload.toString().length > MAX_PAYLOAD_CHARS) throw ApiException(HttpStatusCode.BadRequest, "The draft is too large.")
        val payload = kind.normalize(requester, req.payload)
        val updated = transaction {
            val count = AgentProposals.update({ (AgentProposals.id eq row[AgentProposals.id]) and (AgentProposals.status inList OPEN) }) {
                it[payloadJson] = payload.toString()
                it[title] = kind.title(payload).take(200)
                it[baseFingerprint] = kind.fingerprint(requester, payload)
                req.rationale?.let { r -> it[rationale] = clean(r, 2000) }
                it[updatedAt] = Instant.now()
            }
            if (count > 0) event(row[AgentProposals.id].value, session, "edited", "")
            count
        }
        if (updated == 0) throw ApiException(HttpStatusCode.Conflict, "This proposal was already decided.")
        changed(session)
        return get(session, id)
    }

    fun submit(session: UserSession, id: String): AgentProposalDto {
        val row = load(session, id)
        if (row[AgentProposals.createdByUserId] != session.userId) throw ApiException(HttpStatusCode.Forbidden, "Only the person who asked for this draft can submit it.")
        if (row[AgentProposals.status] != "draft") throw ApiException(HttpStatusCode.Conflict, "This proposal is already ${row[AgentProposals.status]}.")
        val updated = transaction {
            val count = AgentProposals.update({ (AgentProposals.id eq row[AgentProposals.id]) and (AgentProposals.status eq "draft") }) {
                it[status] = "pending"
                it[updatedAt] = Instant.now()
                it[expiresAt] = Instant.now().plus(EXPIRY)
            }
            if (count > 0) event(row[AgentProposals.id].value, session, "submitted", "")
            count
        }
        if (updated == 0) throw ApiException(HttpStatusCode.Conflict, "This proposal was already submitted or decided.")
        notifyReviewers(row[AgentProposals.id].value)
        changed(session)
        return get(session, id)
    }

    // ------------------------------------------------------------------ decisions

    /**
     * Applies the change as the requesting user (their current role), after checking the reviewer may make it too.
     * The requester approving their own draft is the "Apply now" path: they could make the change on the page anyway.
     */
    fun approve(session: UserSession, id: String, req: ReviewProposalRequest): AgentProposalDto {
        if (!com.obsidianscout.config.FeatureFlags.isOn(com.obsidianscout.config.FeatureFlags.AGENT_PROPOSALS, session.teamNumber, session.program)) {
            throw ApiException(HttpStatusCode.Forbidden, "Assistant proposals are disabled for this team.")
        }
        val row = load(session, id)
        val kind = kindOf(row[AgentProposals.kind])
        val uuid = row[AgentProposals.id].value
        AgentAccess.forKind(session, kind) ?: forbidden(kind)
        val status = row[AgentProposals.status]
        val mine = row[AgentProposals.createdByUserId] == session.userId
        if (status !in OPEN || (status == "draft" && !mine)) throw ApiException(HttpStatusCode.Conflict, "This proposal is already $status.")
        if (row[AgentProposals.expiresAt].isBefore(Instant.now())) {
            expire(uuid)
            throw ApiException(HttpStatusCode.Conflict, "This proposal expired. Ask the assistant for a fresh draft.")
        }
        val requester = requesterSession(row)
            ?: throw ApiException(HttpStatusCode.Conflict, "${row[AgentProposals.createdByName]} no longer has access to make this change, so it can't be applied for them.")
        val payload = kotlinx.serialization.json.Json.parseToJsonElement(row[AgentProposals.payloadJson]).jsonObject
        val current = kind.fingerprint(requester, payload)
        val seen = req.fingerprint ?: row[AgentProposals.baseFingerprint]
        if (current != seen) throw ApiException(HttpStatusCode.Conflict, "The data this draft is based on changed since you opened it. Check the updated preview, then approve again.")

        // Claim it first, so two reviewers pressing Approve at once apply it only once.
        val claimed = transaction {
            AgentProposals.update({ (AgentProposals.id eq uuid) and (AgentProposals.status inList OPEN) }) {
                it[AgentProposals.status] = "applying"
                it[updatedAt] = Instant.now()
            }
        }
        if (claimed == 0) throw ApiException(HttpStatusCode.Conflict, "Someone else already decided on this proposal.")

        val note = req.note?.let { clean(it, 500) }?.ifBlank { null }
        val seenPreview = snapshot(kind, requester, payload)
        val (finalStatus, result) = try {
            "applied" to kind.apply(requester, payload)
        } catch (e: Exception) {
            val msg = (e as? ApiException)?.message ?: e.message ?: "The change could not be applied."
            log.warn("Agent proposal {} failed to apply: {}", uuid, msg)
            "failed" to buildJsonObject { put("error", msg.take(500)) }
        }
        val now = Instant.now()
        transaction {
            AgentProposals.update({ AgentProposals.id eq uuid }) {
                it[AgentProposals.status] = finalStatus
                it[reviewedByUserId] = session.userId
                it[reviewedByName] = session.username.take(64)
                it[reviewedAt] = now
                it[reviewNote] = note
                it[resultJson] = result.toString()
                it[decidedPreviewJson] = seenPreview
                it[updatedAt] = now
            }
            event(uuid, session, if (finalStatus == "applied") "applied" else "failed", note ?: (result["error"]?.toString()?.trim('"') ?: ""))
        }
        notifyCreator(row, session, if (finalStatus == "applied") "approved and applied" else "approved, but it failed to apply")
        changed(session)
        return get(session, id).also { dto ->
            if (!dto.source.startsWith("auto:")) {
                runCatching {
                    AgentAutomationService.emitEvent(
                        triggerType = "proposal_decided",
                        teamNumber = session.teamNumber,
                        program = session.program,
                        eventKey = dto.eventKey,
                        reason = "Proposal '${dto.title}' ${if (finalStatus == "applied") "approved" else "failed"} by ${session.username}",
                        context = mapOf("proposal_id" to dto.id, "kind" to dto.kind, "decision" to finalStatus, "title" to dto.title, "origin" to dto.source)
                    )
                }
            }
        }
    }

    fun reject(session: UserSession, id: String, req: ReviewProposalRequest): AgentProposalDto {
        val row = load(session, id)
        val kind = kindOf(row[AgentProposals.kind])
        AgentAccess.forKind(session, kind) ?: forbidden(kind)
        if (row[AgentProposals.status] !in OPEN) throw ApiException(HttpStatusCode.Conflict, "This proposal is already ${row[AgentProposals.status]}.")
        val note = req.note?.let { clean(it, 500) }?.ifBlank { null }
        val now = Instant.now()
        val payload = kotlinx.serialization.json.Json.parseToJsonElement(row[AgentProposals.payloadJson]).jsonObject
        val seenPreview = snapshot(kind, requesterSession(row) ?: session, payload)
        val updated = transaction {
            val count = AgentProposals.update({ (AgentProposals.id eq row[AgentProposals.id]) and (AgentProposals.status inList OPEN) }) {
                it[status] = "rejected"
                it[decidedPreviewJson] = seenPreview
                it[reviewedByUserId] = session.userId
                it[reviewedByName] = session.username.take(64)
                it[reviewedAt] = now
                it[reviewNote] = note
                it[updatedAt] = now
            }
            if (count > 0) event(row[AgentProposals.id].value, session, "rejected", note ?: "")
            count
        }
        if (updated == 0) throw ApiException(HttpStatusCode.Conflict, "Someone else already decided on this proposal.")
        notifyCreator(row, session, "rejected" + (note?.let { ": $it" } ?: ""))
        changed(session)
        return get(session, id).also { dto ->
            runCatching {
                AgentAutomationService.emitEvent(
                    triggerType = "proposal_decided",
                    teamNumber = session.teamNumber,
                    program = session.program,
                    eventKey = dto.eventKey,
                    reason = "Proposal '${dto.title}' rejected by ${session.username}${note?.let { ": $it" } ?: ""}",
                    context = mapOf("proposal_id" to dto.id, "kind" to dto.kind, "decision" to "rejected", "title" to dto.title)
                )
            }
        }
    }

    fun withdraw(session: UserSession, id: String): AgentProposalDto {
        val row = load(session, id)
        if (row[AgentProposals.createdByUserId] != session.userId) throw ApiException(HttpStatusCode.Forbidden, "Only the person who asked for this draft can withdraw it.")
        if (row[AgentProposals.status] !in OPEN) throw ApiException(HttpStatusCode.Conflict, "This proposal is already ${row[AgentProposals.status]}.")
        val updated = transaction {
            val count = AgentProposals.update({ (AgentProposals.id eq row[AgentProposals.id]) and (AgentProposals.status inList OPEN) }) {
                it[status] = "withdrawn"
                it[updatedAt] = Instant.now()
            }
            if (count > 0) event(row[AgentProposals.id].value, session, "withdrawn", "")
            count
        }
        if (updated == 0) throw ApiException(HttpStatusCode.Conflict, "This proposal was already decided.")
        changed(session)
        return get(session, id)
    }

    // ------------------------------------------------------------------ reading

    fun list(session: UserSession, status: String?, mineOnly: Boolean, limit: Int = 100): AgentProposalListDto {
        val now = Instant.now()
        val reviewable = ProposalKinds.all.filter { AgentAccess.forKind(session, it) != null }.map { it.id }
        val rows = readTransaction {
            AgentProposals.selectAll().where {
                (AgentProposals.ownerTeamNumber eq session.teamNumber) and (AgentProposals.program eq session.program.uppercase())
            }.orderBy(AgentProposals.createdAt, SortOrder.DESC).limit(500).toList()
        }
        fun effectiveStatus(r: ResultRow): String {
            val s = r[AgentProposals.status]
            return if (s in OPEN && r[AgentProposals.expiresAt].isBefore(now)) "expired" else s
        }
        val visible = rows.filter { r ->
            val mine = r[AgentProposals.createdByUserId] == session.userId
            // Other people's drafts stay private until they're submitted.
            mine || (!mineOnly && r[AgentProposals.kind] in reviewable && r[AgentProposals.status] != "draft")
        }
        val pendingForMe = visible.count { effectiveStatus(it) == "pending" && it[AgentProposals.kind] in reviewable }
        val filtered = when (status) {
            null, "", "all" -> visible
            "open" -> visible.filter { effectiveStatus(it) in OPEN }
            "history" -> visible.filter { effectiveStatus(it) !in OPEN }
            else -> visible.filter { effectiveStatus(it) == status }
        }.take(limit.coerceIn(1, 200))
        return AgentProposalListDto(
            filtered.map { r ->
                val isOpen = effectiveStatus(r) in OPEN
                toDto(session, r, withPreview = isOpen || r[AgentProposals.decidedPreviewJson] != null, withHistory = false)
            },
            pendingForMe
        )
    }

    fun get(session: UserSession, id: String): AgentProposalDto {
        val row = load(session, id)
        return toDto(session, row, withPreview = true, withHistory = true)
    }

    fun pendingCount(session: UserSession): Int {
        val reviewable = ProposalKinds.all.filter { AgentAccess.forKind(session, it) != null }.map { it.id }
        if (reviewable.isEmpty()) return 0
        return readTransaction {
            AgentProposals.selectAll().where {
                (AgentProposals.ownerTeamNumber eq session.teamNumber) and (AgentProposals.program eq session.program.uppercase()) and
                    (AgentProposals.status eq "pending") and (AgentProposals.kind inList reviewable) and (AgentProposals.expiresAt greaterEq Instant.now())
            }.count().toInt()
        }
    }

    /** Loads a proposal the session may see: their own, or a submitted one of a kind they could make themselves. */
    private fun load(session: UserSession, id: String): ResultRow {
        val uuid = runCatching { UUID.fromString(id) }.getOrNull() ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid proposal id.")
        val row = readTransaction {
            AgentProposals.selectAll().where {
                (AgentProposals.id eq uuid) and (AgentProposals.ownerTeamNumber eq session.teamNumber) and (AgentProposals.program eq session.program.uppercase())
            }.firstOrNull()
        } ?: throw ApiException(HttpStatusCode.NotFound, "Proposal not found.")
        val mine = row[AgentProposals.createdByUserId] == session.userId
        val kind = ProposalKinds.byId(row[AgentProposals.kind])
        val reviewer = kind != null && AgentAccess.forKind(session, kind) != null && row[AgentProposals.status] != "draft"
        if (!mine && !reviewer) throw ApiException(HttpStatusCode.NotFound, "Proposal not found.")
        return row
    }

    private fun requesterSession(row: ResultRow): UserSession? {
        val kind = ProposalKinds.byId(row[AgentProposals.kind]) ?: return null
        val user = AgentAccess.currentSession(row[AgentProposals.createdByUserId], row[AgentProposals.ownerTeamNumber], row[AgentProposals.program]) ?: return null
        return AgentAccess.forKind(user, kind)
    }

    private val snapshotJson = kotlinx.serialization.json.Json { encodeDefaults = true; ignoreUnknownKeys = true }

    /** The preview at decision time, or null if it can't be made (the decision still goes ahead). */
    private fun snapshot(kind: ProposalKind, viewer: UserSession, payload: JsonObject): String? =
        runCatching { snapshotJson.encodeToString(ProposalPreview.serializer(), kind.preview(viewer, payload)) }.getOrNull()

    private fun toDto(session: UserSession, row: ResultRow, withPreview: Boolean, withHistory: Boolean): AgentProposalDto {
        val kind = ProposalKinds.byId(row[AgentProposals.kind])
        val status = row[AgentProposals.status]
        val payload = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(row[AgentProposals.payloadJson]).jsonObject }.getOrElse { JsonObject(emptyMap()) }
        val mine = row[AgentProposals.createdByUserId] == session.userId
        val canReview = kind != null && status in OPEN && (status == "pending" || mine) && AgentAccess.forKind(session, kind) != null

        var preview: ProposalPreview? = null
        var previewError: String? = null
        var fingerprint = row[AgentProposals.baseFingerprint]
        val decided = row[AgentProposals.decidedPreviewJson]?.takeIf { status !in OPEN }
        if (withPreview && decided != null) {
            preview = runCatching { snapshotJson.decodeFromString(ProposalPreview.serializer(), decided) }.getOrNull()
        }
        if (withPreview && kind != null && preview == null) {
            // Open proposals are previewed against today's data as the requester sees it. Decided ones without a
            // snapshot (withdrawn, expired) too: nothing was applied, so that still shows what it would have done.
            val viewer = requesterSession(row) ?: AgentAccess.forKind(session, kind) ?: session
            try {
                preview = kind.preview(viewer, payload)
                if (status in OPEN) fingerprint = kind.fingerprint(viewer, payload)
            } catch (e: Exception) {
                previewError = (e as? ApiException)?.message ?: e.message ?: "Preview unavailable."
            }
        }
        val history = if (!withHistory) emptyList() else readTransaction {
            AgentProposalEvents.selectAll().where { AgentProposalEvents.proposalId eq row[AgentProposals.id].value }
                .orderBy(AgentProposalEvents.at, SortOrder.ASC).map {
                    ProposalEventDto(it[AgentProposalEvents.action], it[AgentProposalEvents.actorName], it[AgentProposalEvents.detail], it[AgentProposalEvents.at].toEpochMilli())
                }
        }
        return AgentProposalDto(
            id = row[AgentProposals.id].value.toString(),
            kind = row[AgentProposals.kind],
            kindLabel = kind?.label ?: row[AgentProposals.kind],
            icon = kind?.icon ?: "smart_toy",
            title = row[AgentProposals.title],
            rationale = row[AgentProposals.rationale],
            status = status,
            eventKey = row[AgentProposals.eventKey],
            createdBy = row[AgentProposals.createdByUserId],
            createdByName = row[AgentProposals.createdByName],
            threadId = row[AgentProposals.threadId],
            createdAt = row[AgentProposals.createdAt].toEpochMilli(),
            updatedAt = row[AgentProposals.updatedAt].toEpochMilli(),
            expiresAt = row[AgentProposals.expiresAt].toEpochMilli(),
            reviewedByName = row[AgentProposals.reviewedByName],
            reviewedAt = row[AgentProposals.reviewedAt]?.toEpochMilli(),
            reviewNote = row[AgentProposals.reviewNote],
            source = row[AgentProposals.origin],
            model = row[AgentProposals.model],
            payload = payload,
            preview = preview,
            previewError = previewError,
            fingerprint = fingerprint,
            stale = status in OPEN && fingerprint != row[AgentProposals.baseFingerprint],
            mine = mine,
            canReview = canReview,
            canEdit = status in OPEN && (mine || canReview),
            result = row[AgentProposals.resultJson]?.let { runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it).jsonObject }.getOrNull() },
            history = history
        )
    }

    // ------------------------------------------------------------------ housekeeping

    private fun event(proposalId: UUID, actor: UserSession, action: String, detail: String) {
        AgentProposalEvents.insert {
            it[AgentProposalEvents.proposalId] = proposalId
            it[ownerTeamNumber] = actor.teamNumber
            it[program] = actor.program.uppercase()
            it[AgentProposalEvents.action] = action
            it[actorUserId] = actor.userId
            it[actorName] = actor.username.take(64)
            it[AgentProposalEvents.detail] = detail.take(1000)
            it[at] = Instant.now()
        }
    }

    private fun expire(id: UUID) {
        transaction {
            AgentProposals.update({ (AgentProposals.id eq id) and (AgentProposals.status inList OPEN) }) {
                it[status] = "expired"
                it[updatedAt] = Instant.now()
            }
        }
    }

    fun expireDueAll() {
        val now = Instant.now()
        transaction {
            AgentProposals.update({
                (AgentProposals.status inList OPEN) and (AgentProposals.expiresAt less now)
            }) {
                it[status] = "expired"
                it[updatedAt] = now
            }
            val staleCutoff = now.minus(Duration.ofMinutes(10))
            AgentProposals.update({
                (AgentProposals.status eq "applying") and (AgentProposals.updatedAt less staleCutoff)
            }) {
                it[status] = "failed"
                it[updatedAt] = now
            }
        }
    }

    /** Open Assistant Reviews pages and chat cards refresh. */
    private fun changed(session: UserSession) {
        runCatching {
            com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("agent-proposals"))
        }
    }

    private fun notifyReviewers(id: UUID) {
        runCatching {
            val row = readTransaction { AgentProposals.selectAll().where { AgentProposals.id eq id }.firstOrNull() } ?: return
            val kind = ProposalKinds.byId(row[AgentProposals.kind]) ?: return
            val team = row[AgentProposals.ownerTeamNumber]
            val program = row[AgentProposals.program]
            if (!FeatureFlags.isOn(FeatureFlags.AGENT_PROPOSALS, team, program)) return
            AgentAccess.teamMembers(team, program)
                .filter { it.userId != row[AgentProposals.createdByUserId] && AgentAccess.forKind(it, kind) != null }
                .forEach { reviewer ->
                    com.obsidianscout.db.PushNotificationService.sendTypedNotification(
                        userId = UUID.fromString(reviewer.userId),
                        type = "agent_proposal",
                        title = "Assistant draft to review",
                        body = "${row[AgentProposals.createdByName]}: ${row[AgentProposals.title]}",
                        url = "/agent-review?id=$id",
                        tag = "agent-proposal-$id",
                        groupName = "assistant"
                    )
                }
        }.onFailure { log.warn("Could not notify reviewers for proposal {}: {}", id, it.message) }
    }

    private fun notifyCreator(row: ResultRow, reviewer: UserSession, what: String) {
        if (row[AgentProposals.createdByUserId] == reviewer.userId) return
        runCatching {
            val id = row[AgentProposals.id].value
            com.obsidianscout.db.PushNotificationService.sendTypedNotification(
                userId = UUID.fromString(row[AgentProposals.createdByUserId]),
                type = "agent_proposal_decided",
                title = "Your assistant draft was $what".take(120),
                body = "${row[AgentProposals.title]} (by ${reviewer.username})",
                url = "/agent-review?id=$id",
                tag = "agent-proposal-$id",
                groupName = "assistant"
            )
        }
    }
}
