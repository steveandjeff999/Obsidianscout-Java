package com.obsidianscout.scouting

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.AllianceSelections
import com.obsidianscout.db.PickListComments
import com.obsidianscout.db.readTransaction
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.andWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Instant
import java.util.UUID

@Serializable
data class PickListComment(
    val id: String,
    val eventKey: String,
    val teamNumber: Int,
    val authorName: String,
    val kind: String,
    val body: String,
    val createdAt: String,
    val updatedAt: String,
    /** True when the caller may edit or delete it (the author, or an admin). */
    val canEdit: Boolean = false,
    val mine: Boolean = false
)

@Serializable
data class PickListCommentRequest(val eventKey: String = "", val teamNumber: Int = 0, val kind: String = "note", val body: String = "")

/**
 * Pick-list comments (#52): many Pro / Con / Note comments per team, per event, owned by the team
 * ([AllianceSelectionService.pickListOwnerKey]), so alliance partners never see them. They replace the single
 * `PickLists.notes` note: the first time a team's comments are read, each old note becomes a Note credited to "Imported".
 */
object PickListCommentService {
    const val MAX_BODY = 500
    const val IMPORTED_AUTHOR = "Imported"
    private val kinds = setOf("pro", "con", "note")

    private fun isAdmin(session: UserSession) = session.role == UserRole.ADMIN || session.role == UserRole.SUPERADMIN

    /** Plain text only: control characters removed, trimmed, capped. The clients escape it when they show it. */
    internal fun clean(body: String): String =
        body.replace(Regex("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]"), "").trim().take(MAX_BODY)

    private fun toDto(row: org.jetbrains.exposed.v1.core.ResultRow, session: UserSession): PickListComment {
        val mine = row[PickListComments.authorUserId] == session.userId
        return PickListComment(
            id = row[PickListComments.id].value.toString(),
            eventKey = row[PickListComments.eventKey],
            teamNumber = row[PickListComments.teamNumber],
            authorName = row[PickListComments.authorName],
            kind = row[PickListComments.kind],
            body = row[PickListComments.body],
            createdAt = row[PickListComments.createdAt].toString(),
            updatedAt = row[PickListComments.updatedAt].toString(),
            canEdit = mine || isAdmin(session),
            mine = mine
        )
    }

    /**
     * Comments for the caller's team. With [teamNumber], only that team. With [allEvents], comments from every event
     * (the "Show comments from earlier events" option); otherwise only [eventKey].
     */
    fun list(session: UserSession, eventKey: String, teamNumber: Int? = null, allEvents: Boolean = false): List<PickListComment> {
        val owner = AllianceSelectionService.pickListOwnerKey(session.teamNumber, session.program)
        if (eventKey.isNotBlank()) importNotes(owner, eventKey)
        return readTransaction {
            val query = PickListComments.selectAll().where { (PickListComments.ownerKey eq owner) and (PickListComments.deleted eq false) }
            if (!allEvents) query.andWhere { PickListComments.eventKey eq eventKey }
            if (teamNumber != null) query.andWhere { PickListComments.teamNumber eq teamNumber }
            query.orderBy(PickListComments.createdAt, SortOrder.ASC).map { toDto(it, session) }
        }
    }

    /** One-time move of old single notes into comments, for teams that have no comment rows yet (deleted ones count). */
    internal fun importNotes(owner: String, eventKey: String) {
        val notes = readTransaction {
            AllianceSelections.selectAll().where { (AllianceSelections.ownerKey eq owner) and (AllianceSelections.eventKey eq eventKey) }
                .firstOrNull()?.get(AllianceSelections.selectionJson)
        }?.let { raw -> runCatching { JsonSupport.json.decodeFromString(PickLists.serializer(), raw).notes }.getOrNull() }
            ?.filter { it.value.isNotBlank() && it.key.toIntOrNull() != null }
            ?: return
        if (notes.isEmpty()) return
        transaction {
            val existing = PickListComments.selectAll()
                .where { (PickListComments.ownerKey eq owner) and (PickListComments.eventKey eq eventKey) }
                .map { it[PickListComments.teamNumber] }.toSet()
            val now = Instant.now()
            for ((team, note) in notes) {
                val number = team.toInt()
                if (number in existing) continue
                PickListComments.insert {
                    it[ownerKey] = owner
                    it[PickListComments.eventKey] = eventKey
                    it[teamNumber] = number
                    it[authorName] = IMPORTED_AUTHOR
                    it[kind] = "note"
                    it[body] = clean(note)
                    it[createdAt] = now
                    it[updatedAt] = now
                }
            }
        }
    }

    fun create(session: UserSession, request: PickListCommentRequest): PickListComment {
        val body = clean(request.body)
        if (request.eventKey.isBlank() || request.teamNumber <= 0) throw ApiException(HttpStatusCode.BadRequest, "Missing eventKey or teamNumber")
        if (body.isEmpty()) throw ApiException(HttpStatusCode.BadRequest, "Comment is empty")
        val kind = request.kind.lowercase().takeIf { it in kinds } ?: "note"
        val owner = AllianceSelectionService.pickListOwnerKey(session.teamNumber, session.program)
        importNotes(owner, request.eventKey.trim())
        val now = Instant.now()
        return transaction {
            val id = PickListComments.insert {
                it[ownerKey] = owner
                it[eventKey] = request.eventKey.trim().take(64)
                it[teamNumber] = request.teamNumber
                it[authorUserId] = session.userId
                it[authorName] = session.username.take(64)
                it[PickListComments.kind] = kind
                it[PickListComments.body] = body
                it[createdAt] = now
                it[updatedAt] = now
            } get PickListComments.id
            toDto(PickListComments.selectAll().where { PickListComments.id eq id }.first(), session)
        }
    }

    private fun editable(session: UserSession, id: String): org.jetbrains.exposed.v1.core.ResultRow {
        val uuid = runCatching { UUID.fromString(id) }.getOrNull() ?: throw ApiException(HttpStatusCode.NotFound, "Comment not found")
        val owner = AllianceSelectionService.pickListOwnerKey(session.teamNumber, session.program)
        val row = PickListComments.selectAll().where {
            (PickListComments.id eq uuid) and (PickListComments.ownerKey eq owner) and (PickListComments.deleted eq false)
        }.firstOrNull() ?: throw ApiException(HttpStatusCode.NotFound, "Comment not found")
        if (row[PickListComments.authorUserId] != session.userId && !isAdmin(session)) {
            throw ApiException(HttpStatusCode.Forbidden, "Only the author or an admin can change this comment")
        }
        return row
    }

    fun update(session: UserSession, id: String, request: PickListCommentRequest): PickListComment = transaction {
        val row = editable(session, id)
        val body = clean(request.body)
        if (body.isEmpty()) throw ApiException(HttpStatusCode.BadRequest, "Comment is empty")
        PickListComments.update({ PickListComments.id eq row[PickListComments.id] }) {
            it[PickListComments.body] = body
            it[kind] = request.kind.lowercase().takeIf { k -> k in kinds } ?: row[PickListComments.kind]
            it[updatedAt] = Instant.now()
        }
        toDto(PickListComments.selectAll().where { PickListComments.id eq row[PickListComments.id] }.first(), session)
    }

    /** Soft delete, so an imported note never comes back. */
    fun delete(session: UserSession, id: String) = transaction {
        val row = editable(session, id)
        PickListComments.update({ PickListComments.id eq row[PickListComments.id] }) {
            it[deleted] = true
            it[updatedAt] = Instant.now()
        }
    }
}
