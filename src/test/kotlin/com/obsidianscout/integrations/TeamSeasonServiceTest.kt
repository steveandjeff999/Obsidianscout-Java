package com.obsidianscout.integrations

import java.time.Instant
import java.time.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TeamSeasonServiceTest {
    private val today = LocalDate.parse("2026-03-20")
    private val now = Instant.parse("2026-03-20T12:00:00Z")

    private fun assemble(
        parts: List<SeasonPart>,
        scouted: Map<String, ScoutedEventStats> = emptyMap(),
        names: Map<String, String> = emptyMap(),
        current: String = ""
    ) = TeamSeasonService.assemble(
        teamNumber = 254, program = "FRC", year = 2026,
        external = ExternalSeason(parts, listOf(TeamSeasonSource("tba", "ok"))),
        scouted = scouted, storedEventNames = names, currentEventKey = current, today = today, now = now
    )

    @Test
    fun `events merge by key with the first source winning and later sources filling blanks`() {
        val tba = SeasonPart(events = listOf(
            TeamSeasonEvent("2026CADA", name = "Sacramento", startDate = "2026-03-05", endDate = "2026-03-08", qualRank = 2, opr = 60.0)
        ))
        val statbotics = SeasonPart(events = listOf(
            TeamSeasonEvent("2026cada", name = "Sacramento Regional", qualRank = 3, epa = 82.5, week = 2, status = "completed")
        ))
        val season = assemble(listOf(tba, statbotics))
        val event = season.events.single()
        assertEquals("2026cada", event.eventKey)
        assertEquals("Sacramento", event.name)
        assertEquals(2, event.qualRank)
        assertEquals(82.5, event.epa)
        assertEquals(2, event.week)
        assertEquals(60.0, event.opr)
    }

    @Test
    fun `status comes from dates when no source gives one`() {
        val season = assemble(listOf(SeasonPart(events = listOf(
            TeamSeasonEvent("2026a", startDate = "2026-03-01", endDate = "2026-03-03"),
            TeamSeasonEvent("2026b", startDate = "2026-03-19", endDate = "2026-03-21"),
            TeamSeasonEvent("2026c", startDate = "2026-04-10", endDate = "2026-04-12")
        ))))
        assertEquals(listOf("completed", "ongoing", "upcoming"), season.events.map { it.status })
        assertEquals(2, season.summary.eventsPlayed)
        assertEquals(3, season.summary.eventsScheduled)
    }

    @Test
    fun `scouting adds its own events and a match-weighted season average`() {
        val season = assemble(
            parts = listOf(SeasonPart(events = listOf(TeamSeasonEvent("2026a", startDate = "2026-03-01")))),
            scouted = mapOf(
                "2026a" to ScoutedEventStats(10, 20.0),
                "2026off" to ScoutedEventStats(2, 50.0)
            ),
            names = mapOf("2026off" to "Offseason Bash"),
            current = "2026a"
        )
        assertEquals(2, season.events.size)
        val off = season.events.first { it.eventKey == "2026off" }
        assertEquals("Offseason Bash", off.name)
        assertEquals(2, off.scoutedMatches)
        assertTrue(season.events.first { it.eventKey == "2026a" }.isCurrentEvent)
        assertEquals(12, season.summary.scoutedMatches)
        assertEquals(2, season.summary.scoutedEvents)
        assertEquals((10 * 20.0 + 2 * 50.0) / 12, season.summary.scoutedAveragePoints!!, 1e-9)
    }

    @Test
    fun `season record prefers a source total and otherwise sums events`() {
        val events = listOf(
            TeamSeasonEvent("2026a", qualWins = 8, qualLosses = 2, qualTies = 0, playoffWins = 4, playoffLosses = 1, qualRank = 3, opr = 50.0),
            TeamSeasonEvent("2026b", qualWins = 6, qualLosses = 4, qualTies = 1, qualRank = 7, opr = 70.0)
        )
        val summed = assemble(listOf(SeasonPart(events = events))).summary
        assertEquals(18, summed.wins)
        assertEquals(7, summed.losses)
        assertEquals(1, summed.ties)
        assertEquals((18 + 0.5) / 26, summed.winRate!!, 1e-9)
        assertEquals(3, summed.bestRank)
        assertEquals(5.0, summed.averageRank)
        assertEquals(70.0, summed.bestOpr)
        assertEquals(60.0, summed.averageOpr)

        val withTotal = assemble(listOf(SeasonPart(events = events), SeasonPart(record = SeasonRecord(40, 5, 0)))).summary
        assertEquals(40, withTotal.wins)
        assertEquals(5, withTotal.losses)
    }

    @Test
    fun `no record anywhere leaves wins and win rate empty`() {
        val summary = assemble(listOf(SeasonPart(events = listOf(TeamSeasonEvent("2026a"))))).summary
        assertNull(summary.wins)
        assertNull(summary.winRate)
    }

    @Test
    fun `awards are deduplicated across sources`() {
        val season = assemble(listOf(
            SeasonPart(awards = listOf(TeamSeasonAward("Regional Winners", "2026cada"))),
            SeasonPart(awards = listOf(TeamSeasonAward("regional winners", "2026CADA"), TeamSeasonAward("Impact Award", "2026cada")))
        ))
        assertEquals(2, season.awards.size)
        assertEquals(2, season.summary.awardCount)
    }

    @Test
    fun `scouting source is reported with the external ones`() {
        val season = assemble(emptyList(), scouted = mapOf("2026a" to ScoutedEventStats(1, 5.0)))
        assertEquals(listOf("tba", "scouting"), season.sources.map { it.id })
        assertEquals("ok", season.sources.last().status)
    }

    @Test
    fun `event type and award names are normalized`() {
        assertEquals("regional", TeamSeasonService.tbaEventType(0))
        assertEquals("district_cmp", TeamSeasonService.tbaEventType(2))
        assertNull(TeamSeasonService.tbaEventType(42))
        assertEquals("district", TeamSeasonService.firstEventType("DistrictEvent"))
        assertEquals("cmp_division", TeamSeasonService.firstEventType("ChampionshipSubdivision"))
        assertEquals("Inspire Award", TeamSeasonService.ftcAwardName("Inspire", 1))
        assertEquals("Inspire Award (3rd place)", TeamSeasonService.ftcAwardName("Inspire", 3))
        assertEquals("Think Award (2nd place)", TeamSeasonService.ftcAwardName("Think", 2))
        assertEquals("Winning Alliance", TeamSeasonService.ftcAwardName("Winner", 2))
        assertEquals("Design Award", TeamSeasonService.ftcAwardName("Design", null))
    }

    @Test
    fun `a finished season is kept for a day, the current one for minutes, a failed answer for a minute`() {
        val dec = LocalDate.parse("2026-12-03")
        // FRC: the season is the calendar year, offseasons included.
        assertTrue(TeamSeasonService.isPastSeason("FRC", 2025, dec))
        assertTrue(!TeamSeasonService.isPastSeason("FRC", 2026, dec))
        assertTrue(TeamSeasonService.isPastSeason("FRC", 2025, LocalDate.parse("2026-01-01")))
        // FTC: a season runs into the next summer.
        assertTrue(!TeamSeasonService.isPastSeason("FTC", 2025, LocalDate.parse("2026-05-01")))
        assertTrue(TeamSeasonService.isPastSeason("FTC", 2025, LocalDate.parse("2026-09-01")))
        assertTrue(!TeamSeasonService.isPastSeason("FTC", 2026, dec))

        assertEquals(TeamSeasonService.PAST_SEASON_CACHE_SECONDS, TeamSeasonService.cacheSeconds("FRC", 2024, dec, hadError = false))
        assertEquals(TeamSeasonService.CURRENT_SEASON_CACHE_SECONDS, TeamSeasonService.cacheSeconds("FRC", 2026, dec, hadError = false))
        assertEquals(TeamSeasonService.ERROR_CACHE_SECONDS, TeamSeasonService.cacheSeconds("FRC", 2024, dec, hadError = true))
    }

    @Test
    fun `the lookup limiter allows max per window per key and resets after the window`() {
        val limiter = FixedWindowLimiter(max = 3, windowMs = 60_000)
        repeat(3) { assertTrue(limiter.tryAcquire("FRC|254", 1_000)) }
        assertTrue(!limiter.tryAcquire("FRC|254", 30_000))
        // Another team has its own count.
        assertTrue(limiter.tryAcquire("FRC|1678", 30_000))
        // A new window starts a minute after the first lookup.
        assertTrue(limiter.tryAcquire("FRC|254", 61_000))
    }
}
