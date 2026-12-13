package com.obsidianscout.scouting

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.AllianceMemberships
import com.obsidianscout.db.PitScoutingEntries
import com.obsidianscout.db.QualitativeScoutingEntries
import com.obsidianscout.db.ScoutingAlliances
import com.obsidianscout.db.ScoutingEntries
import com.obsidianscout.db.Users
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.JsonSupport
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.core.or
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import com.obsidianscout.db.readTransaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

// ────────────────────────────────────────
// Record types returned to callers / API
// ────────────────────────────────────────

@Serializable
data class AllianceConfigIssue(
    val category: String,
    val location: String,
    val error: String,
    val fixAction: String,
    val impact: String
)

@Serializable
data class AllianceValidationDto(
    val allianceId: String,
    val allianceName: String,
    val isMisconfigured: Boolean,
    val issues: List<AllianceConfigIssue>
)

@Serializable
data class AllianceMemberRecord(
    val teamNumber: Int,
    val status: String,
    val invitedAt: String,
    val respondedAt: String?,
    val disabled: Boolean = false,
    val active: Boolean = false
)

@Serializable
data class AllianceRecord(
    val id: String,
    val name: String,
    val ownerTeamNumber: Int,
    val eventKey: String?,
    val notes: String?,
    val members: List<AllianceMemberRecord>,
    val createdAt: String,
    val updatedAt: String,
    val year: Int? = null,
    val eventCode: String? = null,
    val validation: AllianceValidationDto? = null
)

@Serializable
data class AllianceImportResult(
    val importedMatchScouting: Int,
    val importedPitScouting: Int,
    val importedQualitativeScouting: Int,
    val sourceTeamNumber: Int,
    val eventKey: String?,
    val skippedDuplicates: Int
)

@Serializable
data class AllianceImportSourceRecord(
    val teamNumber: Int,
    val eventKey: String?,
    val matchScoutingCount: Int,
    val pitScoutingCount: Int,
    val qualitativeScoutingCount: Int
)

// ────────────────────────────────────────
// Membership status constants
// ────────────────────────────────────────

private const val STATUS_ADMIN    = "ADMIN"
private const val STATUS_INVITED  = "INVITED"
private const val STATUS_ACCEPTED = "ACCEPTED"
private const val STATUS_DECLINED = "DECLINED"

// ────────────────────────────────────────
// Service
// ────────────────────────────────────────

object AllianceService {

    private data class CachedSettings(
        val settings: com.obsidianscout.integrations.ApiSettings,
        /** The tables it was read from and their versions; null when Redis was down, and then only [isExpired] retires it. */
        val dependencies: Map<String, Long>?,
        val cachedAt: Long = System.currentTimeMillis()
    ) {
        fun isExpired(ttlMs: Long = 60_000L) = System.currentTimeMillis() - cachedAt > ttlMs
    }

    private val effectiveSettingsCache = ConcurrentHashMap<String, CachedSettings>()

    /** Bumped on every clear, so a computation that started before a clear doesn't put its stale result back. */
    private val effectiveSettingsGeneration = java.util.concurrent.atomic.AtomicLong()

    /** Published when a node clears the cache, so the other nodes clear theirs too. */
    private const val EFFECTIVE_SETTINGS_CLEAR_MESSAGE = "obsidian:alliance:effective-settings"

    init {
        // Settings saves already publish their Redis key; alliance changes publish the message above.
        com.obsidianscout.cache.RedisPubSubListener.addListener { message ->
            if (message == EFFECTIVE_SETTINGS_CLEAR_MESSAGE || message.contains("obsidian:settings:")) {
                clearLocalEffectiveSettingsCache()
            }
        }
    }

    /** Drops this node's copies only; [clearEffectiveSettingsCache] also tells the other nodes. */
    fun clearLocalEffectiveSettingsCache() {
        effectiveSettingsGeneration.incrementAndGet()
        effectiveSettingsCache.clear()
        // Which teams sync which events is built from effective settings.
        com.obsidianscout.integrations.SettingsService.clearSyncedEventsCache()
    }

    /**
     * Clears every node's cached effective settings. Called inside a transaction, it clears again once that commits,
     * so a read that ran between the change and the commit doesn't keep the old value for the rest of the minute.
     */
    fun clearEffectiveSettingsCache() {
        clearLocalEffectiveSettingsCache()
        com.obsidianscout.cache.RedisCache.evictAndBroadcast(EFFECTIVE_SETTINGS_CLEAR_MESSAGE)
        org.jetbrains.exposed.v1.jdbc.transactions.TransactionManager.currentOrNull()?.registerInterceptor(
            object : org.jetbrains.exposed.v1.core.statements.StatementInterceptor {
                override fun afterCommit(transaction: org.jetbrains.exposed.v1.core.Transaction) {
                    clearLocalEffectiveSettingsCache()
                    com.obsidianscout.cache.RedisCache.evictAndBroadcast(EFFECTIVE_SETTINGS_CLEAR_MESSAGE)
                }
            }
        )
    }

    fun evictEffectiveSettingsCache(teamNumber: Int, program: String = "FRC") {
        effectiveSettingsCache.remove("$program-$teamNumber")
    }

    /**
     * Returns all alliances where the calling team is ADMIN or ACCEPTED member,
     * along with every membership row for each alliance.
     * SUPERADMIN sees all alliances.
     */
    fun listAlliances(session: UserSession): List<AllianceRecord> = readTransaction {
        if (session.role == UserRole.SUPERADMIN) {
            val ids = ScoutingAlliances
                .select(ScoutingAlliances.id)
                .where { ScoutingAlliances.program eq session.program }
                .map { it[ScoutingAlliances.id].value }
            buildRecords(ids)
        } else {
            // find all alliance IDs this team belongs to (admin or accepted)
            val allianceIds = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED))
                }
                .map { it[AllianceMemberships.allianceId].value }

            buildRecords(allianceIds)
        }
    }

    /**
     * Returns alliances where the calling team has a pending INVITED status.
     */
    fun listInvites(session: UserSession): List<AllianceRecord> = readTransaction {
        val allianceIds = AllianceMemberships
            .selectAll().where {
                (AllianceMemberships.teamNumber eq session.teamNumber) and
                (AllianceMemberships.program eq session.program) and
                (AllianceMemberships.status eq STATUS_INVITED)
            }
            .map { it[AllianceMemberships.allianceId].value }

        buildRecords(allianceIds)
    }

    /**
     * Returns the count of pending invites for a team — used for the sidebar badge.
     */
    fun getInviteCount(session: UserSession): Int = try {
        readTransaction {
            AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status eq STATUS_INVITED)
                }
                .count().toInt()
        }
    } catch (_: Throwable) {
        0
    }

    /**
     * Creates a new alliance. The calling team becomes the ADMIN.
     * Requires ADMIN or above.
     */
    fun createAlliance(
        session: UserSession,
        name: String,
        eventKey: String?,
        notes: String?,
        year: Int? = null,
        eventCode: String? = null
    ): AllianceRecord {
        if (!session.role.isAtLeast(UserRole.ADMIN)) {
            throw ApiException(HttpStatusCode.Forbidden, "Admin access required to create an alliance")
        }
        if (name.isBlank()) throw ApiException(HttpStatusCode.BadRequest, "Alliance name is required")

        return transaction {
            val now = Instant.now()
            
            // Get current configurations to initialize the alliance configs
            val creatorMatch = ConfigService.getConfigJson(session.teamNumber, session.program)
            val creatorPit = ConfigService.getPitConfigJson(session.teamNumber, session.program)
            val creatorQual = ConfigService.getQualitativeConfigJson(session.teamNumber, session.program)

            // Deactivate all other memberships for this team and program first
            AllianceMemberships.update({
                (AllianceMemberships.teamNumber eq session.teamNumber) and
                (AllianceMemberships.program eq session.program)
            }) {
                it[AllianceMemberships.active] = false
            }

            var finalYear = year
            var finalCode = eventCode?.trim()?.takeIf { it.isNotBlank() }
            var computedKey = eventKey?.trim()?.takeIf { it.isNotBlank() }

            if (finalYear != null && finalCode != null) {
                computedKey = "${finalYear}${finalCode.lowercase()}"
            } else if (computedKey != null && computedKey.length > 4 && computedKey.take(4).all { it.isDigit() }) {
                finalYear = computedKey.take(4).toIntOrNull()
                finalCode = computedKey.drop(4)
            }

            val allianceId = ScoutingAlliances.insertAndGetId {
                it[ScoutingAlliances.name] = name.trim()
                it[ownerTeamNumber] = session.teamNumber
                it[ScoutingAlliances.program] = session.program
                it[ScoutingAlliances.eventKey] = computedKey
                it[ScoutingAlliances.notes] = notes?.trim()?.takeIf { v -> v.isNotBlank() }
                it[ScoutingAlliances.year] = finalYear
                it[ScoutingAlliances.eventCode] = finalCode
                it[matchConfigJson] = creatorMatch
                it[pitConfigJson] = creatorPit
                it[qualitativeConfigJson] = creatorQual
                it[createdAt] = now
                it[updatedAt] = now
            }
            AllianceMemberships.insertAndGetId {
                it[AllianceMemberships.allianceId] = allianceId
                it[teamNumber] = session.teamNumber
                it[program] = session.program
                it[status] = STATUS_ADMIN
                it[invitedAt] = now
                it[respondedAt] = now
                it[active] = true
            }
            announceAllianceChange(allianceId.value)
            clearEffectiveSettingsCache()
            buildRecord(allianceId.value)!!
        }
    }

    /**
     * Updates an alliance's name, eventKey, and notes.
     * Only an alliance admin may call this.
     */
    fun updateAlliance(
        session: UserSession,
        allianceId: String,
        name: String,
        eventKey: String?,
        notes: String?,
        year: Int? = null,
        eventCode: String? = null
    ): AllianceRecord {
        val allianceUuid = UUID.fromString(allianceId)
        requireAdmin(session, allianceUuid)
        if (name.isBlank()) throw ApiException(HttpStatusCode.BadRequest, "Alliance name is required")

        return transaction {
            val now = Instant.now()
            var finalYear = year
            var finalCode = eventCode?.trim()?.takeIf { it.isNotBlank() }
            var computedKey = eventKey?.trim()?.takeIf { it.isNotBlank() }

            if (finalYear != null && finalCode != null) {
                computedKey = "${finalYear}${finalCode.lowercase()}"
            } else if (computedKey != null && computedKey.length > 4 && computedKey.take(4).all { it.isDigit() }) {
                finalYear = computedKey.take(4).toIntOrNull()
                finalCode = computedKey.drop(4)
            }

            ScoutingAlliances.update({ ScoutingAlliances.id eq allianceUuid }) {
                it[ScoutingAlliances.name] = name.trim()
                it[ScoutingAlliances.eventKey] = computedKey
                it[ScoutingAlliances.notes] = notes?.trim()?.takeIf { v -> v.isNotBlank() }
                it[ScoutingAlliances.year] = finalYear
                it[ScoutingAlliances.eventCode] = finalCode
                it[updatedAt] = now
            }
            announceAllianceChange(allianceUuid)
            clearEffectiveSettingsCache()
            buildRecord(allianceUuid)!!
        }
    }

    /**
     * Updates an alliance's year, eventCode, and eventKey.
     */
    fun updateAllianceEvent(
        allianceId: UUID,
        year: Int,
        eventCode: String,
        eventKey: String
    ) {
        transaction {
            ScoutingAlliances.update({ ScoutingAlliances.id eq allianceId }) {
                it[ScoutingAlliances.year] = year
                it[ScoutingAlliances.eventCode] = eventCode.trim().lowercase()
                it[ScoutingAlliances.eventKey] = eventKey.trim().lowercase()
                it[updatedAt] = Instant.now()
            }
            announceAllianceChange(allianceId)
            clearEffectiveSettingsCache()
        }
    }

    /**
     * Deletes an alliance and all its membership rows.
     * Only an alliance admin may call this.
     */
    fun deleteAlliance(session: UserSession, allianceId: String) {
        val allianceUuid = UUID.fromString(allianceId)
        requireAdmin(session, allianceUuid)
        transaction {
            // Before the rows go: they say who to tell.
            announceAllianceChange(allianceUuid)
            AllianceMemberships.deleteWhere { AllianceMemberships.allianceId eq allianceUuid }
            ScoutingAlliances.deleteWhere { ScoutingAlliances.id eq allianceUuid }
            clearEffectiveSettingsCache()
        }
    }

    /**
     * Sends an invitation to a partner team to join the alliance.
     * Only an alliance admin may invite.
     */
    fun inviteTeam(session: UserSession, allianceId: String, partnerTeamNumber: Int) {
        val allianceUuid = UUID.fromString(allianceId)
        requireAdmin(session, allianceUuid)
        if (partnerTeamNumber <= 0) throw ApiException(HttpStatusCode.BadRequest, "Invalid team number")
        if (partnerTeamNumber == session.teamNumber) {
            throw ApiException(HttpStatusCode.BadRequest, "You cannot invite your own team")
        }

        transaction {
            // Enforce program matching: if the partner team is already registered only under a different program, throw
            val partnerPrograms = Users
                .select(Users.program)
                .where { Users.teamNumber eq partnerTeamNumber }
                .map { it[Users.program] }
                .toSet()
            if (partnerPrograms.isNotEmpty() && session.program !in partnerPrograms) {
                throw ApiException(
                    HttpStatusCode.BadRequest,
                    "Team $partnerTeamNumber is registered as an ${partnerPrograms.first()} team and cannot be invited to this ${session.program} alliance"
                )
            }

            // Check if already a member
            val existing = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq partnerTeamNumber) and
                    (AllianceMemberships.program eq session.program)
                }
                .firstOrNull()

            if (existing != null) {
                val currentStatus = existing[AllianceMemberships.status]
                if (currentStatus == STATUS_ADMIN || currentStatus == STATUS_ACCEPTED) {
                    throw ApiException(HttpStatusCode.Conflict, "Team $partnerTeamNumber is already a member")
                }
                if (currentStatus == STATUS_INVITED) {
                    throw ApiException(HttpStatusCode.Conflict, "Team $partnerTeamNumber already has a pending invite")
                }
                // Re-invite a declined team
                AllianceMemberships.update({
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq partnerTeamNumber) and
                    (AllianceMemberships.program eq session.program)
                }) {
                    it[status] = STATUS_INVITED
                    it[invitedAt] = Instant.now()
                    it[respondedAt] = null
                }
            } else {
                val now = Instant.now()
                AllianceMemberships.insertAndGetId {
                    it[AllianceMemberships.allianceId] = EntityID(allianceUuid, ScoutingAlliances)
                    it[teamNumber] = partnerTeamNumber
                    it[program] = session.program
                    it[status] = STATUS_INVITED
                    it[invitedAt] = now
                    it[respondedAt] = null
                }
            }
            announceAllianceChange(allianceUuid)
            clearEffectiveSettingsCache()
        }
    }

    /**
     * Accepts or declines an alliance invitation.
     * The calling team must have a pending INVITED membership.
     */
    fun respondToInvite(session: UserSession, allianceId: String, accept: Boolean) {
        val inputUuid = runCatching { UUID.fromString(allianceId) }.getOrElse {
            throw ApiException(HttpStatusCode.BadRequest, "Invalid alliance or invitation id format")
        }
        transaction {
            val membership = AllianceMemberships
                .selectAll().where {
                    ((AllianceMemberships.allianceId eq inputUuid) or (AllianceMemberships.id eq inputUuid)) and
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status eq STATUS_INVITED)
                }
                .firstOrNull()
                ?: throw ApiException(HttpStatusCode.NotFound, "No pending invite found for your team in this alliance")
            val allianceUuid = membership[AllianceMemberships.allianceId]

            if (accept) {
                val hasAnyActive = AllianceMemberships.selectAll().where {
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED)) and
                    (AllianceMemberships.disabled eq false) and
                    (AllianceMemberships.active eq true)
                }.any()

                AllianceMemberships.update({
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program)
                }) {
                    it[status] = STATUS_ACCEPTED
                    it[respondedAt] = Instant.now()
                    it[active] = !hasAnyActive
                }
            } else {
                AllianceMemberships.update({
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program)
                }) {
                    it[status] = STATUS_DECLINED
                    it[respondedAt] = Instant.now()
                }
            }
            announceAllianceChange(allianceUuid.value)
            clearEffectiveSettingsCache()
        }
    }

    /**
     * Removes a member from an alliance.
     * An admin can remove any member.
     * A member can remove themselves (leave alliance).
     */
    fun removeMember(session: UserSession, allianceId: String, targetTeamNumber: Int) {
        val allianceUuid = UUID.fromString(allianceId)
        transaction {
            val allianceRow = ScoutingAlliances.selectAll().where { ScoutingAlliances.id eq allianceUuid }.firstOrNull()
                ?: throw ApiException(HttpStatusCode.NotFound, "Alliance not found")
            val allianceProgram = allianceRow[ScoutingAlliances.program]

            // Check if caller is admin in the alliance
            val isCallerAdmin = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status eq STATUS_ADMIN)
                }
                .any()
            val isSelf = targetTeamNumber == session.teamNumber && allianceProgram == session.program

            if (!isCallerAdmin && !isSelf) {
                throw ApiException(HttpStatusCode.Forbidden, "Only alliance admins can remove other members")
            }

            // Check target status
            val targetMembership = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq targetTeamNumber) and
                    (AllianceMemberships.program eq allianceProgram)
                }
                .firstOrNull() ?: throw ApiException(HttpStatusCode.NotFound, "Member not found")

            val isTargetAdmin = targetMembership[AllianceMemberships.status] == STATUS_ADMIN
            if (isTargetAdmin) {
                val adminCount = AllianceMemberships
                    .selectAll().where {
                        (AllianceMemberships.allianceId eq allianceUuid) and
                        (AllianceMemberships.status eq STATUS_ADMIN)
                    }
                    .count().toInt()
                if (adminCount <= 1) {
                    throw ApiException(HttpStatusCode.BadRequest, "The last admin cannot leave or be removed. Delete the alliance instead.")
                }
            }

            // Before the row goes, so the team leaving hears too.
            announceAllianceChange(allianceUuid)
            AllianceMemberships.deleteWhere {
                (AllianceMemberships.allianceId eq allianceUuid) and
                (AllianceMemberships.teamNumber eq targetTeamNumber) and
                (AllianceMemberships.program eq allianceProgram)
            }
            clearEffectiveSettingsCache()
        }
    }

    /**
     * Imports existing scouting data from a source team already stored on this server
     * into the caller's team dataset so the data is immediately shared with accepted
     * alliance partners.
     * Only an alliance admin may import.
     */
    fun importAllianceData(
        session: UserSession,
        allianceId: String,
        sourceTeamNumber: Int,
        eventKey: String?,
        includeMatchScouting: Boolean,
        includePitScouting: Boolean,
        includeQualitativeScouting: Boolean
    ): AllianceImportResult {
        val allianceUuid = UUID.fromString(allianceId)
        requireAdmin(session, allianceUuid)
        if (sourceTeamNumber <= 0) {
            throw ApiException(HttpStatusCode.BadRequest, "Invalid source team number")
        }
        if (!includeMatchScouting && !includePitScouting && !includeQualitativeScouting) {
            throw ApiException(HttpStatusCode.BadRequest, "Select at least one scouting data type to import")
        }

        val normalizedEventKey = eventKey?.trim()?.takeIf { it.isNotBlank() }
        val importOnlyNullEvent = normalizedEventKey == "__NO_EVENT__"
        val selectedEventKey = normalizedEventKey?.takeUnless { it == "__NO_EVENT__" }
        val now = Instant.now()

        fun requireAcceptedPartner() {
            val isAcceptedPartner = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq sourceTeamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED)) and
                    (AllianceMemberships.disabled eq false)
                }
                .any()
            if (!isAcceptedPartner) {
                throw ApiException(HttpStatusCode.Forbidden, "Source team is not an accepted member of this alliance")
            }
        }

        // Checked before any photo work, so a refused request costs nothing; checked again below inside the
        // transaction that copies the rows, in case the membership changed meanwhile.
        transaction { requireAcceptedPartner() }

        // Move any base64 photos still in either team's rows into the blob store first, so the copies made below
        // carry blob links. Both sides, because the duplicate check compares dataJson: a base64 row on one side
        // and a blob link on the other would no longer match and the entry would be copied twice. Only the entry
        // types being imported, so the request does no more photo work than it needs.
        for (team in listOf(sourceTeamNumber, session.teamNumber)) {
            com.obsidianscout.blob.BlobMigrationService.migrateTeamEntries(
                team, session.program,
                matchScouting = includeMatchScouting, pitScouting = includePitScouting, qualitativeScouting = includeQualitativeScouting
            )
        }

        return transaction {
            requireAcceptedPartner()

            var skippedDuplicates = 0

            val importedMatch = if (includeMatchScouting) {
                val sourceRows = (when {
                    importOnlyNullEvent -> ScoutingEntries
                        .selectAll().where {
                            (ScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (ScoutingEntries.program eq session.program) and
                            ScoutingEntries.eventKey.isNull()
                        }
                    selectedEventKey == null -> {
                    ScoutingEntries
                        .selectAll().where {
                            (ScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (ScoutingEntries.program eq session.program)
                        }
                    }
                    else -> {
                    ScoutingEntries
                        .selectAll().where {
                            (ScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (ScoutingEntries.program eq session.program) and
                            (ScoutingEntries.eventKey eq selectedEventKey)
                        }
                    }
                }).toList()
                val existing = ScoutingEntries
                    .selectAll().where {
                        (ScoutingEntries.ownerTeamNumber eq session.teamNumber) and
                        (ScoutingEntries.program eq session.program)
                    }
                    .map { row ->
                        scoutingFingerprint(
                            row[ScoutingEntries.targetTeamNumber],
                            row[ScoutingEntries.eventKey],
                            row[ScoutingEntries.matchKey],
                            row[ScoutingEntries.matchNumber],
                            row[ScoutingEntries.dataJson]
                        )
                    }
                    .toMutableSet()

                var imported = 0
                sourceRows.forEach { row ->
                    val destinationEventKey = selectedEventKey ?: row[ScoutingEntries.eventKey]
                    val fingerprint = scoutingFingerprint(
                        row[ScoutingEntries.targetTeamNumber],
                        destinationEventKey,
                        row[ScoutingEntries.matchKey],
                        row[ScoutingEntries.matchNumber],
                        row[ScoutingEntries.dataJson]
                    )
                    if (existing.add(fingerprint)) {
                        ScoutingEntries.insertAndGetId {
                            it[ownerTeamNumber] = session.teamNumber
                            it[program] = session.program
                            it[targetTeamNumber] = row[ScoutingEntries.targetTeamNumber]
                            it[ScoutingEntries.eventKey] = destinationEventKey
                            it[ScoutingEntries.matchKey] = row[ScoutingEntries.matchKey]
                            it[ScoutingEntries.matchNumber] = row[ScoutingEntries.matchNumber]
                            it[dataJson] = row[ScoutingEntries.dataJson]
                            it[submittedByUserId] = EntityID(UUID.fromString(session.userId), Users)
                            it[createdAt] = now
                        }
                        imported++
                    } else {
                        skippedDuplicates++
                    }
                }
                imported
            } else {
                0
            }

            val importedPit = if (includePitScouting) {
                val sourceRows = (when {
                    importOnlyNullEvent -> PitScoutingEntries
                        .selectAll().where {
                            (PitScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (PitScoutingEntries.program eq session.program) and
                            PitScoutingEntries.eventKey.isNull()
                        }
                    selectedEventKey == null -> {
                    PitScoutingEntries
                        .selectAll().where {
                            (PitScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (PitScoutingEntries.program eq session.program)
                        }
                    }
                    else -> {
                    PitScoutingEntries
                        .selectAll().where {
                            (PitScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (PitScoutingEntries.program eq session.program) and
                            (PitScoutingEntries.eventKey eq selectedEventKey)
                        }
                    }
                }).toList()
                val existing = PitScoutingEntries
                    .selectAll().where {
                        (PitScoutingEntries.ownerTeamNumber eq session.teamNumber) and
                        (PitScoutingEntries.program eq session.program)
                    }
                    .map { row ->
                        pitFingerprint(
                            row[PitScoutingEntries.targetTeamNumber],
                            row[PitScoutingEntries.eventKey],
                            row[PitScoutingEntries.dataJson]
                        )
                    }
                    .toMutableSet()

                var imported = 0
                sourceRows.forEach { row ->
                    val destinationEventKey = selectedEventKey ?: row[PitScoutingEntries.eventKey]
                    val fingerprint = pitFingerprint(
                        row[PitScoutingEntries.targetTeamNumber],
                        destinationEventKey,
                        row[PitScoutingEntries.dataJson]
                    )
                    if (existing.add(fingerprint)) {
                        PitScoutingEntries.insertAndGetId {
                            it[ownerTeamNumber] = session.teamNumber
                            it[program] = session.program
                            it[targetTeamNumber] = row[PitScoutingEntries.targetTeamNumber]
                            it[PitScoutingEntries.eventKey] = destinationEventKey
                            it[dataJson] = row[PitScoutingEntries.dataJson]
                            it[submittedByUserId] = EntityID(UUID.fromString(session.userId), Users)
                            it[createdAt] = now
                        }
                        imported++
                    } else {
                        skippedDuplicates++
                    }
                }
                imported
            } else {
                0
            }

            val importedQualitative = if (includeQualitativeScouting) {
                val sourceRows = (when {
                    importOnlyNullEvent -> QualitativeScoutingEntries
                        .selectAll().where {
                            (QualitativeScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (QualitativeScoutingEntries.program eq session.program) and
                            QualitativeScoutingEntries.eventKey.isNull()
                        }
                    selectedEventKey == null -> {
                    QualitativeScoutingEntries
                        .selectAll().where {
                            (QualitativeScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (QualitativeScoutingEntries.program eq session.program)
                        }
                    }
                    else -> {
                    QualitativeScoutingEntries
                        .selectAll().where {
                            (QualitativeScoutingEntries.ownerTeamNumber eq sourceTeamNumber) and
                            (QualitativeScoutingEntries.program eq session.program) and
                            (QualitativeScoutingEntries.eventKey eq selectedEventKey)
                        }
                    }
                }).toList()
                val existing = QualitativeScoutingEntries
                    .selectAll().where {
                        (QualitativeScoutingEntries.ownerTeamNumber eq session.teamNumber) and
                        (QualitativeScoutingEntries.program eq session.program)
                    }
                    .map { row ->
                        scoutingFingerprint(
                            row[QualitativeScoutingEntries.targetTeamNumber],
                            row[QualitativeScoutingEntries.eventKey],
                            row[QualitativeScoutingEntries.matchKey],
                            row[QualitativeScoutingEntries.matchNumber],
                            row[QualitativeScoutingEntries.dataJson]
                        )
                    }
                    .toMutableSet()

                var imported = 0
                sourceRows.forEach { row ->
                    val destinationEventKey = selectedEventKey ?: row[QualitativeScoutingEntries.eventKey]
                    val fingerprint = scoutingFingerprint(
                        row[QualitativeScoutingEntries.targetTeamNumber],
                        destinationEventKey,
                        row[QualitativeScoutingEntries.matchKey],
                        row[QualitativeScoutingEntries.matchNumber],
                        row[QualitativeScoutingEntries.dataJson]
                    )
                    if (existing.add(fingerprint)) {
                        QualitativeScoutingEntries.insertAndGetId {
                            it[ownerTeamNumber] = session.teamNumber
                            it[program] = session.program
                            it[targetTeamNumber] = row[QualitativeScoutingEntries.targetTeamNumber]
                            it[QualitativeScoutingEntries.eventKey] = destinationEventKey
                            it[QualitativeScoutingEntries.matchKey] = row[QualitativeScoutingEntries.matchKey]
                            it[QualitativeScoutingEntries.matchNumber] = row[QualitativeScoutingEntries.matchNumber]
                            it[dataJson] = row[QualitativeScoutingEntries.dataJson]
                            it[submittedByUserId] = EntityID(UUID.fromString(session.userId), Users)
                            it[createdAt] = now
                        }
                        imported++
                    } else {
                        skippedDuplicates++
                    }
                }
                imported
            } else {
                0
            }

            AllianceImportResult(
                importedMatchScouting = importedMatch,
                importedPitScouting = importedPit,
                importedQualitativeScouting = importedQualitative,
                sourceTeamNumber = sourceTeamNumber,
                eventKey = selectedEventKey,
                skippedDuplicates = skippedDuplicates
            )
        }
    }

    fun listImportSources(session: UserSession): List<AllianceImportSourceRecord> {
        if (!session.role.isAtLeast(UserRole.ADMIN)) {
            throw ApiException(HttpStatusCode.Forbidden, "Admin access required")
        }

        return readTransaction {
            val partnerTeams = getAlliancePartnerTeams(session.teamNumber, session.program)
            if (partnerTeams.isEmpty()) return@readTransaction emptyList()

            val sources = mutableMapOf<Pair<Int, String?>, MutableImportSourceCounts>()

            ScoutingEntries.selectAll().where {
                (ScoutingEntries.ownerTeamNumber inList partnerTeams) and
                (ScoutingEntries.program eq session.program)
            }.forEach { row ->
                sources.getOrPut(row[ScoutingEntries.ownerTeamNumber] to row[ScoutingEntries.eventKey]) {
                    MutableImportSourceCounts()
                }.matchScoutingCount++
            }
            PitScoutingEntries.selectAll().where {
                (PitScoutingEntries.ownerTeamNumber inList partnerTeams) and
                (PitScoutingEntries.program eq session.program)
            }.forEach { row ->
                sources.getOrPut(row[PitScoutingEntries.ownerTeamNumber] to row[PitScoutingEntries.eventKey]) {
                    MutableImportSourceCounts()
                }.pitScoutingCount++
            }
            QualitativeScoutingEntries.selectAll().where {
                (QualitativeScoutingEntries.ownerTeamNumber inList partnerTeams) and
                (QualitativeScoutingEntries.program eq session.program)
            }.forEach { row ->
                sources.getOrPut(row[QualitativeScoutingEntries.ownerTeamNumber] to row[QualitativeScoutingEntries.eventKey]) {
                    MutableImportSourceCounts()
                }.qualitativeScoutingCount++
            }

            sources.map { (key, counts) ->
                AllianceImportSourceRecord(
                    teamNumber = key.first,
                    eventKey = key.second,
                    matchScoutingCount = counts.matchScoutingCount,
                    pitScoutingCount = counts.pitScoutingCount,
                    qualitativeScoutingCount = counts.qualitativeScoutingCount
                )
            }.sortedWith(compareBy<AllianceImportSourceRecord> { it.teamNumber }.thenBy { it.eventKey ?: "" })
        }
    }

    /**
     * Returns all team numbers that are ACCEPTED/ADMIN alliance partners of the given team.
     * Used by ScoutingService / PitScoutingService / QualitativeScoutingService
     * to transparently include partner data in list queries.
     */
    fun getAlliancePartnerTeams(teamNumber: Int, program: String = "FRC"): Set<Int> {
        // Public data is the owner team's own entries only: partners never agreed to publish theirs.
        if (com.obsidianscout.publicdata.PublicViewContext.current() != null) return emptySet()
        return queryAlliancePartnerTeams(teamNumber, program)
    }

    private fun queryAlliancePartnerTeams(teamNumber: Int, program: String): Set<Int> = readTransaction {
        // Find all alliance IDs where this team is ADMIN or ACCEPTED and active in this program
        val myAllianceIds = AllianceMemberships
            .selectAll().where {
                (AllianceMemberships.teamNumber eq teamNumber) and
                (AllianceMemberships.program eq program) and
                (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED)) and
                (AllianceMemberships.disabled eq false) and
                (AllianceMemberships.active eq true)
            }
            .map { it[AllianceMemberships.allianceId].value }

        if (myAllianceIds.isEmpty()) return@readTransaction emptySet()

        // Find all other ACCEPTED/ADMIN members in those alliances who are not disabled and are active.
        AllianceMemberships
            .selectAll().where {
                (AllianceMemberships.allianceId inList myAllianceIds) and
                (AllianceMemberships.program eq program) and
                (AllianceMemberships.teamNumber neq teamNumber) and
                (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED)) and
                (AllianceMemberships.disabled eq false) and
                (AllianceMemberships.active eq true)
            }
            .map { it[AllianceMemberships.teamNumber] }
            .toSet()
    }

    /**
     * Checks if a team has an active (ACCEPTED or ADMIN) alliance membership
     * and returns the alliance ID.
     */
    fun getActiveAllianceId(teamNumber: Int, program: String = "FRC"): UUID? = readTransaction {
        AllianceMemberships
            .selectAll().where {
                (AllianceMemberships.teamNumber eq teamNumber) and
                (AllianceMemberships.program eq program) and
                (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED)) and
                (AllianceMemberships.disabled eq false) and
                (AllianceMemberships.active eq true)
            }
            .firstOrNull()
            ?.get(AllianceMemberships.allianceId)
            ?.value
    }

    /**
     * Checks if the team is an ADMIN in the alliance.
     */
    fun isAllianceAdmin(teamNumber: Int, allianceId: UUID, program: String? = null): Boolean = readTransaction {
        AllianceMemberships
            .selectAll().where {
                val base = (AllianceMemberships.allianceId eq allianceId) and
                    (AllianceMemberships.teamNumber eq teamNumber) and
                    (AllianceMemberships.status eq STATUS_ADMIN)
                if (program != null) base and (AllianceMemberships.program eq program) else base
            }
            .any()
    }

    /**
     * Promotes an ACCEPTED member to ADMIN.
     */
    fun promoteMember(session: UserSession, allianceId: String, targetTeamNumber: Int) {
        val allianceUuid = UUID.fromString(allianceId)
        requireAdmin(session, allianceUuid)
        transaction {
            val membership = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq targetTeamNumber) and
                    (AllianceMemberships.program eq session.program)
                }
                .firstOrNull()
                ?: throw ApiException(HttpStatusCode.NotFound, "Member not found")
            
            val currentStatus = membership[AllianceMemberships.status]
            if (currentStatus != STATUS_ACCEPTED) {
                throw ApiException(HttpStatusCode.BadRequest, "Only accepted members can be promoted to admin")
            }
            
            AllianceMemberships.update({
                (AllianceMemberships.allianceId eq allianceUuid) and
                (AllianceMemberships.teamNumber eq targetTeamNumber) and
                (AllianceMemberships.program eq session.program)
            }) {
                it[status] = STATUS_ADMIN
            }
            announceAllianceChange(allianceUuid)
            clearEffectiveSettingsCache()
        }
    }

    /**
     * Gets a single alliance by ID, checking membership.
     */
    fun getAlliance(session: UserSession, allianceId: String): AllianceRecord {
        val allianceUuid = UUID.fromString(allianceId)
        return readTransaction {
            val isMember = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED))
                }
                .any()
            if (!isMember && session.role != UserRole.SUPERADMIN) {
                throw ApiException(HttpStatusCode.Forbidden, "You are not a member of this alliance")
            }

            buildRecord(allianceUuid) ?: throw ApiException(HttpStatusCode.NotFound, "Alliance not found")
        }
    }

    /**
     * Toggles the active status for a team's membership in an alliance, deactivating others in the same program.
     */
    fun toggleDisabledMembership(session: UserSession, allianceId: String, disabled: Boolean) {
        val allianceUuid = UUID.fromString(allianceId)
        transaction {
            AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED))
                }
                .firstOrNull()
                ?: throw ApiException(HttpStatusCode.NotFound, "No accepted membership found for your team in this alliance")

            AllianceMemberships.update({
                (AllianceMemberships.allianceId eq allianceUuid) and
                (AllianceMemberships.teamNumber eq session.teamNumber) and
                (AllianceMemberships.program eq session.program)
            }) {
                it[AllianceMemberships.disabled] = disabled
                if (disabled) {
                    it[AllianceMemberships.active] = false
                }
            }
            announceAllianceChange(allianceUuid)
            clearEffectiveSettingsCache()
        }
    }

    fun toggleActiveMembership(session: UserSession, allianceId: String, active: Boolean) {
        val allianceUuid = UUID.fromString(allianceId)
        transaction {
            AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceUuid) and
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.disabled eq false) and
                    (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED))
                }
                .firstOrNull()
                ?: throw ApiException(HttpStatusCode.NotFound, "No accepted membership found for your team in this alliance")

            if (active) {
                // Deactivate all other memberships for this team and program first
                AllianceMemberships.update({
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program)
                }) {
                    it[AllianceMemberships.active] = false
                }
            }

            AllianceMemberships.update({
                (AllianceMemberships.allianceId eq allianceUuid) and
                (AllianceMemberships.teamNumber eq session.teamNumber) and
                (AllianceMemberships.program eq session.program)
            }) {
                it[AllianceMemberships.active] = active
            }
            announceAllianceChange(allianceUuid)
            clearEffectiveSettingsCache()
        }
    }

    // ────────────────────────────────────
    // Internal helpers
    // ────────────────────────────────────

    /**
     * Tells every team in the alliance (invited, declined and admins included) that its memberships changed, once the
     * transaction commits. Which alliance is active also decides whose selection board a team sees, so that topic goes
     * too. Call it while the rows still name everyone to tell: before a delete, after an insert.
     */
    private fun announceAllianceChange(allianceId: UUID) {
        val teams = AllianceMemberships.select(AllianceMemberships.teamNumber, AllianceMemberships.program)
            .where { AllianceMemberships.allianceId eq allianceId }
            .map { it[AllianceMemberships.teamNumber] to it[AllianceMemberships.program] }
            .toSet()
        if (teams.isEmpty()) return
        val send = {
            teams.forEach { (team, program) ->
                com.obsidianscout.db.NotificationWebSocketManager.invalidateTeam(team, program, listOf("alliances", "alliance-selection"))
            }
        }
        val tx = org.jetbrains.exposed.v1.jdbc.transactions.TransactionManager.currentOrNull()
        if (tx == null) {
            send()
            return
        }
        tx.registerInterceptor(object : org.jetbrains.exposed.v1.core.statements.StatementInterceptor {
            override fun afterCommit(transaction: org.jetbrains.exposed.v1.core.Transaction) = send()
        })
    }

    private fun requireAdmin(session: UserSession, allianceId: UUID) {
        if (!session.role.isAtLeast(UserRole.ADMIN)) {
            throw ApiException(HttpStatusCode.Forbidden, "Admin access required")
        }
        if (session.role == UserRole.SUPERADMIN) return
        readTransaction {
            val isAdmin = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq allianceId) and
                    (AllianceMemberships.teamNumber eq session.teamNumber) and
                    (AllianceMemberships.program eq session.program) and
                    (AllianceMemberships.status eq STATUS_ADMIN)
                }
                .any()
            if (!isAdmin) {
                throw ApiException(HttpStatusCode.Forbidden, "Only alliance admins can perform this action")
            }
        }
    }

    private fun countConfigFields(jsonStr: String?): Int {
        if (jsonStr.isNullOrBlank()) return 0
        return try {
            val element = JsonSupport.json.parseToJsonElement(jsonStr)
            val obj = element as? JsonObject ?: return 0
            val fields = obj["fields"] as? JsonArray ?: return 0
            fields.size
        } catch (_: Throwable) {
            0
        }
    }

    fun validateAllianceRow(allianceRow: org.jetbrains.exposed.v1.core.ResultRow, members: List<AllianceMemberRecord>): AllianceValidationDto {
        val allianceId = allianceRow[ScoutingAlliances.id].value.toString()
        val allianceName = allianceRow[ScoutingAlliances.name]
        val year = allianceRow[ScoutingAlliances.year]
        val eventCode = allianceRow[ScoutingAlliances.eventCode]
        val eventKey = allianceRow[ScoutingAlliances.eventKey]
        val matchConfig = allianceRow[ScoutingAlliances.matchConfigJson]
        val pitConfig = allianceRow[ScoutingAlliances.pitConfigJson]
        val qualConfig = allianceRow[ScoutingAlliances.qualitativeConfigJson]

        val issues = mutableListOf<AllianceConfigIssue>()

        // 1. Event configuration
        val hasEvent = (year != null && !eventCode.isNullOrBlank()) || !eventKey.isNullOrBlank()
        if (!hasEvent) {
            issues.add(
                AllianceConfigIssue(
                    category = "Event Details",
                    location = "Alliance Details → Event Year & Event Code",
                    error = "No event is configured for this alliance.",
                    fixAction = "Go to Alliances → Edit '${allianceName}' → Alliance Details, and enter the Event Year and Event Code (e.g. 2026 and ilch).",
                    impact = "Match schedules and team lists are falling back to each team's local event settings instead of an alliance schedule."
                )
            )
        }

        // 2. Match Scouting Form
        if (countConfigFields(matchConfig) == 0) {
            issues.add(
                AllianceConfigIssue(
                    category = "Match Scouting Form",
                    location = "Alliance Configuration → Game / Match Form",
                    error = "Match scouting form has 0 fields defined.",
                    fixAction = "In Alliance Configuration (Game tab), add fields or click 'Import Local' to copy your team's configuration.",
                    impact = "Match scouting forms are falling back to each team's local match configuration."
                )
            )
        }

        // 3. Pit Scouting Form
        if (countConfigFields(pitConfig) == 0) {
            issues.add(
                AllianceConfigIssue(
                    category = "Pit Scouting Form",
                    location = "Alliance Configuration → Pit Form",
                    error = "Pit scouting form has 0 fields defined.",
                    fixAction = "In Alliance Configuration (Pit tab), add fields or click 'Import Local' to copy your team's configuration.",
                    impact = "Pit scouting forms are falling back to each team's local pit configuration."
                )
            )
        }

        // 4. Qualitative Scouting Form
        if (countConfigFields(qualConfig) == 0) {
            issues.add(
                AllianceConfigIssue(
                    category = "Qualitative Scouting Form",
                    location = "Alliance Configuration → Qualitative Form",
                    error = "Qualitative scouting form has 0 fields defined.",
                    fixAction = "In Alliance Configuration (Qualitative tab), add fields or click 'Import Local' to copy your team's configuration.",
                    impact = "Qualitative scouting forms are falling back to each team's local qualitative configuration."
                )
            )
        }

        return AllianceValidationDto(
            allianceId = allianceId,
            allianceName = allianceName,
            isMisconfigured = issues.isNotEmpty(),
            issues = issues
        )
    }

    fun validateAlliance(allianceId: UUID): AllianceValidationDto? = readTransaction {
        val allianceRow = ScoutingAlliances
            .selectAll().where { ScoutingAlliances.id eq allianceId }
            .firstOrNull() ?: return@readTransaction null
        // validateAllianceRow only looks at the alliance row, so the membership rows aren't read.
        validateAllianceRow(allianceRow, emptyList())
    }

    /**
     * The team's active alliance and its validation, read in one transaction (the banners poll calls this, and every
     * separate transaction is another round trip to the cluster). Null when the team has no active alliance.
     */
    fun getActiveAllianceValidation(teamNumber: Int, program: String = "FRC"): Pair<UUID, AllianceValidationDto?>? = readTransaction {
        val activeAllianceId = getActiveAllianceId(teamNumber, program) ?: return@readTransaction null
        activeAllianceId to validateAlliance(activeAllianceId)
    }

    /**
     * Builds a list of AllianceRecord including all membership rows and configuration validation in exactly 2 queries.
     * Must be called inside a transaction.
     */
    private fun buildRecords(allianceIds: List<UUID>): List<AllianceRecord> {
        if (allianceIds.isEmpty()) return emptyList()

        val alliancesMap = ScoutingAlliances
            .select(
                ScoutingAlliances.id,
                ScoutingAlliances.name,
                ScoutingAlliances.ownerTeamNumber,
                ScoutingAlliances.eventKey,
                ScoutingAlliances.notes,
                ScoutingAlliances.createdAt,
                ScoutingAlliances.updatedAt,
                ScoutingAlliances.year,
                ScoutingAlliances.eventCode,
                ScoutingAlliances.matchConfigJson,
                ScoutingAlliances.pitConfigJson,
                ScoutingAlliances.qualitativeConfigJson
            )
            .where { ScoutingAlliances.id inList allianceIds }
            .associateBy { it[ScoutingAlliances.id].value }

        val membershipsMap = AllianceMemberships
            .selectAll().where { AllianceMemberships.allianceId inList allianceIds }
            .groupBy { it[AllianceMemberships.allianceId].value }

        return allianceIds.mapNotNull { id ->
            val alliance = alliancesMap[id] ?: return@mapNotNull null
            val members = (membershipsMap[id] ?: emptyList()).map { m ->
                AllianceMemberRecord(
                    teamNumber = m[AllianceMemberships.teamNumber],
                    status = m[AllianceMemberships.status],
                    invitedAt = m[AllianceMemberships.invitedAt].toString(),
                    respondedAt = m[AllianceMemberships.respondedAt]?.toString(),
                    disabled = m[AllianceMemberships.disabled],
                    active = m[AllianceMemberships.active]
                )
            }
            AllianceRecord(
                id = id.toString(),
                name = alliance[ScoutingAlliances.name],
                ownerTeamNumber = alliance[ScoutingAlliances.ownerTeamNumber],
                eventKey = alliance[ScoutingAlliances.eventKey],
                notes = alliance[ScoutingAlliances.notes],
                members = members,
                createdAt = alliance[ScoutingAlliances.createdAt].toString(),
                updatedAt = alliance[ScoutingAlliances.updatedAt].toString(),
                year = alliance[ScoutingAlliances.year],
                eventCode = alliance[ScoutingAlliances.eventCode],
                validation = validateAllianceRow(alliance, members)
            )
        }
    }

    /**
     * Builds a full AllianceRecord including all membership rows.
     * Must be called inside a transaction.
     */
    private fun buildRecord(allianceId: UUID): AllianceRecord? {
        return buildRecords(listOf(allianceId)).firstOrNull()
    }

    fun getEffectiveSettings(teamNumber: Int, program: String = "FRC"): com.obsidianscout.integrations.ApiSettings {
        val settings = getEffectiveSettingsCached(teamNumber, program)
        // Applied after the cache so the shared cache only ever holds the team's real event.
        val publicView = com.obsidianscout.publicdata.PublicViewContext.current() ?: return settings
        return publicView.applyEvent(teamNumber, program, settings)
    }

    private fun getEffectiveSettingsCached(teamNumber: Int, program: String): com.obsidianscout.integrations.ApiSettings {
        val key = "$program-$teamNumber"
        val cached = effectiveSettingsCache[key]
        if (cached != null && !cached.isExpired()) {
            val dependencies = cached.dependencies
            if (dependencies != null && com.obsidianscout.db.DataVersion.stillCurrent(dependencies)) {
                com.obsidianscout.db.DataVersion.noteDependencies(dependencies)
                return cached.settings
            }
            // Read while Redis was down: good only until Redis is back and writes can be seen again.
            if (dependencies == null && com.obsidianscout.db.DataVersion.snapshot() == null) return cached.settings
        }

        // Versions before the data: a write that lands while computing retires what's stored here.
        val snapshot = com.obsidianscout.db.DataVersion.snapshot()
        val tracker = com.obsidianscout.db.DataVersion.newTracker()
        val generation = effectiveSettingsGeneration.get()
        val computed = com.obsidianscout.db.DataVersion.withTracker(tracker) { readTransaction {
            val localSettings = com.obsidianscout.integrations.SettingsService.getSettingsRaw(teamNumber, program)
            val activeAllianceId = getActiveAllianceId(teamNumber, program) ?: return@readTransaction localSettings

            val allianceRow = ScoutingAlliances
                .select(ScoutingAlliances.year, ScoutingAlliances.eventCode, ScoutingAlliances.eventKey)
                .where { ScoutingAlliances.id eq activeAllianceId }
                .firstOrNull() ?: return@readTransaction localSettings

            val allianceYear = allianceRow[ScoutingAlliances.year]
            val allianceEventCode = allianceRow[ScoutingAlliances.eventCode]
            val allianceEventKey = allianceRow[ScoutingAlliances.eventKey]

            val (effYear, effCode, effKey) = when {
                allianceYear != null && !allianceEventCode.isNullOrBlank() -> {
                    Triple(allianceYear, allianceEventCode, "${allianceYear}${allianceEventCode.trim().lowercase()}")
                }
                !allianceEventKey.isNullOrBlank() -> {
                    val parsedYear = allianceEventKey.take(4).toIntOrNull() ?: localSettings.year
                    val parsedCode = if (allianceEventKey.length > 4) allianceEventKey.drop(4) else ""
                    Triple(parsedYear, parsedCode, allianceEventKey.trim().lowercase())
                }
                else -> {
                    Triple(localSettings.year, localSettings.eventCode, localSettings.eventKey)
                }
            }

            // Active member team numbers (including ourselves)
            val memberTeamNumbers = AllianceMemberships
                .selectAll().where {
                    (AllianceMemberships.allianceId eq activeAllianceId) and
                    (AllianceMemberships.program eq program) and
                    (AllianceMemberships.status inList listOf(STATUS_ADMIN, STATUS_ACCEPTED)) and
                    (AllianceMemberships.active eq true) and
                    (AllianceMemberships.disabled eq false)
                }
                .map { it[AllianceMemberships.teamNumber] }

            var tbaKey = localSettings.apiKeys.tbaKey
            var firstUsername = localSettings.apiKeys.firstUsername
            var firstKey = localSettings.apiKeys.firstKey
            var match13Key = localSettings.apiKeys.match13Key

            if (tbaKey.isBlank() || firstUsername.isBlank() || firstKey.isBlank() || match13Key.isBlank()) {
                for (memberTeam in memberTeamNumbers) {
                    if (memberTeam == teamNumber) continue
                    val memberSettings = com.obsidianscout.integrations.SettingsService.getSettings(memberTeam, program)
                    if (tbaKey.isBlank() && memberSettings.apiKeys.tbaKey.isNotBlank()) {
                        tbaKey = memberSettings.apiKeys.tbaKey
                    }
                    if ((firstUsername.isBlank() || firstKey.isBlank()) &&
                        memberSettings.apiKeys.firstUsername.isNotBlank() &&
                        memberSettings.apiKeys.firstKey.isNotBlank()) {
                        firstUsername = memberSettings.apiKeys.firstUsername
                        firstKey = memberSettings.apiKeys.firstKey
                    }
                    if (match13Key.isBlank() && memberSettings.apiKeys.match13Key.isNotBlank()) {
                        match13Key = memberSettings.apiKeys.match13Key
                    }
                }
            }

            // The alternate code describes the team's own event; it must not leak onto a different alliance event.
            val sameEvent = effKey.equals(localSettings.resolvedEventKey(), ignoreCase = true)
            localSettings.copy(
                year = effYear,
                eventCode = effCode,
                alternateEventCode = if (sameEvent) localSettings.alternateEventCode else "",
                eventKey = effKey,
                apiKeys = localSettings.apiKeys.copy(
                    tbaKey = tbaKey,
                    firstUsername = firstUsername,
                    firstKey = firstKey,
                    match13Key = match13Key
                )
            )
        }.let { com.obsidianscout.integrations.SharedApiKeyService.applyFallback(it) } }
        if (effectiveSettingsGeneration.get() == generation) {
            effectiveSettingsCache[key] = CachedSettings(computed, snapshot?.let { com.obsidianscout.db.DataVersion.dependencies(tracker, it) })
        }
        return computed
    }

}

private data class MutableImportSourceCounts(
    var matchScoutingCount: Int = 0,
    var pitScoutingCount: Int = 0,
    var qualitativeScoutingCount: Int = 0
)

private fun scoutingFingerprint(
    targetTeamNumber: Int?,
    eventKey: String?,
    matchKey: String?,
    matchNumber: Int?,
    dataJson: String
): String = listOf(targetTeamNumber, eventKey, matchKey, matchNumber, dataJson).joinToString("\u001F") { it?.toString() ?: "" }

private fun pitFingerprint(
    targetTeamNumber: Int?,
    eventKey: String?,
    dataJson: String
): String = listOf(targetTeamNumber, eventKey, dataJson).joinToString("\u001F") { it?.toString() ?: "" }
