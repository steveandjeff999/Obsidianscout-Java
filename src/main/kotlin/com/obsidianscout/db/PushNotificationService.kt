package com.obsidianscout.db

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.config.AppConfigLoader
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.routes.ChatMessageDto
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import nl.martijndwars.webpush.Notification
import nl.martijndwars.webpush.PushService
import nl.martijndwars.webpush.Subscription
import nl.martijndwars.webpush.Encoding
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.core.innerJoin
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import com.obsidianscout.db.readTransaction
import java.security.Security
import java.util.UUID
import org.bouncycastle.jce.provider.BouncyCastleProvider

private val consoleLog = org.slf4j.LoggerFactory.getLogger("com.obsidianscout.db.PushNotificationService")


@Serializable
data class PushPayload(
    val title: String,
    val body: String,
    val tag: String,
    val data: PushPayloadData
)

@Serializable
data class PushPayloadData(
    val url: String,
    val groupName: String
)

data class TargetUserNotification(
    val username: String,
    val preference: String,
    val endpoint: String,
    val subscription: Subscription
)

object PushNotificationService {
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var pushServiceInstance: PushService? = null

    init {
        // Ensure Bouncy Castle is registered
        if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) == null) {
            Security.addProvider(BouncyCastleProvider())
        }
    }

    private fun getPushService(): PushService {
        if (pushServiceInstance == null) {
            val appConfig = AppConfigLoader.load()
            pushServiceInstance = PushService(
                appConfig.vapid.publicKey,
                appConfig.vapid.privateKey,
                appConfig.vapid.subject
            )
        }
        return pushServiceInstance!!
    }

    fun sendChatNotification(message: ChatMessageDto) {
        scope.launch {
            try {
                // 1. Find all users in the same team and program except the sender
                val senderUuid = runCatching { UUID.fromString(message.userId) }.getOrNull()
                val targetUsers = readTransaction {
                    val q = (PushSubscriptions innerJoin Users).selectAll()
                    val filtered = if (senderUuid != null) {
                        q.where { (Users.teamNumber eq message.teamNumber) and (Users.program eq message.program) and (Users.id neq senderUuid) }
                    } else {
                        q.where { (Users.teamNumber eq message.teamNumber) and (Users.program eq message.program) }
                    }
                    filtered.map { row ->
                            TargetUserNotification(
                                username = row[Users.username],
                                preference = row[Users.notificationPreference],
                                endpoint = row[PushSubscriptions.endpoint],
                                subscription = Subscription(
                                    row[PushSubscriptions.endpoint],
                                    Subscription.Keys(row[PushSubscriptions.p256dh], row[PushSubscriptions.auth])
                                )
                            )
                        }
                }

                // 2. Dispatch to FCM devices for team users in the same program
                val fcmTargetUserUuids = readTransaction {
                    val q = Users.selectAll()
                    val filtered = if (senderUuid != null) {
                        q.where { (Users.teamNumber eq message.teamNumber) and (Users.program eq message.program) and (Users.id neq senderUuid) }
                    } else {
                        q.where { (Users.teamNumber eq message.teamNumber) and (Users.program eq message.program) }
                    }
                    filtered.map { row ->
                        val username = row[Users.username]
                        val pref = row[Users.notificationPreference]
                        val isMentioned = message.content.contains("@$username", ignoreCase = true) ||
                                          message.content.contains("@everyone", ignoreCase = true) ||
                                          message.content.contains("@channel", ignoreCase = true)
                        if (pref == "none" || (pref == "mentions" && !isMentioned)) {
                            null
                        } else {
                            row[Users.id].value
                        }
                    }.filterNotNull()
                }

                if (fcmTargetUserUuids.isNotEmpty()) {
                    val truncatedContent = if (message.content.length > 100) {
                        message.content.take(97) + "..."
                    } else {
                        message.content
                    }
                    val defaultTitle = "New message in #${message.groupName}"
                    val defaultBody = "${message.username}: $truncatedContent"
                    FcmService.sendNotificationToUsers(
                        targetUserUuids = fcmTargetUserUuids,
                        title = defaultTitle,
                        body = defaultBody,
                        groupName = message.groupName,
                        url = "/chat?group=${message.groupName}"
                    )
                    NotificationWebSocketManager.broadcastChatNotification(
                        targetUserIds = fcmTargetUserUuids.map { it.toString() },
                        groupName = message.groupName,
                        title = defaultTitle,
                        body = defaultBody,
                        senderUsername = message.username
                    )
                }

                if (targetUsers.isEmpty()) return@launch

                val pushService = getPushService()

                for (target in targetUsers) {
                    // Skip if user disabled notifications completely
                    if (target.preference == "none") {
                        continue
                    }

                    val isMentioned = message.content.contains("@${target.username}", ignoreCase = true) ||
                                      message.content.contains("@everyone", ignoreCase = true) ||
                                      message.content.contains("@channel", ignoreCase = true)

                    // Skip if user only wants mentions and is not mentioned
                    if (target.preference == "mentions" && !isMentioned) {
                        continue
                    }

                    val title = if (isMentioned) {
                        "Mentioned in #${message.groupName}"
                    } else {
                        "New message in #${message.groupName}"
                    }

                    // Truncate message content if it is long
                    val truncatedContent = if (message.content.length > 100) {
                        message.content.take(97) + "..."
                    } else {
                        message.content
                    }
                    val body = "${message.username}: $truncatedContent"

                    val payload = JsonSupport.json.encodeToString(
                        PushPayload(
                            title = title,
                            body = body,
                            tag = "chat-${message.groupName}",
                            data = PushPayloadData(
                                url = "/chat",
                                groupName = message.groupName
                            )
                        )
                    )

                    try {
                        val notification = Notification(target.subscription, payload)
                        val response = pushService.send(notification, Encoding.AES128GCM)
                        val statusCode = response.statusLine.statusCode
                        if (statusCode == 410 || statusCode == 404) {
                            consoleLog.info("[Push] Subscription expired or invalid (HTTP $statusCode). Deleting: ${target.endpoint}")
                            transaction {
                                PushSubscriptions.deleteWhere { PushSubscriptions.endpoint eq target.endpoint }
                            }
                        }
                    } catch (e: Exception) {
                        consoleLog.error("[Push] Failed to send push to ${target.endpoint}: ${e.message}")
                    }
                }
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }
    }

    fun sendAssignmentReminder(
        userId: UUID,
        title: String,
        body: String,
        url: String,
        tag: String
    ) = sendSystemNotification(userId, title, body, url, tag, "Assignments")

    /** A system notification to one user: FCM to the app, a socket message to open pages, and Web Push to browsers. */
    fun sendSystemNotification(
        userId: UUID,
        title: String,
        body: String,
        url: String,
        tag: String,
        groupName: String
    ) {
        scope.launch {
            try {
                // Dispatch via FCM
                FcmService.sendNotificationToUsers(
                    targetUserUuids = listOf(userId),
                    title = title,
                    body = body,
                    groupName = groupName,
                    url = url
                )
                NotificationWebSocketManager.broadcastChatNotification(
                    targetUserIds = listOf(userId.toString()),
                    groupName = groupName,
                    title = title,
                    body = body,
                    senderUsername = "ObsidianScout System"
                )
                sendWebPush(userId, title, body, url, tag, groupName)
            } catch (e: Exception) {
                consoleLog.error("[Push] Error dispatching $groupName notification: ${e.message}")
            }
        }
    }

    /**
     * A notification about something other than chat: FCM with [type] in its data (so the app can open the right
     * screen instead of Chat), [socketPayload] to this user's open pages on this node, and Web Push to browsers.
     */
    fun sendTypedNotification(
        userId: UUID,
        type: String,
        title: String,
        body: String,
        url: String,
        tag: String,
        groupName: String,
        extraData: Map<String, String> = emptyMap(),
        socketPayload: String? = null
    ) {
        scope.launch {
            try {
                FcmService.sendNotificationToUsers(
                    targetUserUuids = listOf(userId),
                    title = title,
                    body = body,
                    groupName = groupName,
                    url = url,
                    extraData = extraData + ("type" to type)
                )
                if (socketPayload != null) NotificationWebSocketManager.sendToUser(userId.toString(), socketPayload)
                sendWebPush(userId, title, body, url, tag, groupName)
            } catch (e: Exception) {
                consoleLog.error("[Push] Error dispatching $type notification: ${e.message}")
            }
        }
    }

    private fun sendWebPush(userId: UUID, title: String, body: String, url: String, tag: String, groupName: String) {
        val subscriptions = readTransaction {
            (PushSubscriptions innerJoin Users).selectAll().where {
                (Users.id eq userId) and (Users.notificationPreference neq "none")
            }.map { row ->
                Subscription(
                    row[PushSubscriptions.endpoint],
                    Subscription.Keys(row[PushSubscriptions.p256dh], row[PushSubscriptions.auth])
                )
            }
        }
        if (subscriptions.isEmpty()) return
        val pushService = getPushService()
        val payload = JsonSupport.json.encodeToString(
            PushPayload(title = title, body = body, tag = tag, data = PushPayloadData(url = url, groupName = groupName))
        )
        for (sub in subscriptions) {
            try {
                val response = pushService.send(Notification(sub, payload), Encoding.AES128GCM)
                val statusCode = response.statusLine.statusCode
                if (statusCode == 410 || statusCode == 404) {
                    transaction { PushSubscriptions.deleteWhere { PushSubscriptions.endpoint eq sub.endpoint } }
                }
            } catch (e: Exception) {
                consoleLog.error("[Push] Failed to send $groupName notification to ${sub.endpoint}: ${e.message}")
            }
        }
    }

    /**
     * System push for a Slack banner whose channel rule asked for it: FCM to the app, Web Push to browsers.
     * Called only by the node that stored the notification, so each user gets one push.
     */
    fun sendSlackNotification(notification: com.obsidianscout.slack.SlackIntegrationService.StoredNotification) {
        scope.launch {
            try {
                val userUuids = notification.targets.keys.mapNotNull { runCatching { UUID.fromString(it) }.getOrNull() }
                if (userUuids.isEmpty()) return@launch
                val channel = if (notification.channelName.startsWith("#")) notification.channelName else "#${notification.channelName}"
                val title = "$channel · ${notification.authorName}"
                val body = if (notification.text.length > 180) notification.text.take(177) + "..." else notification.text

                FcmService.sendNotificationToUsers(
                    targetUserUuids = userUuids,
                    title = title,
                    body = body,
                    groupName = "Slack",
                    url = notification.permalink,
                    extraData = mapOf("type" to "slack", "slackNotificationId" to notification.id)
                )

                val subscriptions = readTransaction {
                    PushSubscriptions.selectAll().where { PushSubscriptions.userId inList userUuids }.map { row ->
                        Subscription(
                            row[PushSubscriptions.endpoint],
                            Subscription.Keys(row[PushSubscriptions.p256dh], row[PushSubscriptions.auth])
                        )
                    }
                }
                if (subscriptions.isEmpty()) return@launch
                val payload = JsonSupport.json.encodeToString(
                    PushPayload(
                        title = title,
                        body = body,
                        tag = "slack-${notification.id}",
                        data = PushPayloadData(url = notification.permalink.ifBlank { "/" }, groupName = "Slack")
                    )
                )
                val pushService = getPushService()
                for (sub in subscriptions) {
                    try {
                        val response = pushService.send(Notification(sub, payload), Encoding.AES128GCM)
                        val statusCode = response.statusLine.statusCode
                        if (statusCode == 410 || statusCode == 404) {
                            transaction { PushSubscriptions.deleteWhere { PushSubscriptions.endpoint eq sub.endpoint } }
                        }
                    } catch (e: Exception) {
                        consoleLog.error("[Push] Failed to send Slack push to ${sub.endpoint}: ${e.message}")
                    }
                }
            } catch (e: Exception) {
                consoleLog.error("[Push] Error dispatching Slack notification: ${e.message}")
            }
        }
    }
}
