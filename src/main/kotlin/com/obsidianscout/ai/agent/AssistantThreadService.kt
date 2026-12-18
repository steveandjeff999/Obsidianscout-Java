package com.obsidianscout.ai.agent

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.AssistantThreads
import com.obsidianscout.db.NotificationWebSocketManager
import com.obsidianscout.db.readTransaction
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.jetbrains.exposed.v1.core.ResultRow
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Instant
import java.util.UUID

@Serializable
data class AssistantThreadSummaryDto(
    val id: String,
    val eventKey: String,
    val title: String,
    val messageCount: Int,
    val createdAt: Long,
    val updatedAt: Long
)

@Serializable
data class AssistantThreadDto(
    val id: String,
    val eventKey: String,
    val title: String,
    val messagesJson: String,
    val messageCount: Int,
    val createdAt: Long,
    val updatedAt: Long
)

@Serializable
data class CreateThreadRequest(
    val eventKey: String = "",
    val title: String = "",
    val messagesJson: String = "[]"
)

@Serializable
data class UpdateThreadRequest(
    val title: String? = null,
    val eventKey: String? = null,
    val messagesJson: String? = null
)

/**
 * Server-backed assistant chat threads so conversations and their linked proposal cards stay in sync across devices.
 * Scoped strictly to (ownerTeamNumber, program, userId).
 */
object AssistantThreadService {
    const val MAX_MESSAGES_JSON_CHARS = 1_500_000
    const val MAX_THREADS_PER_USER = 100
    private const val DEFAULT_TITLE = "New chat"
    private val EMOJI = Regex("[\\x{1F000}-\\x{1FFFF}\\x{2600}-\\x{27BF}\\x{FE0F}\\x{200D}]")

    private fun cleanTitle(raw: String): String =
        raw.replace(EMOJI, "").replace(Regex("\\s+"), " ").trim().take(200)

    private fun cleanEventKey(raw: String): String =
        raw.trim().lowercase().take(64)

    private fun parseMessages(raw: String): JsonArray {
        if (raw.length > MAX_MESSAGES_JSON_CHARS) {
            throw ApiException(HttpStatusCode.BadRequest, "Chat thread is too large.")
        }
        val el = runCatching { Json.parseToJsonElement(raw) }.getOrNull()
        return el as? JsonArray ?: throw ApiException(HttpStatusCode.BadRequest, "messagesJson must be a JSON array.")
    }

    private fun autoTitleFrom(arr: JsonArray): String? {
        for (item in arr) {
            val obj = item as? JsonObject ?: continue
            val role = runCatching { obj["role"]?.jsonPrimitive?.content }.getOrNull()
            if (role == "user") {
                val content = runCatching { obj["content"]?.jsonPrimitive?.content }.getOrNull().orEmpty()
                val cleaned = cleanTitle(content).take(80)
                if (cleaned.isNotBlank()) return cleaned
            }
        }
        return null
    }

    private fun requireActiveUser(session: UserSession) {
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available in public view")
    }

    private fun loadRow(session: UserSession, id: String): ResultRow {
        requireActiveUser(session)
        val uuid = runCatching { UUID.fromString(id) }.getOrNull()
            ?: throw ApiException(HttpStatusCode.NotFound, "Thread not found.")
        return readTransaction {
            AssistantThreads.selectAll().where {
                (AssistantThreads.id eq uuid) and
                    (AssistantThreads.ownerTeamNumber eq session.teamNumber) and
                    (AssistantThreads.program eq session.program.uppercase()) and
                    (AssistantThreads.userId eq session.userId)
            }.firstOrNull()
        } ?: throw ApiException(HttpStatusCode.NotFound, "Thread not found.")
    }

    private fun toSummary(r: ResultRow) = AssistantThreadSummaryDto(
        id = r[AssistantThreads.id].value.toString(),
        eventKey = r[AssistantThreads.eventKey],
        title = r[AssistantThreads.title],
        messageCount = r[AssistantThreads.messageCount],
        createdAt = r[AssistantThreads.createdAt].toEpochMilli(),
        updatedAt = r[AssistantThreads.updatedAt].toEpochMilli()
    )

    private fun toDto(r: ResultRow) = AssistantThreadDto(
        id = r[AssistantThreads.id].value.toString(),
        eventKey = r[AssistantThreads.eventKey],
        title = r[AssistantThreads.title],
        messagesJson = r[AssistantThreads.messagesJson],
        messageCount = r[AssistantThreads.messageCount],
        createdAt = r[AssistantThreads.createdAt].toEpochMilli(),
        updatedAt = r[AssistantThreads.updatedAt].toEpochMilli()
    )

    private fun broadcast(session: UserSession) {
        NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("assistant-threads"))
    }

    fun list(session: UserSession, eventKey: String? = null): List<AssistantThreadSummaryDto> {
        requireActiveUser(session)
        val cleanKey = eventKey?.let(::cleanEventKey)
        return readTransaction {
            val baseCond = (AssistantThreads.ownerTeamNumber eq session.teamNumber) and
                (AssistantThreads.program eq session.program.uppercase()) and
                (AssistantThreads.userId eq session.userId)
            val cond = if (cleanKey != null) baseCond and (AssistantThreads.eventKey eq cleanKey) else baseCond
            AssistantThreads
                .select(
                    AssistantThreads.id,
                    AssistantThreads.eventKey,
                    AssistantThreads.title,
                    AssistantThreads.messageCount,
                    AssistantThreads.createdAt,
                    AssistantThreads.updatedAt
                )
                .where { cond }
                .orderBy(AssistantThreads.updatedAt, SortOrder.DESC)
                .limit(MAX_THREADS_PER_USER)
                .map(::toSummary)
        }
    }

    fun get(session: UserSession, id: String): AssistantThreadDto = toDto(loadRow(session, id))

    fun create(session: UserSession, req: CreateThreadRequest): AssistantThreadDto {
        requireActiveUser(session)
        val arr = parseMessages(req.messagesJson.ifBlank { "[]" })
        val count = arr.size
        val title = cleanTitle(req.title).ifBlank { autoTitleFrom(arr) ?: DEFAULT_TITLE }
        val ev = cleanEventKey(req.eventKey)
        val now = Instant.now()
        val id = transaction {
            val existingCount = AssistantThreads.selectAll().where {
                (AssistantThreads.ownerTeamNumber eq session.teamNumber) and
                    (AssistantThreads.program eq session.program.uppercase()) and
                    (AssistantThreads.userId eq session.userId)
            }.count()
            if (existingCount >= MAX_THREADS_PER_USER) {
                throw ApiException(HttpStatusCode.BadRequest, "You have reached the $MAX_THREADS_PER_USER-thread limit. Delete an old chat thread first.")
            }
            AssistantThreads.insertAndGetId {
                it[ownerTeamNumber] = session.teamNumber
                it[program] = session.program.uppercase()
                it[userId] = session.userId
                it[eventKey] = ev
                it[AssistantThreads.title] = title
                it[messagesJson] = arr.toString()
                it[messageCount] = count
                it[createdAt] = now
                it[updatedAt] = now
            }.value
        }
        broadcast(session)
        return get(session, id.toString())
    }

    fun update(session: UserSession, id: String, req: UpdateThreadRequest): AssistantThreadDto {
        val row = loadRow(session, id)
        val uuid = row[AssistantThreads.id].value
        val arr = req.messagesJson?.let { parseMessages(it.ifBlank { "[]" }) }
        val nextCount = arr?.size ?: row[AssistantThreads.messageCount]
        val nextTitle = when {
            req.title != null -> cleanTitle(req.title).ifBlank { DEFAULT_TITLE }
            row[AssistantThreads.title] == DEFAULT_TITLE && arr != null -> autoTitleFrom(arr) ?: DEFAULT_TITLE
            else -> row[AssistantThreads.title]
        }
        val nextEvent = req.eventKey?.let(::cleanEventKey) ?: row[AssistantThreads.eventKey]
        val now = Instant.now()
        transaction {
            AssistantThreads.update({ AssistantThreads.id eq uuid }) {
                it[title] = nextTitle
                it[eventKey] = nextEvent
                if (arr != null) {
                    it[messagesJson] = arr.toString()
                    it[messageCount] = nextCount
                }
                it[updatedAt] = now
            }
        }
        broadcast(session)
        return get(session, id)
    }

    fun delete(session: UserSession, id: String) {
        val row = loadRow(session, id)
        val uuid = row[AssistantThreads.id].value
        transaction {
            AssistantThreads.deleteWhere { AssistantThreads.id eq uuid }
        }
        broadcast(session)
    }
}
