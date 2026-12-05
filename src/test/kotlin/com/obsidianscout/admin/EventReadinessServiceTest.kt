package com.obsidianscout.admin

import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.config.ScoutingField
import com.obsidianscout.config.ScoutingOption
import com.obsidianscout.routes.EventRecord
import java.time.Instant
import java.time.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class EventReadinessServiceTest {
    private val now = Instant.parse("2026-03-01T12:00:00Z")
    private val today = LocalDate.parse("2026-03-01")

    private fun ready() = ReadinessSnapshot(
        program = "FRC",
        eventKey = "2026txhou",
        event = EventRecord("2026txhou", "Houston", 2026, "txhou", "2026-03-05", "2026-03-07", "America/Chicago"),
        teamCount = 40,
        qualMatchCount = 2,
        qualSlots = 12,
        assignedQualSlots = 12,
        pitAssignments = 40,
        lastSyncedAt = now.minusSeconds(600),
        hasTbaKey = true,
        hasFirstKey = false,
        hasMatch13Key = false,
        rateLimitedSources = emptyList(),
        useEpa = true,
        useOpr = true,
        useXp = false,
        matchFieldCount = 20,
        scoringFieldCount = 12,
        pitFieldCount = 15,
        userCount = 18
    )

    private fun EventReadinessResponse.status(id: String) = checks.firstOrNull { it.id == id }?.status

    @Test
    fun `a fully prepared team passes every check`() {
        val result = EventReadinessService.evaluate(ready(), now, today)
        assertEquals(0, result.failCount)
        assertEquals(0, result.warnCount)
        assertEquals(result.checks.size, result.okCount)
        assertEquals("4", result.checks.first { it.id == "event_selected" }.params["daysUntil"])
    }

    @Test
    fun `no event picked fails and skips event-specific checks`() {
        val result = EventReadinessService.evaluate(ready().copy(eventKey = "", event = null), now, today)
        assertEquals("fail", result.status("event_selected"))
        assertNull(result.status("teams_synced"))
        assertNull(result.status("match_assignments"))
    }

    @Test
    fun `unsynced event data and no keys fail`() {
        val result = EventReadinessService.evaluate(
            ready().copy(event = null, teamCount = 0, qualMatchCount = 0, qualSlots = 0, assignedQualSlots = 0, lastSyncedAt = null, hasTbaKey = false),
            now, today
        )
        assertEquals("fail", result.status("event_selected"))
        assertEquals("fail", result.status("api_keys"))
        assertEquals("fail", result.status("teams_synced"))
        assertEquals("warn", result.status("schedule_synced"))
        assertEquals("warn", result.status("last_sync"))
    }

    @Test
    fun `stale sync, partial assignments, few scouts and unscored forms warn`() {
        val result = EventReadinessService.evaluate(
            ready().copy(lastSyncedAt = now.minusSeconds(3 * 86_400), assignedQualSlots = 6, userCount = 4, scoringFieldCount = 0, pitFieldCount = 0),
            now, today
        )
        assertEquals("warn", result.status("last_sync"))
        val assignments = result.checks.first { it.id == "match_assignments" }
        assertEquals("warn", assignments.status)
        assertEquals("50", assignments.params["percent"])
        assertEquals("/assignments", assignments.link)
        assertEquals("warn", result.status("scouts"))
        assertEquals("warn", result.status("match_config"))
        assertEquals("warn", result.status("pit_config"))
    }

    @Test
    fun `match 13 enabled without a key warns`() {
        val result = EventReadinessService.evaluate(ready().copy(useXp = true, hasMatch13Key = false), now, today)
        val check = result.checks.first { it.id == "stats_sources" }
        assertEquals("warn", check.status)
        assertEquals("Match 13", check.params["missing"])
    }

    @Test
    fun `FTC needs no API key and shared key limits warn`() {
        val result = EventReadinessService.evaluate(
            ready().copy(program = "FTC", hasTbaKey = false, useEpa = false, rateLimitedSources = listOf("FIRST API")), now, today
        )
        assertEquals("ok", result.status("api_keys"))
        assertEquals("warn", result.status("shared_keys_rate_limited"))
        // FTC fields 2 v 2, so 4 scouts cover a match.
        assertEquals("ok", EventReadinessService.evaluate(ready().copy(program = "FTC", userCount = 4), now, today).status("scouts"))
        assertEquals("4", EventReadinessService.evaluate(ready().copy(program = "FTC", userCount = 3), now, today)
            .checks.first { it.id == "scouts" }.params["needed"])
    }

    @Test
    fun `form field counting skips sections and counts option points`() {
        val config = ScoutingConfig(
            title = "t", version = 1,
            fields = listOf(
                ScoutingField("s1", "Auto", "section"),
                ScoutingField("matchNumber", "Match", "number"),
                ScoutingField("a", "Coral", "counter", pointsPer = 3.0),
                ScoutingField("b", "Climb", "select", options = listOf(ScoutingOption("None", "none"), ScoutingOption("Deep", "deep", 12.0))),
                ScoutingField("c", "Notes", "textarea")
            )
        )
        assertEquals(3, EventReadinessService.inputFields(config))
        assertEquals(2, EventReadinessService.scoringFields(config))
        assertTrue(EventReadinessService.SCOUTS_PER_MATCH == 6)
    }
}
