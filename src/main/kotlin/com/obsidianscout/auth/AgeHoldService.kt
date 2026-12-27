package com.obsidianscout.auth

import com.obsidianscout.config.AppConfigLoader
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.*
import com.obsidianscout.db.orchestration.CockroachOrchestrator
import com.obsidianscout.scouting.MatchChecklistService
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import org.jetbrains.exposed.v1.core.ResultRow
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.core.isNotNull
import org.jetbrains.exposed.v1.core.like
import org.jetbrains.exposed.v1.core.neq
import org.jetbrains.exposed.v1.core.or
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import org.slf4j.LoggerFactory
import java.time.Instant
import java.util.UUID

@Serializable
data class AgeHoldDto(
    val id: String,
    val userId: String,
    /** Null once the account is gone. */
    val username: String? = null,
    val teamNumber: Int,
    val program: String,
    /** BIRTH_DATE | ADMIN | SITE_ADMIN */
    val source: String,
    /** HELD | RELEASED | DELETED */
    val status: String,
    val createdAt: String,
    val resolvedAt: String? = null,
    val resolvedBy: String? = null
)

@Serializable
data class DeleteHeldAccountRequest(val deleteEntries: Boolean = true)

/**
 * Accounts that may belong to someone under 13. A held account is signed out and can't sign in until a superadmin either
 * releases it (it was a mistake) or deletes it with everything personal in it. Team admins can release only what a team
 * admin locked, never a superadmin's lock or one from a birth date. [AgeHolds] is also the record of what was
 * done; it never holds an age, a name or an address.
 */
object AgeHoldService {
    private val log = LoggerFactory.getLogger("com.obsidianscout.auth.AgeHoldService")
    const val ERROR_CODE = "AGE_HELD"
    const val MESSAGE = "This account is locked because it may break the age rule in our Terms of Service. Please contact us."
    const val SOURCE_BIRTH_DATE = "BIRTH_DATE"
    /** Locked by an admin of the person's own team, who can also undo it. */
    const val SOURCE_ADMIN = "ADMIN"
    const val SOURCE_SITE_ADMIN = "SITE_ADMIN"
    const val LOCK_TEAM = "TEAM"
    const val LOCK_SITE = "SITE"
    private const val HELD = "HELD"
    private const val RELEASED = "RELEASED"
    private const val DELETED = "DELETED"
    private const val GONE = "Deleted User"
    private val SCOUT_NAME_KEYS = setOf("scoutname", "scoutername", "scouter", "scout_name", "submittedby", "submittedbyusername")
    private val BLOB_ID = Regex("(?:blob:|/api/blobs/)([0-9a-fA-F-]{36})")
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    /** Replaced in tests. */
    internal var sendEmail: (to: String, subject: String, html: String) -> Unit = EmailService::sendEmail

    fun isHeld(userId: String): Boolean = hasStatus(userId, listOf(HELD))

    /** Called before every new session. A deleted account that a restored backup brought back stays locked too. */
    fun requireNotHeld(userId: UUID) {
        if (CockroachOrchestrator.isQuorumLost) return
        val blocked = runCatching { hasStatus(userId.toString(), listOf(HELD, DELETED)) }
            .onFailure { log.error("[AgeHold] Could not check for a hold: ${it.message}") }
            .getOrDefault(false)
        if (blocked) throw ApiException(HttpStatusCode.Forbidden, MESSAGE, ERROR_CODE)
    }

    private fun hasStatus(userId: String, statuses: List<String>): Boolean = readTransaction {
        AgeHolds.select(AgeHolds.id).where { (AgeHolds.userId eq userId) and (AgeHolds.status inList statuses) }.limit(1).any()
    }

    internal fun heldAccountIds(): Set<String> = idsWith(HELD)

    internal fun deletedAccountIds(): Set<String> = idsWith(DELETED)

    private fun idsWith(status: String): Set<String> = readTransaction {
        AgeHolds.select(AgeHolds.userId).where { AgeHolds.status eq status }.map { it[AgeHolds.userId] }.toSet()
    }

    /**
     * Signs out every locked or deleted account. A restored snapshot brings back the sessions and tokens from when it was
     * taken, and only new sign-ins check for a lock. Runs inside the restore's transaction, so they never work in between.
     */
    internal fun signOutLockedAccounts() {
        val ids = AgeHolds.select(AgeHolds.userId).where { AgeHolds.status inList listOf(HELD, DELETED) }
            .mapNotNull { parseId(it[AgeHolds.userId]) }.distinct()
        for (some in ids.chunked(500)) {
            UserSessions.deleteWhere { UserSessions.userId inList some }
            WidgetTokens.deleteWhere { WidgetTokens.userId inList some }
            CalendarFeedTokens.deleteWhere { CalendarFeedTokens.userId inList some }
            PushSubscriptions.deleteWhere { PushSubscriptions.userId inList some }
            FcmDeviceTokens.deleteWhere { FcmDeviceTokens.userId inList some }
        }
    }

    /**
     * Which of [ids] belonged to accounts that were deleted and don't exist now. A backup import gives those their old id
     * back, so they stay locked. Must run inside a transaction.
     */
    internal fun deletedIds(ids: Collection<UUID>): Set<UUID> = ids.distinct().chunked(500).flatMapTo(HashSet()) { some ->
        val deleted = AgeHolds.select(AgeHolds.userId).where { (AgeHolds.userId inList some.map { it.toString() }) and (AgeHolds.status eq DELETED) }
            .mapNotNull { parseId(it[AgeHolds.userId]) }.toSet()
        if (deleted.isEmpty()) deleted
        else deleted - Users.select(Users.id).where { Users.id inList deleted }.map { it[Users.id].value }.toSet()
    }

    /**
     * Holds the account of someone who entered a birth date under 13. Superadmins are left alone: a slip of the date
     * picker could otherwise lock everyone out who can undo it. Returns whether the account is now held.
     */
    fun holdSelf(session: UserSession): Boolean {
        if (session.publicView || session.role == UserRole.SUPERADMIN) return false
        hold(session.userId, session.teamNumber, session.program, SOURCE_BIRTH_DATE)
        return true
    }

    /** An admin says the person behind an account is under 13. The same people who may delete the account may do this. */
    fun holdByAdmin(caller: UserSession, targetUserId: String) {
        val target = requireMayLock(caller, targetUserId)
        val source = if (caller.role == UserRole.SUPERADMIN) SOURCE_SITE_ADMIN else SOURCE_ADMIN
        // The id as sign-in compares it, not as it was written in the request.
        hold(target[Users.id].value.toString(), target[Users.teamNumber], target[Users.program], source)
    }

    /**
     * Undoes a lock that a team admin set. Any admin who could have set it may do this. Only a superadmin can release the
     * other locks, so this refuses them for everyone else.
     */
    fun releaseByAdmin(caller: UserSession, targetUserId: String) {
        val userId = requireMayLock(caller, targetUserId)[Users.id].value.toString()
        val hold = readTransaction {
            AgeHolds.selectAll().where { (AgeHolds.userId eq userId) and (AgeHolds.status eq HELD) }.firstOrNull()
        } ?: throw ApiException(HttpStatusCode.NotFound, "This account isn't locked")
        close(hold, RELEASED, caller, onlyTeamLock = caller.role != UserRole.SUPERADMIN)
    }

    /** Which of [userIds] are locked: [LOCK_TEAM] when a team admin can undo it, otherwise [LOCK_SITE]. */
    fun locks(userIds: List<String>): Map<String, String> = if (userIds.isEmpty()) emptyMap() else readTransaction {
        AgeHolds.select(AgeHolds.userId, AgeHolds.origin).where { (AgeHolds.userId inList userIds) and (AgeHolds.status eq HELD) }
            .associate { it[AgeHolds.userId] to if (it[AgeHolds.origin] == SOURCE_ADMIN) LOCK_TEAM else LOCK_SITE }
    }

    private fun requireMayLock(caller: UserSession, targetUserId: String): ResultRow {
        val id = parseId(targetUserId) ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid user ID format")
        if (!caller.role.isAtLeast(UserRole.ADMIN)) throw ApiException(HttpStatusCode.Forbidden, "Admin access required")
        if (caller.userId == id.toString()) throw ApiException(HttpStatusCode.BadRequest, "You can't lock or unlock your own account")
        val target = readTransaction { Users.selectAll().where { Users.id eq id }.firstOrNull() }
            ?.takeUnless { com.obsidianscout.guest.GuestAccounts.isGuestUsername(it[Users.username]) }
            ?: throw ApiException(HttpStatusCode.NotFound, "User not found")
        val role = runCatching { UserRole.valueOf(target[Users.role]) }.getOrDefault(UserRole.SCOUT)
        val ownTeam = target[Users.teamNumber] == caller.teamNumber && target[Users.program].equals(caller.program, ignoreCase = true)
        if (role == UserRole.SUPERADMIN || (caller.role != UserRole.SUPERADMIN && !ownTeam) ||
            (caller.actingCustomPages != null && role == UserRole.ADMIN)
        ) throw ApiException(HttpStatusCode.Forbidden, "You can't lock or unlock this account")
        return target
    }

    private fun hold(userId: String, team: Int, userProgram: String, from: String) {
        val uuid = UUID.fromString(userId)
        val added = transaction {
            val already = AgeHolds.select(AgeHolds.id).where { (AgeHolds.userId eq userId) and (AgeHolds.status eq HELD) }.any()
            if (!already) AgeHolds.insert {
                it[AgeHolds.userId] = userId
                it[teamNumber] = team
                it[program] = userProgram
                it[AgeHolds.origin] = from
                it[status] = HELD
                it[createdAt] = Instant.now()
            } else if (from == SOURCE_SITE_ADMIN) {
                // A superadmin confirming a team admin's lock takes it over, so the team can't undo it any more.
                AgeHolds.update({ (AgeHolds.userId eq userId) and (AgeHolds.status eq HELD) and (AgeHolds.origin eq SOURCE_ADMIN) }) {
                    it[AgeHolds.origin] = from
                }
            }
            PushSubscriptions.deleteWhere { PushSubscriptions.userId eq uuid }
            FcmDeviceTokens.deleteWhere { FcmDeviceTokens.userId eq uuid }
            !already
        }
        AuthService.revokeAllSessions(uuid)
        if (added) notifySuperadmins(team, userProgram)
    }

    fun list(caller: UserSession): List<AgeHoldDto> {
        requireSuperadmin(caller)
        return readTransaction {
            val rows = AgeHolds.selectAll().orderBy(AgeHolds.createdAt, SortOrder.DESC).limit(200).toList()
            val ids = rows.filter { it[AgeHolds.status] != DELETED }.mapNotNull { parseId(it[AgeHolds.userId]) }
            val names = if (ids.isEmpty()) emptyMap() else Users.select(Users.id, Users.username).where { Users.id inList ids }
                .associate { it[Users.id].value.toString() to it[Users.username] }
            rows.map { row ->
                AgeHoldDto(
                    id = row[AgeHolds.id].value.toString(),
                    userId = row[AgeHolds.userId],
                    username = names[row[AgeHolds.userId]],
                    teamNumber = row[AgeHolds.teamNumber],
                    program = row[AgeHolds.program],
                    source = row[AgeHolds.origin],
                    status = row[AgeHolds.status],
                    createdAt = row[AgeHolds.createdAt].toString(),
                    resolvedAt = row[AgeHolds.resolvedAt]?.toString(),
                    resolvedBy = row[AgeHolds.resolvedBy]
                )
            }
        }
    }

    /** It was a mistake: the person can sign in again, and is asked for their birth date again. */
    fun release(caller: UserSession, holdId: String) {
        requireSuperadmin(caller)
        close(openHold(holdId), RELEASED, caller)
    }

    /**
     * Deletes the account and everything personal it left behind, also what a normal account deletion keeps for the
     * team. Scouting entries go too, unless [deleteEntries] is false: then they stay without a name. A failure part-way
     * leaves the hold open, so it can be run again.
     */
    fun deleteAccount(caller: UserSession, holdId: String, deleteEntries: Boolean) {
        requireSuperadmin(caller)
        val hold = openHold(holdId)
        val userId = hold[AgeHolds.userId]
        val uuid = UUID.fromString(userId)
        val user = readTransaction { Users.selectAll().where { Users.id eq uuid }.firstOrNull() }
        if (user != null) {
            val blobs = HashSet<UUID>()
            user[Users.profilePicture]?.let { collectBlobs(it, blobs) }
            if (deleteEntries) deleteEntries(uuid, blobs)
            transaction { purge(user, uuid) }
            AuthService.deleteUser(caller, userId, ageHold = true)
            ChatService.forgetAvatar(uuid)
            // This server's chat files. Other servers clear theirs on their next cleanup (DataRetentionService).
            com.obsidianscout.routes.ChatFileCleanup.forget(setOf(userId), user[Users.username], user[Users.program], user[Users.teamNumber])
            com.obsidianscout.blob.BlobService.freeIfUnreferenced(blobs)
        }
        close(hold, DELETED, caller)
    }

    private fun collectBlobs(text: String, into: MutableSet<UUID>) {
        BLOB_ID.findAll(text).mapNotNullTo(into) { parseId(it.groupValues[1]) }
    }

    /** Through the scouting services, so apps, partner teams and the analytics hear about it like any other deletion. */
    private fun deleteEntries(userId: UUID, blobs: MutableSet<UUID>) {
        fun asAdmin(team: Int, program: String) = UserSession(userId.toString(), "", team, program, UserRole.ADMIN)
        val match = readTransaction { ScoutingEntries.selectAll().where { ScoutingEntries.submittedByUserId eq userId }.toList() }
        match.forEach {
            collectBlobs(it[ScoutingEntries.dataJson], blobs)
            com.obsidianscout.scouting.ScoutingService.deleteEntry(asAdmin(it[ScoutingEntries.ownerTeamNumber], it[ScoutingEntries.program]), it[ScoutingEntries.id].value.toString())
        }
        val pit = readTransaction { PitScoutingEntries.selectAll().where { PitScoutingEntries.submittedByUserId eq userId }.toList() }
        pit.forEach {
            collectBlobs(it[PitScoutingEntries.dataJson], blobs)
            com.obsidianscout.scouting.PitScoutingService.deleteEntry(asAdmin(it[PitScoutingEntries.ownerTeamNumber], it[PitScoutingEntries.program]), it[PitScoutingEntries.id].value.toString())
        }
        val qual = readTransaction { QualitativeScoutingEntries.selectAll().where { QualitativeScoutingEntries.submittedByUserId eq userId }.toList() }
        qual.forEach {
            collectBlobs(it[QualitativeScoutingEntries.dataJson], blobs)
            com.obsidianscout.scouting.QualitativeScoutingService.deleteEntry(asAdmin(it[QualitativeScoutingEntries.ownerTeamNumber], it[QualitativeScoutingEntries.program]), it[QualitativeScoutingEntries.id].value.toString())
        }
    }

    /** What [AuthService.deleteUser] leaves behind. Usernames are only unique within a team, so name matches stay in it. */
    private fun purge(user: ResultRow, uuid: UUID) {
        val id = uuid.toString()
        val name = user[Users.username]
        val team = user[Users.teamNumber]
        val prog = user[Users.program]

        // Entries that stay lose the scout's name inside them.
        ScoutingEntries.select(ScoutingEntries.id, ScoutingEntries.dataJson).where { ScoutingEntries.submittedByUserId eq uuid }.toList().forEach { row ->
            withoutScoutName(row[ScoutingEntries.dataJson])?.let { json -> ScoutingEntries.update({ ScoutingEntries.id eq row[ScoutingEntries.id] }) { it[dataJson] = json } }
        }
        PitScoutingEntries.select(PitScoutingEntries.id, PitScoutingEntries.dataJson).where { PitScoutingEntries.submittedByUserId eq uuid }.toList().forEach { row ->
            withoutScoutName(row[PitScoutingEntries.dataJson])?.let { json -> PitScoutingEntries.update({ PitScoutingEntries.id eq row[PitScoutingEntries.id] }) { it[dataJson] = json } }
        }
        QualitativeScoutingEntries.select(QualitativeScoutingEntries.id, QualitativeScoutingEntries.dataJson).where { QualitativeScoutingEntries.submittedByUserId eq uuid }.toList().forEach { row ->
            withoutScoutName(row[QualitativeScoutingEntries.dataJson])?.let { json -> QualitativeScoutingEntries.update({ QualitativeScoutingEntries.id eq row[QualitativeScoutingEntries.id] }) { it[dataJson] = json } }
        }

        // Chat
        ChatMessages.deleteWhere { ChatMessages.userId eq uuid }
        ChatReports.deleteWhere { ChatReports.reportedUserId eq id }
        ChatReports.update({ ChatReports.reporterUserId eq id }) {
            it[reporterUserId] = ""
            it[reporterUsername] = GONE
            it[details] = ""
        }
        ChatMessages.select(ChatMessages.id, ChatMessages.reactionsJson)
            .where { (ChatMessages.teamNumber eq team) and (ChatMessages.program eq prog) and (ChatMessages.reactionsJson neq "{}") }.toList()
            .forEach { row ->
                val reactions = runCatching { JsonSupport.json.decodeFromString<Map<String, List<String>>>(row[ChatMessages.reactionsJson]) }.getOrNull()
                if (reactions != null && reactions.values.any { name in it }) {
                    val kept = reactions.mapValues { (_, names) -> names - name }.filterValues { it.isNotEmpty() }
                    ChatMessages.update({ ChatMessages.id eq row[ChatMessages.id] }) { it[reactionsJson] = JsonSupport.json.encodeToString(kept) }
                }
            }

        // Things they wrote or set up
        PickListComments.deleteWhere { PickListComments.authorUserId eq id }
        MatchPredictions.deleteWhere { MatchPredictions.userId eq id }
        AnalyticsReports.deleteWhere { AnalyticsReports.userId eq uuid }
        UserExternalAiConfigs.deleteWhere { UserExternalAiConfigs.userId eq uuid }
        val posts = EventInfoPosts.select(EventInfoPosts.id)
            .where { (EventInfoPosts.teamNumber eq team) and (EventInfoPosts.program eq prog) and (EventInfoPosts.authorUsername eq name) }.map { it[EventInfoPosts.id] }
        if (posts.isNotEmpty()) {
            EventInfoFiles.deleteWhere { EventInfoFiles.postId inList posts }
            EventInfoPosts.deleteWhere { EventInfoPosts.id inList posts }
        }
        val proposals = AgentProposals.select(AgentProposals.id).where { AgentProposals.createdByUserId eq id }.map { it[AgentProposals.id].value }
        if (proposals.isNotEmpty()) {
            AgentProposalEvents.deleteWhere { AgentProposalEvents.proposalId inList proposals }
            AgentProposals.deleteWhere { AgentProposals.createdByUserId eq id }
        }
        AgentProposalEvents.update({ AgentProposalEvents.actorUserId eq id }) { it[actorName] = GONE }
        AgentProposals.update({ AgentProposals.reviewedByUserId eq id }) { it[reviewedByName] = GONE }
        val automations = AgentAutomations.select(AgentAutomations.id).where { AgentAutomations.createdByUserId eq id }.map { it[AgentAutomations.id].value }
        if (automations.isNotEmpty()) {
            AgentAutomationRuns.deleteWhere { AgentAutomationRuns.automationId inList automations }
            AgentAutomations.deleteWhere { AgentAutomations.createdByUserId eq id }
        }
        AgentAutomationRuns.select(AgentAutomationRuns.id, AgentAutomationRuns.triggerReason)
            .where { (AgentAutomationRuns.ownerTeamNumber eq team) and (AgentAutomationRuns.program eq prog) and (AgentAutomationRuns.triggerReason like "New user %") }.toList()
            .filter { it[AgentAutomationRuns.triggerReason].startsWith("New user $name (") }.map { it[AgentAutomationRuns.id] }
            .let { runs -> if (runs.isNotEmpty()) AgentAutomationRuns.deleteWhere { AgentAutomationRuns.id inList runs } }

        // Shared links: theirs go; a saved copy behind someone else's loses their name.
        val links = SharedLinks.select(SharedLinks.id)
            .where { (SharedLinks.ownerTeamNumber eq team) and (SharedLinks.program eq prog) and (SharedLinks.createdByUsername eq name) }.map { it[SharedLinks.id] }
        if (links.isNotEmpty()) {
            SharedLinkAccessLogs.deleteWhere { SharedLinkAccessLogs.sharedLinkId inList links }
            SharedLinks.deleteWhere { SharedLinks.id inList links }
        }
        SharedLinkAccessLogs.deleteWhere { (SharedLinkAccessLogs.username eq name) and (SharedLinkAccessLogs.userTeamNumber eq team) }
        val scoutName = Regex("(\"scoutName\"\\s*:\\s*)" + Regex.escape(JsonSupport.json.encodeToString(name)))
        SharedLinks.select(SharedLinks.id, SharedLinks.snapshotDataJson)
            .where { (SharedLinks.program eq prog) and SharedLinks.snapshotDataJson.isNotNull() and (SharedLinks.ownerTeamNumber eq team) }.toList()
            .forEach { row ->
                val saved = row[SharedLinks.snapshotDataJson] ?: return@forEach
                val cleaned = scoutName.replace(saved) { it.groupValues[1] + "\"$GONE\"" }
                if (cleaned != saved) SharedLinks.update({ SharedLinks.id eq row[SharedLinks.id] }) { it[snapshotDataJson] = cleaned }
            }

        // "Last changed by" labels
        ConfigRevisions.update({ (ConfigRevisions.teamNumber eq team) and (ConfigRevisions.program eq prog) and (ConfigRevisions.savedByUsername eq name) }) { it[savedByUsername] = GONE }
        GamepadProfiles.update({ (GamepadProfiles.ownerTeamNumber eq team) and (GamepadProfiles.program eq prog) and (GamepadProfiles.updatedByUsername eq name) }) { it[updatedByUsername] = GONE }
        SharedLinks.update({ (SharedLinks.ownerTeamNumber eq team) and (SharedLinks.program eq prog) and (SharedLinks.revokedByUsername eq name) }) { it[revokedByUsername] = GONE }
        EntryResolutions.update({ (EntryResolutions.ownerTeamNumber eq team) and (EntryResolutions.program eq prog) and (EntryResolutions.resolvedBy eq name) }) { it[resolvedBy] = GONE }
        val owner = MatchChecklistService.ownerKey(team, prog)
        MatchChecklists.update({ (MatchChecklists.ownerKey eq owner) and (MatchChecklists.updatedBy eq name) }) { it[updatedBy] = GONE }
        BatteryTrackers.update({ (BatteryTrackers.ownerKey eq owner) and (BatteryTrackers.updatedBy eq name) }) { it[updatedBy] = GONE }

        // Logs with their name, IP address or browser
        ReportedErrors.deleteWhere { (ReportedErrors.username eq name) and (ReportedErrors.teamNumber eq team) }
        SecurityEventsTable.deleteWhere {
            (SecurityEventsTable.userId eq id) or ((SecurityEventsTable.username eq name) and (SecurityEventsTable.teamNumber eq team))
        }
    }

    /** [json] without the fields that name the scout, or null when it has none. */
    internal fun withoutScoutName(json: String): String? {
        val data = runCatching { JsonSupport.json.parseToJsonElement(json) as? JsonObject }.getOrNull() ?: return null
        val kept = data.filterKeys { it.lowercase() !in SCOUT_NAME_KEYS }
        return if (kept.size == data.size) null else JsonSupport.json.encodeToString(JsonObject.serializer(), JsonObject(kept))
    }

    private fun openHold(holdId: String): ResultRow {
        val id = parseId(holdId)
        val row = if (id == null) null else transaction { AgeHolds.selectAll().where { AgeHolds.id eq id }.firstOrNull() }
        if (row == null) throw ApiException(HttpStatusCode.NotFound, "Locked account not found")
        if (row[AgeHolds.status] != HELD) throw ApiException(HttpStatusCode.Conflict, "This was already dealt with")
        return row
    }

    private fun close(hold: ResultRow, newStatus: String, caller: UserSession, onlyTeamLock: Boolean = false) {
        val closed = transaction {
            // Read again here: a superadmin may have taken the lock over in the meantime.
            if (onlyTeamLock && AgeHolds.select(AgeHolds.origin).where { AgeHolds.id eq hold[AgeHolds.id] }.firstOrNull()?.get(AgeHolds.origin) != SOURCE_ADMIN) {
                throw ApiException(HttpStatusCode.Forbidden, "Only a site admin can unlock this account")
            }
            AgeHolds.update({ (AgeHolds.id eq hold[AgeHolds.id]) and (AgeHolds.status eq HELD) }) {
                it[status] = newStatus
                it[resolvedAt] = Instant.now()
                it[resolvedBy] = caller.username
            }
        }
        if (closed == 0) throw ApiException(HttpStatusCode.Conflict, "This was already dealt with")
    }

    private fun requireSuperadmin(caller: UserSession) {
        if (caller.publicView || caller.role != UserRole.SUPERADMIN) throw ApiException(HttpStatusCode.Forbidden, "Superadmin access required")
    }

    private fun parseId(id: String): UUID? = runCatching { UUID.fromString(id) }.getOrNull()

    /** Says only which team it is about; the account is on the Users page. */
    private fun notifySuperadmins(team: Int, program: String) {
        runCatching {
            val people = readTransaction {
                Users.select(Users.id, Users.email).where { Users.role eq UserRole.SUPERADMIN.name }
                    .map { it[Users.id].value to it[Users.email]?.trim().orEmpty() }
            }
            val text = "An account on $program team $team was locked because the person may be under 13. Open Users to release or delete it."
            people.forEach { (id, _) ->
                PushNotificationService.sendTypedNotification(
                    userId = id, type = "age_hold", title = "Account locked by the age rule", body = text, url = "/users", tag = "age-hold", groupName = "general"
                )
            }
            val addresses = people.map { it.second }.filter { it.isNotEmpty() }.distinctBy { it.lowercase() }
            if (addresses.isNotEmpty()) scope.launch {
                val url = runCatching { AppConfigLoader.load().getEffectiveSiteUrl() }.getOrDefault("") + "/users"
                val html = "<div style=\"font-family:system-ui,sans-serif;max-width:640px\"><p>$text</p><p><a href=\"$url\">Open Users</a></p></div>"
                addresses.forEach { to ->
                    runCatching { sendEmail(to, "Account locked by the age rule", html) }.onFailure { log.warn("[AgeHold] Email failed: ${it.message}") }
                }
            }
        }.onFailure { log.error("[AgeHold] Could not notify superadmins: ${it.message}") }
    }
}
