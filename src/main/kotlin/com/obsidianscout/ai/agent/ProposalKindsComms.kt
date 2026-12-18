package com.obsidianscout.ai.agent

import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.db.BannerService
import com.obsidianscout.db.ChatService
import com.obsidianscout.db.EventInfoService
import com.obsidianscout.db.PushNotificationService
import com.obsidianscout.db.ScoutingAssignments
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import com.obsidianscout.scouting.AllianceService
import com.obsidianscout.routes.BannerCreateRequest
import com.obsidianscout.routes.EventInfoPostRequest
import com.obsidianscout.slack.SlackApiClient
import com.obsidianscout.slack.SlackIntegrationService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.jdbc.selectAll
import java.util.UUID

/** A `notification` preview: how the message looks, where it goes, and every recipient. */
private fun notificationData(channel: String, title: String, body: String, url: String?, recipients: List<Pair<String, String?>>): JsonObject = buildJsonObject {
    put("channel", channel)
    put("title", title)
    put("body", body)
    url?.let { put("url", it) }
    put("count", recipients.size)
    putJsonArray("recipients") {
        recipients.forEach { (name, detail) -> addJsonObject { put("name", name); detail?.let { put("detail", it) } } }
    }
}

private fun cleanUrl(raw: String?): String? {
    val v = raw?.trim()?.ifBlank { null } ?: return null
    if (!v.startsWith("/") || v.startsWith("//") || v.length > 300) bad("A link must be a page in the app, like /assignments.")
    return v
}

// ======================================================================= Event Info post (E1, E5)

@Serializable
data class EventInfoPayload(val title: String, val body: String, val pinned: Boolean = false, val allEvents: Boolean = false)

/** Posts to the team's Event Info page (catalog E1, E5). */
object EventInfoKind : ProposalKind {
    override val id = "event_info.post"
    override val label = "Event Info post"
    override val description = "Posts an update to the team's Event Info page: schedule changes, pit notes, the end-of-day recap."
    override val access = AccessRule.Admin
    override val icon = "campaign"
    override val group = "comms"
    override val examples = listOf(
        "Post that lunch moved to 12:30 and pit meetings are at the table",
        "Write tonight's recap: our results, top scouts and tomorrow's plan"
    )

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<EventInfoPayload>(payload, "Event Info post")
        return encode(EventInfoPayload(AgentSchedule.text(p.title, 120, "The title"), AgentSchedule.text(p.body, 10_000, "The post"), p.pinned, p.allEvents))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(EventInfoPayload.serializer(), payload)
    private fun currentEvent(session: UserSession) =
        runCatching { AllianceService.getEffectiveSettings(session.teamNumber, session.program).resolvedEventKey() }.getOrDefault("")

    override fun eventKey(payload: JsonObject): String? = null
    override fun title(payload: JsonObject): String = "Event Info: ${decode(payload).title}"
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256("event-info")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val event = currentEvent(session)
        val warnings = buildList {
            if (!p.allEvents && event.isBlank()) add(PreviewWarning("warn", "No current event is set, so the post is shown at every event."))
        }
        return ProposalPreview(
            summary = "Posts \"${p.title}\" to Event Info${if (p.pinned) ", pinned" else ""}",
            counts = mapOf("added" to 1, "changed" to 0, "removed" to 0),
            warnings = warnings,
            view = "document",
            data = buildJsonObject {
                putJsonArray("docs") {
                    add(AgentSchedule.documentBlock(p.title, "Event Info", null, p.body, listOf(
                        "Shown at" to if (p.allEvents || event.isBlank()) "Every event" else event,
                        "Pinned" to if (p.pinned) "Yes" else "No"
                    )))
                }
            }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val created = EventInfoService.create(session.teamNumber, session.program, currentEvent(session), session.username, EventInfoPostRequest(p.title, p.body, p.pinned, p.allEvents))
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeam(session.teamNumber, session.program, listOf("event-info"))
        return buildJsonObject {
            put("postId", created.id)
            put("link", "/event-info")
        }
    }
}

// ======================================================================= team chat (E2)

@Serializable
data class ChatPostPayload(val groupName: String, val content: String)

/** Posts a message to a team chat channel the requester can post in (catalog E2). */
object ChatPostKind : ProposalKind {
    override val id = "chat.post"
    override val label = "Team chat message"
    override val description = "Posts a message to a team chat channel you can post in."
    override val access = AccessRule.TeamChat
    override val icon = "forum"
    override val group = "comms"
    override val features = listOf(FeatureFlags.TEAM_CHAT)
    override val examples = listOf(
        "Tell #scouting the afternoon assignments are up",
        "Announce in general that the pit needs two people at 3pm"
    )

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<ChatPostPayload>(payload, "chat message")
        val group = p.groupName.trim().removePrefix("#").lowercase().replace(Regex("[^a-z0-9_-]"), "").ifBlank { "general" }
        val groups = ChatService.getGroups(session.teamNumber, session.program, session.userId, session.role)
        if (group !in groups) bad("You can't post in #$group. Channels you can post in: ${groups.joinToString(", ") { "#$it" }}.")
        return encode(ChatPostPayload(group, AgentSchedule.text(p.content, 2000, "The message")))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(ChatPostPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = null
    override fun title(payload: JsonObject): String = "Chat: message to #${decode(payload).groupName}"
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256("chat|${decode(payload).groupName}")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        return ProposalPreview(
            summary = "Posts a message to #${p.groupName}",
            counts = mapOf("added" to 1, "changed" to 0, "removed" to 0),
            view = "document",
            data = buildJsonObject {
                putJsonArray("docs") { add(AgentSchedule.documentBlock("#${p.groupName}", "Team chat", null, p.content, listOf("From" to session.username))) }
            }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val message = try {
            ChatService.sendMessage(session.teamNumber, session.program, p.groupName, session.userId, session.username, p.content, session.role)
        } catch (e: IllegalArgumentException) {
            throw com.obsidianscout.auth.ApiException(io.ktor.http.HttpStatusCode.Forbidden, e.message ?: "You can't post in this channel.")
        }
        runCatching { PushNotificationService.sendChatNotification(message) }
        com.obsidianscout.widgets.WidgetPushService.notifyTeam(session.teamNumber, session.program, "chat")
        return buildJsonObject {
            put("messageId", message.id)
            put("link", "/chat?group=${p.groupName}")
        }
    }
}

// ======================================================================= push notifications (E3, B5)

@Serializable
data class PushPayload(
    val title: String,
    val body: String,
    val url: String? = null,
    /** Everyone with one of these roles (SCOUT, ANALYTICS, ADMIN, CUSTOM). */
    val roles: List<String> = emptyList(),
    val userIds: List<String> = emptyList(),
    /** Filled in by the server from roles + userIds: the exact people it goes to. */
    val recipients: List<String> = emptyList()
)

/** Sends a push notification to chosen people or roles on the team (catalog E3, B5). */
object PushNotifyKind : ProposalKind {
    override val id = "notify.push"
    override val label = "Push notification"
    override val description = "Sends a push notification to people or roles on your team, such as a schedule change or a private coaching note."
    override val access = AccessRule.Admin
    override val icon = "notifications_active"
    override val group = "comms"
    override val examples = listOf(
        "Tell all scouts to come to the stands for the playoffs",
        "Send each scout a short private note on their accuracy this event"
    )

    private const val MAX_RECIPIENTS = 300
    private val ROLES = setOf("SCOUT", "ANALYTICS", "ADMIN", "CUSTOM", "SUPERADMIN")

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<PushPayload>(payload, "notification")
        val members = AgentAccess.teamMembers(session.teamNumber, session.program)
        val roles = p.roles.map { it.trim().uppercase() }.onEach { if (it !in ROLES) bad("Unknown role $it.") }.toSet()
        p.userIds.forEach { id -> if (members.none { it.userId == id.trim() }) bad("$id is not on your team.") }
        val ids = (members.filter { it.role.name in roles }.map { it.userId } + p.userIds.map { it.trim() }).distinct()
        if (ids.isEmpty()) bad("The notification has no recipients.")
        if (ids.size > MAX_RECIPIENTS) bad("At most $MAX_RECIPIENTS recipients.")
        return encode(PushPayload(AgentSchedule.text(p.title, 80, "The title"), AgentSchedule.text(p.body, 300, "The message"), cleanUrl(p.url), roles.toList().sorted(), p.userIds.map { it.trim() }.distinct(), ids))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(PushPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = null
    override fun title(payload: JsonObject): String = decode(payload).let { "Notification to ${it.recipients.size}: ${it.title}" }
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256("push")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val members = AgentAccess.teamMembers(session.teamNumber, session.program).associateBy { it.userId }
        val gone = p.recipients.filter { it !in members }
        val warnings = buildList {
            if (gone.isNotEmpty()) add(PreviewWarning("warn", "${gone.size} recipient${if (gone.size == 1) " is" else "s are"} no longer on the team and will be skipped."))
            add(PreviewWarning("info", "People who turned notifications off won't get it."))
        }
        val recipients = p.recipients.mapNotNull { members[it] }.sortedBy { it.username.lowercase() }.map { it.username to it.role.name.lowercase().replaceFirstChar { c -> c.uppercase() } }
        return ProposalPreview(
            summary = "Sends a notification to ${recipients.size} ${if (recipients.size == 1) "person" else "people"}",
            counts = mapOf("added" to recipients.size, "changed" to 0, "removed" to 0),
            warnings = warnings,
            view = "notification",
            data = notificationData("Push notification", p.title, p.body, p.url, recipients)
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val members = AgentAccess.teamMembers(session.teamNumber, session.program).map { it.userId }.toSet()
        val targets = p.recipients.filter { it in members }
        val tag = "agent-${UUID.randomUUID().toString().take(8)}"
        targets.forEach { id ->
            PushNotificationService.sendTypedNotification(UUID.fromString(id), "announcement", p.title, p.body, p.url ?: "/", tag, "Team")
        }
        return buildJsonObject { put("sent", targets.size) }
    }
}

// ======================================================================= scout reminders (A9, G4)

@Serializable
data class ScoutRemindersPayload(
    val eventKey: String,
    val userIds: List<String>,
    /** Extra words added to each reminder. */
    val message: String = ""
)

/** Reminds named scouts about their next scouting assignment (catalog A9, G4). */
object ScoutRemindersKind : ProposalKind {
    override val id = "notify.scouts"
    override val label = "Scout reminders"
    override val description = "Sends named scouts a reminder about their next scouting assignment, with an optional note."
    override val access = AccessRule.AdminOrPage("assignments")
    override val icon = "notification_important"
    override val group = "comms"
    override val examples = listOf(
        "Remind the scouts who are behind on their entries",
        "Nudge everyone scouting in the next 5 matches"
    )

    private data class Next(val label: String, val url: String)

    private fun nextAssignmentsByUser(
        session: UserSession,
        eventKey: String,
        userIds: List<String>,
        schedule: Map<String, SchedMatch>
    ): Map<String, Next> {
        val entityIds = userIds.mapNotNull { runCatching { UUID.fromString(it) }.getOrNull() }.distinct().map { EntityID(it, Users) }
        if (entityIds.isEmpty()) return emptyMap()
        val rows = readTransaction {
            ScoutingAssignments.selectAll().where {
                (ScoutingAssignments.ownerTeamNumber eq session.teamNumber) and
                    (ScoutingAssignments.program eq session.program.uppercase()) and
                    (ScoutingAssignments.eventKey eq eventKey) and
                    (ScoutingAssignments.assignedUserId inList entityIds)
            }.toList()
        }.filter { it[ScoutingAssignments.status].uppercase() == "PENDING" }
        return rows.groupBy { it[ScoutingAssignments.assignedUserId].value.toString() }
            .mapNotNull { (uid, userRows) ->
                val next = userRows
                    .mapNotNull { r -> r[ScoutingAssignments.matchKey]?.lowercase()?.let { schedule[it] }?.takeIf { !it.played }?.let { it to r } }
                    .minWithOrNull(compareBy(AgentSchedule.matchOrder) { it.first })
                    ?: return@mapNotNull null
                val (m, r) = next
                val team = r[ScoutingAssignments.targetTeamNumber]
                uid to Next("${m.label}${team?.let { " · team $it" } ?: ""}", "/scout?matchKey=${m.key}&matchNumber=${m.number ?: ""}${team?.let { "&team=$it" } ?: ""}&event=$eventKey")
            }.toMap()
    }

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<ScoutRemindersPayload>(payload, "reminders")
        val eventKey = cleanEventKey(p.eventKey)
        val members = AgentSchedule.memberNames(session)
        val ids = p.userIds.map { it.trim() }.distinct()
        if (ids.isEmpty()) bad("Pick at least one scout to remind.")
        if (ids.size > 100) bad("At most 100 scouts at once.")
        ids.forEach { if (it !in members) bad("$it is not on your team.") }
        val note = p.message.trim()
        if (note.length > 200) bad("The note is too long (max 200 characters).")
        return encode(ScoutRemindersPayload(eventKey, ids, note))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(ScoutRemindersPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = runCatching { decode(payload).eventKey }.getOrNull()
    override fun title(payload: JsonObject): String = "Reminders: ${decode(payload).userIds.size} scouts"
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256("reminders|${decode(payload).eventKey}")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        val schedule = AgentSchedule.matches(p.eventKey)
        val names = AgentSchedule.memberNames(session)
        val nextByUser = nextAssignmentsByUser(session, p.eventKey, p.userIds, schedule)
        val rows = p.userIds.map { id -> (names[id] ?: "Unknown scout") to nextByUser[id] }
        val none = rows.filter { it.second == null }
        val warnings = buildList {
            if (none.isNotEmpty()) add(PreviewWarning("warn", "No upcoming assignment for ${none.joinToString(", ") { it.first }}; they get the note only."))
        }
        return ProposalPreview(
            summary = "Reminds ${rows.size} scout${if (rows.size == 1) "" else "s"} about their next assignment",
            counts = mapOf("added" to rows.size, "changed" to 0, "removed" to 0),
            warnings = warnings,
            view = "notification",
            data = notificationData("Push notification", "Scouting reminder", listOfNotNull("You are scouting {next}.", p.message.ifBlank { null }).joinToString(" "), null,
                rows.map { (name, next) -> name to (next?.label ?: "No upcoming assignment") })
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val schedule = AgentSchedule.matches(p.eventKey)
        val activeMembers = AgentSchedule.memberNames(session).keys
        val validIds = p.userIds.filter { it in activeMembers }
        val nextByUser = nextAssignmentsByUser(session, p.eventKey, validIds, schedule)
        var sent = 0
        validIds.forEach { id ->
            val uuid = runCatching { UUID.fromString(id) }.getOrNull() ?: return@forEach
            val next = nextByUser[id]
            val body = listOfNotNull(next?.let { "You are scouting ${it.label}." }, p.message.ifBlank { null }).joinToString(" ")
            if (body.isBlank()) return@forEach
            PushNotificationService.sendAssignmentReminder(uuid, "Scouting reminder", body, next?.url ?: "/assignments", "reminder-agent-$id")
            sent++
        }
        return buildJsonObject { put("sent", sent) }
    }
}

// ======================================================================= dashboard banner (E6)

@Serializable
data class BannerPayload(
    val message: String,
    /** info | warning | success | danger */
    val bannerType: String = "info",
    val details: String = "",
    val isDismissible: Boolean = true,
    val showOnLogin: Boolean = false
)

/** Shows a banner to the team (catalog E6). */
object BannerKind : ProposalKind {
    override val id = "banner.create"
    override val label = "Team banner"
    override val description = "Shows a banner at the top of the site for everyone on your team."
    override val access = AccessRule.AdminOrPage("banners")
    override val icon = "flag"
    override val group = "comms"
    override val examples = listOf(
        "Put up a banner that the scouting form changed this morning",
        "Warn everyone that the Wi-Fi in the stands is down, save entries offline"
    )

    private val TYPES = setOf("info", "warning", "success", "danger")

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<BannerPayload>(payload, "banner")
        val type = p.bannerType.trim().lowercase().let { if (it == "error") "danger" else it }
        if (type !in TYPES) bad("Banner type must be info, warning, success or danger.")
        val details = p.details.trim()
        if (details.length > 2000) bad("The details are too long (max 2000 characters).")
        return encode(BannerPayload(AgentSchedule.text(p.message, 300, "The banner text"), type, details, p.isDismissible, p.showOnLogin))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(BannerPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = null
    override fun title(payload: JsonObject): String = "Banner: ${decode(payload).message.take(60)}"
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256("banner")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        return ProposalPreview(
            summary = "Shows a ${p.bannerType} banner to team ${session.teamNumber}",
            counts = mapOf("added" to 1, "changed" to 0, "removed" to 0),
            view = "document",
            data = buildJsonObject {
                put("banner", p.bannerType)
                putJsonArray("docs") {
                    add(AgentSchedule.documentBlock(p.message, "Team banner", null, p.details.ifBlank { p.message }, listOf(
                        "Type" to p.bannerType,
                        "Can be dismissed" to if (p.isDismissible) "Yes" else "No",
                        "On the sign-in page" to if (p.showOnLogin) "Yes" else "No"
                    ), format = "text"))
                }
            }
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val created = BannerService.create(BannerCreateRequest(
            teamNumber = session.teamNumber, program = session.program, message = p.message, bannerType = p.bannerType,
            isDismissible = p.isDismissible, isExpandable = p.details.isNotBlank(), expandableMessage = p.details, showOnLogin = p.showOnLogin, isActive = true
        ), defaultProgram = session.program)
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("banners"))
        return buildJsonObject {
            put("bannerId", created.id)
            put("link", "/admin-settings")
        }
    }
}

// ======================================================================= Slack post (E4)

@Serializable
data class SlackPostPayload(val channel: String, val text: String, val channelId: String = "", val channelName: String = "")

/** Posts a message to a channel in the team's connected Slack workspace (catalog E4). */
object SlackPostKind : ProposalKind {
    override val id = "slack.post"
    override val label = "Slack message"
    override val description = "Posts a message to a channel in your team's connected Slack workspace."
    override val access = AccessRule.AdminOrPage("admin-settings")
    override val icon = "send"
    override val group = "comms"
    override val examples = listOf("Post today's schedule changes in our Slack #scouting channel")

    private fun record(session: UserSession) =
        SlackIntegrationService.load(session.teamNumber, session.program)?.takeIf { it.ready } ?: bad("Slack isn't connected for your team (Admin Settings > Slack).")

    override fun normalize(session: UserSession, payload: JsonObject): JsonObject {
        val p = decodeStrict<SlackPostPayload>(payload, "Slack message")
        val rec = record(session)
        val wanted = p.channel.trim().removePrefix("#").lowercase()
        if (wanted.isBlank()) bad("Pick a Slack channel.")
        val channels = runBlocking(Dispatchers.IO) { SlackApiClient.channels(rec.botToken) }
        val ch = channels.firstOrNull { it.id.equals(wanted, true) || it.name.equals(wanted, true) }
            ?: bad("No Slack channel called #$wanted. Channels: ${channels.take(30).joinToString(", ") { "#" + it.name }}.")
        return encode(SlackPostPayload(ch.id, AgentSchedule.text(p.text, 3000, "The message"), ch.id, ch.name))
    }

    private fun decode(payload: JsonObject) = strictJson.decodeFromJsonElement(SlackPostPayload.serializer(), payload)

    override fun eventKey(payload: JsonObject): String? = null
    override fun title(payload: JsonObject): String = "Slack: message to #${decode(payload).channelName}"
    override fun fingerprint(session: UserSession, payload: JsonObject): String = sha256("slack|${decode(payload).channelId}")

    override fun preview(session: UserSession, payload: JsonObject): ProposalPreview {
        val p = decode(payload)
        return ProposalPreview(
            summary = "Posts a message to #${p.channelName} in Slack",
            counts = mapOf("added" to 1, "changed" to 0, "removed" to 0),
            view = "notification",
            data = notificationData("Slack #${p.channelName}", "ObsidianScout", p.text, null, emptyList())
        )
    }

    override fun apply(session: UserSession, payload: JsonObject): JsonObject {
        val p = decode(payload)
        val rec = record(session)
        runBlocking(Dispatchers.IO) {
            runCatching { SlackApiClient.join(rec.botToken, p.channelId) }
            try {
                SlackApiClient.call(rec.botToken, "chat.postMessage", mapOf("channel" to p.channelId, "text" to p.text))
            } catch (e: Exception) {
                throw com.obsidianscout.auth.ApiException(io.ktor.http.HttpStatusCode.BadGateway, "Slack refused the message: ${e.message}")
            }
        }
        return buildJsonObject { put("channel", p.channelName) }
    }

}
