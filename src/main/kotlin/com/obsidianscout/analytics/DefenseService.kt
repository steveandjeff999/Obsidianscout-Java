package com.obsidianscout.analytics

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.integrations.IntegrationService
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.scouting.ScoutingService
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull

@Serializable
data class DefenseTarget(
    val opponent: Int,
    val defender: Int,
    /** Points the opponent is expected to score undefended. */
    val opponentPoints: Double,
    /** Share of its points the opponent loses when defended (0..0.8). */
    val opponentEffect: Double,
    val opponentEffectIsEstimate: Boolean,
    /** How well our robot defends compared with an average defender (1.0 = average). */
    val defenderStrength: Double,
    /** Points our robot usually scores on offense, given up while defending. */
    val defenderOffense: Double,
    val pointsSaved: Double,
    val net: Double,
    /** High | Medium | Low */
    val confidence: String
)

@Serializable
data class DefensePlanResponse(
    val matchKey: String,
    val ourAlliance: String,
    val ourTeams: List<Int>,
    val opponents: List<Int>,
    /** Best first; only pairs with a positive net are recommended. */
    val options: List<DefenseTarget>,
    val recommendation: String,
    /** Where the defense information came from. */
    val source: String,
    val note: String? = null
)

/**
 * Defense target suggestions (#42). For each opponent T and each of our robots D:
 * `net = T's expected points × T's defense effect × D's defender strength − D's offensive points`.
 * - Defended / defending matches come from the two match-form fields picked in Admin Settings
 *   ([com.obsidianscout.integrations.ApiSettings.defensePlayedField] / `defendedField`). Without them, a robot whose
 *   opponents scored well under their prediction is treated as having faced defense (score inference, noisier).
 * - Effects are shrunk toward the event average with a prior worth 2 matches, so one game doesn't swing them.
 * - Expected points and the score scale come from [RankingProjectionService.eventInputs], like Projected Rankings.
 */
object DefenseService {
    private const val PRIOR = 2.0

    /** 0..1 from a checkbox, a counter or a None / Some / Heavy select. */
    internal fun level(value: JsonElement?, maxCount: Double = 1.0): Double {
        val p = value as? JsonPrimitive ?: return 0.0
        p.booleanOrNull?.let { if (!p.isString) return if (it) 1.0 else 0.0 }
        p.doubleOrNull?.let { return (it / maxCount.coerceAtLeast(1.0)).coerceIn(0.0, 1.0) }
        val s = p.content.trim().lowercase()
        return when {
            s.isEmpty() || s in setOf("none", "no", "false", "0", "never", "n/a", "na") -> 0.0
            s.contains("heavy") || s.contains("full") || s.contains("high") || s.contains("lot") || s == "yes" || s == "true" -> 1.0
            else -> 0.5
        }
    }

    internal data class Observations(
        /** team -> per-match (residual of the team's alliance, defended level of the team). */
        val defended: Map<Int, List<Pair<Double, Double>>>,
        /** team -> per-match (residual of the opponents, defense level played). */
        val defending: Map<Int, List<Pair<Double, Double>>>
    )

    /** Shrunk average residual drop for weighted samples, toward [prior]. */
    internal fun shrunk(samples: List<Pair<Double, Double>>, prior: Double): Pair<Double, Double> {
        val w = samples.sumOf { it.second }
        if (w <= 0) return prior to 0.0
        val raw = samples.sumOf { it.first * it.second } / w
        return (w * raw + PRIOR * prior) / (w + PRIOR) to w
    }

    internal fun confidence(n: Double) = when {
        n >= 4 -> "High"
        n >= 2 -> "Medium"
        else -> "Low"
    }

    /** Pure scoring step, for tests and [plan]. Residuals are actual minus predicted alliance points (negative = scored less). */
    internal fun options(
        ours: List<Int>,
        opponents: List<Int>,
        expected: Map<Int, Double>,
        obs: Observations,
        eventDefendedDrop: Double
    ): List<DefenseTarget> {
        val avgDrop = eventDefendedDrop.coerceAtLeast(0.0)
        return opponents.flatMap { t ->
            val tPts = expected[t] ?: 0.0
            val tSamples = obs.defended[t].orEmpty()
            // Drop in points when defended: −residual, shrunk toward the event-wide drop.
            val (drop, tWeight) = shrunk(tSamples.map { -it.first to it.second }, avgDrop)
            val effect = if (tPts > 0) (drop / tPts).coerceIn(0.0, 0.8) else 0.0
            ours.map { d ->
                val dSamples = obs.defending[d].orEmpty()
                val (oppDrop, dWeight) = shrunk(dSamples.map { -it.first to it.second }, avgDrop)
                val strength = if (avgDrop > 0.5) (oppDrop / avgDrop).coerceIn(0.0, 2.5) else 1.0
                val offense = expected[d] ?: 0.0
                val saved = tPts * effect * strength
                DefenseTarget(
                    opponent = t, defender = d,
                    opponentPoints = tPts, opponentEffect = effect, opponentEffectIsEstimate = tWeight < 2,
                    defenderStrength = strength, defenderOffense = offense,
                    pointsSaved = saved, net = saved - offense,
                    confidence = confidence(minOf(tWeight, dWeight))
                )
            }
        }.sortedByDescending { it.net }
    }

    fun plan(session: UserSession, matchKeyRaw: String, allianceParam: String? = null): DefensePlanResponse {
        val matchKey = matchKeyRaw.trim().lowercase()
        val eventKey = matchKey.substringBefore('_')
        if (eventKey.isBlank() || !matchKey.contains('_')) throw ApiException(HttpStatusCode.BadRequest, "Invalid matchKey")
        val match = IntegrationService.listMatches(eventKey, session.program, session.teamNumber).firstOrNull { it.matchKey.lowercase() == matchKey }
            ?: throw ApiException(HttpStatusCode.NotFound, "Match not found")
        val red = match.redTeams.mapNotNull { RankingProjectionService.teamNumberFromKey(it) }
        val blue = match.blueTeams.mapNotNull { RankingProjectionService.teamNumberFromKey(it) }
        val ourColor = when {
            allianceParam.equals("red", true) -> "red"
            allianceParam.equals("blue", true) -> "blue"
            session.teamNumber in blue -> "blue"
            else -> "red"
        }
        val (ours, opponents) = if (ourColor == "red") red to blue else blue to red

        val inputs = RankingProjectionService.eventInputs(session, eventKey)
        val played = inputs.matches.indices.filter { inputs.simMatches[it].isPlayed }
        val known = inputs.strengths.values.filter { it.isFinite() }
        val median = known.sorted().getOrNull(known.size / 2) ?: 0.0
        fun str(t: Int) = inputs.strengths[t]?.takeIf { it.isFinite() } ?: median
        val predictedSum = played.sumOf { i -> inputs.simMatches[i].let { m -> m.red.sumOf(::str) + m.blue.sumOf(::str) } }
        val actualSum = played.sumOf { i -> inputs.simMatches[i].let { m -> (m.redScore ?: 0) + (m.blueScore ?: 0) }.toDouble() }
        val scale = if (played.size >= 2 && predictedSum > 0) actualSum / predictedSum else 1.0
        val expected = (ours + opponents).associateWith { str(it) * scale }

        val settings = SettingsService.getSettings(session.teamNumber, session.program)
        val playedField = settings.defensePlayedField.trim()
        val defendedField = settings.defendedField.trim()
        val entries = ScoutingService.listEntries(session, includePrescout = false, all = false, eventKey = eventKey)
            .filter { it.matchKey != null && it.targetTeamNumber != null }
        val byMatch = entries.groupBy { it.matchKey!!.lowercase() }
        val maxCount = { field: String -> entries.mapNotNull { (it.data[field] as? JsonPrimitive)?.takeIf { p -> !p.isString }?.doubleOrNull }.maxOrNull() ?: 1.0 }
        val playedMax = if (playedField.isNotEmpty()) maxCount(playedField) else 1.0
        val defendedMax = if (defendedField.isNotEmpty()) maxCount(defendedField) else 1.0

        val defended = mutableMapOf<Int, MutableList<Pair<Double, Double>>>()
        val defending = mutableMapOf<Int, MutableList<Pair<Double, Double>>>()
        val facingDefense = mutableListOf<Double>()
        val allResiduals = mutableListOf<Double>()
        for (i in played) {
            val m = inputs.simMatches[i]
            val key = inputs.matches[i].matchKey.lowercase()
            val resRed = m.redScore!! - m.red.sumOf(::str) * scale
            val resBlue = m.blueScore!! - m.blue.sumOf(::str) * scale
            allResiduals += resRed
            allResiduals += resBlue
            val rows = byMatch[key].orEmpty().associateBy { it.targetTeamNumber!! }
            for ((own, opp, ownRes, oppRes) in listOf(Quad(m.red, m.blue, resRed, resBlue), Quad(m.blue, m.red, resBlue, resRed))) {
                var oppDefense = 0.0
                for (d in opp) {
                    val lvl = if (playedField.isNotEmpty()) level(rows[d]?.data?.get(playedField), playedMax) else 0.0
                    if (lvl > 0) defending.getOrPut(d) { mutableListOf() } += ownRes to lvl
                    oppDefense = maxOf(oppDefense, lvl)
                }
                if (oppDefense > 0) facingDefense += ownRes
                for (t in own) {
                    val lvl = when {
                        defendedField.isNotEmpty() -> level(rows[t]?.data?.get(defendedField), defendedMax)
                        // No "was defended" field: the alliance faced a defender, split across its robots.
                        oppDefense > 0 -> oppDefense / own.size.coerceAtLeast(1)
                        else -> 0.0
                    }
                    if (lvl > 0) defended.getOrPut(t) { mutableListOf() } += ownRes to lvl
                }
            }
        }
        val usedInference = playedField.isEmpty() && defendedField.isEmpty()
        if (usedInference) {
            // Score inference: an alliance well under its prediction counts as defended, weighted by how far under.
            val sd = kotlin.math.sqrt(allResiduals.map { it * it }.average().takeIf { it.isFinite() } ?: 0.0).coerceAtLeast(1.0)
            for (i in played) {
                val m = inputs.simMatches[i]
                for ((own, res) in listOf(m.red to (m.redScore!! - m.red.sumOf(::str) * scale), m.blue to (m.blueScore!! - m.blue.sumOf(::str) * scale))) {
                    if (res < -sd) {
                        facingDefense += res
                        own.forEach { t -> defended.getOrPut(t) { mutableListOf() } += res to 1.0 / own.size }
                    }
                }
            }
        }
        val meanAll = if (allResiduals.isEmpty()) 0.0 else allResiduals.average()
        val eventDrop = if (facingDefense.isEmpty()) 0.0 else (meanAll - facingDefense.average())

        val opts = options(ours, opponents, expected, Observations(defended, defending), eventDrop)
        val best = opts.firstOrNull()
        val recommendation = when {
            best == null -> "Not enough data yet."
            best.net <= 0 -> "Defense isn't worth it this match; all robots should score."
            else -> "Have ${best.defender} defend ${best.opponent}: saves about ${"%.0f".format(best.pointsSaved)} points; " +
                "${best.defender} normally scores ${"%.0f".format(best.defenderOffense)}, so net +${"%.0f".format(best.net)}."
        }
        return DefensePlanResponse(
            matchKey = matchKey,
            ourAlliance = ourColor,
            ourTeams = ours,
            opponents = opponents,
            options = opts,
            recommendation = recommendation,
            source = if (usedInference) "Score inference (set the defense fields in Admin Settings for better results)" else "Defense fields from the match form",
            note = if (session.teamNumber !in red + blue && allianceParam == null) "Your team isn't in this match; showing it for the red alliance." else null
        )
    }

    private data class Quad(val own: List<Int>, val opp: List<Int>, val ownRes: Double, val oppRes: Double)
}
