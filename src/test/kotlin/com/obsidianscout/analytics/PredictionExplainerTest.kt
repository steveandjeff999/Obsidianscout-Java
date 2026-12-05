package com.obsidianscout.analytics

import com.obsidianscout.routes.AlliancePrediction
import com.obsidianscout.routes.MatchPredictionResponse
import com.obsidianscout.routes.MatchTeamPrediction
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PredictionExplainerTest {
    private fun team(number: Int, scouted: Double?, epa: Double? = null, matches: Int = 6, discrepancy: Boolean = false) =
        MatchTeamPrediction(
            teamNumber = number, teamKey = "frc$number", nickname = null,
            averageScoutedScore = scouted, scoutedMatchesCount = if (scouted == null) 0 else matches,
            epa = epa, opr = null, hasDiscrepancy = discrepancy
        )

    private fun alliance(teams: List<MatchTeamPrediction>) = AlliancePrediction(
        teams = teams,
        totalScoutedScore = teams.sumOf { it.averageScoutedScore ?: 0.0 },
        totalEpa = teams.sumOf { it.epa ?: 0.0 },
        totalOpr = 0.0
    )

    private fun prediction(red: List<MatchTeamPrediction>, blue: List<MatchTeamPrediction>, useEpa: Boolean = true) =
        MatchPredictionResponse(
            matchKey = "2026test_qm1", label = "Q1",
            redAlliance = alliance(red), blueAlliance = alliance(blue),
            useStatboticsEpa = useEpa, useTbaOpr = false
        )

    @Test
    fun `agreeing sources with a clear margin are high confidence`() {
        val result = PredictionExplainer.explain(prediction(
            red = listOf(team(1, 40.0, 40.0), team(2, 30.0, 30.0), team(3, 30.0, 30.0)),
            blue = listOf(team(4, 20.0, 20.0), team(5, 20.0, 20.0), team(6, 20.0, 20.0))
        ))
        assertEquals("red", result.consensus)
        assertEquals("high", result.confidence)
        assertEquals("scouted", result.primarySource)
        assertEquals(listOf("scouted", "epa"), result.sources.map { it.source })
        assertEquals(0.25, result.sources.first().marginPct, 1e-9)
        val top = result.drivers.getValue("scouted").first()
        assertEquals(1, top.teamNumber)
        assertEquals(0.4, top.shareOfAlliance, 1e-9)
        assertEquals(20.0, top.vsOpponentAverage, 1e-9)
    }

    @Test
    fun `sources that disagree make a split, low-confidence call`() {
        val result = PredictionExplainer.explain(prediction(
            red = listOf(team(1, 40.0, 10.0), team(2, 30.0, 10.0), team(3, 30.0, 10.0)),
            blue = listOf(team(4, 20.0, 30.0), team(5, 20.0, 30.0), team(6, 20.0, 30.0))
        ))
        assertEquals("split", result.consensus)
        assertEquals("low", result.confidence)
        assertTrue(result.cautions.any { it.kind == "sources_disagree" })
    }

    @Test
    fun `missing scouting moves the primary source to an external rating and is called out`() {
        val result = PredictionExplainer.explain(prediction(
            red = listOf(team(1, 40.0, 40.0), team(2, null, 30.0), team(3, 30.0, 30.0)),
            blue = listOf(team(4, 20.0, 20.0), team(5, 20.0, 20.0), team(6, 20.0, 20.0))
        ))
        assertEquals("epa", result.primarySource)
        assertTrue(result.cautions.any { it.kind == "no_scouted_data" && it.teamNumber == 2 })
    }

    @Test
    fun `close margins and thin scouting lower confidence`() {
        val result = PredictionExplainer.explain(prediction(
            red = listOf(team(1, 21.0, matches = 2), team(2, 20.0), team(3, 20.0)),
            blue = listOf(team(4, 20.0), team(5, 20.0), team(6, 20.0)),
            useEpa = false
        ))
        assertEquals("red", result.consensus)
        assertEquals("low", result.confidence)
        assertTrue(result.cautions.any { it.kind == "close_margin" && it.source == "scouted" })
        assertTrue(result.cautions.any { it.kind == "few_scouted_matches" && it.teamNumber == 1 && it.value == 2.0 })
    }

    @Test
    fun `a robot scouting rates far above its EPA share is flagged`() {
        val result = PredictionExplainer.explain(prediction(
            red = listOf(team(1, 60.0, 20.0), team(2, 20.0, 40.0), team(3, 20.0, 40.0)),
            blue = listOf(team(4, 10.0, 10.0), team(5, 10.0, 10.0), team(6, 10.0, 10.0))
        ))
        val gap = result.cautions.first { it.kind == "scouting_vs_external" && it.teamNumber == 1 }
        assertEquals("epa", gap.source)
        assertEquals(0.6 - 0.2, gap.value!!, 1e-9)
        // Only the biggest gap per alliance: the teammates' mirror-image gaps aren't repeated.
        assertEquals(1, result.cautions.count { it.kind == "scouting_vs_external" })
        assertFalse(result.confidence == "high")
    }

    @Test
    fun `discrepancies and missing external numbers are cautions`() {
        val result = PredictionExplainer.explain(prediction(
            red = listOf(team(1, 40.0, 40.0, discrepancy = true), team(2, 30.0, null), team(3, 30.0, 30.0)),
            blue = listOf(team(4, 20.0, 20.0), team(5, 20.0, 20.0), team(6, 20.0, 20.0))
        ))
        assertTrue(result.cautions.any { it.kind == "discrepancy" && it.teamNumber == 1 })
        assertTrue(result.cautions.any { it.kind == "missing_source_data" && it.teamNumber == 2 && it.source == "epa" })
    }

    @Test
    fun `no data at all is a none call`() {
        val empty = (1..6).map { team(it, null) }
        val result = PredictionExplainer.explain(prediction(empty.take(3), empty.drop(3)))
        assertEquals("none", result.consensus)
        assertEquals("low", result.confidence)
        assertTrue(result.sources.isEmpty())
    }
}
