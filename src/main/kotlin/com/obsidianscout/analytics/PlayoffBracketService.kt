package com.obsidianscout.analytics

import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.ApiMatches
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.IntegrationService
import com.obsidianscout.integrations.TeamCacheOverrideService
import com.obsidianscout.integrations.MatchCanonical
import com.obsidianscout.scouting.AllianceSelectionService
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject

@Serializable
data class BracketTeam(
    val teamNumber: Int,
    val nickname: String? = null,
    /** captain, firstPick, secondPick or backup on the Alliance Selection board; "member" from the playoff schedule. */
    val role: String,
    /** Points this robot is expected to add; null when nothing is known about it (the event's median is used). */
    val points: Double? = null,
    /** Counted in the alliance's score. The rest are reserves. */
    val playing: Boolean = true
)

@Serializable
data class BracketAlliance(val seed: Int, val teams: List<BracketTeam>, val score: Double, val scoreSd: Double)

@Serializable
data class BracketResult(
    val matchKey: String,
    val compLevel: String,
    val setNumber: Int? = null,
    val matchNumber: Int? = null,
    val time: Long? = null,
    val red: List<Int>,
    val blue: List<Int>,
    val redScore: Int,
    val blueScore: Int,
    /** "red" or "blue" as the event decided it, which can differ from the scores: FRC settles playoff ties on tiebreakers. */
    val winner: String? = null
)

@Serializable
data class PlayoffBracketResponse(
    val eventKey: String,
    val isFtc: Boolean,
    val alliances: List<BracketAlliance>,
    val results: List<BracketResult>,
    /** "schedule" when the alliances come from the synced playoff matches, "board" from Alliance Selection. */
    val source: String,
    /** The official bracket being played (2, 4, 6 or 8 alliances), or null to go by the seeds on the board. */
    val size: Int? = null,
    /** Bracket match id to the seed that went on, where the next match shows it. Settles ties and late scores. */
    val winners: Map<String, Int>,
    /** Bracket match id to start time, for matches without a result. */
    val times: Map<String, Long>,
    val timezone: String? = null,
    val metrics: List<String>,
    /** False when there is no scouting, statistics or results to predict from. */
    val hasStrengths: Boolean
)

/**
 * The playoff alliances with what each is expected to score: from the event's playoff schedule once it has synced
 * ([PlayoffSchedule]), and from the Alliance Selection board until then. The bracket itself is worked out by
 * js/services/playoff-bracket.js and the app's playoff_bracket.dart.
 */
object PlayoffBracketService {
    private val roles = listOf("captain", "firstPick", "secondPick", "backup")

    /** (seed, [(role, team)]) for every alliance with at least one robot. */
    internal fun parseBoard(selectionJson: String, slots: Int): List<Pair<Int, List<Pair<String, Int>>>> {
        val board = runCatching { JsonSupport.json.parseToJsonElement(selectionJson).jsonObject }.getOrNull() ?: return emptyList()
        return (1..slots).mapNotNull { seed ->
            val alliance = board["alliance$seed"] as? JsonObject ?: return@mapNotNull null
            val teams = roles.mapNotNull { role ->
                (alliance[role] as? JsonPrimitive)?.contentOrNull?.let(RankingProjectionService::teamNumberFromKey)?.let { role to it }
            }
            if (teams.isEmpty()) null else seed to teams
        }
    }

    /** The winner TBA names for a match, or null for a tie that stands or data from elsewhere. */
    internal fun officialWinner(dataJson: String): String? = runCatching {
        (JsonSupport.json.parseToJsonElement(dataJson).jsonObject["winning_alliance"] as? JsonPrimitive)?.contentOrNull
    }.getOrNull()?.takeIf { it == "red" || it == "blue" }

    fun build(session: UserSession, eventKey: String): PlayoffBracketResponse {
        val inputs = RankingProjectionService.eventInputs(session, eventKey)
        val model = RankingProjectionService.winModel(inputs)
        val names = inputs.teams.associate { it.teamNumber to it.nickname }
        val robots = if (inputs.isFtc) 2 else 3
        val playoffs = IntegrationService.listMatches(inputs.eventKey, session.program, session.teamNumber).filter(PlayoffSchedule::isPlayoff)
        val board = parseBoard(AllianceSelectionService.getSelection(session, inputs.eventKey).selectionJson, 8)
        val official = PlayoffSchedule.read(playoffs, inputs.isFtc, inputs.teams.size, board.size)
        val officialWinners: Map<String, String?> = if (inputs.isFtc) emptyMap() else readTransaction {
            TeamCacheOverrideService.matchRows(inputs.eventKey, session.teamNumber, session.program).associate { row ->
                row[ApiMatches.matchKey] to officialWinner(row[ApiMatches.dataJson])
            }
        }
        // seed, [(role, team)], robots on the field
        val alliances = official?.alliances?.map { a -> Triple(a.seed, a.teams.map { "member" to it }, a.lineup.take(robots)) }
            ?: board.map { (seed, teams) -> Triple(seed, teams, teams.take(robots).map { it.second }) }
        val results = playoffs
            .mapNotNull { m ->
                val red = m.redScore?.takeIf { it >= 0 } ?: return@mapNotNull null
                val blue = m.blueScore?.takeIf { it >= 0 } ?: return@mapNotNull null
                BracketResult(
                    m.matchKey, MatchCanonical.normalizeCompLevel(m.compLevel), m.setNumber, m.matchNumber,
                    m.actualTime ?: m.predictedTime ?: m.scheduledTime,
                    m.redTeams.mapNotNull(RankingProjectionService::teamNumberFromKey),
                    m.blueTeams.mapNotNull(RankingProjectionService::teamNumberFromKey), red, blue,
                    officialWinners[m.matchKey]
                )
            }
        return PlayoffBracketResponse(
            eventKey = inputs.eventKey,
            isFtc = inputs.isFtc,
            alliances = alliances.map { (seed, teams, playing) ->
                BracketAlliance(
                    seed = seed,
                    teams = teams.map { (role, number) ->
                        BracketTeam(number, names[number], role, model.points(number), number in playing)
                    },
                    score = model.score(playing),
                    scoreSd = model.scoreSd(playing)
                )
            },
            results = results,
            source = if (official != null) "schedule" else "board",
            size = official?.size,
            winners = official?.winners.orEmpty(),
            times = official?.times.orEmpty(),
            timezone = (playoffs + inputs.matches).firstNotNullOfOrNull { it.eventTimezone },
            metrics = inputs.metrics,
            hasStrengths = model.hasStrengths
        )
    }
}
