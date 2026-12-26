package com.obsidianscout.analytics

import com.obsidianscout.config.JsonSupport
import com.obsidianscout.routes.MatchRecord
import kotlinx.serialization.json.*
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class PlayoffScheduleTest {
    /** Alliance n has robots n1, n2 and, in FRC, n3. */
    private fun robots(seed: Int, ftc: Boolean) = (1..(if (ftc) 2 else 3)).map { "${if (ftc) "ftc" else "frc"}${seed * 10 + it}" }
    private fun match(set: Int, red: Int?, blue: Int?, level: String = "sf", number: Int = 1, ftc: Boolean = false, score: Pair<Int, Int>? = 90 to 40, time: Long = set * 600L + number) =
        MatchRecord(
            "e_$level${set}m$number", "e", level, set, number, scheduledTime = time,
            redTeams = red?.let { robots(it, ftc) }.orEmpty(), blueTeams = blue?.let { robots(it, ftc) }.orEmpty(),
            redScore = score?.first, blueScore = score?.second
        )
    private fun seeds(b: PlayoffSchedule.Bracket?) = assertNotNull(b).alliances.associate { it.seed to it.teams.first() / 10 }
    private fun natural(vararg seeds: Int) = seeds.associate { it to it }

    private fun real(event: String) = JsonSupport.json.parseToJsonElement(javaClass.getResource("/playoff-schedules-2026.json")!!.readText())
        .jsonObject.getValue(event).jsonArray.map { it.jsonObject }.map { m ->
            fun int(k: String) = m.getValue(k).jsonPrimitive.int
            fun teams(k: String) = m.getValue(k).jsonArray.map { it.jsonPrimitive.content }
            MatchRecord("${event}_${int("set")}_${int("match")}", event, m.getValue("level").jsonPrimitive.content, int("set"), int("match"),
                scheduledTime = m.getValue("time").jsonPrimitive.longOrNull, redTeams = teams("red"), blueTeams = teams("blue"),
                redScore = int("redScore"), blueScore = int("blueScore"))
        }

    @Test
    fun `real FRC schedules give eight seeded alliances`() {
        for (event in listOf("2026hop", "2026cttd")) {
            val matches = real(event)
            val b = assertNotNull(PlayoffSchedule.read(matches, false, 40), event)
            assertEquals(8, b.size)
            assertEquals((1..8).toList(), b.alliances.map { it.seed })
            assertEquals(3, b.alliances.minOf { it.teams.size })
            val first = matches.first { it.compLevel == "sf" && it.setNumber == 1 }
            assertEquals(first.redTeams.map { it.drop(3).toInt() }.toSet(), b.alliances[0].teams.toSet().intersect(first.redTeams.map { it.drop(3).toInt() }.toSet()))
            // Winners read from the next match agree with the scores.
            for ((id, seed) in b.winners) {
                val m = matches.first { it.compLevel == "sf" && it.setNumber == id.toInt() }
                val won = if (m.redScore!! > m.blueScore!!) m.redTeams else m.blueTeams
                assertEquals(true, won.first().drop(3).toInt() in b.alliances[seed - 1].teams, "$event match $id")
            }
        }
    }

    @Test
    fun `a substitute joins the alliance and the latest line-up plays`() {
        val sub = match(7, 1, 4).copy(redTeams = listOf("frc11", "frc12", "frc99"))
        val b = PlayoffSchedule.read(listOf(match(1, 1, 8), match(2, 4, 5), match(3, 2, 7), match(4, 3, 6), sub), false, 40)
        val one = assertNotNull(b).alliances.first()
        assertEquals(listOf(11, 12, 99), one.lineup)
        assertEquals(listOf(11, 12, 99, 13), one.teams)
    }

    @Test
    fun `missing FRC round one matches are byes`() {
        val seven = listOf(match(2, 4, 5), match(3, 2, 7), match(4, 3, 6), match(7, 1, 4, score = null))
        assertEquals(natural(1, 2, 3, 4, 5, 6, 7), seeds(PlayoffSchedule.read(seven, false, 24)))
        val five = listOf(match(2, 4, 5), match(7, 1, 4, score = null), match(8, 2, 3, score = null))
        assertEquals(natural(1, 2, 3, 4, 5), seeds(PlayoffSchedule.read(five, false, 17)))
        // Four alliances at a small event still use the eight-alliance numbering.
        val four = PlayoffSchedule.read(listOf(match(7, 1, 4), match(8, 2, 3), match(11, 1, 2, score = null)), false, 14)
        assertEquals(natural(1, 2, 3, 4), seeds(four))
        assertEquals(8, four!!.size)
        // Alliance 1's bye isn't on the schedule yet, so it can't be placed.
        assertNull(PlayoffSchedule.read(seven.dropLast(1), false, 24))
    }

    @Test
    fun `a four-division district championship has its own bracket`() {
        val b = PlayoffSchedule.read(listOf(match(1, 1, 4), match(2, 2, 3), match(3, 1, 2, score = null), match(4, 4, 3, score = null)), false, 160)
        assertEquals(4, assertNotNull(b).size)
        assertEquals(natural(1, 2, 3, 4), seeds(b))
        assertEquals(mapOf("1" to 1, "2" to 2), b.winners)
        assertEquals(setOf("3", "4"), b.times.keys)
    }

    @Test
    fun `a tied match goes to whoever plays next`() {
        val round = listOf(match(1, 1, 8, score = 70 to 70), match(2, 4, 5), match(3, 2, 7), match(4, 3, 6))
        assertEquals(emptyMap(), PlayoffSchedule.read(round, false, 40)!!.winners)
        assertEquals(8, PlayoffSchedule.read(round + match(7, 8, 4, score = null), false, 40)!!.winners["1"])
    }

    @Test
    fun `FTC brackets of two, four, six and eight`() {
        fun m(set: Int, red: Int, blue: Int, level: String = "sf", number: Int = 1) = match(set, red, blue, level, number, ftc = true)
        val two = listOf(m(1, 1, 2, "f", 1), m(1, 1, 2, "f", 2))
        val four = listOf(m(1, 1, 4), m(2, 2, 3), m(3, 4, 3))
        val six = listOf(m(1, 4, 5), m(2, 3, 6), m(3, 1, 4), m(4, 2, 3))
        val eight = listOf(m(1, 1, 8), m(2, 4, 5), m(3, 2, 7), m(4, 3, 6))
        for ((size, matches) in mapOf(2 to two, 4 to four, 6 to six, 8 to eight)) {
            val b = PlayoffSchedule.read(matches, true, 30)
            assertEquals(size, assertNotNull(b, "$size").size)
            assertEquals((1..size).associateWith { it }, seeds(b), "$size alliances")
        }
        // Two matches fit both four and six alliances; the number of teams at the event settles it.
        assertEquals(4, PlayoffSchedule.read(four.take(2), true, 18)?.size)
        assertNull(PlayoffSchedule.read(six.take(2), true, 30))
    }

    @Test
    fun `falls back when there is no usable schedule`() {
        assertNull(PlayoffSchedule.read(emptyList(), false, 40))
        assertNull(PlayoffSchedule.read(listOf(match(1, null, null, score = null)), false, 40))
        assertNull(PlayoffSchedule.read(listOf(match(1, 1, 8, "qf"), match(2, 4, 5, "qf")), false, 40))
        // Best-of-three semifinals, before 2023.
        assertNull(PlayoffSchedule.read(listOf(match(1, 1, 4), match(1, 1, 4, number = 2), match(2, 2, 3)), false, 40))
        assertNull(PlayoffSchedule.read(listOf(match(1, 1, 8), match(2, 4, 5)), false, 40))
    }

    @Test
    fun `TBA's named winner is read`() {
        assertEquals("blue", PlayoffBracketService.officialWinner("""{"winning_alliance":"blue"}"""))
        assertNull(PlayoffBracketService.officialWinner("""{"winning_alliance":""}"""))
        assertNull(PlayoffBracketService.officialWinner("not json"))
    }

    @Test
    fun `without times the latest match in the bracket gives the lineup`() {
        fun untimed(m: MatchRecord) = m.copy(scheduledTime = null)
        val later = match(3, 1, 2).let { it.copy(redTeams = listOf("frc11", "frc12", "frc19")) }
        val b = PlayoffSchedule.read(listOf(match(1, 1, 4), match(2, 2, 3), later).map(::untimed), false, 160)
        assertEquals(listOf(11, 12, 19), assertNotNull(b).alliances.first().lineup)
    }
}
