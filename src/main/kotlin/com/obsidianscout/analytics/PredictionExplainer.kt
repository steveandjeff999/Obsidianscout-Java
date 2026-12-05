package com.obsidianscout.analytics

import com.obsidianscout.routes.MatchPredictionResponse
import com.obsidianscout.routes.MatchTeamPrediction
import com.obsidianscout.routes.PredictionCaution
import com.obsidianscout.routes.PredictionExplanation
import com.obsidianscout.routes.PredictionSourceVerdict
import com.obsidianscout.routes.PredictionTeamDriver
import kotlin.math.abs

/**
 * Explains a match prediction from the numbers it was built from: what each data source says, which robots
 * carry each alliance, how much the sources agree, and what makes the call shaky (thin or conflicting scouting,
 * a robot scouting rates very differently from EPA/xP/OPR, a close margin). Pure: no database or network.
 */
object PredictionExplainer {
    /** Below this margin (share of both alliances' total) a call is a coin flip. */
    const val CLOSE_MARGIN = 0.05
    /** At or above this margin, with agreeing sources, a call is confident. */
    const val CLEAR_MARGIN = 0.15
    /** Scouting and an external rating disagree when a robot's share of its alliance differs by this much. */
    const val SHARE_GAP = 0.20

    private data class Source(val id: String, val red: Double, val blue: Double, val value: (MatchTeamPrediction) -> Double?)

    fun explain(prediction: MatchPredictionResponse): PredictionExplanation {
        val redTeams = prediction.redAlliance.teams
        val blueTeams = prediction.blueAlliance.teams
        val allTeams = redTeams + blueTeams

        val candidates = buildList {
            add(Source("scouted", prediction.redAlliance.totalScoutedScore, prediction.blueAlliance.totalScoutedScore) { it.averageScoutedScore })
            if (prediction.useStatboticsEpa) add(Source("epa", prediction.redAlliance.totalEpa, prediction.blueAlliance.totalEpa) { it.epa })
            if (prediction.useMatch13xP) add(Source("xP", prediction.redAlliance.totalxP, prediction.blueAlliance.totalxP) { it.xP })
            if (prediction.useTbaOpr) add(Source("opr", prediction.redAlliance.totalOpr, prediction.blueAlliance.totalOpr) { it.opr })
        }
        // A source only speaks when it has a number for at least one robot on each side.
        val sources = candidates.filter { source ->
            redTeams.any { source.value(it) != null } && blueTeams.any { source.value(it) != null } &&
                (source.red != 0.0 || source.blue != 0.0)
        }

        val verdicts = sources.map { s ->
            val total = abs(s.red) + abs(s.blue)
            PredictionSourceVerdict(
                source = s.id,
                red = s.red,
                blue = s.blue,
                favored = when {
                    s.red > s.blue -> "red"
                    s.blue > s.red -> "blue"
                    else -> "tie"
                },
                marginPct = if (total > 0) abs(s.red - s.blue) / total else 0.0
            )
        }

        val calls = verdicts.map { it.favored }.filter { it != "tie" }.distinct()
        val consensus = when {
            verdicts.isEmpty() -> "none"
            calls.isEmpty() -> "tie"
            calls.size == 1 -> calls.single()
            else -> "split"
        }

        val scoutedComplete = allTeams.isNotEmpty() && allTeams.all { it.averageScoutedScore != null && it.scoutedMatchesCount > 0 }
        val primary = verdicts.firstOrNull { it.source == "scouted" && scoutedComplete }
            ?: verdicts.firstOrNull { it.source != "scouted" }
            ?: verdicts.firstOrNull()

        val drivers = sources.associate { s ->
            s.id to (driversFor(redTeams, blueTeams, "red", s) + driversFor(blueTeams, redTeams, "blue", s))
                .sortedByDescending { it.value }
        }

        val cautions = mutableListOf<PredictionCaution>()
        allTeams.forEach { team ->
            when {
                team.averageScoutedScore == null || team.scoutedMatchesCount == 0 ->
                    cautions += PredictionCaution("no_scouted_data", team.teamNumber, team.teamKey)
                team.scoutedMatchesCount < 3 ->
                    cautions += PredictionCaution("few_scouted_matches", team.teamNumber, team.teamKey, value = team.scoutedMatchesCount.toDouble())
            }
            if (team.hasDiscrepancy) cautions += PredictionCaution("discrepancy", team.teamNumber, team.teamKey)
        }
        sources.filter { it.id != "scouted" }.forEach { s ->
            allTeams.filter { s.value(it) == null }.forEach { team ->
                cautions += PredictionCaution("missing_source_data", team.teamNumber, team.teamKey, source = s.id)
            }
        }
        cautions += shareGaps(redTeams, sources) + shareGaps(blueTeams, sources)
        if (consensus == "split") cautions += PredictionCaution("sources_disagree")
        if (primary != null && primary.favored != "tie" && primary.marginPct < CLOSE_MARGIN) {
            cautions += PredictionCaution("close_margin", source = primary.source, value = primary.marginPct)
        }

        val confidence = when {
            primary == null || consensus == "none" || consensus == "split" -> "low"
            primary.favored == "tie" || primary.marginPct < CLOSE_MARGIN -> "low"
            primary.marginPct >= CLEAR_MARGIN && cautions.none { it.kind == "scouting_vs_external" || it.kind == "discrepancy" } &&
                (primary.source != "scouted" || cautions.none { it.kind == "few_scouted_matches" }) -> "high"
            else -> "medium"
        }

        return PredictionExplanation(
            consensus = consensus,
            confidence = confidence,
            primarySource = primary?.source,
            sources = verdicts,
            drivers = drivers,
            cautions = cautions
        )
    }

    private fun driversFor(own: List<MatchTeamPrediction>, opponents: List<MatchTeamPrediction>, alliance: String, s: Source): List<PredictionTeamDriver> {
        val ownTotal = own.sumOf { s.value(it) ?: 0.0 }
        val opponentValues = opponents.mapNotNull { s.value(it) }
        val opponentAverage = if (opponentValues.isEmpty()) 0.0 else opponentValues.average()
        return own.mapNotNull { team ->
            val value = s.value(team) ?: return@mapNotNull null
            PredictionTeamDriver(
                teamNumber = team.teamNumber,
                teamKey = team.teamKey,
                alliance = alliance,
                value = value,
                shareOfAlliance = if (ownTotal > 0) value / ownTotal else 0.0,
                vsOpponentAverage = value - opponentAverage
            )
        }
    }

    /**
     * The robot whose share of its alliance by scouting differs most from its share by the first external rating
     * that covers the whole alliance, when that gap is big. Shares, not raw values, so a scouting config's point
     * scale doesn't matter. Only the biggest gap per alliance: shares sum to 1, so every gap has a mirror image.
     */
    private fun shareGaps(alliance: List<MatchTeamPrediction>, sources: List<Source>): List<PredictionCaution> {
        val scouted = sources.firstOrNull { it.id == "scouted" } ?: return emptyList()
        val external = sources.firstOrNull { s -> s.id != "scouted" && alliance.all { (s.value(it) ?: 0.0) > 0.0 } } ?: return emptyList()
        if (alliance.size < 2 || alliance.any { (scouted.value(it) ?: 0.0) <= 0.0 }) return emptyList()
        val scoutedTotal = alliance.sumOf { scouted.value(it)!! }
        val externalTotal = alliance.sumOf { external.value(it)!! }
        val biggest = alliance
            .map { team -> team to (scouted.value(team)!! / scoutedTotal - external.value(team)!! / externalTotal) }
            .maxByOrNull { abs(it.second) }
            ?: return emptyList()
        val (team, gap) = biggest
        return if (abs(gap) >= SHARE_GAP) listOf(PredictionCaution("scouting_vs_external", team.teamNumber, team.teamKey, external.id, gap)) else emptyList()
    }
}
