package com.obsidianscout.ai.agent

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AgentAutomationServiceTest {

    private val session = UserSession(
        userId = "00000000-0000-0000-0000-000000000001",
        username = "Seth Herod",
        teamNumber = 5454,
        role = UserRole.ADMIN,
        program = "FRC"
    )

    @Test
    fun validatesTriggersAndAutonomousRoleGating() {
        assertEquals("new_matches", AgentAutomationService.validateTriggerType("NEW_MATCHES"))
        assertEquals("schedule", AgentAutomationService.validateTriggerType("schedule"))
        assertFailsWith<ApiException> {
            AgentAutomationService.validateTriggerType("invalid_trigger")
        }

        assertEquals("approval", AgentAutomationService.validateExecutionMode("approval", UserRole.SCOUT))
        assertFailsWith<ApiException> {
            AgentAutomationService.validateExecutionMode("autonomous", UserRole.SCOUT)
        }
        assertEquals("autonomous", AgentAutomationService.validateExecutionMode("autonomous", UserRole.ANALYTICS))
        assertEquals("autonomous", AgentAutomationService.validateExecutionMode("autonomous", UserRole.ADMIN))
    }

    @Test
    fun parsesTriggerConfigWithClampingAndComputesScheduleNextRun() {
        val cfg = AgentAutomationService.parseTriggerConfig("""{"intervalMinutes":1,"cooldownMinutes":5000}""")
        assertEquals(5, cfg.intervalMinutes)
        assertEquals(1440, cfg.cooldownMinutes)

        val now = Instant.parse("2026-12-18T12:00:00Z")
        val next = AgentAutomationService.computeNextRunAt("schedule", true, 30, now)
        assertEquals(Instant.parse("2026-12-18T12:30:00Z"), next)

        assertNull(AgentAutomationService.computeNextRunAt("schedule", false, 30, now))
        assertNull(AgentAutomationService.computeNextRunAt("new_matches", true, 30, now))
    }

    @Test
    fun validatesAll18TriggersAndCatalogAndLoopGuard() {
        val catalog = AgentAutomationService.triggerCatalog()
        assertEquals(18, catalog.size)
        assertEquals(AgentAutomationService.VALID_TRIGGERS, catalog.map { it.id }.toSet())
        catalog.forEach { item ->
            assertEquals(item.id, AgentAutomationService.validateTriggerType(item.id))
        }

        val cfg = AgentAutomationService.parseTriggerConfig("""{"intervalMinutes":1,"cooldownMinutes":5000,"leadMinutes":999,"maxAutonomousPerHour":5000,"filterText":"  @zachary  "}""")
        assertEquals(5, cfg.intervalMinutes)
        assertEquals(1440, cfg.cooldownMinutes)
        assertEquals(120, cfg.leadMinutes)
        assertEquals(1000, cfg.maxAutonomousPerHour)
        assertEquals("@zachary", cfg.filterText)

        val unlimited = AgentAutomationService.parseTriggerConfig("""{"maxAutonomousPerHour":0}""")
        assertEquals(0, unlimited.maxAutonomousPerHour)

        val negativeCap = AgentAutomationService.parseTriggerConfig("""{"maxAutonomousPerHour":-5}""")
        assertEquals(0, negativeCap.maxAutonomousPerHour)

        val teamDefaults = com.obsidianscout.ai.TeamAgentSettingsResponse()
        assertEquals(false, teamDefaults.automationDigestEnabled)

        // Loop guard prevents recursive emitEvent calls inside an automation execution
        val prev = AgentAutomationService.inAutomationExecution.get()
        try {
            AgentAutomationService.inAutomationExecution.set(true)
            AgentAutomationService.emitEvent(
                triggerType = "assignment_changed",
                teamNumber = 5454,
                program = "FRC",
                reason = "Self-triggered"
            )
        } finally {
            AgentAutomationService.inAutomationExecution.set(prev)
        }
    }

    @Test
    fun dailyUtcSchedulingAndEventTimezoneConversion() {
        val cfg = AutomationTriggerConfig(scheduleMode = "daily_utc", scheduleTimesUtc = listOf("09:00", "18:30"))
        val morning = Instant.parse("2026-12-18T08:15:00Z")
        assertEquals(Instant.parse("2026-12-18T09:00:00Z"), AgentAutomationService.computeNextRunAt("schedule", true, cfg, morning))

        val afternoon = Instant.parse("2026-12-18T10:00:00Z")
        assertEquals(Instant.parse("2026-12-18T18:30:00Z"), AgentAutomationService.computeNextRunAt("schedule", true, cfg, afternoon))

        val lateNight = Instant.parse("2026-12-18T20:00:00Z")
        assertEquals(Instant.parse("2026-12-19T09:00:00Z"), AgentAutomationService.computeNextRunAt("schedule", true, cfg, lateNight))

        val chicago = java.time.ZoneId.of("America/Chicago")
        // Winter CST (UTC-6): 08:00 local -> 14:00 UTC
        assertEquals(listOf("14:00"), AgentAutomationService.convertLocalTimesToUtc(listOf("8:00"), chicago, java.time.LocalDate.of(2026, 12, 18)))
        // Summer CDT (UTC-5): 08:00 local -> 13:00 UTC
        assertEquals(listOf("13:00"), AgentAutomationService.convertLocalTimesToUtc(listOf("08:00"), chicago, java.time.LocalDate.of(2026, 7, 15)))
    }

    @Test
    fun serverAgentSiteMapIncludesAutomationsPage() {
        val prompt = ServerAgentService.buildSystemPrompt(
            session,
            AgentTurnRequest(eventKey = "2026hop", ourTeam = 5454, eventTimezone = "America/Chicago", pageContext = "Viewing /team?team=5454, team=5454")
        )
        assertTrue(prompt.contains("/automations"))
        assertTrue(prompt.contains("create_automation"))
        assertTrue(prompt.contains("Event timezone: America/Chicago"))
        assertTrue(prompt.contains("Viewing /team?team=5454, team=5454"))
    }

    @Test
    fun preservesTeamAgentSettingsOnAdminSaveAndQueuesConcurrentTriggers() {
        val existing = com.obsidianscout.integrations.ApiSettings(
            program = "FRC",
            teamAiProvider = "gemini",
            teamAiBaseUrl = "https://generativelanguage.googleapis.com/v1beta",
            teamAiModel = "gemini-4-hydrogen",
            teamAiApiKeyEnc = "enc_secret",
            teamAiKeyHint = "AIz...1234",
            automationDigestEnabled = true
        )
        val adminSave = com.obsidianscout.integrations.ApiSettings(program = "FRC", eventCode = "hop")
        val merged = com.obsidianscout.integrations.SettingsService.mergeTeamAgentSettings(existing, adminSave, keepTeamAgentSettings = true)
        assertEquals("enc_secret", merged.teamAiApiKeyEnc)
        assertEquals("AIz...1234", merged.teamAiKeyHint)
        assertEquals(true, merged.automationDigestEnabled)
        assertEquals("hop", merged.eventCode)

        val autoId = java.util.UUID.randomUUID()
        assertTrue(AgentAutomationService.enqueuePendingTrigger(autoId, "Match 2 completed", mapOf("match" to "qm2")))
        assertTrue(AgentAutomationService.enqueuePendingTrigger(autoId, "Match 3 completed", mapOf("match" to "qm3")))
        val first = AgentAutomationService.pollPendingTrigger(autoId)
        assertEquals("Match 2 completed", first?.first)
        val second = AgentAutomationService.pollPendingTrigger(autoId)
        assertEquals("Match 3 completed", second?.first)
        assertNull(AgentAutomationService.pollPendingTrigger(autoId))
    }
}
