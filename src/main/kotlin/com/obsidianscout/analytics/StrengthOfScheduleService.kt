package com.obsidianscout.analytics

import com.obsidianscout.auth.UserSession
import kotlinx.serialization.Serializable
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.sqrt

@Serializable
data class SosMatch(
    val matchKey: String,
    val label: String,
    val played: Boolean,
    /** Chance an event-average robot in this team's slot would win. */
    val avgRobotWinProb: Double,
    /** Partners' combined strength minus average partners, in points. */
    val partnerHelp: Double,
    /** Opponents' combined strength minus an average alliance, in points. */
    val opponentDifficulty: Double
)

@Serializable
data class SosPart(
    val matches: Int,
    /** 1 − Φ(avgNetMargin / diffSd), where avgNetMargin is average (partnerHelp − opponentDifficulty). 0.5 is normal; higher is harder. Null with no matches. */
    val sos: Double? = null,
    val partnerHelp: Double? = null,
    val opponentDifficulty: Double? = null
)

@Serializable
data class TeamSos(
    val teamNumber: Int,
    val full: SosPart,
    val played: SosPart,
    val remaining: SosPart,
    /** Where the team would rank by strength alone (1 = strongest). Projected Rankings shows rank minus this as "luck". */
    val strengthRank: Int? = null,
    val hardest: List<SosMatch> = emptyList(),
    val easiest: List<SosMatch> = emptyList(),
    val matches: List<SosMatch> = emptyList()
)

@Serializable
data class StrengthOfScheduleResponse(
    val eventKey: String,
    /** What the strengths came from, e.g. ["Scouted", "EPA"]. */
    val strengthMetrics: List<String>,
    val allianceSize: Int,
    val teams: List<TeamSos>,
    val note: String? = null
)

/**
 * Strength of schedule (#21): for each of a team's qualification matches, compares partners and opponents against
 * the average of all other teams in the event (avoiding self-exclusion bias). Per-match win chance is
 * Φ(netMargin / diffSd), while overall SOS is 1 − Φ(avgNetMargin / diffSd) so extreme partner/opponent
 * deficits are not clipped away by saturation. Strengths, scaling and noise align with [RankingProjectionService].
 */
object StrengthOfScheduleService {
    data class Input(
        val teams: List<Int>,
        /** (matchKey, label, match) */
        val matches: List<Triple<String, String, RankingProjectionService.SimMatch>>,
        val strengths: Map<Int, Double>
    )

    /** Standard normal CDF (Abramowitz-Stegun 7.1.26), enough for win chances. */
    internal fun phi(x: Double): Double {
        val t = 1.0 / (1.0 + 0.3275911 * abs(x) / sqrt(2.0))
        val y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x / 2.0)
        return if (x >= 0) 0.5 * (1.0 + y) else 0.5 * (1.0 - y)
    }

    /** Pure calculation, for tests and the service. */
    fun compute(input: Input, matchesPerTeamDetail: Int = 3): List<TeamSos> {
        val allTeams = (input.teams + input.matches.flatMap { it.third.red + it.third.blue }).distinct()
        val index = allTeams.withIndex().associate { (i, n) -> n to i }
        val played = input.matches.map { it.third }.filter { it.isPlayed }
        val strengthInput = if (input.strengths.isEmpty() && played.size >= 3) {
            RankingProjectionService.eventOpr(allTeams, index, played)
        } else input.strengths
        val known = allTeams.mapNotNull { strengthInput[it]?.takeIf { v -> v.isFinite() } }
        val median = if (known.isEmpty()) 1.0 else known.sorted()[known.size / 2]
        fun str(t: Int) = strengthInput[t]?.takeIf { it.isFinite() } ?: median
        val totalStrength = allTeams.sumOf { str(it) }
        val eventAvg = if (allTeams.isEmpty()) median else totalStrength / allTeams.size
        fun avgOther(t: Int) = if (allTeams.size > 1) (totalStrength - str(t)) / (allTeams.size - 1) else eventAvg
        val allianceSize = input.matches.firstOrNull()?.third?.red?.size?.takeIf { it > 0 } ?: 3

        // Same scaling to real scores, and empirical-Bayes shrunk noise estimate.
        val pairs = played.flatMap { m ->
            listOf(m.red.sumOf { str(it) } to m.redScore!!.toDouble(), m.blue.sumOf { str(it) } to m.blueScore!!.toDouble())
        }
        val predictedSum = pairs.sumOf { it.first }
        val scale = if (pairs.size >= 4 && predictedSum > 0) pairs.sumOf { it.second } / predictedSum else 1.0
        val meanAlliance = eventAvg * allianceSize * scale
        val priorSd = 0.20 * meanAlliance
        val priorWeight = 8.0
        val noise = (if (pairs.isNotEmpty()) {
            val mse = pairs.sumOf { (pred, actual) -> (actual - pred * scale).let { it * it } } / pairs.size
            sqrt((pairs.size * mse + priorWeight * priorSd * priorSd) / (pairs.size + priorWeight))
        } else {
            priorSd
        }).coerceAtLeast(maxOf(1.0, 0.05 * meanAlliance))
        // The difference of two alliance scores has sqrt(2) times the noise of one.
        val diffSd = noise * sqrt(2.0)

        val strengthRank = allTeams.filter { strengthInput.containsKey(it) }
            .sortedByDescending { str(it) }.withIndex().associate { (i, t) -> t to i + 1 }

        val perTeam = mutableMapOf<Int, MutableList<SosMatch>>()
        for ((key, label, m) in input.matches) {
            for ((own, opp) in listOf(m.red to m.blue, m.blue to m.red)) {
                for (team in own) {
                    val partners = own.filter { it != team }
                    val partnerSum = partners.sumOf { str(it) }
                    val oppSum = opp.sumOf { str(it) }
                    val refAvg = avgOther(team)
                    val partnerHelp = (partnerSum - refAvg * partners.size) * scale
                    val opponentDifficulty = (oppSum - refAvg * opp.size) * scale
                    val netMargin = partnerHelp - opponentDifficulty
                    val winProb = phi(netMargin / diffSd)
                    perTeam.getOrPut(team) { mutableListOf() } += SosMatch(
                        matchKey = key,
                        label = label,
                        played = m.isPlayed,
                        avgRobotWinProb = winProb,
                        partnerHelp = partnerHelp,
                        opponentDifficulty = opponentDifficulty
                    )
                }
            }
        }

        fun part(list: List<SosMatch>): SosPart {
            if (list.isEmpty()) return SosPart(0)
            val avgPartnerHelp = list.map { it.partnerHelp }.average()
            val avgOpponentDifficulty = list.map { it.opponentDifficulty }.average()
            val avgNetMargin = avgPartnerHelp - avgOpponentDifficulty
            return SosPart(
                matches = list.size,
                sos = 1.0 - phi(avgNetMargin / diffSd),
                partnerHelp = avgPartnerHelp,
                opponentDifficulty = avgOpponentDifficulty
            )
        }

        return allTeams.filter { it in perTeam }.map { team ->
            val list = perTeam.getValue(team)
            val byDifficulty = list.sortedBy { it.partnerHelp - it.opponentDifficulty }
            TeamSos(
                teamNumber = team,
                full = part(list),
                played = part(list.filter { it.played }),
                remaining = part(list.filter { !it.played }),
                strengthRank = strengthRank[team],
                hardest = byDifficulty.take(matchesPerTeamDetail),
                easiest = byDifficulty.reversed().take(matchesPerTeamDetail),
                matches = list
            )
        }.sortedByDescending { it.full.sos ?: 0.0 }
    }

    private data class Cached(val hash: Int, val at: Long, val value: StrengthOfScheduleResponse)
    private val cache = java.util.concurrent.ConcurrentHashMap<String, Cached>()
    private const val TTL_MS = 5 * 60_000L
    /** Keys are per event, team and source, so the map would otherwise grow for as long as the server runs. */
    private const val MAX_CACHED = 500

    private fun remember(key: String, value: Cached) {
        cache[key] = value
        if (cache.size > MAX_CACHED) {
            cache.entries.removeIf { value.at - it.value.at >= TTL_MS }
            if (cache.size > MAX_CACHED) {
                cache.entries.sortedBy { it.value.at }.take(cache.size - MAX_CACHED).forEach { cache.remove(it.key, it.value) }
            }
        }
    }

    internal fun cachedCount(): Int = cache.size

    /**
     * [source] null uses the same blend as Projected Rankings; "scouted", "epa", "xp" or "opr" uses only that rating.
     * [teamNumber] limits the matches list to one team (the Team page card).
     */
    fun forEvent(session: UserSession, eventKey: String, source: String? = null, teamNumber: Int? = null): StrengthOfScheduleResponse {
        val inputs = RankingProjectionService.eventInputs(session, eventKey)
        val (strengths, metrics) = when (source?.lowercase()) {
            "scouted" -> inputs.teams.mapNotNull { t -> t.averagePoints?.let { t.teamNumber to it } }.toMap() to listOf("Scouted")
            "epa" -> inputs.teams.mapNotNull { t -> t.epa?.let { t.teamNumber to it } }.toMap() to listOf("EPA")
            "xp" -> inputs.teams.mapNotNull { t -> t.xP?.let { t.teamNumber to it } }.toMap() to listOf("xP")
            "opr" -> inputs.teams.mapNotNull { t -> t.opr?.let { t.teamNumber to it } }.toMap() to listOf(if (inputs.isFtc) "FTC Scout OPR" else "OPR")
            else -> inputs.strengths to inputs.metrics
        }
        val labelled = inputs.matches.indices.map { i ->
            val m = inputs.matches[i]
            Triple(m.matchKey, m.label.ifBlank { "Q${m.matchNumber ?: (i + 1)}" }, inputs.simMatches[i])
        }
        val input = Input(inputs.teams.map { it.teamNumber }, labelled, strengths)
        val cacheKey = "${inputs.eventKey}|${session.program}|${session.teamNumber}|${source ?: "blend"}"
        val hash = input.hashCode()
        val now = System.currentTimeMillis()
        val full = cache[cacheKey]?.takeIf { it.hash == hash && now - it.at < TTL_MS }?.value ?: run {
            val usedOpr = strengths.isEmpty() && labelled.count { it.third.isPlayed } >= 3
            val response = StrengthOfScheduleResponse(
                eventKey = inputs.eventKey,
                strengthMetrics = if (usedOpr) listOf("OPR from this event's scores") else metrics,
                allianceSize = if (inputs.isFtc) 2 else 3,
                teams = compute(input),
                note = when {
                    labelled.isEmpty() -> "No qualification schedule has been published for this event yet."
                    strengths.isEmpty() && !usedOpr -> "No ratings yet, so every schedule shows as normal (0.50)."
                    else -> null
                }
            )
            remember(cacheKey, Cached(hash, now, response))
            response
        }
        // The full per-match list is only needed for one team; keep the table response small.
        return full.copy(teams = full.teams
            .filter { teamNumber == null || it.teamNumber == teamNumber }
            .map { if (teamNumber == null) it.copy(matches = emptyList()) else it })
    }
}
