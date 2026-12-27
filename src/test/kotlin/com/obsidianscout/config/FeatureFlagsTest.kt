package com.obsidianscout.config

import com.obsidianscout.db.AppSettings
import com.obsidianscout.db.FeatureFlagsTable
import com.obsidianscout.db.Users
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.time.Instant
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class FeatureFlagsTest {

    private val testDbFile = File("build/test_feature_flags_${System.currentTimeMillis()}.db")

    @BeforeTest
    fun setUp() {
        testDbFile.parentFile?.mkdirs()
        if (testDbFile.exists()) testDbFile.delete()
        Database.connect("jdbc:sqlite:${testDbFile.absolutePath}", driver = "org.sqlite.JDBC")
        transaction {
            SchemaUtils.create(Users, AppSettings, FeatureFlagsTable)
        }
        FeatureFlags.clearCache()
    }

    @AfterTest
    fun tearDown() {
        FeatureFlags.clearCache()
        if (testDbFile.exists()) testDbFile.delete()
    }

    @Test
    fun `known flags have unique keys and valid defaults`() {
        val keys = FeatureFlags.KNOWN.map { it.key }
        assertEquals(keys.size, keys.distinct().size)
        assertTrue(FeatureFlags.KNOWN.size >= 19)
        FeatureFlags.KNOWN.forEach { flag ->
            assertTrue(flag.defaultState in FeatureFlags.STATES, "Invalid default state for ${flag.key}")
        }
    }

    @Test
    fun `FTC, guest links and the app age check start on`() {
        assertTrue(FeatureFlags.isOnForEveryone(FeatureFlags.FTC_PROGRAM))
        assertTrue(FeatureFlags.isOnForEveryone(FeatureFlags.GUEST_LINKS))
        assertTrue(FeatureFlags.isOnForEveryone(FeatureFlags.APP_AGE_CHECK))
    }

    @Test
    fun `turning FTC off leaves FRC and superadmins alone`() {
        fun allows(team: Int, program: String, role: com.obsidianscout.auth.UserRole = com.obsidianscout.auth.UserRole.ADMIN) =
            com.obsidianscout.auth.ProgramAccess.allows(team, program, role)
        assertTrue(allows(16091, "FTC"))
        assertTrue(FeatureFlags.isOnForSome(FeatureFlags.FTC_PROGRAM))

        FeatureFlags.update(FeatureFlags.FTC_PROGRAM, FeatureFlagUpdateRequest("off"), "root")
        assertFalse(allows(16091, "FTC"))
        assertFalse(allows(16091, "ftc"))
        assertTrue(allows(254, "FRC"))
        assertTrue(allows(16091, "FTC", com.obsidianscout.auth.UserRole.SUPERADMIN))
        assertFalse(FeatureFlags.isOnForSome(FeatureFlags.FTC_PROGRAM))

        FeatureFlags.update(FeatureFlags.FTC_PROGRAM, FeatureFlagUpdateRequest("teams", listOf(FlagTeam(16091, "FTC"))), "root")
        assertTrue(allows(16091, "FTC"))
        assertFalse(allows(11115, "FTC"))
        assertTrue(allows(254, "FRC"))
        assertTrue(FeatureFlags.isOnForSome(FeatureFlags.FTC_PROGRAM))
    }

    @Test
    fun `evaluate handles off on teams and percent modes`() {
        assertFalse(FeatureFlags.evaluate("off", emptyList(), 100, "team_chat", 254, "FRC"))
        assertTrue(FeatureFlags.evaluate("on", emptyList(), 0, "team_chat", 254, "FRC"))

        val allow = listOf(FlagTeam(254, "FRC"), FlagTeam(16091, "FTC"))
        assertTrue(FeatureFlags.evaluate("teams", allow, 0, "team_chat", 254, "FRC"))
        assertFalse(FeatureFlags.evaluate("teams", allow, 0, "team_chat", 254, "FTC"))
        assertTrue(FeatureFlags.evaluate("teams", allow, 0, "team_chat", 16091, "ftc"))
        assertFalse(FeatureFlags.evaluate("teams", allow, 0, "team_chat", 1678, "FRC"))

        assertFalse(FeatureFlags.evaluate("percent", emptyList(), 0, "team_chat", 254, "FRC"))
        assertTrue(FeatureFlags.evaluate("percent", emptyList(), 100, "team_chat", 254, "FRC"))

        val bucket = FeatureFlags.bucket("team_chat", 254, "FRC")
        assertFalse(FeatureFlags.evaluate("percent", emptyList(), bucket, "team_chat", 254, "FRC"))
        assertTrue(FeatureFlags.evaluate("percent", emptyList(), bucket + 1, "team_chat", 254, "FRC"))
    }

    @Test
    fun `update list enabledFor listKnownTeams and overview work together`() {
        val now = Instant.now()
        transaction {
            Users.insert {
                it[username] = "alice"
                it[teamNumber] = 254
                it[program] = "FRC"
                it[passwordHash] = "hash"
                it[role] = "ADMIN"
                it[createdAt] = now
            }
            Users.insert {
                it[username] = "bob"
                it[teamNumber] = 254
                it[program] = "FRC"
                it[passwordHash] = "hash"
                it[role] = "SCOUT"
                it[createdAt] = now
            }
            AppSettings.insert {
                it[teamNumber] = 16091
                it[program] = "FTC"
                it[settingsJson] = "{}"
                it[updatedAt] = now
            }
        }

        val updated = FeatureFlags.update(
            FeatureFlags.TEAM_CHAT,
            FeatureFlagUpdateRequest(
                state = "teams",
                teams = listOf(FlagTeam(254, "FRC"), FlagTeam(254, "frc"), FlagTeam(-1, "FRC")),
                percent = 0
            ),
            "superadmin"
        )
        assertEquals("teams", updated.state)
        assertEquals(listOf(FlagTeam(254, "FRC")), updated.teams)
        assertEquals("superadmin", updated.updatedBy)

        assertTrue(FeatureFlags.isOn(FeatureFlags.TEAM_CHAT, 254, "FRC"))
        assertFalse(FeatureFlags.isOn(FeatureFlags.TEAM_CHAT, 16091, "FTC"))
        assertTrue(FeatureFlags.TEAM_CHAT in FeatureFlags.enabledFor(254, "FRC"))
        assertFalse(FeatureFlags.TEAM_CHAT in FeatureFlags.enabledFor(16091, "FTC"))

        val knownTeams = FeatureFlags.listKnownTeams()
        assertEquals(
            listOf(
                FeatureFlagTeamInfo(254, "FRC", 2),
                FeatureFlagTeamInfo(16091, "FTC", 0)
            ),
            knownTeams
        )

        val overview = FeatureFlags.overview()
        assertEquals(FeatureFlags.KNOWN.size, overview.flags.size)
        assertEquals(2, overview.teams.size)
        assertEquals(
            FeatureFlags.bucket(FeatureFlags.TEAM_CHAT, 254, "FRC"),
            overview.buckets[FeatureFlags.TEAM_CHAT]?.get("FRC:254")
        )
        assertEquals(
            FeatureFlags.bucket(FeatureFlags.TEAM_CHAT, 16091, "FTC"),
            overview.buckets[FeatureFlags.TEAM_CHAT]?.get("FTC:16091")
        )
    }

    @Test
    fun `statbotics defaults off and is on for everyone only when fully on`() {
        assertFalse(FeatureFlags.statboticsOn(254, "FRC"))
        assertFalse(FeatureFlags.isOnForEveryone(FeatureFlags.STATBOTICS))

        FeatureFlags.update(FeatureFlags.STATBOTICS, FeatureFlagUpdateRequest(state = "teams", teams = listOf(FlagTeam(254, "FRC"))), "superadmin")
        assertTrue(FeatureFlags.statboticsOn(254, "FRC"))
        assertFalse(FeatureFlags.statboticsOn(1678, "FRC"))
        assertFalse(FeatureFlags.isOnForEveryone(FeatureFlags.STATBOTICS))

        FeatureFlags.update(FeatureFlags.STATBOTICS, FeatureFlagUpdateRequest(state = "on"), "superadmin")
        assertTrue(FeatureFlags.statboticsOn(1678, "FRC"))
        assertTrue(FeatureFlags.isOnForEveryone(FeatureFlags.STATBOTICS))
    }
}
