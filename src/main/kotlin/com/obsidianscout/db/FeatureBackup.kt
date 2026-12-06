package com.obsidianscout.db

import com.obsidianscout.scouting.AllianceSelectionService
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import java.time.Instant
import java.util.UUID

/** A user's synced preference (#17 pinned pages and later ones), by username because imported users get new ids. */
@Serializable
data class UserPreferenceBackupDto(
    val username: String,
    val teamNumber: Int,
    val program: String = "FRC",
    val key: String,
    val valueJson: String,
    val updatedAt: Long = 0
)

/** A pick-list comment (#52). */
@Serializable
data class PickListCommentBackupDto(
    val teamNumber: Int,
    val program: String = "FRC",
    val eventKey: String,
    val targetTeamNumber: Int,
    val authorUsername: String = "",
    val authorName: String = "",
    val kind: String = "note",
    val body: String,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val deleted: Boolean = false
)

/** A double-scouting decision (#28). */
@Serializable
data class EntryResolutionBackupDto(
    val teamNumber: Int,
    val program: String = "FRC",
    val eventKey: String,
    val matchKey: String,
    val targetTeamNumber: Int,
    val choice: String,
    val chosenEntryId: String? = null,
    val resolvedBy: String = "",
    val resolvedAt: Long = 0
)

/**
 * The SELECTED_FEATURES_PLAN tables' part of [BackupService]: user preferences, pick-list comments and
 * double-scouting decisions. Same shape as [com.obsidianscout.slack.SlackBackup]: export, import, CSV.
 */
object FeatureBackup {
    private val ownerKeyPattern = Regex("^picklist_team_(\\d+)_([A-Z]+)$")

    private fun usersById() = Users.selectAll().associateBy { it[Users.id].value }

    /** Must run inside a transaction. [team] null exports every team. */
    fun exportPreferences(team: Int?, program: String?): List<UserPreferenceBackupDto> {
        val users = usersById()
        return UserPreferences.selectAll().mapNotNull { row ->
            val user = users[row[UserPreferences.userId].value] ?: return@mapNotNull null
            if (team != null && (user[Users.teamNumber] != team || user[Users.program] != (program ?: "FRC"))) return@mapNotNull null
            UserPreferenceBackupDto(
                user[Users.username], user[Users.teamNumber], user[Users.program], row[UserPreferences.prefKey],
                row[UserPreferences.valueJson], row[UserPreferences.updatedAt].toEpochMilli()
            )
        }
    }

    /** Must run inside a transaction. [team] null exports every team. */
    fun exportComments(team: Int?, program: String?): List<PickListCommentBackupDto> {
        val usernames = Users.selectAll().associate { it[Users.id].value.toString() to it[Users.username] }
        val query = if (team == null) PickListComments.selectAll()
        else PickListComments.selectAll().where { PickListComments.ownerKey eq AllianceSelectionService.pickListOwnerKey(team, program ?: "FRC") }
        return query.mapNotNull { row ->
            val owner = ownerKeyPattern.matchEntire(row[PickListComments.ownerKey]) ?: return@mapNotNull null
            PickListCommentBackupDto(
                teamNumber = owner.groupValues[1].toInt(),
                program = owner.groupValues[2],
                eventKey = row[PickListComments.eventKey],
                targetTeamNumber = row[PickListComments.teamNumber],
                authorUsername = usernames[row[PickListComments.authorUserId]].orEmpty(),
                authorName = row[PickListComments.authorName],
                kind = row[PickListComments.kind],
                body = row[PickListComments.body],
                createdAt = row[PickListComments.createdAt].toEpochMilli(),
                updatedAt = row[PickListComments.updatedAt].toEpochMilli(),
                deleted = row[PickListComments.deleted]
            )
        }
    }

    /** Must run inside a transaction. [team] null exports every team. */
    fun exportResolutions(team: Int?, program: String?): List<EntryResolutionBackupDto> {
        val query = if (team == null) EntryResolutions.selectAll()
        else EntryResolutions.selectAll().where { (EntryResolutions.ownerTeamNumber eq team) and (EntryResolutions.program eq (program ?: "FRC")) }
        return query.map { row ->
            EntryResolutionBackupDto(
                row[EntryResolutions.ownerTeamNumber], row[EntryResolutions.program], row[EntryResolutions.eventKey],
                row[EntryResolutions.matchKey], row[EntryResolutions.targetTeamNumber], row[EntryResolutions.choice],
                row[EntryResolutions.chosenEntryId], row[EntryResolutions.resolvedBy], row[EntryResolutions.resolvedAt].toEpochMilli()
            )
        }
    }

    /** Must run inside a transaction, after users are imported. Replaces each user's value for the same key. */
    fun importPreferences(
        items: List<UserPreferenceBackupDto>,
        targetTeam: (Int) -> Int,
        targetProgram: (String) -> String,
        userIdOf: (username: String, team: Int, program: String) -> UUID?
    ): Int {
        var written = 0
        for (p in items) {
            if (p.key.isBlank() || p.key.length > 64) continue
            val userId = userIdOf(p.username, targetTeam(p.teamNumber), targetProgram(p.program)) ?: continue
            UserPreferences.deleteWhere { (UserPreferences.userId eq userId) and (UserPreferences.prefKey eq p.key) }
            UserPreferences.insert {
                it[UserPreferences.userId] = EntityID(userId, Users)
                it[prefKey] = p.key
                it[valueJson] = p.valueJson
                it[updatedAt] = if (p.updatedAt > 0) Instant.ofEpochMilli(p.updatedAt) else Instant.now()
            }
            written++
        }
        return written
    }

    /** Must run inside a transaction. Skips a comment already present (same team, event, target, author and time). */
    fun importComments(
        items: List<PickListCommentBackupDto>,
        targetTeam: (Int) -> Int,
        targetProgram: (String) -> String,
        userIdOf: (username: String, team: Int, program: String) -> UUID?
    ): Int {
        var written = 0
        for (c in items) {
            val team = targetTeam(c.teamNumber)
            val program = targetProgram(c.program)
            val owner = AllianceSelectionService.pickListOwnerKey(team, program)
            val created = if (c.createdAt > 0) Instant.ofEpochMilli(c.createdAt) else Instant.now()
            val exists = PickListComments.selectAll().where {
                (PickListComments.ownerKey eq owner) and (PickListComments.eventKey eq c.eventKey) and
                    (PickListComments.teamNumber eq c.targetTeamNumber) and (PickListComments.createdAt eq created) and
                    (PickListComments.authorName eq c.authorName.take(64))
            }.any()
            if (exists) continue
            PickListComments.insert {
                it[ownerKey] = owner
                it[eventKey] = c.eventKey.take(64)
                it[teamNumber] = c.targetTeamNumber
                it[authorUserId] = userIdOf(c.authorUsername, team, program)?.toString().orEmpty()
                it[authorName] = c.authorName.take(64)
                it[kind] = c.kind.takeIf { k -> k in setOf("pro", "con", "note") } ?: "note"
                it[body] = c.body.take(2000)
                it[createdAt] = created
                it[updatedAt] = if (c.updatedAt > 0) Instant.ofEpochMilli(c.updatedAt) else created
                it[deleted] = c.deleted
            }
            written++
        }
        return written
    }

    /** Must run inside a transaction. Replaces the decision for the same slot. */
    fun importResolutions(items: List<EntryResolutionBackupDto>, targetTeam: (Int) -> Int, targetProgram: (String) -> String): Int {
        var written = 0
        for (r in items) {
            val team = targetTeam(r.teamNumber)
            val program = targetProgram(r.program)
            EntryResolutions.deleteWhere {
                (EntryResolutions.ownerTeamNumber eq team) and (EntryResolutions.program eq program) and
                    (EntryResolutions.eventKey eq r.eventKey) and (EntryResolutions.matchKey eq r.matchKey) and
                    (EntryResolutions.targetTeamNumber eq r.targetTeamNumber)
            }
            EntryResolutions.insert {
                it[ownerTeamNumber] = team
                it[EntryResolutions.program] = program
                it[eventKey] = r.eventKey.take(64)
                it[matchKey] = r.matchKey.take(64)
                it[targetTeamNumber] = r.targetTeamNumber
                it[choice] = r.choice.take(16)
                it[chosenEntryId] = r.chosenEntryId?.take(64)
                it[resolvedBy] = r.resolvedBy.take(64)
                it[resolvedAt] = if (r.resolvedAt > 0) Instant.ofEpochMilli(r.resolvedAt) else Instant.now()
            }
            written++
        }
        return written
    }

    /** Deletes a team's comments and decisions ([com.obsidianscout.admin.StorageManagementService.deleteTeamData]). */
    fun deleteTeam(team: Int, program: String): Int =
        PickListComments.deleteWhere { PickListComments.ownerKey eq AllianceSelectionService.pickListOwnerKey(team, program) } +
            EntryResolutions.deleteWhere { (EntryResolutions.ownerTeamNumber eq team) and (EntryResolutions.program eq program) } +
            SeasonRollovers.deleteWhere { (SeasonRollovers.teamNumber eq team) and (SeasonRollovers.program eq program) } +
            ScoutDeviceStatuses.deleteWhere { (ScoutDeviceStatuses.teamNumber eq team) and (ScoutDeviceStatuses.program eq program) }

    // ---- CSV backups ----

    const val PREFERENCES_CSV = "user_preferences.csv"
    const val COMMENTS_CSV = "pick_list_comments.csv"
    const val RESOLUTIONS_CSV = "entry_resolutions.csv"

    val preferenceHeaders = listOf("username", "team_number", "program", "key", "value_json", "updated_at")
    val commentHeaders = listOf(
        "team_number", "program", "event_key", "target_team_number", "author_username", "author_name", "kind", "body",
        "created_at", "updated_at", "deleted"
    )
    val resolutionHeaders = listOf(
        "team_number", "program", "event_key", "match_key", "target_team_number", "choice", "chosen_entry_id", "resolved_by", "resolved_at"
    )

    fun preferenceRow(p: UserPreferenceBackupDto) =
        listOf(p.username, p.teamNumber.toString(), p.program, p.key, p.valueJson, p.updatedAt.toString())

    fun commentRow(c: PickListCommentBackupDto) = listOf(
        c.teamNumber.toString(), c.program, c.eventKey, c.targetTeamNumber.toString(), c.authorUsername, c.authorName, c.kind,
        c.body, c.createdAt.toString(), c.updatedAt.toString(), c.deleted.toString()
    )

    fun resolutionRow(r: EntryResolutionBackupDto) = listOf(
        r.teamNumber.toString(), r.program, r.eventKey, r.matchKey, r.targetTeamNumber.toString(), r.choice, r.chosenEntryId.orEmpty(),
        r.resolvedBy, r.resolvedAt.toString()
    )

    private fun prog(r: Map<String, String>) = r["program"]?.takeIf { it.isNotBlank() } ?: "FRC"

    fun preferenceFromCsv(r: Map<String, String>): UserPreferenceBackupDto? {
        val username = r["username"]?.takeIf { it.isNotBlank() } ?: return null
        val team = r["team_number"]?.toIntOrNull() ?: return null
        val key = r["key"]?.takeIf { it.isNotBlank() } ?: return null
        return UserPreferenceBackupDto(username, team, prog(r), key, r["value_json"].orEmpty(), r["updated_at"]?.toLongOrNull() ?: 0)
    }

    fun commentFromCsv(r: Map<String, String>): PickListCommentBackupDto? {
        val team = r["team_number"]?.toIntOrNull() ?: return null
        val target = r["target_team_number"]?.toIntOrNull() ?: return null
        val body = r["body"]?.takeIf { it.isNotBlank() } ?: return null
        return PickListCommentBackupDto(
            team, prog(r), r["event_key"].orEmpty(), target, r["author_username"].orEmpty(), r["author_name"].orEmpty(),
            r["kind"]?.takeIf { it.isNotBlank() } ?: "note", body, r["created_at"]?.toLongOrNull() ?: 0,
            r["updated_at"]?.toLongOrNull() ?: 0, r["deleted"].toBoolean()
        )
    }

    fun resolutionFromCsv(r: Map<String, String>): EntryResolutionBackupDto? {
        val team = r["team_number"]?.toIntOrNull() ?: return null
        val target = r["target_team_number"]?.toIntOrNull() ?: return null
        val matchKey = r["match_key"]?.takeIf { it.isNotBlank() } ?: return null
        val choice = r["choice"]?.takeIf { it.isNotBlank() } ?: return null
        return EntryResolutionBackupDto(
            team, prog(r), r["event_key"].orEmpty(), matchKey, target, choice, r["chosen_entry_id"]?.takeIf { it.isNotBlank() },
            r["resolved_by"].orEmpty(), r["resolved_at"]?.toLongOrNull() ?: 0
        )
    }
}
