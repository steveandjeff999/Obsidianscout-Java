package com.obsidianscout.scouting

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.db.ScoutingEntries
import com.obsidianscout.routes.ResolveConflictRequest
import com.obsidianscout.routes.ScoutingEntryRequest
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.jdbc.andWhere
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import com.obsidianscout.db.readTransaction
import org.jetbrains.exposed.v1.jdbc.update
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import java.time.Instant
import java.util.UUID

@Serializable
data class ScoutingEntryRecord(
    val id: String,
    val ownerTeamNumber: Int,
    val targetTeamNumber: Int?,
    val eventKey: String?,
    val matchKey: String?,
    val matchNumber: Int?,
    val data: JsonObject,
    val createdAt: String,
    val isPrescout: Boolean = false,
    val matchPlayedTime: Long? = null,
    val hasDiscrepancy: Boolean = false,
    val conflictingTeams: List<Int> = emptyList(),
    val username: String? = null,
    val completenessPct: Float? = null,
    /** Who submitted it, so a form can tell the scout's own entry (to edit) from a teammate's. Left out when unknown. */
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    val submittedByUserId: String? = null
)

private val consoleLog = org.slf4j.LoggerFactory.getLogger("com.obsidianscout.scouting.ScoutingService")

object ScoutingService {

    fun computeCompleteness(config: ScoutingConfig, data: JsonObject): Float {
        val fields = config.fields.filter {
            val t = it.type.lowercase()
            t !in listOf("label", "divider", "section", "header", "text", "static_text", "info")
        }
        if (fields.isEmpty()) return 100f
        val filled = fields.count { field ->
            val v = data[field.id]
            v != null && v !is JsonNull &&
                    !(v is JsonPrimitive && v.content.isBlank())
        }
        return (filled.toFloat() / fields.size * 100f).coerceIn(0f, 100f)
    }
    /**
     * Lists scouting entries visible to the caller.
     * Every caller (including SUPERADMIN) sees their own team's entries PLUS entries from accepted alliance partner teams.
     */
    fun listEntries(session: UserSession, includePrescout: Boolean = false, all: Boolean = false, eventKey: String? = null): List<ScoutingEntryRecord> {
        return readTransaction {
            val query = ScoutingEntries.selectAll()
            query.andWhere { ScoutingEntries.program eq session.program }
            if (!includePrescout) {
                query.andWhere { ScoutingEntries.isPrescout eq false }
            }
            if (!eventKey.isNullOrBlank()) {
                query.andWhere { ScoutingEntries.eventKey.lowerCase() eq eventKey.trim().lowercase() }
            }
            val partnerTeams = AllianceService.getAlliancePartnerTeams(session.teamNumber, session.program)
            val visibleTeams = partnerTeams + session.teamNumber
            query.andWhere { ScoutingEntries.ownerTeamNumber inList visibleTeams }
            resolveEntriesList(buildRecords(query.orderBy(ScoutingEntries.createdAt, SortOrder.DESC).toList(), session.teamNumber, session.program), session.teamNumber, all)
        }
    }

    fun listPrescoutEntries(session: UserSession, all: Boolean = false, eventKey: String? = null): List<ScoutingEntryRecord> {
        return readTransaction {
            val query = ScoutingEntries.selectAll()
            query.andWhere { (ScoutingEntries.program eq session.program) and (ScoutingEntries.isPrescout eq true) }
            if (!eventKey.isNullOrBlank()) {
                query.andWhere { ScoutingEntries.eventKey.lowerCase() eq eventKey.trim().lowercase() }
            }
            val partnerTeams = AllianceService.getAlliancePartnerTeams(session.teamNumber, session.program)
            val visibleTeams = partnerTeams + session.teamNumber
            query.andWhere { ScoutingEntries.ownerTeamNumber inList visibleTeams }
            resolveEntriesList(buildRecords(query.orderBy(ScoutingEntries.createdAt, SortOrder.DESC).toList(), session.teamNumber, session.program), session.teamNumber, all)
        }
    }

    /**
     * Entries visible to the caller, prescout included, changed at or after [since] (all of them when null). For delta sync.
     * With [eventKey], only that event's entries plus every prescout entry.
     */
    fun listChangedEntries(session: UserSession, since: Instant?, eventKey: String? = null): List<ScoutingEntryRecord> {
        return readTransaction {
            val query = ScoutingEntries.selectAll()
            query.andWhere { ScoutingEntries.program eq session.program }
            val partnerTeams = AllianceService.getAlliancePartnerTeams(session.teamNumber, session.program)
            val visibleTeams = partnerTeams + session.teamNumber
            query.andWhere { ScoutingEntries.ownerTeamNumber inList visibleTeams }
            if (!eventKey.isNullOrBlank()) {
                query.andWhere { (ScoutingEntries.eventKey.lowerCase() eq eventKey.trim().lowercase()) or (ScoutingEntries.isPrescout eq true) }
            }
            if (since != null) {
                query.andWhere { EntrySync.changedSince(ScoutingEntries.updatedAt, ScoutingEntries.createdAt, since) }
            }
            buildRecords(query.orderBy(ScoutingEntries.createdAt, SortOrder.DESC).toList(), session.teamNumber, session.program)
        }
    }

    /** Turns rows into records. Call inside a transaction. */
    private fun buildRecords(rows: List<ResultRow>, teamNumber: Int = 0, program: String = "FRC"): List<ScoutingEntryRecord> {
        val matchKeys = rows.mapNotNull { it[ScoutingEntries.matchKey] }.distinct()
        val matchTimes = if (matchKeys.isNotEmpty()) {
            val matchRows = runCatching {
                com.obsidianscout.integrations.TeamCacheOverrideService.matchRowsByKeys(matchKeys, teamNumber, program)
            }.getOrElse {
                com.obsidianscout.db.ApiMatches.selectAll().where { com.obsidianscout.db.ApiMatches.matchKey inList matchKeys }.toList()
            }
            matchRows.associate { it[com.obsidianscout.db.ApiMatches.matchKey] to (it[com.obsidianscout.db.ApiMatches.actualTime] ?: it[com.obsidianscout.db.ApiMatches.scheduledTime]) }
        } else {
            emptyMap()
        }
        val userIds = rows.map { it[ScoutingEntries.submittedByUserId].value }.distinct()
        val userNames = if (userIds.isNotEmpty()) {
            com.obsidianscout.db.Users.selectAll().where { com.obsidianscout.db.Users.id inList userIds }
                .associate { it[com.obsidianscout.db.Users.id].value to it[com.obsidianscout.db.Users.username] }
                .let { com.obsidianscout.guest.GuestAccounts.withLabels(it) }
        } else {
            emptyMap()
        }
        val rawRecords = rows.map { row ->
            val data = JsonSupport.json.parseToJsonElement(row[ScoutingEntries.dataJson]).jsonObject
            val mKey = row[ScoutingEntries.matchKey]
            val conflictStr = row[ScoutingEntries.conflictingTeams]
            val conflicting = if (conflictStr.isBlank()) emptyList() else conflictStr.split(",").mapNotNull { it.toIntOrNull() }
            ScoutingEntryRecord(
                id = row[ScoutingEntries.id].value.toString(),
                ownerTeamNumber = row[ScoutingEntries.ownerTeamNumber],
                targetTeamNumber = row[ScoutingEntries.targetTeamNumber],
                eventKey = row[ScoutingEntries.eventKey],
                matchKey = mKey,
                matchNumber = row[ScoutingEntries.matchNumber],
                data = data,
                createdAt = row[ScoutingEntries.createdAt].toString(),
                isPrescout = row[ScoutingEntries.isPrescout],
                matchPlayedTime = matchTimes[mKey],
                hasDiscrepancy = row[ScoutingEntries.hasDiscrepancy],
                conflictingTeams = conflicting,
                username = userNames[row[ScoutingEntries.submittedByUserId].value],
                completenessPct = row[ScoutingEntries.completenessPct],
                submittedByUserId = row[ScoutingEntries.submittedByUserId].value.toString()
            )
        }
        return rawRecords
    }

    fun resolveEntriesList(
        rawRecords: List<ScoutingEntryRecord>,
        requestingTeamNumber: Int,
        all: Boolean
    ): List<ScoutingEntryRecord> {
        if (all) {
            return rawRecords
        }
        val grouped = rawRecords.groupBy { Pair(it.matchKey ?: "", it.targetTeamNumber ?: 0) }
        return grouped.values.map { group ->
            if (group.size <= 1) {
                group.first()
            } else {
                group.find { it.ownerTeamNumber == requestingTeamNumber }
                    ?: group.first()
            }
        }
    }

    fun recalculateDiscrepancies(eventKey: String?, matchKey: String?, targetTeamNumber: Int?, isPrescout: Boolean) {
        if (eventKey == null || matchKey == null || targetTeamNumber == null) return
        transaction {
            val entries = ScoutingEntries.selectAll().where {
                (ScoutingEntries.eventKey eq eventKey) and
                (ScoutingEntries.matchKey eq matchKey) and
                (ScoutingEntries.targetTeamNumber eq targetTeamNumber) and
                (ScoutingEntries.isPrescout eq isPrescout)
            }.toList()

            if (entries.isEmpty()) return@transaction

            val now = Instant.now()
            for ((prog, progEntries) in entries.groupBy { it[ScoutingEntries.program] }) {
                for ((ownerTeam, teamRows) in progEntries.groupBy { it[ScoutingEntries.ownerTeamNumber] }) {
                    val visibleTeams = AllianceService.getAlliancePartnerTeams(ownerTeam, prog) + ownerTeam
                    val cohort = progEntries.filter { it[ScoutingEntries.ownerTeamNumber] in visibleTeams }

                    val hasDiscrepancyVal: Boolean
                    val conflictingTeamsVal: String

                    if (cohort.size <= 1) {
                        hasDiscrepancyVal = false
                        conflictingTeamsVal = ""
                    } else {
                        val firstData = JsonSupport.json.parseToJsonElement(cohort.first()[ScoutingEntries.dataJson]).jsonObject
                        val allAgree = cohort.all { row ->
                            val data = JsonSupport.json.parseToJsonElement(row[ScoutingEntries.dataJson]).jsonObject
                            JsonSupport.scoutingDataAgrees(data, firstData)
                        }
                        if (allAgree) {
                            hasDiscrepancyVal = false
                            conflictingTeamsVal = ""
                        } else {
                            hasDiscrepancyVal = true
                            conflictingTeamsVal = cohort.map { it[ScoutingEntries.ownerTeamNumber] }.distinct().sorted().joinToString(",")
                        }
                    }

                    val rowIds = teamRows.map { it[ScoutingEntries.id].value }
                    ScoutingEntries.update({ ScoutingEntries.id inList rowIds }) {
                        it[hasDiscrepancy] = hasDiscrepancyVal
                        it[conflictingTeams] = conflictingTeamsVal
                        it[ScoutingEntries.updatedAt] = now
                    }
                }
            }
        }
    }

    fun createEntry(
        session: UserSession,
        request: ScoutingEntryRequest,
        config: ScoutingConfig,
        isPrescout: Boolean = false
    ): ScoutingEntryRecord {
        val prepared = com.obsidianscout.guest.GuestEntrySanitizer.prepare(session, request, config, com.obsidianscout.guest.GuestForm.MATCH, isPrescout)
        val fromGuest = prepared.fromGuest
        @Suppress("NAME_SHADOWING")
        val session = prepared.session
        @Suppress("NAME_SHADOWING")
        val config = prepared.config
        @Suppress("NAME_SHADOWING")
        val request = ChoiceAnswers.sanitize(config, prepared.request)
        val nonInputTypes = setOf("label", "divider", "section", "header", "text", "static_text", "info")
        val missing = config.fields.filter { field ->
            if (!field.required || field.type.lowercase() in nonInputTypes) return@filter false
            val v = request.data[field.id]
            v == null || v is JsonNull || (v is JsonPrimitive && v.content.isBlank()) ||
                (v is kotlinx.serialization.json.JsonArray && v.isEmpty())
        }
        if (missing.isNotEmpty()) {
            val missingList = missing.joinToString(", ") { it.id }
            throw ApiException(HttpStatusCode.BadRequest, "Missing required fields: $missingList")
        }

        val meta = extractMeta(request.data)
        if (meta.targetTeamNumber == null || meta.matchKey.isNullOrBlank()) {
            throw ApiException(HttpStatusCode.BadRequest, "Team and match are required")
        }

        val kindKey = if (isPrescout) "match-prescout" else "match"
        // A retry of an upload this node already took: same entry, whatever the content comparison says.
        val knownEntryId = RecentSubmissions.find(kindKey, session, request.clientId)

        val duplicate = transaction {
            val partnerTeams = AllianceService.getAlliancePartnerTeams(session.teamNumber, session.program)
            val visibleTeams = partnerTeams + session.teamNumber
            ScoutingEntries.selectAll().where {
                (ScoutingEntries.ownerTeamNumber inList visibleTeams) and
                (ScoutingEntries.program eq session.program) and
                (ScoutingEntries.targetTeamNumber eq meta.targetTeamNumber) and
                (ScoutingEntries.eventKey eq meta.eventKey) and
                (ScoutingEntries.matchKey eq meta.matchKey) and
                (ScoutingEntries.isPrescout eq isPrescout)
            }.toList().let { rows ->
                rows.firstOrNull { knownEntryId != null && it[ScoutingEntries.id].value.toString() == knownEntryId }
                    ?: rows.firstOrNull { row ->
                        val existingData = JsonSupport.json.parseToJsonElement(row[ScoutingEntries.dataJson]).jsonObject
                        JsonSupport.scoutingDataAgrees(existingData, request.data)
                    }
            }
        }

        // Runs for duplicates too: a re-sent entry (offline sync, cache, QR scan) must still clear the assignment.
        val completeAssignments = {
            // A guest did it, not the person it was assigned to.
            if (!fromGuest) try {
                ScoutingAssignmentService.handleScoutingSubmission(
                    ownerTeam = session.teamNumber,
                    program = session.program,
                    eventKey = meta.eventKey,
                    assignmentType = "MATCH",
                    matchNumber = meta.matchNumber,
                    matchKey = meta.matchKey,
                    targetTeamNumber = meta.targetTeamNumber,
                    userId = session.userId
                )
            } catch (e: Exception) {
                // The entry itself is saved; only the assignment still looks open.
                consoleLog.warn("[Scouting] Saved a match entry but could not complete its assignment (event ${meta.eventKey} match ${meta.matchKey} team ${meta.targetTeamNumber})", e)
            }
        }

        if (duplicate != null) {
            RecentSubmissions.remember(kindKey, session, request.clientId, duplicate[ScoutingEntries.id].value.toString())
            completeAssignments()
            val mKey = duplicate[ScoutingEntries.matchKey]
            val matchPlayedTime = transaction {
                mKey?.let { mk ->
                    val matchRow = runCatching {
                        com.obsidianscout.integrations.TeamCacheOverrideService.matchRow(mk, session.teamNumber, session.program)
                    }.getOrElse {
                        com.obsidianscout.db.ApiMatches.selectAll().where { com.obsidianscout.db.ApiMatches.matchKey eq mk }.limit(1).firstOrNull()
                    }
                    matchRow?.let { it[com.obsidianscout.db.ApiMatches.actualTime] ?: it[com.obsidianscout.db.ApiMatches.scheduledTime] }
                }
            }
            val conflictStr = duplicate[ScoutingEntries.conflictingTeams]
            val conflicting = if (conflictStr.isBlank()) emptyList() else conflictStr.split(",").mapNotNull { it.toIntOrNull() }
            return ScoutingEntryRecord(
                id = duplicate[ScoutingEntries.id].value.toString(),
                ownerTeamNumber = duplicate[ScoutingEntries.ownerTeamNumber],
                targetTeamNumber = duplicate[ScoutingEntries.targetTeamNumber],
                eventKey = duplicate[ScoutingEntries.eventKey],
                matchKey = mKey,
                matchNumber = duplicate[ScoutingEntries.matchNumber],
                data = JsonSupport.json.parseToJsonElement(duplicate[ScoutingEntries.dataJson]).jsonObject,
                createdAt = duplicate[ScoutingEntries.createdAt].toString(),
                isPrescout = duplicate[ScoutingEntries.isPrescout],
                matchPlayedTime = matchPlayedTime,
                hasDiscrepancy = duplicate[ScoutingEntries.hasDiscrepancy],
                conflictingTeams = conflicting,
                username = session.username,
                completenessPct = duplicate[ScoutingEntries.completenessPct],
                submittedByUserId = duplicate[ScoutingEntries.submittedByUserId].value.toString()
            )
        }

        val dataJson = JsonSupport.json.encodeToString(JsonElement.serializer(), request.data)
        val now = Instant.now()
        val callerUuid = UUID.fromString(session.userId)
        val completeness = computeCompleteness(config, request.data)

        val id = com.obsidianscout.db.writeTransactionWithRetry {
            ScoutingEntries.insertAndGetId {
                it[ownerTeamNumber] = session.teamNumber
                it[program] = session.program
                it[targetTeamNumber] = meta.targetTeamNumber
                it[eventKey] = meta.eventKey
                it[matchKey] = meta.matchKey
                it[matchNumber] = meta.matchNumber
                it[ScoutingEntries.dataJson] = dataJson
                it[submittedByUserId] = EntityID(callerUuid, com.obsidianscout.db.Users)
                it[createdAt] = now
                it[ScoutingEntries.isPrescout] = isPrescout
                it[completenessPct] = completeness
                it[ScoutingEntries.updatedAt] = now
            }
        }
        RecentSubmissions.remember(kindKey, session, request.clientId, id.value.toString())
        com.obsidianscout.cache.RedisCache.bumpEventVersion(meta.eventKey)

        completeAssignments()

        // Recalculate discrepancies for the group
        recalculateDiscrepancies(meta.eventKey, meta.matchKey, meta.targetTeamNumber, isPrescout)

        if (!fromGuest) runCatching {
            meta.eventKey?.takeIf { it.isNotBlank() }?.let { ek ->
                com.obsidianscout.ai.agent.AgentAutomationService.onScoutingSubmitted(
                    session.teamNumber, session.program, ek, meta.matchNumber, meta.targetTeamNumber
                )
            }
        }

        val matchPlayedTime = transaction {
            meta.matchKey.let { mKey ->
                val matchRow = runCatching {
                    com.obsidianscout.integrations.TeamCacheOverrideService.matchRow(mKey, session.teamNumber, session.program)
                }.getOrElse {
                    com.obsidianscout.db.ApiMatches.selectAll().where { com.obsidianscout.db.ApiMatches.matchKey eq mKey }.limit(1).firstOrNull()
                }
                matchRow?.let { it[com.obsidianscout.db.ApiMatches.actualTime] ?: it[com.obsidianscout.db.ApiMatches.scheduledTime] }
            }
        }

        val (record, conflictStr) = transaction {
            val updatedRow = ScoutingEntries.selectAll().where { ScoutingEntries.id eq id.value }.first()
            val conflictStr = updatedRow[ScoutingEntries.conflictingTeams]
            val conflicting = if (conflictStr.isBlank()) emptyList() else conflictStr.split(",").mapNotNull { it.toIntOrNull() }
            ScoutingEntryRecord(
                id = id.value.toString(),
                ownerTeamNumber = session.teamNumber,
                targetTeamNumber = meta.targetTeamNumber,
                eventKey = meta.eventKey,
                matchKey = meta.matchKey,
                matchNumber = meta.matchNumber,
                data = request.data,
                createdAt = now.toString(),
                isPrescout = isPrescout,
                matchPlayedTime = matchPlayedTime,
                hasDiscrepancy = updatedRow[ScoutingEntries.hasDiscrepancy],
                conflictingTeams = conflicting,
                username = session.username,
                completenessPct = completeness,
                submittedByUserId = session.userId
            ) to conflictStr
        }
        if (record.conflictingTeams.isNotEmpty()) {
            if (!fromGuest) runCatching {
                com.obsidianscout.ai.agent.AgentAutomationService.emitEvent(
                    triggerType = "discrepancy_detected",
                    teamNumber = session.teamNumber,
                    program = session.program,
                    eventKey = meta.eventKey,
                    reason = "Double-scout discrepancy on team ${meta.targetTeamNumber} in ${meta.matchKey ?: "match ${meta.matchNumber}"}",
                    context = mapOf(
                        "match_key" to meta.matchKey.orEmpty(),
                        "team" to (meta.targetTeamNumber?.toString() ?: ""),
                        "conflicting_teams" to conflictStr
                    )
                )
            }
        }
        entriesChanged(session)
        com.obsidianscout.cache.RedisCache.bumpEventVersion(record.eventKey)
        return record
    }

    private fun extractMeta(data: JsonObject): ScoutingEntryMeta {
        val eventKey = readString(data, "eventKey")
        val matchKey = readString(data, "matchKey")
        val matchNumber = readInt(data, "matchNumber")
        val targetTeamNumber = readInt(data, "targetTeamNumber")
        return ScoutingEntryMeta(eventKey, matchKey, matchNumber, targetTeamNumber)
    }

    private fun readString(data: JsonObject, fieldId: String): String? {
        val value = data[fieldId] ?: return null
        if (value is JsonNull) return null
        return (value as? JsonPrimitive)?.content
    }

    private fun readInt(data: JsonObject, fieldId: String): Int? {
        val value = data[fieldId] as? JsonPrimitive ?: return null
        return value.content.toIntOrNull() ?: value.content.toDoubleOrNull()?.toInt()
    }

    fun updateEntry(
        session: UserSession,
        entryId: String,
        request: ScoutingEntryRequest,
        config: ScoutingConfig
    ): ScoutingEntryRecord {
        @Suppress("NAME_SHADOWING")
        val request = ChoiceAnswers.sanitize(config, request)
        val entryUuid = runCatching { UUID.fromString(entryId) }.getOrElse {
            throw ApiException(HttpStatusCode.BadRequest, "Invalid entry ID format")
        }

        val nonInputTypes = setOf("label", "divider", "section", "header", "text", "static_text", "info")
        val missing = config.fields.filter { field ->
            if (!field.required || field.type.lowercase() in nonInputTypes) return@filter false
            val v = request.data[field.id]
            v == null || v is JsonNull || (v is JsonPrimitive && v.content.isBlank()) ||
                (v is kotlinx.serialization.json.JsonArray && v.isEmpty())
        }
        if (missing.isNotEmpty()) {
            val missingList = missing.joinToString(", ") { it.id }
            throw ApiException(HttpStatusCode.BadRequest, "Missing required fields: $missingList")
        }

        val meta = extractMeta(request.data)
        if (meta.targetTeamNumber == null || meta.matchKey.isNullOrBlank()) {
            throw ApiException(HttpStatusCode.BadRequest, "Team and match are required")
        }
        val dataJson = JsonSupport.json.encodeToString(JsonElement.serializer(), request.data)
        val completeness = computeCompleteness(config, request.data)

        return transaction {
            val row = ScoutingEntries.selectAll().where { ScoutingEntries.id eq entryUuid }.firstOrNull()
                ?: throw ApiException(HttpStatusCode.NotFound, "Scouting entry not found")

            val ownerTeam = row[ScoutingEntries.ownerTeamNumber]
            val entryProgram = row[ScoutingEntries.program]
            val callerActiveAllianceId = AllianceService.getActiveAllianceId(session.teamNumber, session.program)
            val entryActiveAllianceId = AllianceService.getActiveAllianceId(ownerTeam, session.program)
            val isAllianceAdmin = callerActiveAllianceId != null && 
                                  callerActiveAllianceId == entryActiveAllianceId && 
                                  AllianceService.isAllianceAdmin(session.teamNumber, callerActiveAllianceId, session.program)

            val isSubmitter = row[ScoutingEntries.submittedByUserId].value.toString() == session.userId
            val isTeamAdmin = (ownerTeam == session.teamNumber && session.role.isAtLeast(UserRole.ADMIN))
            val hasPermission = entryProgram == session.program && (isSubmitter || isTeamAdmin || (isAllianceAdmin && session.role.isAtLeast(UserRole.ADMIN)))

            if (!hasPermission) {
                throw ApiException(HttpStatusCode.Forbidden, "You do not have permission to edit this entry")
            }

            val oldEventKey = row[ScoutingEntries.eventKey]
            val oldMatchKey = row[ScoutingEntries.matchKey]
            val oldTargetTeamNumber = row[ScoutingEntries.targetTeamNumber]
            val oldIsPrescout = row[ScoutingEntries.isPrescout]

            ScoutingEntries.update({ ScoutingEntries.id eq entryUuid }) {
                it[targetTeamNumber] = meta.targetTeamNumber
                it[eventKey] = meta.eventKey
                it[matchKey] = meta.matchKey
                it[matchNumber] = meta.matchNumber
                it[ScoutingEntries.dataJson] = dataJson
                it[completenessPct] = completeness
                it[ScoutingEntries.updatedAt] = Instant.now()
            }

            // Recalculate for both old and new groups
            recalculateDiscrepancies(oldEventKey, oldMatchKey, oldTargetTeamNumber, oldIsPrescout)
            recalculateDiscrepancies(meta.eventKey, meta.matchKey, meta.targetTeamNumber, oldIsPrescout)

            val updatedRow = ScoutingEntries.selectAll().where { ScoutingEntries.id eq entryUuid }.first()
            val data = JsonSupport.json.parseToJsonElement(updatedRow[ScoutingEntries.dataJson]).jsonObject
            val mKey = updatedRow[ScoutingEntries.matchKey]
            val matchPlayedTime = mKey?.let { mk ->
                val matchRow = runCatching {
                    com.obsidianscout.integrations.TeamCacheOverrideService.matchRow(mk, session.teamNumber, session.program)
                }.getOrElse {
                    com.obsidianscout.db.ApiMatches.selectAll().where { com.obsidianscout.db.ApiMatches.matchKey eq mk }.limit(1).firstOrNull()
                }
                matchRow?.let { it[com.obsidianscout.db.ApiMatches.actualTime] ?: it[com.obsidianscout.db.ApiMatches.scheduledTime] }
            }
            val conflictStr = updatedRow[ScoutingEntries.conflictingTeams]
            val conflicting = if (conflictStr.isBlank()) emptyList() else conflictStr.split(",").mapNotNull { it.toIntOrNull() }
            ScoutingEntryRecord(
                id = updatedRow[ScoutingEntries.id].value.toString(),
                ownerTeamNumber = updatedRow[ScoutingEntries.ownerTeamNumber],
                targetTeamNumber = updatedRow[ScoutingEntries.targetTeamNumber],
                eventKey = updatedRow[ScoutingEntries.eventKey],
                matchKey = mKey,
                matchNumber = updatedRow[ScoutingEntries.matchNumber],
                data = data,
                createdAt = updatedRow[ScoutingEntries.createdAt].toString(),
                isPrescout = updatedRow[ScoutingEntries.isPrescout],
                matchPlayedTime = matchPlayedTime,
                hasDiscrepancy = updatedRow[ScoutingEntries.hasDiscrepancy],
                conflictingTeams = conflicting,
                completenessPct = completeness,
                submittedByUserId = updatedRow[ScoutingEntries.submittedByUserId].value.toString()
            )
        }.also { entriesChanged(session) }
    }

    fun deleteEntry(session: UserSession, entryId: String) {
        val entryUuid = runCatching { UUID.fromString(entryId) }.getOrElse {
            throw ApiException(HttpStatusCode.BadRequest, "Invalid entry ID format")
        }
        val evKey = transaction {
            val row = ScoutingEntries.selectAll().where { ScoutingEntries.id eq entryUuid }.firstOrNull()
                ?: throw ApiException(HttpStatusCode.NotFound, "Scouting entry not found")

            val ownerTeam = row[ScoutingEntries.ownerTeamNumber]
            val entryProgram = row[ScoutingEntries.program]
            val callerActiveAllianceId = AllianceService.getActiveAllianceId(session.teamNumber, session.program)
            val entryActiveAllianceId = AllianceService.getActiveAllianceId(ownerTeam, session.program)
            val isAllianceAdmin = callerActiveAllianceId != null && 
                                  callerActiveAllianceId == entryActiveAllianceId && 
                                  AllianceService.isAllianceAdmin(session.teamNumber, callerActiveAllianceId, session.program)

            val isSubmitter = row[ScoutingEntries.submittedByUserId].value.toString() == session.userId
            val isTeamAdmin = (ownerTeam == session.teamNumber && session.role.isAtLeast(UserRole.ADMIN))
            val hasPermission = entryProgram == session.program && (isSubmitter || isTeamAdmin || (isAllianceAdmin && session.role.isAtLeast(UserRole.ADMIN)))

            if (!hasPermission) {
                throw ApiException(HttpStatusCode.Forbidden, "You do not have permission to delete this entry")
            }

            val eventKey = row[ScoutingEntries.eventKey]
            val matchKey = row[ScoutingEntries.matchKey]
            val targetTeamNumber = row[ScoutingEntries.targetTeamNumber]
            val isPrescout = row[ScoutingEntries.isPrescout]

            ScoutingEntries.deleteWhere { ScoutingEntries.id eq entryUuid }
            EntrySync.recordDeletions(EntrySync.KIND_MATCH, listOf(entryId), ownerTeam, row[ScoutingEntries.program])

            // Recalculate discrepancies
            recalculateDiscrepancies(eventKey, matchKey, targetTeamNumber, isPrescout)
            eventKey
        }
        com.obsidianscout.cache.RedisCache.bumpEventVersion(evKey)
        entriesChanged(session)
    }

    /** Pages showing entries or analytics refresh, on this team and any team sharing its entries. */
    private fun entriesChanged(session: UserSession) {
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("scouting"))
    }

    fun resolveConflict(session: UserSession, request: ResolveConflictRequest, config: ScoutingConfig) =
        applyConflictResolution(
            request,
            keptEntryExists = { id -> ScoutingEntries.select(ScoutingEntries.id).where { ScoutingEntries.id eq id }.any() },
            save = { updateEntry(session, request.keepId, it, config) },
            delete = { deleteEntry(session, it) }
        )
}

/**
 * Saves the kept entry and deletes the others as one change, using the same permission checks as a single edit or
 * delete. If any part is refused nothing changes, so a partner's entry can't leave a discrepancy half resolved.
 * An entry that's gone is a 409: to a client, 404 and 405 here mean a server without this route.
 */
internal fun applyConflictResolution(
    request: ResolveConflictRequest,
    keptEntryExists: (UUID) -> Boolean,
    save: (ScoutingEntryRequest) -> Unit,
    delete: (String) -> Unit
) {
    val keepId = runCatching { UUID.fromString(request.keepId) }.getOrElse {
        throw ApiException(HttpStatusCode.BadRequest, "Invalid entry ID format")
    }
    val others = request.deleteIds.filterNot { it.equals(request.keepId, ignoreCase = true) }.distinct()
    if (request.data == null && others.isEmpty()) {
        throw ApiException(HttpStatusCode.BadRequest, "Nothing to resolve")
    }
    try {
        transaction {
            if (!keptEntryExists(keepId)) throw ApiException(HttpStatusCode.NotFound, "Scouting entry not found")
            request.data?.let { save(ScoutingEntryRequest(it)) }
            others.forEach(delete)
        }
    } catch (e: ApiException) {
        throw when (e.status) {
            HttpStatusCode.Forbidden -> ApiException(
                HttpStatusCode.Forbidden,
                "You can't resolve this discrepancy because it includes an entry you can't change. Partner teams' entries need the alliance admin. Nothing was changed."
            )
            HttpStatusCode.NotFound -> ApiException(
                HttpStatusCode.Conflict,
                "These entries changed since you opened them. Refresh and try again. Nothing was changed."
            )
            else -> e
        }
    }
}

private data class ScoutingEntryMeta(
    val eventKey: String?,
    val matchKey: String?,
    val matchNumber: Int?,
    val targetTeamNumber: Int?
)
