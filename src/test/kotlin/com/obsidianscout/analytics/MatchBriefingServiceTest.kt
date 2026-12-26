package com.obsidianscout.analytics

import com.obsidianscout.analytics.RankingProjectionService.EventInputs
import com.obsidianscout.analytics.RankingProjectionService.SimMatch
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.config.ScoutingField
import com.obsidianscout.config.ScoutingOption
import com.obsidianscout.routes.MatchRecord
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MatchBriefingServiceTest {
    private fun data(json: String) = Json.parseToJsonElement(json).jsonObject

    @Test
    fun `finds climb and breakdown questions by what they are called`() {
        val config = ScoutingConfig(fields = listOf(
            ScoutingField("fuel", "Teleop Fuel", "counter", phase = "teleop"),
            ScoutingField("autoClimb", "Auto Climb", "checkbox", phase = "auto"),
            ScoutingField("finish", "Finish", "select", phase = "endgame"),
            ScoutingField("broke", "Broke down", "checkbox"),
            ScoutingField("climbFail", "Climb failure", "checkbox", phase = "endgame"),
            ScoutingField("climbNotes", "Climb notes", "textarea"),
            ScoutingField("s", "Endgame", "section")
        ))
        assertEquals(listOf("autoClimb", "finish"), MatchBriefingService.climbFields(config).map { it.id })
        assertEquals(listOf("broke", "climbFail"), MatchBriefingService.problemFields(config).map { it.id })
    }

    @Test
    fun `sums up answers and ignores matches that left them out`() {
        val select = ScoutingField("end", "End", "select", options = listOf(ScoutingOption("Deep hang", "deep"), ScoutingOption("Park", "park")))
        val rows = listOf(data("""{"end":"deep","ok":true,"n":2}"""), data("""{"end":"deep","ok":"false","n":5}"""), data("""{"end":"park"}"""), data("{}"))
        assertEquals("Deep hang 2/3, Park 1/3", MatchBriefingService.summarize(select, rows)?.value)
        assertEquals("1/2", MatchBriefingService.summarize(ScoutingField("ok", "Ok", "checkbox"), rows)?.value)
        assertEquals("3.5 (max 5)", MatchBriefingService.summarize(ScoutingField("n", "N", "counter"), rows)?.value)
        assertNull(MatchBriefingService.summarize(ScoutingField("none", "None", "counter"), rows))
    }

    @Test
    fun `consistency needs three matches`() {
        assertNull(MatchBriefingService.consistencyOf(listOf(10.0, 12.0)))
        assertEquals("steady", MatchBriefingService.consistencyOf(listOf(10.0, 11.0, 12.0)))
        assertEquals("streaky", MatchBriefingService.consistencyOf(listOf(0.0, 30.0, 2.0)))
    }

    @Test
    fun `opens on the next match, else the last one`() {
        fun m(n: Int, score: Int?) = MatchRecord(matchKey = "e_qm$n", eventKey = "e", compLevel = "qm", matchNumber = n, redTeams = emptyList(), blueTeams = emptyList(), label = "Q$n", redScore = score, blueScore = score)
        val all = listOf(m(1, 10), m(2, null), m(3, null))
        assertEquals("e_qm2", MatchBriefingService.pick(all, all, null)?.matchKey)
        assertEquals("e_qm3", MatchBriefingService.pick(all, all, "E_QM3")?.matchKey)
        assertNull(MatchBriefingService.pick(all, all, "e_qm9"))
        assertEquals("e_qm1", MatchBriefingService.pick(all.take(1), all, null)?.matchKey)
    }

    @Test
    fun `win model scales to real scores and favours the stronger side`() {
        val matches = (1..6).map { SimMatch(listOf(1, 2, 3), listOf(4, 5, 6), 120, 60) }
        val inputs = EventInputs("e", false, emptyList(), emptyList(), matches, mapOf(1 to 20.0, 2 to 20.0, 3 to 20.0, 4 to 10.0, 5 to 10.0, 6 to 10.0), listOf("Scouted"), 3)
        val model = RankingProjectionService.winModel(inputs)
        assertEquals(120.0, model.score(listOf(1, 2, 3)), 1e-6)
        assertEquals(40.0, model.points(1)!!, 1e-6)
        assertNull(model.points(99))
        val chance = model.winChance(listOf(1, 2, 3), listOf(4, 5, 6))
        assertTrue(chance > 0.95)
        assertEquals(1 - chance, model.winChance(listOf(4, 5, 6), listOf(1, 2, 3)), 1e-6)
        assertEquals(0.5, RankingProjectionService.winModel(inputs.copy(strengths = emptyMap(), simMatches = emptyList())).winChance(listOf(1), listOf(4)))
    }

    @Test
    fun `reads the alliance board, skipping empty slots`() {
        val board = """{"alliance1":{"captain":"254","firstPick":1678,"secondPick":"","backup":null},"alliance2":{"captain":""},"alliance3":{"captain":"frc118"}}"""
        assertEquals(listOf(1 to listOf("captain" to 254, "firstPick" to 1678), 3 to listOf("captain" to 118)), PlayoffBracketService.parseBoard(board, 8))
        assertTrue(PlayoffBracketService.parseBoard("not json", 8).isEmpty())
    }
}
