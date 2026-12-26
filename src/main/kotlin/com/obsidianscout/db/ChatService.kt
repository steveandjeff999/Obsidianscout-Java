package com.obsidianscout.db

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.auth.UserRole
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.routes.ChatMessageDto
import com.obsidianscout.routes.ChatGroupDetailsDto
import com.obsidianscout.routes.UnreadStatusDto
import com.obsidianscout.routes.GroupUnreadStatus
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import org.jetbrains.exposed.v1.core.ResultRow
import org.jetbrains.exposed.v1.core.Op
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.or
import org.jetbrains.exposed.v1.core.lowerCase
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import org.jetbrains.exposed.v1.core.innerJoin
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID
import org.jetbrains.exposed.v1.core.dao.id.EntityID

object ChatService {

    fun canUserAccessGroup(allowedRolesJson: String, allowedUserIdsJson: String, userId: String, userRole: UserRole): Boolean {
        if (userRole == UserRole.SUPERADMIN) {
            return true
        }
        val allowedRoles: List<String> = try {
            JsonSupport.json.decodeFromString(allowedRolesJson)
        } catch (_: Exception) {
            emptyList()
        }
        val allowedUserIds: List<String> = try {
            JsonSupport.json.decodeFromString(allowedUserIdsJson)
        } catch (_: Exception) {
            emptyList()
        }

        // If no roles or users are specified, the channel is public to all team members
        if (allowedRoles.isEmpty() && allowedUserIds.isEmpty()) {
            return true
        }

        if (allowedRoles.contains(userRole.name)) {
            return true
        }

        if (allowedUserIds.contains(userId)) {
            return true
        }

        return false
    }

    private fun ensureDefaultGroup(teamNumber: Int, program: String = "FRC") {
        val existing = ChatGroups.selectAll().where {
            (ChatGroups.teamNumber eq teamNumber) and (ChatGroups.program eq program)
        }.firstOrNull()
        if (existing == null) {
            val messageGroups = ChatMessages.select(ChatMessages.groupName)
                .where { (ChatMessages.teamNumber eq teamNumber) and (ChatMessages.program eq program) }
                .withDistinct()
                .map { it[ChatMessages.groupName] }

            if (messageGroups.isNotEmpty()) {
                messageGroups.forEach { grp ->
                    ChatGroups.insert {
                        it[ChatGroups.teamNumber] = teamNumber
                        it[ChatGroups.program] = program
                        it[ChatGroups.groupName] = grp
                        it[ChatGroups.createdAt] = Instant.now()
                        it[ChatGroups.allowedRoles] = "[]"
                        it[ChatGroups.allowedUserIds] = "[]"
                    }
                }
            } else {
                ChatGroups.insert {
                    it[ChatGroups.teamNumber] = teamNumber
                    it[ChatGroups.program] = program
                    it[ChatGroups.groupName] = "general"
                    it[ChatGroups.createdAt] = Instant.now()
                    it[ChatGroups.allowedRoles] = "[]"
                    it[ChatGroups.allowedUserIds] = "[]"
                }
            }
        }
    }

    /**
     * Chat messages reference the sender's picture by URL (served by GET /api/users/{id}/avatar)
     * instead of embedding the image in every message. The version changes when the picture does.
     * Only a data URL can be served from there; anything else (a migrated path, say) is already a reference.
     */
    internal fun avatarUrl(userId: UUID, picture: String?): String? =
        picture?.takeIf { it.isNotBlank() }?.let {
            if (it.startsWith("data:") || it.startsWith(com.obsidianscout.blob.BlobService.REF_PREFIX)) "/api/users/$userId/avatar?v=${Integer.toHexString(it.hashCode())}" else it
        }

    /** userId -> (picture length, avatar URL), so a picture (up to 1 MB) is only read again when its length changes. */
    private val avatarUrlCache = java.util.concurrent.ConcurrentHashMap<UUID, Pair<Int, String?>>()

    /** Call when a user's picture changes on this node; other nodes notice through the length check. */
    fun forgetAvatar(userId: UUID) {
        avatarUrlCache.remove(userId)
    }

    /**
     * Avatar URLs for [userIds]. Reads only each picture's length, and loads the picture itself only for users whose
     * length differs from the cached one. Must run inside a transaction.
     */
    internal fun avatarUrls(userIds: Collection<UUID>): Map<UUID, String?> {
        if (userIds.isEmpty()) return emptyMap()
        val pictureLength = Users.profilePicture.charLength()
        val lengths = Users.select(Users.id, pictureLength)
            .where { Users.id inList userIds.distinct() }
            .associate { it[Users.id].value to (it[pictureLength] ?: 0) }
        val stale = lengths.filter { (id, len) -> avatarUrlCache[id]?.first != len }.keys
        if (stale.isNotEmpty()) {
            Users.select(Users.id, Users.profilePicture)
                .where { Users.id inList stale }
                .forEach { row ->
                    val id = row[Users.id].value
                    avatarUrlCache[id] = lengths.getValue(id) to avatarUrl(id, row[Users.profilePicture])
                }
        }
        return lengths.keys.associateWith { avatarUrlCache[it]?.second }
    }

    fun getMessages(teamNumber: Int, program: String = "FRC", groupName: String, userId: String, userRole: UserRole, limit: Int = 200): List<ChatMessageDto> = readTransaction {
        ensureDefaultGroup(teamNumber, program)
        val sanitized = groupName.lowercase().replace(Regex("[^a-z0-9_-]"), "").trim().ifEmpty { "general" }
        val groupRow = ChatGroups.selectAll().where {
            (ChatGroups.teamNumber eq teamNumber) and (ChatGroups.program eq program) and (ChatGroups.groupName eq sanitized)
        }.firstOrNull()

        if (groupRow != null) {
            val allowedRolesJson = groupRow[ChatGroups.allowedRoles]
            val allowedUserIdsJson = groupRow[ChatGroups.allowedUserIds]
            if (!canUserAccessGroup(allowedRolesJson, allowedUserIdsJson, userId, userRole)) {
                throw IllegalArgumentException("You do not have permission to view channel #$sanitized")
            }
        }

        val rows = (ChatMessages innerJoin Users)
            .select(
                ChatMessages.id,
                ChatMessages.teamNumber,
                ChatMessages.program,
                ChatMessages.groupName,
                ChatMessages.userId,
                ChatMessages.username,
                ChatMessages.content,
                ChatMessages.createdAt,
                ChatMessages.reactionsJson,
                ChatMessages.isEdited,
                ChatMessages.isHidden,
                ChatMessages.updatedAt
            )
            .where {
                (ChatMessages.teamNumber eq teamNumber) and
                (ChatMessages.program eq program) and
                (ChatMessages.groupName eq sanitized) and
                visibleTo(userRole)
            }
            .orderBy(ChatMessages.createdAt to SortOrder.DESC)
            .limit(limit)
            .toList()
        // One picture per sender instead of one copy per message.
        val avatars = avatarUrls(rows.map { it[ChatMessages.userId].value })

        rows
            .map { row ->
                val reactionsJsonStr = row[ChatMessages.reactionsJson]
                val parsedReactions: Map<String, List<String>> = try {
                    JsonSupport.json.decodeFromString(reactionsJsonStr)
                } catch (e: Exception) {
                    emptyMap()
                }

                ChatMessageDto(
                    id = row[ChatMessages.id].value.toString(),
                    teamNumber = row[ChatMessages.teamNumber],
                    groupName = row[ChatMessages.groupName],
                    userId = row[ChatMessages.userId].value.toString(),
                    username = row[ChatMessages.username],
                    content = row[ChatMessages.content],
                    createdAt = row[ChatMessages.createdAt].toString(),
                    reactions = parsedReactions,
                    profilePicture = avatars[row[ChatMessages.userId].value],
                    isEdited = row[ChatMessages.isEdited],
            isHidden = row[ChatMessages.isHidden],
                    updatedAt = row[ChatMessages.updatedAt]?.toString(),
                    program = row[ChatMessages.program]
                )
            }
            .reversed()
    }

    fun getGroups(teamNumber: Int, program: String = "FRC", userId: String, userRole: UserRole): List<String> = readTransaction {
        ensureDefaultGroup(teamNumber, program)
        val allGroups = ChatGroups.selectAll()
            .where { (ChatGroups.teamNumber eq teamNumber) and (ChatGroups.program eq program) }
            .mapNotNull { row ->
                val groupName = row[ChatGroups.groupName]
                val allowedRolesJson = row[ChatGroups.allowedRoles]
                val allowedUserIdsJson = row[ChatGroups.allowedUserIds]
                if (canUserAccessGroup(allowedRolesJson, allowedUserIdsJson, userId, userRole)) {
                    groupName
                } else null
            }

        if (allGroups.isEmpty()) {
            listOf("general")
        } else {
            allGroups.distinct().sorted()
        }
    }

    fun getAllGroupDetails(teamNumber: Int, program: String = "FRC", userId: String, userRole: UserRole): List<ChatGroupDetailsDto> = readTransaction {
        ensureDefaultGroup(teamNumber, program)
        val allGroups = ChatGroups.selectAll().where {
            (ChatGroups.teamNumber eq teamNumber) and (ChatGroups.program eq program)
        }
        val isAdmin = userRole == UserRole.ADMIN || userRole == UserRole.SUPERADMIN

        allGroups.mapNotNull { row ->
            val groupName = row[ChatGroups.groupName]
            val allowedRolesJson = row[ChatGroups.allowedRoles]
            val allowedUserIdsJson = row[ChatGroups.allowedUserIds]

            if (isAdmin || canUserAccessGroup(allowedRolesJson, allowedUserIdsJson, userId, userRole)) {
                val roles: List<String> = try { JsonSupport.json.decodeFromString(allowedRolesJson) } catch (_: Exception) { emptyList() }
                val userIds: List<String> = try { JsonSupport.json.decodeFromString(allowedUserIdsJson) } catch (_: Exception) { emptyList() }

                ChatGroupDetailsDto(
                    groupName = groupName,
                    isDefault = (groupName == "general"),
                    allowedRoles = roles,
                    allowedUserIds = userIds,
                    createdByUserId = row[ChatGroups.createdByUserId]?.value?.toString(),
                    createdAt = row[ChatGroups.createdAt].toString()
                )
            } else null
        }.sortedBy { it.groupName }
    }

    fun getGroupDetails(teamNumber: Int, program: String = "FRC", groupName: String, userId: String, userRole: UserRole): ChatGroupDetailsDto? = readTransaction {
        ensureDefaultGroup(teamNumber, program)
        val sanitized = groupName.lowercase().replace(Regex("[^a-z0-9_-]"), "").trim()
        val row = ChatGroups.selectAll().where {
            (ChatGroups.teamNumber eq teamNumber) and (ChatGroups.program eq program) and (ChatGroups.groupName eq sanitized)
        }.firstOrNull() ?: return@readTransaction null

        val allowedRolesJson = row[ChatGroups.allowedRoles]
        val allowedUserIdsJson = row[ChatGroups.allowedUserIds]
        val isAdmin = userRole == UserRole.ADMIN || userRole == UserRole.SUPERADMIN

        if (!isAdmin && !canUserAccessGroup(allowedRolesJson, allowedUserIdsJson, userId, userRole)) {
            throw IllegalArgumentException("You do not have permission to view channel #$sanitized")
        }

        val roles: List<String> = try { JsonSupport.json.decodeFromString(allowedRolesJson) } catch (_: Exception) { emptyList() }
        val userIds: List<String> = try { JsonSupport.json.decodeFromString(allowedUserIdsJson) } catch (_: Exception) { emptyList() }

        ChatGroupDetailsDto(
            groupName = row[ChatGroups.groupName],
            isDefault = (row[ChatGroups.groupName] == "general"),
            allowedRoles = roles,
            allowedUserIds = userIds,
            createdByUserId = row[ChatGroups.createdByUserId]?.value?.toString(),
            createdAt = row[ChatGroups.createdAt].toString()
        )
    }

    fun createGroup(
        teamNumber: Int,
        program: String = "FRC",
        groupName: String,
        userId: String? = null,
        allowedRoles: List<String> = emptyList(),
        allowedUserIds: List<String> = emptyList()
    ): Boolean = transaction {
        val sanitized = groupName.lowercase().replace(Regex("[^a-z0-9_-]"), "").trim()
        if (sanitized.isEmpty()) return@transaction false
        val userUuid = userId?.let { runCatching { UUID.fromString(it) }.getOrNull() }

        val hasAdminRole = allowedRoles.contains("ADMIN") || allowedRoles.contains("SUPERADMIN")
        val hasAdminUser = if (!hasAdminRole && allowedUserIds.isNotEmpty()) {
            val userUuids = allowedUserIds.mapNotNull { runCatching { UUID.fromString(it) }.getOrNull() }
            if (userUuids.isNotEmpty()) {
                Users.selectAll().where {
                    (Users.teamNumber eq teamNumber) and
                    (Users.program eq program) and
                    (Users.id inList userUuids) and
                    ((Users.role eq UserRole.ADMIN.name) or (Users.role eq UserRole.SUPERADMIN.name))
                }.count() > 0
            } else false
        } else false

        if ((allowedRoles.isNotEmpty() || allowedUserIds.isNotEmpty()) && !hasAdminRole && !hasAdminUser) {
            throw IllegalArgumentException("A channel must include either the Admin role or at least one Admin team member.")
        }

        val existing = ChatGroups.selectAll().where {
            (ChatGroups.teamNumber eq teamNumber) and (ChatGroups.program eq program) and (ChatGroups.groupName eq sanitized)
        }.firstOrNull()

        val rolesJson = JsonSupport.json.encodeToString(allowedRoles)
        val usersJson = JsonSupport.json.encodeToString(allowedUserIds)

        if (existing == null) {
            ChatGroups.insert {
                it[ChatGroups.teamNumber] = teamNumber
                it[ChatGroups.program] = program
                it[ChatGroups.groupName] = sanitized
                it[ChatGroups.createdByUserId] = userUuid?.let { u -> EntityID(u, Users) }
                it[ChatGroups.createdAt] = Instant.now()
                it[ChatGroups.allowedRoles] = rolesJson
                it[ChatGroups.allowedUserIds] = usersJson
            }
        }
        true
    }

    fun updateGroupPermissions(
        teamNumber: Int,
        program: String = "FRC",
        groupName: String,
        allowedRoles: List<String>,
        allowedUserIds: List<String>,
        userRole: UserRole
    ): Boolean = transaction {
        val isAdmin = userRole == UserRole.ADMIN || userRole == UserRole.SUPERADMIN
        if (!isAdmin) {
            throw IllegalArgumentException("Only administrators can update channel permissions")
        }

        val sanitized = groupName.lowercase().replace(Regex("[^a-z0-9_-]"), "").trim()
        if (sanitized.isEmpty()) return@transaction false

        ensureDefaultGroup(teamNumber, program)

        val hasAdminRole = allowedRoles.contains("ADMIN") || allowedRoles.contains("SUPERADMIN")
        val hasAdminUser = if (!hasAdminRole && allowedUserIds.isNotEmpty()) {
            val userUuids = allowedUserIds.mapNotNull { runCatching { UUID.fromString(it) }.getOrNull() }
            if (userUuids.isNotEmpty()) {
                Users.selectAll().where {
                    (Users.teamNumber eq teamNumber) and
                    (Users.program eq program) and
                    (Users.id inList userUuids) and
                    ((Users.role eq UserRole.ADMIN.name) or (Users.role eq UserRole.SUPERADMIN.name))
                }.count() > 0
            } else false
        } else false

        if ((allowedRoles.isNotEmpty() || allowedUserIds.isNotEmpty()) && !hasAdminRole && !hasAdminUser) {
            throw IllegalArgumentException("A channel must include either the Admin role or at least one Admin team member.")
        }

        val rolesJson = JsonSupport.json.encodeToString(allowedRoles)
        val usersJson = JsonSupport.json.encodeToString(allowedUserIds)

        val updated = ChatGroups.update({
            (ChatGroups.teamNumber eq teamNumber) and
            (ChatGroups.program eq program) and
            (ChatGroups.groupName eq sanitized)
        }) {
            it[ChatGroups.allowedRoles] = rolesJson
            it[ChatGroups.allowedUserIds] = usersJson
        }

        if (updated == 0) {
            ChatGroups.insert {
                it[ChatGroups.teamNumber] = teamNumber
                it[ChatGroups.program] = program
                it[ChatGroups.groupName] = sanitized
                it[ChatGroups.createdAt] = Instant.now()
                it[ChatGroups.allowedRoles] = rolesJson
                it[ChatGroups.allowedUserIds] = usersJson
            }
        }
        true
    }

    fun clearGroupMessages(teamNumber: Int, program: String = "FRC", groupName: String, userRole: UserRole): Boolean = transaction {
        val isAdmin = userRole == UserRole.ADMIN || userRole == UserRole.SUPERADMIN
        if (!isAdmin) {
            throw IllegalArgumentException("Only administrators can clear channel messages")
        }

        val sanitized = groupName.lowercase().replace(Regex("[^a-z0-9_-]"), "").trim()
        if (sanitized.isEmpty()) return@transaction false

        ChatMessages.deleteWhere {
            (ChatMessages.teamNumber eq teamNumber) and
            (ChatMessages.program eq program) and
            (ChatMessages.groupName eq sanitized)
        }

        val teamUserIds = Users.select(Users.id).where {
            (Users.teamNumber eq teamNumber) and (Users.program eq program)
        }.map { it[Users.id] }
        if (teamUserIds.isNotEmpty()) {
            UserChatLastRead.deleteWhere {
                (UserChatLastRead.groupName eq sanitized) and (UserChatLastRead.userId inList teamUserIds)
            }
        }

        true
    }

    fun deleteGroup(teamNumber: Int, program: String = "FRC", groupName: String, userRole: UserRole): Boolean = transaction {
        val sanitized = groupName.lowercase().replace(Regex("[^a-z0-9_-]"), "").trim()
        if (sanitized.isEmpty()) {
            throw IllegalArgumentException("Invalid channel name")
        }

        val isAdmin = userRole == UserRole.ADMIN || userRole == UserRole.SUPERADMIN
        if (!isAdmin) {
            throw IllegalArgumentException("Only administrators can delete channels")
        }

        ensureDefaultGroup(teamNumber, program)

        val existingGroups = ChatGroups.selectAll().where {
            (ChatGroups.teamNumber eq teamNumber) and (ChatGroups.program eq program)
        }.map { it[ChatGroups.groupName] }
        if (existingGroups.size <= 1) {
            throw IllegalArgumentException("Cannot delete the only remaining channel. At least one channel must exist.")
        }

        ChatGroups.deleteWhere {
            (ChatGroups.teamNumber eq teamNumber) and
            (ChatGroups.program eq program) and
            (ChatGroups.groupName eq sanitized)
        }

        ChatMessages.deleteWhere {
            (ChatMessages.teamNumber eq teamNumber) and
            (ChatMessages.program eq program) and
            (ChatMessages.groupName eq sanitized)
        }

        val teamUserIds = Users.select(Users.id).where {
            (Users.teamNumber eq teamNumber) and (Users.program eq program)
        }.map { it[Users.id] }
        if (teamUserIds.isNotEmpty()) {
            UserChatLastRead.deleteWhere {
                (UserChatLastRead.groupName eq sanitized) and (UserChatLastRead.userId inList teamUserIds)
            }
        }

        true
    }

    fun sendMessage(
        teamNumber: Int,
        program: String = "FRC",
        groupName: String,
        userId: String,
        username: String,
        content: String,
        userRole: UserRole
    ): ChatMessageDto = transaction {
        val userUuid = UUID.fromString(userId)
        val sanitizedGroup = groupName.lowercase().replace(Regex("[^a-z0-9_-]"), "").trim().ifEmpty { "general" }

        ensureDefaultGroup(teamNumber, program)

        val groupRow = ChatGroups.selectAll().where {
            (ChatGroups.teamNumber eq teamNumber) and
            (ChatGroups.program eq program) and
            (ChatGroups.groupName eq sanitizedGroup)
        }.firstOrNull()

        if (groupRow != null) {
            val allowedRolesJson = groupRow[ChatGroups.allowedRoles]
            val allowedUserIdsJson = groupRow[ChatGroups.allowedUserIds]
            if (!canUserAccessGroup(allowedRolesJson, allowedUserIdsJson, userId, userRole)) {
                throw IllegalArgumentException("You do not have permission to post in channel #$sanitizedGroup")
            }
        } else {
            createGroup(teamNumber, program, sanitizedGroup, userId)
        }

        val id = ChatMessages.insertAndGetId {
            it[ChatMessages.teamNumber] = teamNumber
            it[ChatMessages.program] = program
            it[ChatMessages.groupName] = sanitizedGroup
            it[ChatMessages.userId] = EntityID(userUuid, Users)
            it[ChatMessages.username] = username
            it[ChatMessages.content] = content
            it[ChatMessages.createdAt] = Instant.now()
            it[ChatMessages.reactionsJson] = "{}"
            it[ChatMessages.isEdited] = false
            it[ChatMessages.updatedAt] = null
        }

        val row = ChatMessages.selectAll().where { ChatMessages.id eq id }.first()
        val reactionsJsonStr = row[ChatMessages.reactionsJson]
        val parsedReactions: Map<String, List<String>> = try {
            JsonSupport.json.decodeFromString(reactionsJsonStr)
        } catch (e: Exception) {
            emptyMap()
        }

        ChatMessageDto(
            id = row[ChatMessages.id].value.toString(),
            teamNumber = row[ChatMessages.teamNumber],
            groupName = row[ChatMessages.groupName],
            userId = row[ChatMessages.userId].value.toString(),
            username = row[ChatMessages.username],
            content = row[ChatMessages.content],
            createdAt = row[ChatMessages.createdAt].toString(),
            reactions = parsedReactions,
            profilePicture = avatarUrls(listOf(userUuid))[userUuid],
            isEdited = row[ChatMessages.isEdited],
            isHidden = row[ChatMessages.isHidden],
            updatedAt = row[ChatMessages.updatedAt]?.toString(),
            program = row[ChatMessages.program]
        )
    }.also { dto ->
        runCatching {
            com.obsidianscout.ai.agent.AgentAutomationService.emitEvent(
                triggerType = "chat_message",
                teamNumber = dto.teamNumber,
                program = dto.program,
                reason = "Chat message from ${dto.username} in #${dto.groupName}: ${dto.content.take(160)}",
                context = mapOf(
                    "channel" to dto.groupName,
                    "sender" to dto.username,
                    "message" to dto.content.take(240)
                )
            )
        }
    }

    fun editMessage(id: String, userId: String, teamNumber: Int, newContent: String, program: String = "FRC", userRole: UserRole = UserRole.SCOUT): ChatMessageDto? = transaction {
        val msgUuid = runCatching { UUID.fromString(id) }.getOrNull() ?: return@transaction null
        val userUuid = runCatching { UUID.fromString(userId) }.getOrNull() ?: return@transaction null

        val row = ChatMessages.selectAll().where {
            (ChatMessages.id eq msgUuid) and (ChatMessages.teamNumber eq teamNumber) and (ChatMessages.program eq program)
        }.firstOrNull() ?: return@transaction null

        if (row[ChatMessages.isHidden] && !isAdmin(userRole)) return@transaction null
        if (row[ChatMessages.userId].value != userUuid) {
            throw IllegalArgumentException("You can only edit your own messages")
        }

        val now = Instant.now()
        ChatMessages.update({ ChatMessages.id eq msgUuid }) {
            it[content] = newContent
            it[isEdited] = true
            it[updatedAt] = now
        }

        (ChatMessages innerJoin Users)
            .select(
                ChatMessages.id,
                ChatMessages.teamNumber,
                ChatMessages.program,
                ChatMessages.groupName,
                ChatMessages.userId,
                ChatMessages.username,
                ChatMessages.content,
                ChatMessages.createdAt,
                ChatMessages.reactionsJson,
                ChatMessages.isEdited,
                ChatMessages.isHidden,
                ChatMessages.updatedAt
            )
            .where { ChatMessages.id eq msgUuid }
            .firstOrNull()?.let { r ->
                val reactionsJsonStr = r[ChatMessages.reactionsJson]
                val parsedReactions: Map<String, List<String>> = try {
                    JsonSupport.json.decodeFromString(reactionsJsonStr)
                } catch (e: Exception) {
                    emptyMap()
                }

                ChatMessageDto(
                    id = r[ChatMessages.id].value.toString(),
                    teamNumber = r[ChatMessages.teamNumber],
                    groupName = r[ChatMessages.groupName],
                    userId = r[ChatMessages.userId].value.toString(),
                    username = r[ChatMessages.username],
                    content = r[ChatMessages.content],
                    createdAt = r[ChatMessages.createdAt].toString(),
                    reactions = parsedReactions,
                    profilePicture = avatarUrls(listOf(r[ChatMessages.userId].value))[r[ChatMessages.userId].value],
                    isEdited = r[ChatMessages.isEdited],
                    isHidden = r[ChatMessages.isHidden],
                    updatedAt = r[ChatMessages.updatedAt]?.toString(),
                    program = r[ChatMessages.program]
                )
            }
    }

    fun deleteMessage(id: String, userId: String, userRole: UserRole, teamNumber: Int, program: String = "FRC"): Boolean = transaction {
        val msgUuid = runCatching { UUID.fromString(id) }.getOrNull() ?: return@transaction false
        val userUuid = runCatching { UUID.fromString(userId) }.getOrNull() ?: return@transaction false

        val row = ChatMessages.selectAll().where {
            (ChatMessages.id eq msgUuid) and (ChatMessages.teamNumber eq teamNumber) and (ChatMessages.program eq program)
        }.firstOrNull() ?: return@transaction false

        val isOwner = row[ChatMessages.userId].value == userUuid
        val isAdmin = isAdmin(userRole)
        if (row[ChatMessages.isHidden] && !isAdmin) return@transaction false

        if (!isOwner && !isAdmin) {
            throw IllegalArgumentException("You do not have permission to delete this message")
        }

        ChatMessages.deleteWhere { ChatMessages.id eq msgUuid } > 0
    }

    private fun isAdmin(role: UserRole) = role == UserRole.ADMIN || role == UserRole.SUPERADMIN

    /** Hidden messages go to admins only, so not even their author gets them. */
    private fun visibleTo(role: UserRole): Op<Boolean> = if (isAdmin(role)) Op.TRUE else (ChatMessages.isHidden eq false)

    /** Hides a message from everyone but admins, or shows it again. False if there is no such message on the team. */
    fun setHidden(id: String, hidden: Boolean, userId: String, userRole: UserRole, teamNumber: Int, program: String): Boolean = transaction {
        if (!isAdmin(userRole)) throw IllegalArgumentException("Only admins can hide messages")
        val msgUuid = runCatching { UUID.fromString(id) }.getOrNull() ?: return@transaction false
        val row = ChatMessages.selectAll().where {
            (ChatMessages.id eq msgUuid) and (ChatMessages.teamNumber eq teamNumber) and (ChatMessages.program eq program)
        }.firstOrNull() ?: return@transaction false
        if (!hidden && row[ChatMessages.isHidden] && row[ChatMessages.userId].value.toString() == userId) {
            throw IllegalArgumentException("Another admin has to show your own message again")
        }
        ChatMessages.update({ ChatMessages.id eq msgUuid }) {
            it[isHidden] = hidden
            it[updatedAt] = Instant.now()
        } > 0
    }

    /** Reactions are rendered by clients, so only accept a short emoji-like token. */
    fun isValidReaction(emoji: String): Boolean =
        emoji.isNotBlank() && emoji.length <= 32 &&
            emoji.none { it.isISOControl() || it.isWhitespace() || it in "<>&\"'`=/\\" || it.isLetterOrDigit() }

    fun toggleReaction(id: String, username: String, emoji: String, teamNumber: Int, program: String, userId: String? = null, userRole: com.obsidianscout.auth.UserRole? = null): ChatMessageDto? = transaction {
        if (!isValidReaction(emoji)) {
            throw IllegalArgumentException("Invalid reaction")
        }
        val msgUuid = runCatching { UUID.fromString(id) }.getOrNull() ?: return@transaction null
        val row = ChatMessages.selectAll().where {
            (ChatMessages.id eq msgUuid) and (ChatMessages.teamNumber eq teamNumber) and (ChatMessages.program eq program)
        }.firstOrNull() ?: return@transaction null
        if (row[ChatMessages.isHidden] && (userRole == null || !isAdmin(userRole))) return@transaction null
        if (userId != null && userRole != null) {
            val group = row[ChatMessages.groupName]
            val groupRow = ChatGroups.selectAll().where {
                (ChatGroups.teamNumber eq teamNumber) and (ChatGroups.program eq program) and (ChatGroups.groupName eq group)
            }.firstOrNull()
            if (groupRow != null) {
                val allowedRolesJson = groupRow[ChatGroups.allowedRoles]
                val allowedUserIdsJson = groupRow[ChatGroups.allowedUserIds]
                if (!canUserAccessGroup(allowedRolesJson, allowedUserIdsJson, userId, userRole)) {
                    throw IllegalArgumentException("Cannot access channel")
                }
            }
        }
        if (row[ChatMessages.username] == username) {
            throw IllegalArgumentException("Cannot react to your own message")
        }
        val currentReactionsJson = row[ChatMessages.reactionsJson]
        val currentReactions: Map<String, List<String>> = try {
            JsonSupport.json.decodeFromString(currentReactionsJson)
        } catch (e: Exception) {
            emptyMap()
        }

        val updatedReactions = currentReactions.toMutableMap()
        val list = updatedReactions[emoji]?.toMutableList() ?: mutableListOf()

        if (list.contains(username)) {
            list.remove(username)
        } else {
            list.add(username)
        }

        if (list.isEmpty()) {
            updatedReactions.remove(emoji)
        } else {
            updatedReactions[emoji] = list
        }

        val newReactionsJson = JsonSupport.json.encodeToString(updatedReactions)

        ChatMessages.update({ ChatMessages.id eq msgUuid }) {
            it[reactionsJson] = newReactionsJson
        }

        (ChatMessages innerJoin Users)
            .select(
                ChatMessages.id,
                ChatMessages.teamNumber,
                ChatMessages.program,
                ChatMessages.groupName,
                ChatMessages.userId,
                ChatMessages.username,
                ChatMessages.content,
                ChatMessages.createdAt,
                ChatMessages.reactionsJson,
                ChatMessages.isEdited,
                ChatMessages.isHidden,
                ChatMessages.updatedAt
            )
            .where { ChatMessages.id eq msgUuid }
            .firstOrNull()?.let { r ->
                val reactionsJsonStr = r[ChatMessages.reactionsJson]
                val parsedReactions: Map<String, List<String>> = try {
                    JsonSupport.json.decodeFromString(reactionsJsonStr)
                } catch (e: Exception) {
                    emptyMap()
                }

                ChatMessageDto(
                    id = r[ChatMessages.id].value.toString(),
                    teamNumber = r[ChatMessages.teamNumber],
                    groupName = r[ChatMessages.groupName],
                    userId = r[ChatMessages.userId].value.toString(),
                    username = r[ChatMessages.username],
                    content = r[ChatMessages.content],
                    createdAt = r[ChatMessages.createdAt].toString(),
                    reactions = parsedReactions,
                    profilePicture = avatarUrls(listOf(r[ChatMessages.userId].value))[r[ChatMessages.userId].value],
                    isEdited = r[ChatMessages.isEdited],
                    isHidden = r[ChatMessages.isHidden],
                    updatedAt = r[ChatMessages.updatedAt]?.toString(),
                    program = r[ChatMessages.program]
                )
            }
    }

    fun updateLastRead(userId: String, groupName: String) = transaction {
        val userUuid = UUID.fromString(userId)
        val existing = UserChatLastRead.selectAll()
            .where { (UserChatLastRead.userId eq userUuid) and (UserChatLastRead.groupName eq groupName) }
            .firstOrNull()
        if (existing != null) {
            UserChatLastRead.update({ (UserChatLastRead.userId eq userUuid) and (UserChatLastRead.groupName eq groupName) }) {
                it[lastReadAt] = Instant.now()
            }
        } else {
            UserChatLastRead.insert {
                it[UserChatLastRead.userId] = EntityID(userUuid, Users)
                it[UserChatLastRead.groupName] = groupName
                it[lastReadAt] = Instant.now()
            }
        }
    }

    fun getUnreadStatus(userId: String, teamNumber: Int, username: String, userRole: UserRole, program: String = "FRC"): UnreadStatusDto = readTransaction {
        val userUuid = UUID.fromString(userId)
        val lastReads = UserChatLastRead.selectAll()
            .where { UserChatLastRead.userId eq userUuid }
            .associate { it[UserChatLastRead.groupName] to it[UserChatLastRead.lastReadAt] }

        val groups = getGroups(teamNumber, program, userId, userRole)
        val userMentionLower = "@${username.lowercase()}"
        val sevenDaysAgo = Instant.now().minus(7, ChronoUnit.DAYS)

        var totalUnreadCount = 0
        var totalMentionCount = 0

        // One query for every channel's unread messages instead of two per channel: each round trip to the
        // cluster costs far more than reading the rows, and this route is polled.
        val unreadByGroup = ChatMessages.select(ChatMessages.groupName, ChatMessages.content).where {
            (ChatMessages.teamNumber eq teamNumber) and
            (ChatMessages.program eq program) and
            (ChatMessages.userId neq userUuid) and
            visibleTo(userRole) and
            groups.map { groupName ->
                (ChatMessages.groupName eq groupName) and
                (ChatMessages.createdAt greater (lastReads[groupName] ?: sevenDaysAgo))
            }.reduce { acc, op -> acc or op }
        }.groupBy({ it[ChatMessages.groupName] }, { it[ChatMessages.content].lowercase() })

        val groupStatuses = groups.map { groupName ->
            val unreadContents = unreadByGroup[groupName].orEmpty()
            val groupUnreadCount = unreadContents.size
            val groupMentionCount = unreadContents.count { contentLower ->
                contentLower.contains(userMentionLower) ||
                    contentLower.contains("@everyone") ||
                    contentLower.contains("@channel")
            }

            totalUnreadCount += groupUnreadCount
            totalMentionCount += groupMentionCount
            GroupUnreadStatus(groupName, groupUnreadCount, groupMentionCount)
        }

        UnreadStatusDto(totalUnreadCount, totalMentionCount, groupStatuses)
    }
}
