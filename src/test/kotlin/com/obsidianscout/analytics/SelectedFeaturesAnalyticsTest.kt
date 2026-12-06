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
