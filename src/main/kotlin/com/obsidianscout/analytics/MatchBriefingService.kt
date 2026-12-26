package com.obsidianscout.analytics

import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.config.ScoutingField
import com.obsidianscout.integrations.IntegrationService
import com.obsidianscout.routes.MatchRecord
import com.obsidianscout.scouting.DoubleScoutService
import com.obsidianscout.scouting.PickListCommentService
import com.obsidianscout.scouting.PitScoutingService
import com.obsidianscout.scouting.QualitativeScoutingService
import com.obsidianscout.scouting.ScoutingEntryRecord
import com.obsidianscout.scouting.ScoutingService
import com.obsidianscout.widgets.WidgetSnapshotService
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlin.math.sqrt

@Serializable
data class BriefingMatchRef(
    val matchKey: String,
    val label: String,
    val compLevel: String,
    val setNumber: Int? = null,
    val matchNumber: Int? = null,
    val time: Long? = null,
    val played: Boolean = false
)

/** What the form says about one field, over the matches that answered it: "Deep 5/7", "3/7", "2.4 (max 5)". */
@Serializable
data class BriefingStat(val label: String, val value: String)

@Serializable
data class BriefingNote(val source: String, val text: String, val match: String? = null)

@Serializable
data class BriefingTeam(
    val teamNumber: Int,
    val nickname: String? = null,
    val isUs: Boolean = false,
    /** Points it is expected to add, on the same scale as the predicted score, and where that puts it at the event. */
    val points: Double? = null,
    val pointsRank: Int? = null,
    val matchesScouted: Int = 0,
    val scoutedAverage: Double? = null,
    val recentAverage: Double? = null,
    val auto: Double? = null,
    val teleop: Double? = null,
    val endgame: Double? = null,
    val low: Double? = null,
    val high: Double? = null,
    /** steady, varies or streaky, from how much its scouted points change between matches. Null under three matches. */
    val consistency: String? = null,
    val climb: List<BriefingStat> = emptyList(),
    val problems: List<BriefingStat> = emptyList(),
    val pit: List<BriefingStat> = emptyList(),
    val notes: List<BriefingNote> = emptyList()
)

@Serializable
data class BriefingAlliance(val color: String, val score: Double, val scoreSd: Double, val winChance: Double, val teams: List<BriefingTeam>)

@Serializable
data class MatchBriefingResponse(
    val eventKey: String,
    val teamNumber: Int,
    val timezone: String? = null,
    val matches: List<BriefingMatchRef>,
    val match: BriefingMatchRef? = null,
    /** red, blue, or null when the chosen match isn't one of the team's own. */
    val ourAlliance: String? = null,
    val red: BriefingAlliance? = null,
    val blue: BriefingAlliance? = null,
    val redScore: Int? = null,
    val blueScore: Int? = null,
    val metrics: List<String> = emptyList(),
    val hasStrengths: Boolean = false,
    val teamsRanked: Int = 0,
    /** False when the match form asks nothing about climbing, or about breakdowns, so the page can say so. */
    val tracksClimb: Boolean = false,
    val tracksProblems: Boolean = false
)

/** Everything a drive team wants to know about one match, on one page. */
object MatchBriefingService {
    private const val MAX_NOTES = 4
    private const val MAX_NOTE = 240
    private const val MAX_PIT = 5
    private val climbWords = Regex("climb|hang|hung|ascen|barge|tower|park|endgame|end game", RegexOption.IGNORE_CASE)
    private val problemWords = Regex(
        "broke|break|died|dead|disabl|no.?show|tipp|malfunc|stuck|jam|disconnect|lost.?comm|comms|foul|penalt|card|immobil|problem|failure",
        RegexOption.IGNORE_CASE
    )
    private val textTypes = setOf("text", "textarea")
    private val layoutTypes = setOf("section", "heading", "divider", "image", "photo", "drawing")

    private fun named(field: ScoutingField, words: Regex) =
        field.type.lowercase() !in textTypes + layoutTypes && (words.containsMatchIn(field.label) || words.containsMatchIn(field.id))

    internal fun problemFields(config: ScoutingConfig) = config.fields.filter { named(it, problemWords) }
    internal fun climbFields(config: ScoutingConfig) =
        config.fields.filter { (named(it, climbWords) || (it.phase.equals("endgame", true) && it.type.lowercase() in setOf("select", "radio"))) && !named(it, problemWords) }

    private fun text(element: JsonElement?): String? = when (element) {
        is JsonPrimitive -> element.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        is JsonArray -> element.mapNotNull(::text).joinToString(", ").takeIf { it.isNotEmpty() }
        else -> null
    }

    private fun optionLabel(field: ScoutingField, value: String) =
        field.options.firstOrNull { it.value == value || it.label == value }?.label?.ifBlank { value } ?: value

    private fun number(value: Double): String =
        if (value == Math.rint(value)) value.toLong().toString() else String.format(java.util.Locale.ROOT, "%.1f", value)

    /** Sums up one field over a robot's matches, or null when nobody answered it. */
    internal fun summarize(field: ScoutingField, entries: List<JsonObject>): BriefingStat? {
        val values = entries.mapNotNull { text(it[field.id]) }
        if (values.isEmpty()) return null
        val value = when (field.type.lowercase()) {
            "checkbox", "toggle", "boolean" -> "${values.count { it.equals("true", true) }}/${values.size}"
            "counter", "number", "rating", "slider", "range", "timer" -> {
                val numbers = values.mapNotNull { it.toDoubleOrNull() }.ifEmpty { return null }
                "${number(numbers.average())} (max ${number(numbers.max())})"
            }
            "multiselect" -> entries.flatMap { (it[field.id] as? JsonArray)?.mapNotNull(::text).orEmpty() }
                .groupingBy { optionLabel(field, it) }.eachCount().entries.sortedByDescending { it.value }.take(3)
                .joinToString(", ") { "${it.key} ${it.value}/${values.size}" }.ifEmpty { return null }
            else -> values.groupingBy { optionLabel(field, it) }.eachCount().entries.sortedByDescending { it.value }.take(3)
                .joinToString(", ") { "${it.key} ${it.value}/${values.size}" }
        }
        return BriefingStat(field.label.ifBlank { field.id }, value)
    }

    /** One entry per match, so two scouts on one robot don't count twice. Entries arrive newest first; the first is kept. */
    internal fun onePerMatch(entries: List<ScoutingEntryRecord>): List<ScoutingEntryRecord> =
        entries.distinctBy { it.matchKey ?: it.id }
            .sortedWith(compareByDescending<ScoutingEntryRecord> { it.matchPlayedTime ?: 0L }.thenByDescending { it.createdAt })

    internal fun consistencyOf(scores: List<Double>): String? {
        if (scores.size < 3) return null
        val mean = scores.average()
        if (mean <= 0) return null
        val spread = sqrt(scores.sumOf { (it - mean) * (it - mean) } / (scores.size - 1)) / mean
        return when {
            spread < 0.25 -> "steady"
            spread < 0.5 -> "varies"
            else -> "streaky"
        }
    }

    private fun refOf(m: MatchRecord) = BriefingMatchRef(
        m.matchKey, m.label, m.compLevel, m.setNumber, m.matchNumber,
        m.predictedTime ?: m.scheduledTime, WidgetSnapshotService.isPlayed(m)
    )

    /** The match asked for, else the team's next one, else its last. */
    internal fun pick(ours: List<MatchRecord>, all: List<MatchRecord>, matchKey: String?): MatchRecord? =
        if (!matchKey.isNullOrBlank()) all.firstOrNull { it.matchKey.equals(matchKey, ignoreCase = true) }
        else ours.firstOrNull { !WidgetSnapshotService.isPlayed(it) } ?: ours.lastOrNull()

    fun build(session: UserSession, eventKeyParam: String, matchKey: String?): MatchBriefingResponse {
        val inputs = RankingProjectionService.eventInputs(session, eventKeyParam)
        val eventKey = inputs.eventKey
        val us = session.teamNumber
        val all = IntegrationService.listMatches(eventKey, session.program, us).sortedWith(WidgetSnapshotService.playOrder)
        val ours = all.filter { WidgetSnapshotService.allianceOf(it, us) != null }
        val match = pick(ours, all, matchKey)
        // Our own matches to choose from, or the whole schedule when we aren't in it (or the asked-for match isn't ours).
        val listed = if (ours.isEmpty() || (match != null && match !in ours)) all else ours
        val timezone = all.firstNotNullOfOrNull { it.eventTimezone }
        if (match == null) return MatchBriefingResponse(eventKey, us, timezone, listed.map(::refOf))

        val model = RankingProjectionService.winModel(inputs)
        val config = ConfigService.getConfig(us, session.program)
        val climb = climbFields(config)
        val problems = problemFields(config)
        val red = match.redTeams.mapNotNull(RankingProjectionService::teamNumberFromKey)
        val blue = match.blueTeams.mapNotNull(RankingProjectionService::teamNumberFromKey)
        val playing = (red + blue).toSet()

        val entries = DoubleScoutService.mergeForAnalytics(ScoutingService.listEntries(session, eventKey = eventKey), session)
            .filter { it.targetTeamNumber in playing }.groupBy { it.targetTeamNumber }
        val qualConfig = ConfigService.getQualitativeConfig(us, session.program)
        val qual = QualitativeScoutingService.listEntries(session, eventKey = eventKey).groupBy { it.targetTeamNumber }
        val pitConfig = ConfigService.getPitConfig(us, session.program)
        val pit = PitScoutingService.listEntries(session, eventKey = eventKey).groupBy { it.targetTeamNumber }
        val comments = PickListCommentService.list(session, eventKey).groupBy { it.teamNumber }
        val labels = all.associate { it.matchKey to it.label }
        val names = inputs.teams.associate { it.teamNumber to it.nickname }
        val ranking = inputs.teams.mapNotNull { t -> model.points(t.teamNumber)?.let { t.teamNumber to it } }.sortedByDescending { it.second }.map { it.first }

        fun notesOf(source: String, config: ScoutingConfig, data: JsonObject, match: String?): List<BriefingNote> =
            config.fields.filter { it.type.lowercase() in textTypes }.mapNotNull { field ->
                text(data[field.id])?.let { BriefingNote(source, it.take(MAX_NOTE), match) }
            }

        fun team(number: Int): BriefingTeam {
            val mine = onePerMatch(entries[number].orEmpty())
            val scores = mine.map { AnalyticsService.scoreEntry(config, it) }
            fun phase(name: String): Double? {
                val fields = config.fields.filter { it.phase.equals(name, ignoreCase = true) }
                if (fields.isEmpty() || mine.isEmpty()) return null
                return mine.map { e -> fields.sumOf { AnalyticsService.fieldScore(it, e.data[it.id]) } }.average()
            }
            val pitData = pit[number]?.firstOrNull()?.data
            // Every source gets a turn before any gets a second, newest first.
            val sources = listOf(
                comments[number].orEmpty().map { BriefingNote(it.kind, it.body.take(MAX_NOTE)) },
                qual[number].orEmpty().flatMap { notesOf("qual", qualConfig, it.data, labels[it.matchKey]) },
                mine.flatMap { notesOf("match", config, it.data, labels[it.matchKey]) },
                pitData?.let { notesOf("pit", pitConfig, it, null) }.orEmpty()
            )
            val notes = (0 until MAX_NOTES).flatMap { i -> sources.mapNotNull { it.getOrNull(i) } }.distinctBy { it.text.lowercase() }.take(MAX_NOTES)
            return BriefingTeam(
                teamNumber = number,
                nickname = names[number],
                isUs = number == us,
                points = model.points(number),
                pointsRank = ranking.indexOf(number).takeIf { it >= 0 }?.plus(1),
                matchesScouted = mine.size,
                scoutedAverage = scores.takeIf { it.isNotEmpty() }?.average(),
                recentAverage = scores.takeIf { it.size > 3 }?.take(3)?.average(),
                auto = phase("auto"),
                teleop = phase("teleop"),
                endgame = phase("endgame"),
                low = scores.minOrNull(),
                high = scores.maxOrNull(),
                consistency = consistencyOf(scores),
                climb = climb.mapNotNull { summarize(it, mine.map { e -> e.data }) },
                problems = problems.mapNotNull { summarize(it, mine.map { e -> e.data }) },
                pit = pitData?.let { data ->
                    pitConfig.fields.filter { it.type.lowercase() !in textTypes + layoutTypes }.mapNotNull { f ->
                        text(data[f.id])?.takeIf { it.length <= 60 }?.let { BriefingStat(f.label, optionLabel(f, it)) }
                    }.take(MAX_PIT)
                }.orEmpty(),
                notes = notes
            )
        }

        val redChance = model.winChance(red, blue)
        return MatchBriefingResponse(
            eventKey = eventKey,
            teamNumber = us,
            timezone = timezone,
            matches = listed.map(::refOf),
            match = refOf(match),
            ourAlliance = WidgetSnapshotService.allianceOf(match, us),
            red = BriefingAlliance("red", model.score(red), model.scoreSd(red), redChance, red.map(::team)),
            blue = BriefingAlliance("blue", model.score(blue), model.scoreSd(blue), 1 - redChance, blue.map(::team)),
            redScore = match.redScore?.takeIf { it >= 0 },
            blueScore = match.blueScore?.takeIf { it >= 0 },
            metrics = inputs.metrics,
            hasStrengths = model.hasStrengths,
            teamsRanked = ranking.size,
            tracksClimb = climb.isNotEmpty(),
            tracksProblems = problems.isNotEmpty()
        )
    }
}
