package com.obsidianscout.scouting

import com.obsidianscout.db.ApiMatches
import com.obsidianscout.db.PitScoutingEntries
import com.obsidianscout.db.QualitativeScoutingEntries
import com.obsidianscout.db.ScoutingAssignments
import com.obsidianscout.db.ScoutingEntries
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.SettingsService
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.selectAll
import java.time.Instant
import java.util.UUID

@Serializable
data class MyRecentEntry(
    val id: String,
    /** "match", "pit" or "qual". */
    val kind: String,
    val eventKey: String? = null,
    val matchKey: String? = null,
    val matchNumber: Int? = null,
    val targetTeamNumber: Int? = null,
    val createdAt: String,
    val isPrescout: Boolean = false
)

@Serializable
data class MyAccuracy(
    val alliances: Int,
    val accuracyPct: Double? = null,
    val avgError: Double? = null,
    /** Positive = over-counted, negative = under-counted. */
    val bias: Double? = null,
    val season: Int? = null
)

@Serializable
data class MyStats(
    val scope: String,
    val eventKey: String? = null,
    val year: Int? = null,
    val matchEntries: Int = 0,
    val pitEntries: Int = 0,
    val qualEntries: Int = 0,
    val prescoutEntries: Int = 0,
    val matchesScouted: Int = 0,
    val teamsScouted: Int = 0,
    val assignmentsTotal: Int = 0,
    val assignmentsCompleted: Int = 0,
    /** Assignments whose match has been played (or that were skipped) but were never completed. */
    val assignmentsMissed: Int = 0,
    /** Completed assignments in a row, counting back from the latest assignment whose match has been played. */
    val onTimeStreak: Int = 0,
    val events: List<ScouterEventCount> = emptyList(),
    /** Null when the team turned off "Scouts can see their own accuracy", or there is nothing to score. */
    val accuracy: MyAccuracy? = null,
    val accuracyHidden: Boolean = false,
    val recent: List<MyRecentEntry> = emptyList(),
    val options: ScouterReportOptions = ScouterReportOptions(emptyList(), emptyList())
)

/**
 * "My stats" (#14): the signed-in user's own scouting record. Counts and accuracy come from
 * [ScouterReportService.buildReport], so they always match what an admin sees on Scout Report.
 */
object MyStatsService {

    private const val RECENT_LIMIT = 15

    fun build(userId: String, teamNumber: Int, program: String, eventKey: String?, year: Int?): MyStats {
        val report = ScouterReportService.buildReport(teamNumber, program, eventKey, year, includePrescout = true)
        val row = report.scouters.firstOrNull { it.userId == userId }
        val showAccuracy = SettingsService.getSettings(teamNumber, program).scoutsSeeOwnAccuracy
        val userUuid = runCatching { UUID.fromString(userId) }.getOrNull()
        val (assignmentSummary, recent, prescout) = if (userUuid == null) Triple(AssignmentSummary(0, 0, 0, 0), emptyList(), 0)
        else readTransaction {
            Triple(assignmentSummary(userUuid, teamNumber, program, eventKey, year), recentEntries(userUuid, teamNumber, program), prescoutCount(userUuid, teamNumber, program, eventKey, year))
        }
        val allOptions = ScouterReportService.listOptions(teamNumber, program)
        val myEvents = row?.events?.map { it.eventKey }?.toSet().orEmpty()
        val options = allOptions.copy(events = allOptions.events.filter { it.eventKey in myEvents || it.eventKey == eventKey })

        val accuracy = if (!showAccuracy || row == null || row.accuracyAlliances == 0) null
        else MyAccuracy(row.accuracyAlliances, row.accuracyPct, row.accuracyAvgError, row.accuracyBias, report.accuracySeason)

        return MyStats(
            scope = report.scope,
            eventKey = report.eventKey,
            year = report.year,
            matchEntries = row?.matchEntries ?: 0,
            pitEntries = row?.pitEntries ?: 0,
            qualEntries = row?.qualEntries ?: 0,
            prescoutEntries = prescout,
            matchesScouted = row?.matchesScouted ?: 0,
            teamsScouted = row?.teamsScouted ?: 0,
            assignmentsTotal = assignmentSummary.total,
            assignmentsCompleted = assignmentSummary.completed,
            assignmentsMissed = assignmentSummary.missed,
            onTimeStreak = assignmentSummary.streak,
            events = row?.events ?: emptyList(),
            accuracy = accuracy,
            accuracyHidden = !showAccuracy,
            recent = recent,
            options = options
        )
    }

    internal data class AssignmentSummary(val total: Int, val completed: Int, val missed: Int, val streak: Int)

    internal data class AssignmentFacts(val status: String, val played: Boolean, val order: Long)

    /** [facts] are in match order. */
    internal fun summarize(facts: List<AssignmentFacts>): AssignmentSummary {
        val total = facts.size
        val completed = facts.count { it.status == "COMPLETED" }
        val missed = facts.count { it.status != "COMPLETED" && (it.played || it.status == "SKIPPED") }
        var streak = 0
        for (f in facts.filter { it.played || it.status == "COMPLETED" || it.status == "SKIPPED" }.sortedByDescending { it.order }) {
            if (f.status == "COMPLETED") streak++ else break
        }
        return AssignmentSummary(total, completed, missed, streak)
    }

    private fun assignmentSummary(userId: UUID, teamNumber: Int, program: String, eventKey: String?, year: Int?): AssignmentSummary {
        val rows = ScoutingAssignments.selectAll().where {
            (ScoutingAssignments.ownerTeamNumber eq teamNumber) and (ScoutingAssignments.program eq program) and
                (ScoutingAssignments.assignedUserId eq userId)
        }.toList().filter { row ->
            val key = row[ScoutingAssignments.eventKey].lowercase()
            when {
                !eventKey.isNullOrBlank() -> key == eventKey.lowercase()
                year != null -> key.startsWith(year.toString())
                else -> true
            }
        }
        val matchKeys = rows.mapNotNull { it[ScoutingAssignments.matchKey] }.distinct()
        val times = if (matchKeys.isEmpty()) emptyMap() else ApiMatches.select(ApiMatches.matchKey, ApiMatches.scheduledTime, ApiMatches.actualTime)
            .where { ApiMatches.matchKey inList matchKeys }
            .associate { it[ApiMatches.matchKey] to (it[ApiMatches.actualTime] to it[ApiMatches.scheduledTime]) }
        val nowSec = Instant.now().epochSecond
        val facts = rows.map { row ->
            val (actual, scheduled) = row[ScoutingAssignments.matchKey]?.let { times[it] } ?: (null to null)
            val played = actual != null || (scheduled != null && scheduled < nowSec)
            val order = actual ?: scheduled ?: row[ScoutingAssignments.createdAt].epochSecond
            AssignmentFacts(row[ScoutingAssignments.status], played, order)
        }
        return summarize(facts)
    }

    private fun prescoutCount(userId: UUID, teamNumber: Int, program: String, eventKey: String?, year: Int?): Int {
        // Same season rule as the scouter report: key's year, else the synced event's year, else when it was made.
        val eventYears = if (eventKey.isNullOrBlank() && year != null) ScouterReportService.loadEventInfo(teamNumber, program).first else emptyMap()
        fun keep(k: String?, createdAt: java.time.Instant?) = when {
            !eventKey.isNullOrBlank() -> k.equals(eventKey, ignoreCase = true)
            year != null -> ScouterReportService.resolveYear(k, eventYears, createdAt) == year
            else -> true
        }
        val m = ScoutingEntries.select(ScoutingEntries.eventKey, ScoutingEntries.createdAt).where {
            (ScoutingEntries.ownerTeamNumber eq teamNumber) and (ScoutingEntries.program eq program) and
                (ScoutingEntries.submittedByUserId eq userId) and (ScoutingEntries.isPrescout eq true)
        }.count { keep(it[ScoutingEntries.eventKey], it[ScoutingEntries.createdAt]) }
        val p = PitScoutingEntries.select(PitScoutingEntries.eventKey, PitScoutingEntries.createdAt).where {
            (PitScoutingEntries.ownerTeamNumber eq teamNumber) and (PitScoutingEntries.program eq program) and
                (PitScoutingEntries.submittedByUserId eq userId) and (PitScoutingEntries.isPrescout eq true)
        }.count { keep(it[PitScoutingEntries.eventKey], it[PitScoutingEntries.createdAt]) }
        val q = QualitativeScoutingEntries.select(QualitativeScoutingEntries.eventKey, QualitativeScoutingEntries.createdAt).where {
            (QualitativeScoutingEntries.ownerTeamNumber eq teamNumber) and (QualitativeScoutingEntries.program eq program) and
                (QualitativeScoutingEntries.submittedByUserId eq userId) and (QualitativeScoutingEntries.isPrescout eq true)
        }.count { keep(it[QualitativeScoutingEntries.eventKey], it[QualitativeScoutingEntries.createdAt]) }
        return m + p + q
    }

    private fun recentEntries(userId: UUID, teamNumber: Int, program: String): List<MyRecentEntry> {
        val match = ScoutingEntries.select(
            ScoutingEntries.id, ScoutingEntries.eventKey, ScoutingEntries.matchKey, ScoutingEntries.matchNumber,
            ScoutingEntries.targetTeamNumber, ScoutingEntries.createdAt, ScoutingEntries.isPrescout
        ).where {
            (ScoutingEntries.ownerTeamNumber eq teamNumber) and (ScoutingEntries.program eq program) and (ScoutingEntries.submittedByUserId eq userId)
        }.orderBy(ScoutingEntries.createdAt, SortOrder.DESC).limit(RECENT_LIMIT).map {
            MyRecentEntry(
                it[ScoutingEntries.id].value.toString(), "match", it[ScoutingEntries.eventKey], it[ScoutingEntries.matchKey],
                it[ScoutingEntries.matchNumber], it[ScoutingEntries.targetTeamNumber], it[ScoutingEntries.createdAt].toString(),
                it[ScoutingEntries.isPrescout]
            )
        }
        val pit = PitScoutingEntries.select(
            PitScoutingEntries.id, PitScoutingEntries.eventKey, PitScoutingEntries.targetTeamNumber,
            PitScoutingEntries.createdAt, PitScoutingEntries.isPrescout
        ).where {
            (PitScoutingEntries.ownerTeamNumber eq teamNumber) and (PitScoutingEntries.program eq program) and (PitScoutingEntries.submittedByUserId eq userId)
        }.orderBy(PitScoutingEntries.createdAt, SortOrder.DESC).limit(RECENT_LIMIT).map {
            MyRecentEntry(
                it[PitScoutingEntries.id].value.toString(), "pit", it[PitScoutingEntries.eventKey], null, null,
                it[PitScoutingEntries.targetTeamNumber], it[PitScoutingEntries.createdAt].toString(), it[PitScoutingEntries.isPrescout]
            )
        }
        val qual = QualitativeScoutingEntries.select(
            QualitativeScoutingEntries.id, QualitativeScoutingEntries.eventKey, QualitativeScoutingEntries.matchKey,
            QualitativeScoutingEntries.matchNumber, QualitativeScoutingEntries.targetTeamNumber,
            QualitativeScoutingEntries.createdAt, QualitativeScoutingEntries.isPrescout
        ).where {
            (QualitativeScoutingEntries.ownerTeamNumber eq teamNumber) and (QualitativeScoutingEntries.program eq program) and
                (QualitativeScoutingEntries.submittedByUserId eq userId)
        }.orderBy(QualitativeScoutingEntries.createdAt, SortOrder.DESC).limit(RECENT_LIMIT).map {
            MyRecentEntry(
                it[QualitativeScoutingEntries.id].value.toString(), "qual", it[QualitativeScoutingEntries.eventKey],
                it[QualitativeScoutingEntries.matchKey], it[QualitativeScoutingEntries.matchNumber],
                it[QualitativeScoutingEntries.targetTeamNumber], it[QualitativeScoutingEntries.createdAt].toString(),
                it[QualitativeScoutingEntries.isPrescout]
            )
        }
        return (match + pit + qual).sortedByDescending { it.createdAt }.take(RECENT_LIMIT)
    }
}
