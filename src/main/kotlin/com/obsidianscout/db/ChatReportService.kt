package com.obsidianscout.db

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.EmailService
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.AppConfigLoader
import org.slf4j.LoggerFactory
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.Op
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.greater
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.core.neq
import org.jetbrains.exposed.v1.core.or
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID

@Serializable
data class ChatReportRequest(val reason: String, val details: String = "")

@Serializable
data class ResolveChatReportRequest(val deleteMessage: Boolean = false, val newContent: String? = null, val hideMessage: Boolean = false)

@Serializable
data class ChatReportDto(
    val id: String,
    val teamNumber: Int,
    val program: String,
    val groupName: String,
    val messageContent: String,
    val messageSentAt: String,
    val reportedUsername: String,
    val reporterUsername: String,
    val reason: String,
    val details: String,
    val createdAt: String,
    /** False once the message was deleted; the report keeps its copy. */
    val messageExists: Boolean,
    /** The message as it reads now, or null once it was deleted. */
    val currentContent: String? = null,
    val messageHidden: Boolean = false
)

/**
 * Chat messages reported by users. A report copies the message, so deleting or editing it afterwards doesn't remove the
 * evidence. Team admins see their team's reports, superadmins see every team's, and nobody sees reports about themselves.
 */
object ChatReportService {
    private val log = LoggerFactory.getLogger("com.obsidianscout.db.ChatReportService")
    val REASONS = setOf("harassment", "inappropriate", "safety", "underage", "spam", "other")
    const val MAX_DETAILS = 1000
    const val MAX_PER_DAY = 30
    const val MAX_CONTENT = 4000
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    /** Replaced in tests. */
    internal var sendEmail: (to: String, subject: String, html: String) -> Unit = EmailService::sendEmail

    fun report(session: UserSession, messageId: String, request: ChatReportRequest) {
        val reason = request.reason.trim().lowercase()
        if (reason !in REASONS) throw ApiException(HttpStatusCode.BadRequest, "Choose a reason for the report")
        val messageUuid = parseId(messageId) ?: throw ApiException(HttpStatusCode.NotFound, "Message not found")
        val now = Instant.now()
        val (reportedUserId, groupName) = transaction {
            val message = ChatMessages.selectAll().where {
                (ChatMessages.id eq messageUuid) and (ChatMessages.teamNumber eq session.teamNumber) and
                    (ChatMessages.program eq session.program)
            }.firstOrNull()?.takeIf { !it[ChatMessages.isHidden] || session.role == UserRole.ADMIN || session.role == UserRole.SUPERADMIN }
                ?: throw ApiException(HttpStatusCode.NotFound, "Message not found")

            val group = ChatGroups.selectAll().where {
                (ChatGroups.teamNumber eq session.teamNumber) and (ChatGroups.program eq session.program) and
                    (ChatGroups.groupName eq message[ChatMessages.groupName])
            }.firstOrNull()
            if (group != null && !ChatService.canUserAccessGroup(
                    group[ChatGroups.allowedRoles], group[ChatGroups.allowedUserIds], session.userId, session.role
                )
            ) throw ApiException(HttpStatusCode.NotFound, "Message not found")

            val authorId = message[ChatMessages.userId].value.toString()
            if (authorId == session.userId) throw ApiException(HttpStatusCode.BadRequest, "You can't report your own message")

            val already = ChatReports.selectAll().where {
                (ChatReports.messageId eq messageUuid.toString()) and (ChatReports.reporterUserId eq session.userId) and
                    (ChatReports.status eq "OPEN")
            }.any()
            if (already) return@transaction null

            val today = ChatReports.selectAll().where {
                (ChatReports.reporterUserId eq session.userId) and (ChatReports.createdAt greater now.minus(1, ChronoUnit.DAYS))
            }.count()
            if (today >= MAX_PER_DAY) {
                throw ApiException(HttpStatusCode.TooManyRequests, "You've sent a lot of reports today. Please talk to a mentor or contact us.")
            }

            ChatReports.insert {
                it[teamNumber] = session.teamNumber
                it[program] = session.program
                it[ChatReports.messageId] = messageUuid.toString()
                it[groupName] = message[ChatMessages.groupName]
                it[messageContent] = message[ChatMessages.content]
                it[messageSentAt] = message[ChatMessages.createdAt]
                it[ChatReports.reportedUserId] = authorId
                it[reportedUsername] = message[ChatMessages.username]
                it[reporterUserId] = session.userId
                it[reporterUsername] = session.username
                it[ChatReports.reason] = reason
                it[details] = request.details.trim().take(MAX_DETAILS)
                it[createdAt] = now
            }
            authorId to message[ChatMessages.groupName]
        } ?: return
        notifyReviewers(session, reportedUserId, groupName, reason)
    }

    fun open(session: UserSession): List<ChatReportDto> = readTransaction {
        val rows = ChatReports.selectAll().where { visibleTo(session) and (ChatReports.status eq "OPEN") }
            .orderBy(ChatReports.createdAt, SortOrder.DESC).limit(200).toList()
        val messageIds = rows.mapNotNull { parseId(it[ChatReports.messageId]) }.distinct()
        val messages = if (messageIds.isEmpty()) emptyMap() else {
            ChatMessages.selectAll().where { ChatMessages.id inList messageIds }.associateBy { it[ChatMessages.id].value }
        }
        rows.map { row ->
            val current = messages[parseId(row[ChatReports.messageId])]
            ChatReportDto(
                id = row[ChatReports.id].value.toString(),
                teamNumber = row[ChatReports.teamNumber],
                program = row[ChatReports.program],
                groupName = row[ChatReports.groupName],
                messageContent = row[ChatReports.messageContent],
                messageSentAt = row[ChatReports.messageSentAt].toString(),
                reportedUsername = row[ChatReports.reportedUsername],
                reporterUsername = row[ChatReports.reporterUsername],
                reason = row[ChatReports.reason],
                details = row[ChatReports.details],
                createdAt = row[ChatReports.createdAt].toString(),
                messageExists = current != null,
                currentContent = current?.get(ChatMessages.content),
                messageHidden = current?.get(ChatMessages.isHidden) == true
            )
        }
    }

    /**
     * Closes a report, first deleting the message, hiding it from non-admins or replacing its text with [newContent] if
     * asked. The report keeps the original text and who changed it. Returns the team whose chat it was.
     */
    fun resolve(session: UserSession, reportId: String, deleteMessage: Boolean, newContent: String? = null, hideMessage: Boolean = false): Pair<Int, String> = transaction {
        val text = newContent?.trim()
        if (listOf(deleteMessage, hideMessage, text != null).count { it } > 1) {
            throw ApiException(HttpStatusCode.BadRequest, "Choose one: edit, hide or delete the message")
        }
        if (text != null && text.isEmpty()) throw ApiException(HttpStatusCode.BadRequest, "Message content cannot be empty")
        if (text != null && text.length > MAX_CONTENT) {
            throw ApiException(HttpStatusCode.BadRequest, "Messages can be at most $MAX_CONTENT characters")
        }
        val uuid = parseId(reportId) ?: throw ApiException(HttpStatusCode.NotFound, "Report not found")
        val row = ChatReports.selectAll().where { visibleTo(session) and (ChatReports.id eq uuid) }.firstOrNull()
            ?: throw ApiException(HttpStatusCode.NotFound, "Report not found")
        val team = row[ChatReports.teamNumber]
        val program = row[ChatReports.program]
        // Closing it first means that of two reviewers at once, only one changes the message. A failure below undoes it.
        val closed = ChatReports.update({ (ChatReports.id eq uuid) and (ChatReports.status eq "OPEN") }) {
            it[status] = if (deleteMessage) "REMOVED" else if (hideMessage) "HIDDEN" else if (text != null) "EDITED" else "DISMISSED"
            it[resolvedBy] = session.username
            it[resolvedAt] = Instant.now()
        }
        if (closed == 0) throw ApiException(HttpStatusCode.Conflict, "This report was already closed")
        if (deleteMessage) ChatService.deleteMessage(row[ChatReports.messageId], session.userId, session.role, team, program)
        if (hideMessage && !ChatService.setHidden(row[ChatReports.messageId], true, session.userId, session.role, team, program)) {
            throw ApiException(HttpStatusCode.Conflict, "This message was already deleted")
        }
        if (text != null) {
            val messageUuid = parseId(row[ChatReports.messageId])
            val changed = messageUuid != null && ChatMessages.update({
                (ChatMessages.id eq messageUuid) and (ChatMessages.teamNumber eq team) and (ChatMessages.program eq program)
            }) {
                it[content] = text
                it[isEdited] = true
                it[updatedAt] = Instant.now()
            } > 0
            if (!changed) throw ApiException(HttpStatusCode.Conflict, "This message was already deleted")
        }
        team to program
    }

    private fun visibleTo(session: UserSession): Op<Boolean> {
        val notAboutMe = ChatReports.reportedUserId neq session.userId
        if (session.role == UserRole.SUPERADMIN) return notAboutMe
        return notAboutMe and (ChatReports.teamNumber eq session.teamNumber) and (ChatReports.program eq session.program)
    }

    private fun parseId(id: String): UUID? = runCatching { UUID.fromString(id) }.getOrNull()

    /** Tells the team's admins and the site's superadmins, except the person reported and the one reporting. */
    private fun notifyReviewers(session: UserSession, reportedUserId: String, groupName: String, reason: String) {
        runCatching {
            val (reviewers, reportedEmail) = readTransaction {
                val reportedEmail = parseId(reportedUserId)?.let { id ->
                    Users.selectAll().where { Users.id eq id }.firstOrNull()?.get(Users.email)?.trim()?.lowercase()
                }
                Users.selectAll().where {
                    (Users.role eq UserRole.SUPERADMIN.name) or
                        ((Users.role eq UserRole.ADMIN.name) and (Users.teamNumber eq session.teamNumber) and (Users.program eq session.program))
                }.map { it[Users.id].value to it[Users.email]?.trim().orEmpty() } to reportedEmail
            }
            // The person reported may also run another account, so their email address is left out as well.
            val told = reviewers.filter { (id, email) ->
                id.toString() != reportedUserId && id.toString() != session.userId &&
                    (email.isEmpty() || email.lowercase() != reportedEmail)
            }
            emailReviewers(told.map { it.second }.filter { it.isNotEmpty() }.distinctBy { it.lowercase() }, session, groupName, reason)
            told.forEach { (userId, _) ->
                PushNotificationService.sendTypedNotification(
                    userId = userId,
                    type = "chat_report",
                    title = "Chat message reported",
                    body = "A chat message on team ${session.teamNumber} was reported. Open Chat to review it.",
                    url = "/chat?reports=1",
                    tag = "chat-report",
                    // The app opens this channel when the notification is tapped.
                    groupName = "general"
                )
            }
        }.onFailure { log.error("[ChatReports] Could not notify reviewers: ${it.message}") }
    }

    /** The message and the people involved are left out of the email; reviewers see them after signing in. */
    private fun emailReviewers(addresses: List<String>, session: UserSession, groupName: String, reason: String) {
        if (addresses.isEmpty()) return
        val label = when (reason) {
            "harassment" -> "Bullying or harassment"
            "inappropriate" -> "Inappropriate content"
            "safety" -> "Someone may be unsafe"
            "underage" -> "Someone may be under 13"
            "spam" -> "Spam"
            else -> "Something else"
        }
        val subject = "Chat message reported on ${session.program} team ${session.teamNumber}"
        scope.launch {
            val url = runCatching { AppConfigLoader.load().getEffectiveSiteUrl() }.getOrDefault("") + "/chat?reports=1"
            val html = "<div style=\"font-family:system-ui,sans-serif;max-width:640px\"><h2>${esc(subject)}</h2>" +
                "<p>Channel: #${esc(groupName)}<br>Reason: ${esc(label)}</p>" +
                "<p><a href=\"${esc(url)}\">Review the message</a></p>" +
                "<p>You can close the report, or edit, hide or delete the message. You're getting this because you're an admin.</p></div>"
            addresses.forEach { to ->
                runCatching { sendEmail(to, subject, html) }.onFailure { log.warn("[ChatReports] Email failed: ${it.message}") }
            }
        }
    }

    private fun esc(text: String) = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")
}
