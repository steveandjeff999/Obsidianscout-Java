package com.obsidianscout.admin

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.GamepadProfileDTO
import com.obsidianscout.config.GamepadProfileService
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.*
import com.obsidianscout.integrations.ApiKeys
import com.obsidianscout.integrations.ApiSettings
import com.obsidianscout.integrations.AssignmentShift
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.scouting.AllianceService
import com.obsidianscout.scouting.UserPreferenceService
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DebugConfigServiceTest {
    private val dbFile = File("build/test_debug_config_${System.nanoTime()}.db")
    private val team = 7100 + (System.nanoTime() % 800).toInt()
    private val secret = "SECRETMARK"

    @BeforeTest
    fun setUp() {
        dbFile.parentFile?.mkdirs()
        Database.connect("jdbc:sqlite:${dbFile.absolutePath}", driver = "org.sqlite.JDBC")
        transaction {
            SchemaUtils.create(
                Users, UserSessions, UserPreferences, SlackUserPreferences, UserExternalAiConfigs, AppSettings, FeatureFlagsTable,
                ScoutingConfigs, PitScoutingConfigs, QualitativeScoutingConfigs, DefaultConfigs, GamepadProfiles, BlobObjects,
                ScoutingAlliances, AllianceMemberships, ScoutingEntries, PitScoutingEntries, QualitativeScoutingEntries,
                AgentAutomations, WidgetTokens
            )
        }
        AllianceService.clearLocalEffectiveSettingsCache()
        SettingsService.ensureDefaultSettings()
    }

    @AfterTest
    fun tearDown() {
        dbFile.delete()
    }

    private fun sessionOf(id: String, name: String, teamNumber: Int, role: UserRole) = UserSession(id, name, teamNumber, "FRC", role)

    private fun addUser(name: String, role: UserRole, pages: List<String>? = null): UserSession = runBlocking {
        val user = AuthService.createUser(superadmin, name, team, "Password123!", "FRC", role, "$secret@example.com", pages)
        sessionOf(user.id, name, team, role)
    }

    private val superadmin = sessionOf(UUID.randomUUID().toString(), "root", 0, UserRole.SUPERADMIN)

    private val formWithKeys = """{"title":"Custom form","tba_key":"$secret","first_username":"$secret","first_key":"$secret",
        "fields":[{"id":"auto_notes","label":"Notes","type":"text"}]}"""

    private fun fillTeam() {
        SettingsService.updateSettings(
            team,
            ApiSettings(
                year = 2026, eventCode = "txho", timezone = "America/Chicago", chatEnabled = false, dataPublic = true,
                apiKeys = ApiKeys(secret, secret, secret, secret),
                scoutPages = listOf("dashboard", "my-assignments", "scout"),
                assignmentShifts = listOf(AssignmentShift(id = "s1", name = "Morning", matchScouterIds = listOf("other-member-id", "")))
            )
        )
        SettingsService.updateTeamAgentSettings(team, "FRC") {
            it.copy(teamAiProvider = "openai", teamAiModel = "m1", teamAiBaseUrl = "https://user:$secret@ai.example.com/v1?key=$secret", teamAiApiKeyEnc = secret, teamAiKeyHint = secret)
        }
        // Old rows can hold form credentials that a save today would keep too.
        ConfigService.updateConfig(team, "FRC", formWithKeys)
        GamepadProfileService.saveProfile(team, "FRC", GamepadProfileDTO(id = "p1", name = "Pad"), "x")
    }

    private fun JsonElement.at(vararg path: String): JsonElement = path.fold(this) { e, k -> e.jsonObject.getValue(k) }
    private fun JsonElement.text(vararg path: String): String = at(*path).jsonPrimitive.content

    @Test
    fun everyTeamSettingIsMarkedIncludedOrLeftOut() {
        val groups = listOf(
            DebugConfigService.TEAM_FIELDS, DebugConfigService.ADMIN_FIELDS, DebugConfigService.ASSIGNMENT_FIELDS, DebugConfigService.LEFT_OUT_FIELDS
        )
        val descriptor = ApiSettings.serializer().descriptor
        val fields = (0 until descriptor.elementsCount).map { descriptor.getElementName(it) }.toSet()
        assertEquals(fields, groups.flatten().toSet(), "Add new ApiSettings fields to one of DebugConfigService's lists")
        assertEquals(groups.sumOf { it.size }, groups.flatten().toSet().size, "A field is in two lists")
    }

    @Test
    fun noRoleGetsASecretInTheFile() {
        fillTeam()
        val sessions = listOf(
            addUser("admin", UserRole.ADMIN), addUser("analyst", UserRole.ANALYTICS), addUser("scout", UserRole.SCOUT),
            addUser("custom", UserRole.CUSTOM, listOf("teams"))
        )
        transaction {
            UserExternalAiConfigs.insert {
                it[userId] = UUID.fromString(sessions[0].userId)
                it[provider] = "openai"; it[baseUrl] = "https://ai.example.com/v1?token=$secret"; it[model] = "m"
                it[apiKeyEnc] = secret; it[keyHint] = secret; it[updatedAt] = Instant.now()
            }
        }
        for (s in sessions) {
            val file = DebugConfigService.build(s)
            val text = file.toString()
            assertFalse(secret in text, "${s.username}'s file holds a secret")
            assertFalse("other-member-id" in text, "${s.username}'s file holds another member's id")
            assertFalse("passwordHash" in text || "password_hash" in text)
            assertEquals("team", file.text("team", "keySources", "tba"))
            assertEquals("Custom form", file.text("team", "configs", "match", "effective", "title"))
            assertEquals("default", file.text("team", "configs", "pit", "source"))
            assertEquals("2026txho", file.text("team", "effective", "eventKey"))
            val settings = file.at("team", "settings").jsonObject
            assertEquals(s.role == UserRole.ADMIN, "teamAiProvider" in settings)
            assertEquals(s.role == UserRole.ADMIN, "assignmentShifts" in settings)
            assertEquals(s.role == UserRole.CUSTOM, "customPages" in file.at("user").jsonObject)
        }
    }

    @Test
    fun allianceEventAndFormAreShownNextToTheTeamsOwn() {
        fillTeam()
        val scout = addUser("scout", UserRole.SCOUT)
        transaction {
            val id = ScoutingAlliances.insertAndGetId {
                it[name] = "A"; it[ownerTeamNumber] = team; it[program] = "FRC"; it[createdAt] = Instant.now(); it[updatedAt] = Instant.now()
                it[year] = 2026; it[eventCode] = "casj"; it[matchConfigJson] = """{"title":"Alliance form","first_key":"$secret","fields":[]}"""
            }
            AllianceMemberships.insert {
                it[allianceId] = id; it[teamNumber] = team; it[program] = "FRC"; it[status] = "ADMIN"; it[invitedAt] = Instant.now(); it[active] = true
            }
        }
        AllianceService.clearLocalEffectiveSettingsCache()
        val file = DebugConfigService.build(scout)
        assertEquals("2026casj", file.text("team", "effective", "eventKey"))
        assertEquals("txho", file.text("team", "settings", "eventCode"))
        assertEquals("alliance", file.text("team", "configs", "match", "source"))
        assertEquals("Alliance form", file.text("team", "configs", "match", "effective", "title"))
        assertEquals("Custom form", file.text("team", "configs", "match", "own", "title"))
        assertFalse(secret in file.toString())
    }

    @Test
    fun loadingAFileRecreatesTheSetupOnATestTeam() = runBlocking<Unit> {
        fillTeam()
        val custom = addUser("sam", UserRole.CUSTOM, listOf("teams", "matches"))
        UserPreferenceService.setPinnedPages(custom, listOf("teams"))
        transaction { Users.update({ Users.id eq UUID.fromString(custom.userId) }) { it[notificationPreference] = "none" } }
        val file = DebugConfigService.build(custom)

        val preview = DebugConfigService.preview(file)
        assertEquals("sam", preview.username)
        assertEquals("2026txho", preview.eventKey)
        val target = preview.suggestedTeamNumber
        val result = DebugConfigService.import(superadmin, DebugImportRequest(file, target, "sam", "Password123!"))
        assertEquals(target, result.teamNumber)

        val copy = SettingsService.getSettingsRaw(target, "FRC")
        assertEquals("2026txho", copy.eventKey)
        assertEquals("America/Chicago", copy.timezone)
        assertFalse(copy.chatEnabled)
        assertEquals(SettingsService.getSettingsRaw(team, "FRC").scoutPages, copy.scoutPages)
        assertFalse(copy.dataPublic, "a test team must not be public")
        assertTrue(copy.registrationLocked)
        assertFalse(copy.enableAssignmentEmailReminders || copy.enableAssignmentPushReminders)
        assertEquals("", copy.apiKeys.tbaKey)
        assertEquals("Custom form", ConfigService.getConfig(target, "FRC").title)
        assertEquals(listOf("p1"), GamepadProfileService.listProfiles(target, "FRC").map { it.id })

        val userId = transaction { Users.select(Users.id).where { Users.teamNumber eq target }.single()[Users.id].value.toString() }
        assertEquals(listOf("teams"), UserPreferenceService.pinnedPages(userId))
        assertEquals("none", AuthService.getUserProfile(userId)!!.notificationPreference)
        assertTrue("matches" in SettingsService.customPagesFor(target, "FRC", userId))

        // A file made from the test team matches the first one, apart from what is switched off or never copied.
        val again = DebugConfigService.build(sessionOf(userId, "sam", target, UserRole.CUSTOM))
        val changed = setOf("dataPublic", "registrationLocked", "enableAssignmentPushReminders", "enableAssignmentEmailReminders")
        fun settings(f: JsonObject) = f.at("team", "settings").jsonObject.filterKeys { it !in changed }
        assertEquals(settings(file), settings(again))
        assertEquals(file.at("team", "configs", "match", "effective", "title"), again.at("team", "configs", "match", "effective", "title"))
        assertEquals(file.at("user"), again.at("user").let { u -> JsonObject(u.jsonObject + ("hasEmail" to file.at("user", "hasEmail"))) })

        // The same test team can be loaded again; a real team can't be overwritten.
        DebugConfigService.import(superadmin, DebugImportRequest(file, target, "sam", "Password456!"))
        assertFailsWith<ApiException> { DebugConfigService.import(superadmin, DebugImportRequest(file, team, "sam", "Password123!")) }
        assertFailsWith<ApiException> { DebugConfigService.import(superadmin, DebugImportRequest(file, 0, "sam", "Password123!")) }
    }

    @Test
    fun importRefusesNonSuperadminsAndBadFiles() = runBlocking<Unit> {
        fillTeam()
        val admin = addUser("admin", UserRole.ADMIN)
        val file = DebugConfigService.build(admin)
        assertFailsWith<ApiException> { DebugConfigService.import(admin, DebugImportRequest(file, 990001, "a", "Password123!")) }

        fun with(key: String, value: JsonElement) = JsonObject(file + (key to value))
        assertFailsWith<ApiException> { DebugConfigService.preview(with("format", JsonPrimitive("other"))) }
        assertFailsWith<ApiException> { DebugConfigService.preview(with("formatVersion", JsonPrimitive(99))) }
        val brokenForm = JsonSupport.json.parseToJsonElement("""{"program":"FRC","configs":{"match":{"effective":{"fields":"nope"}}}}""")
        assertFailsWith<ApiException> { DebugConfigService.preview(with("team", brokenForm)) }
        val brokenSettings = JsonSupport.json.parseToJsonElement("""{"program":"FRC","settings":{"year":"soon"}}""")
        assertFailsWith<ApiException> { DebugConfigService.preview(with("team", brokenSettings)) }

        // An edited file can't make a superadmin or point this server at an internal address.
        val sneaky = JsonSupport.json.parseToJsonElement("""{"program":"FRC","settings":{"year":2026,"statboticsBaseUrl":"http://127.0.0.1:9000","teamAiBaseUrl":"http://127.0.0.1"}}""")
        val edited = JsonObject(with("team", sneaky) + ("user" to JsonObject(mapOf("role" to JsonPrimitive("SUPERADMIN")))))
        val target = DebugConfigService.preview(edited).suggestedTeamNumber
        val result = DebugConfigService.import(superadmin, DebugImportRequest(edited, target, "eve", "Password123!"))
        assertEquals("ADMIN", result.role)
        val saved = SettingsService.getSettingsRaw(target, "FRC")
        assertEquals("https://api.statbotics.io", saved.statboticsBaseUrl)
        assertEquals("", saved.teamAiBaseUrl)
    }

    @Test
    fun cleanUrlDropsCredentials() {
        assertEquals("https://x.example.com:8443/v1", DebugConfigService.cleanUrl("https://u:p@x.example.com:8443/v1?key=1#k"))
        assertEquals("", DebugConfigService.cleanUrl("not a url"))
    }

    @Test
    fun downloadsAreRateLimited() {
        val id = UUID.randomUUID().toString()
        repeat(10) { DebugConfigService.checkRateLimit(id, 1_000L) }
        assertFailsWith<ApiException> { DebugConfigService.checkRateLimit(id, 1_000L) }
        DebugConfigService.checkRateLimit(id, 70_000L)
    }
}
