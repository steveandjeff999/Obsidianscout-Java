package com.obsidianscout.analytics

import com.obsidianscout.analytics.RankingProjectionService.SimMatch
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Pure parts of #21 (strength of schedule) and #42 (defense plan). */
class SelectedFeaturesAnalyticsTest {

    // ---- #21
    @Test fun `phi is a normal CDF`() {
        assertTrue(abs(StrengthOfScheduleService.phi(0.0) - 0.5) < 1e-6)
        assertTrue(abs(StrengthOfScheduleService.phi(1.96) - 0.975) < 1e-3)
        assertTrue(abs(StrengthOfScheduleService.phi(-1.0) + StrengthOfScheduleService.phi(1.0) - 1.0) < 1e-6)
    }

    @Test fun `even schedule is about 0_5 and strong opponents make it harder`() {
        val strengths = mapOf(1 to 10.0, 2 to 10.0, 3 to 10.0, 4 to 10.0, 5 to 30.0, 6 to 30.0)
        val matches = listOf(
            Triple("e_qm1", "Q1", SimMatch(listOf(1, 2), listOf(3, 4))),
            Triple("e_qm2", "Q2", SimMatch(listOf(1, 3), listOf(5, 6))),
            Triple("e_qm3", "Q3", SimMatch(listOf(2, 4), listOf(3, 1)))
        )
        val out = StrengthOfScheduleService.compute(StrengthOfScheduleService.Input(strengths.keys.toList(), matches, strengths))
            .associateBy { it.teamNumber }
        // Team 2 never faces 5/6; team 1 does once (and plays all three matches).
        assertTrue(out.getValue(1).full.sos!! > out.getValue(2).full.sos!!)
        assertEquals(0, out.getValue(1).played.matches)
        assertEquals(3, out.getValue(1).remaining.matches)
        assertEquals("e_qm2", out.getValue(1).hardest.first().matchKey)
        // Sorted hardest schedule first.
        val sorted = StrengthOfScheduleService.compute(StrengthOfScheduleService.Input(strengths.keys.toList(), matches, strengths))
        assertTrue(sorted.zipWithNext().all { (a, b) -> (a.full.sos ?: 0.0) >= (b.full.sos ?: 0.0) })
    }

    @Test fun `blowout partner deficits are not hidden by win-probability clipping`() {
        // Event mean is ~30 per robot (~90 per alliance).
        val strengths = (1..20).associateWith { 30.0 }.toMutableMap()
        strengths[2] = 0.0
        strengths[3] = 0.0
        strengths[4] = 45.0
        strengths[5] = 45.0
        val matches = listOf(
            // 3 blowout partner-deficit matches (-60 pts/match)
            Triple("q1", "Q1", SimMatch(listOf(1, 2, 3), listOf(6, 7, 8), 60, 120)),
            Triple("q2", "Q2", SimMatch(listOf(1, 2, 3), listOf(9, 10, 11), 60, 120)),
            Triple("q3", "Q3", SimMatch(listOf(1, 2, 3), listOf(12, 13, 14), 60, 120)),
            // 3 moderately favorable matches (+30 pts/match)
            Triple("q4", "Q4", SimMatch(listOf(1, 4, 5), listOf(6, 7, 8), 120, 90)),
            Triple("q5", "Q5", SimMatch(listOf(1, 4, 5), listOf(9, 10, 11), 120, 90)),
            Triple("q6", "Q6", SimMatch(listOf(1, 4, 5), listOf(12, 13, 14), 120, 90)),
            // 4 slightly negative matches (-45 pts/match)
            Triple("q7", "Q7", SimMatch(listOf(1, 2, 6), listOf(4, 7, 8), 60, 105)),
            Triple("q8", "Q8", SimMatch(listOf(1, 2, 9), listOf(4, 10, 11), 60, 105)),
            Triple("q9", "Q9", SimMatch(listOf(1, 3, 12), listOf(5, 13, 14), 60, 105)),
            Triple("q10", "Q10", SimMatch(listOf(1, 3, 15), listOf(5, 16, 17), 60, 105))
        )
        val team1 = StrengthOfScheduleService.compute(StrengthOfScheduleService.Input(strengths.keys.toList(), matches, strengths))
            .first { it.teamNumber == 1 }
        val netMargin = team1.full.partnerHelp!! - team1.full.opponentDifficulty!!
        assertTrue(netMargin < -20.0, "expected negative net margin, got $netMargin")
        assertTrue(team1.full.sos!! > 0.65, "expected hard SOS (>0.65), got ${team1.full.sos}")
    }

    @Test fun `self-exclusion does not make a strong team schedule look artificially easy`() {
        val strengths = mapOf(1 to 100.0, 2 to 20.0, 3 to 20.0, 4 to 20.0, 5 to 20.0, 6 to 20.0)
        val matches = listOf(
            Triple("q1", "Q1", SimMatch(listOf(1, 2, 3), listOf(4, 5, 6), 140, 60)),
            Triple("q2", "Q2", SimMatch(listOf(1, 4, 5), listOf(2, 3, 6), 140, 60))
        )
        val team1 = StrengthOfScheduleService.compute(StrengthOfScheduleService.Input(strengths.keys.toList(), matches, strengths))
            .first { it.teamNumber == 1 }
        assertTrue(abs(team1.full.partnerHelp!!) < 1e-6, "partnerHelp=${team1.full.partnerHelp}")
        assertTrue(abs(team1.full.opponentDifficulty!!) < 1e-6, "opponentDifficulty=${team1.full.opponentDifficulty}")
        assertTrue(abs(team1.full.sos!! - 0.5) < 1e-6, "sos=${team1.full.sos}")
    }

    @Test fun `hardest matches are ordered by point margin even when win prob saturates at zero`() {
        val strengths = mapOf(
            1 to 50.0, 2 to 0.0, 3 to 0.0, 4 to 20.0, 5 to 50.0,
            6 to 100.0, 7 to 100.0, 8 to 100.0, 9 to 60.0, 10 to 60.0
        )
        val matches = listOf(
            // Net margin: (0+0 - 100) - (300 - 150) -> huge negative
            Triple("worse", "Q1", SimMatch(listOf(1, 2, 3), listOf(6, 7, 8))),
            // Net margin: still rounds to 0% win prob, but less extreme than "worse"
            Triple("bad", "Q2", SimMatch(listOf(1, 4, 5), listOf(6, 9, 10))),
            Triple("easy", "Q3", SimMatch(listOf(1, 6, 7), listOf(2, 3, 4)))
        )
        val team1 = StrengthOfScheduleService.compute(StrengthOfScheduleService.Input(strengths.keys.toList(), matches, strengths))
            .first { it.teamNumber == 1 }
        assertEquals("worse", team1.hardest.first().matchKey)
        assertEquals("bad", team1.hardest[1].matchKey)
    }

    @Test fun `blendStrengths aligns scouted points to EPA scale`() {
        val rows = listOf(
            RankingProjectionService.StrengthMetricRow(1, scouted = 10.0, epa = 20.0),
            RankingProjectionService.StrengthMetricRow(2, scouted = 20.0, epa = 40.0),
            RankingProjectionService.StrengthMetricRow(3, scouted = 30.0, epa = 60.0),
            RankingProjectionService.StrengthMetricRow(4, scouted = null, epa = 40.0)
        )
        val blended = RankingProjectionService.blendStrengths(rows, useEpa = true, usexP = false, useOpr = false)
        assertEquals(40.0, blended.getValue(2), 1e-6)
        assertEquals(blended.getValue(4), blended.getValue(2), 1e-6)
    }

    // ---- #42
    @Test fun `defense levels from checkbox, counter and select`() {
        assertEquals(1.0, DefenseService.level(JsonPrimitive(true)))
        assertEquals(0.0, DefenseService.level(JsonPrimitive(false)))
        assertEquals(0.5, DefenseService.level(JsonPrimitive(2), maxCount = 4.0))
        assertEquals(0.0, DefenseService.level(JsonPrimitive("None")))
        assertEquals(1.0, DefenseService.level(JsonPrimitive("Heavy")))
        assertEquals(0.5, DefenseService.level(JsonPrimitive("Some")))
        assertEquals(0.0, DefenseService.level(null))
    }

    @Test fun `shrinking pulls small samples toward the prior`() {
        val (v, w) = DefenseService.shrunk(listOf(20.0 to 1.0), prior = 0.0)
        assertEquals(1.0, w)
        assertTrue(abs(v - 20.0 / 3) < 1e-9)
        assertEquals(5.0 to 0.0, DefenseService.shrunk(emptyList(), prior = 5.0))
    }

    @Test fun `best target is the high scorer and weak offense robot defends`() {
        val expected = mapOf(1 to 30.0, 2 to 5.0, 3 to 20.0, 11 to 40.0, 12 to 10.0, 13 to 10.0)
        val obs = DefenseService.Observations(
            defended = mapOf(11 to listOf(-20.0 to 1.0, -18.0 to 1.0, -22.0 to 1.0, -20.0 to 1.0)),
            defending = mapOf(2 to listOf(-15.0 to 1.0, -15.0 to 1.0, -15.0 to 1.0, -15.0 to 1.0))
        )
        val opts = DefenseService.options(listOf(1, 2, 3), listOf(11, 12, 13), expected, obs, eventDefendedDrop = 10.0)
        assertEquals(9, opts.size)
        val best = opts.first()
        assertEquals(2, best.defender)
        assertEquals(11, best.opponent)
        assertTrue(best.net > 0)
        assertEquals("High", best.confidence)
        // Sorted by net.
        assertTrue(opts.zipWithNext().all { (a, b) -> a.net >= b.net })
        // Effect is capped at 80%.
        assertTrue(opts.all { it.opponentEffect <= 0.8 })
    }

    @Test fun `no defense data means no positive net`() {
        val expected = mapOf(1 to 20.0, 2 to 20.0, 11 to 20.0, 12 to 20.0)
        val opts = DefenseService.options(listOf(1, 2), listOf(11, 12), expected, DefenseService.Observations(emptyMap(), emptyMap()), 0.0)
        assertTrue(opts.all { it.net <= 0 })
        assertTrue(opts.all { it.confidence == "Low" })
    }
}
