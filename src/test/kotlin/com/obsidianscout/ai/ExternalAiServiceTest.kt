package com.obsidianscout.ai

import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.ClusterSecretService
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.AppSettings
import com.obsidianscout.db.ClusterSecrets
import com.obsidianscout.db.UserExternalAiConfigs
import com.obsidianscout.db.Users
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.deleteAll
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.util.UUID
import kotlin.test.AfterTest
import com.obsidianscout.scouting.LegalService
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ExternalAiServiceTest {

    private val testDbFile = File("build/test_external_ai_${System.currentTimeMillis()}.db")

    @BeforeTest
    fun setUp() {
        testDbFile.parentFile?.mkdirs()
        if (testDbFile.exists()) testDbFile.delete()
        ClusterSecretService.forgetDataEncryptionKey()
        Database.connect("jdbc:sqlite:${testDbFile.absolutePath}", driver = "org.sqlite.JDBC")
        transaction {
            SchemaUtils.create(Users, AppSettings, ClusterSecrets, UserExternalAiConfigs, com.obsidianscout.db.UserPreferences)
        }
    }

    @AfterTest
    fun tearDown() {
        ClusterSecretService.forgetDataEncryptionKey()
        if (testDbFile.exists()) testDbFile.delete()
    }

    private fun createUser(username: String): UUID = runBlocking {
        val rec = AuthService.createUser(
            callerSession = UserSession("seed", "superadmin", 0, "FRC", UserRole.SUPERADMIN),
            username = username,
            teamNumber = 254,
            password = "Password123!",
            program = "FRC",
            role = UserRole.SCOUT
        )
        UUID.fromString(rec.id)
    }

    @Test
    fun testSaveGetUpdateDeleteEncryptsKeyAndPreservesOnBlankUpdate() {
        transaction {
            UserExternalAiConfigs.deleteAll()
            Users.deleteAll()
        }
        val userA = createUser("ext_user_a")
        val userB = createUser("ext_user_b")

        val initial = ExternalAiService.getConfig(userA)
        assertFalse(initial.configured)

        LegalService.setConfirmedAdult(userA.toString(), true)
        val secretKey = "sk-test-secret-1234567890abcd"
        val saved = ExternalAiService.saveConfig(
            userId = userA,
            req = ExternalAiConfigUpdateRequest(
                provider = "openai",
                baseUrl = "https://api.openai.com/v1",
                model = "gpt-4o-mini",
                apiKey = secretKey
            ),
            resolveDns = false
        )
        assertTrue(saved.configured)
        assertEquals("openai", saved.provider)
        assertEquals("gpt-4o-mini", saved.model)
        assertEquals("sk-...abcd", saved.keyHint)

        // Ensure raw DB column is encrypted and does not contain the plaintext key.
        val rawEnc = transaction {
            UserExternalAiConfigs.selectAll()
                .where { UserExternalAiConfigs.userId eq userA }
                .single()[UserExternalAiConfigs.apiKeyEnc]
        }
        assertTrue(rawEnc.isNotBlank())
        assertNotEquals(secretKey, rawEnc)
        assertFalse(rawEnc.contains("1234567890"))

        // User B must remain isolated and unconfigured.
        assertFalse(ExternalAiService.getConfig(userB).configured)

        // Updating model without passing apiKey keeps the existing encrypted key.
        val updated = ExternalAiService.saveConfig(
            userId = userA,
            req = ExternalAiConfigUpdateRequest(
                provider = "openai",
                baseUrl = "https://api.openai.com/v1",
                model = "gpt-4o",
                apiKey = ""
            ),
            resolveDns = false
        )
        assertTrue(updated.configured)
        assertEquals("gpt-4o", updated.model)
        assertEquals("sk-...abcd", updated.keyHint)

        ExternalAiService.deleteConfig(userA)
        assertFalse(ExternalAiService.getConfig(userA).configured)
    }

    @Test
    fun aKeyNeedsTheUserToConfirmTheyAreAnAdult() {
        val user = createUser("ext_user_minor")
        val request = ExternalAiConfigUpdateRequest(provider = "openai", model = "gpt-4o-mini", apiKey = "sk-test-secret-1234")

        assertEquals(LegalService.ADULT_REQUIRED, assertFailsWith<IllegalArgumentException> {
            ExternalAiService.saveConfig(user, request, resolveDns = false)
        }.message)
        assertEquals(LegalService.ADULT_REQUIRED, ExternalAiService.testConfig(user, ExternalAiTestRequest(apiKey = "sk-test-secret-1234")).error)
        assertFailsWith<IllegalArgumentException> {
            ExternalAiService.updateTeamAgentSettings(user.toString(), 254, "FRC", TeamAgentSettingsUpdateRequest(apiKey = "team-secret-key"))
        }

        LegalService.setConfirmedAdult(user.toString(), true)
        assertTrue(ExternalAiService.saveConfig(user, request, resolveDns = false).adultConfirmed)
        assertEquals("sk-test-secret-1234", ExternalAiService.loadResolvedConfigWithTeamFallback(user, 254, "FRC").apiKey)

        // Taking it back stops a key that is already saved.
        LegalService.setConfirmedAdult(user.toString(), false)
        for (notATime in listOf("false", "true", "\"\"")) {
            com.obsidianscout.scouting.UserPreferenceService.set(user.toString(), "external_ai_adult", notATime)
            assertFalse(LegalService.isConfirmedAdult(user.toString()), notATime)
        }
        assertEquals(LegalService.ADULT_REQUIRED, assertFailsWith<IllegalStateException> {
            ExternalAiService.loadResolvedConfigWithTeamFallback(user, 254, "FRC")
        }.message)
    }

    @Test
    fun testValidationRejectsBadProviderModelAndSsrfUrls() {
        transaction {
            UserExternalAiConfigs.deleteAll()
            Users.deleteAll()
        }
        val user = createUser("ext_user_val")
        LegalService.setConfirmedAdult(user.toString(), true)

        assertFailsWith<IllegalArgumentException> {
            ExternalAiService.saveConfig(
                user,
                ExternalAiConfigUpdateRequest(provider = "unknown", model = "m", apiKey = "sk-123456"),
                resolveDns = false
            )
        }
        assertFailsWith<IllegalArgumentException> {
            ExternalAiService.saveConfig(
                user,
                ExternalAiConfigUpdateRequest(provider = "openai", model = "   ", apiKey = "sk-123456"),
                resolveDns = false
            )
        }
        assertFailsWith<IllegalArgumentException> {
            ExternalAiService.saveConfig(
                user,
                ExternalAiConfigUpdateRequest(provider = "openai", baseUrl = "http://api.openai.com/v1", model = "gpt-4o", apiKey = "sk-123456"),
                resolveDns = false
            )
        }
        assertFailsWith<IllegalArgumentException> {
            ExternalAiService.saveConfig(
                user,
                ExternalAiConfigUpdateRequest(provider = "custom", baseUrl = "https://127.0.0.1/v1", model = "local", apiKey = "sk-123456"),
                resolveDns = false
            )
        }
        assertFailsWith<IllegalArgumentException> {
            ExternalAiService.saveConfig(
                user,
                ExternalAiConfigUpdateRequest(provider = "custom", baseUrl = "", model = "custom-model", apiKey = "sk-123456"),
                resolveDns = false
            )
        }
    }

    @Test
    fun testAnthropicAndOpenAiRequestFormattingAndSseParsing() {
        val anthropicBody = ExternalAiService.buildAnthropicRequestBody(
            model = "claude-sonnet-4-20250514",
            messages = listOf(
                ExternalAiMessage("system", "System rules."),
                ExternalAiMessage("user", "Hello"),
                ExternalAiMessage("user", "More context"),
                ExternalAiMessage("assistant", "Hi!")
            ),
            maxTokens = 512,
            temperature = 0.2,
            stream = true
        )
        val aJson = Json.parseToJsonElement(anthropicBody).jsonObject
        assertEquals("System rules.", aJson["system"]?.jsonPrimitive?.content)
        val aMsgs = aJson["messages"]!!.jsonArray
        assertEquals(2, aMsgs.size)
        assertEquals("user", aMsgs[0].jsonObject["role"]?.jsonPrimitive?.content)
        assertEquals("Hello\n\nMore context", aMsgs[0].jsonObject["content"]?.jsonPrimitive?.content)
        assertEquals("assistant", aMsgs[1].jsonObject["role"]?.jsonPrimitive?.content)

        val openAiDelta = ExternalAiService.parseOpenAiSseDelta("""{"choices":[{"delta":{"content":"Hello"}}]}""")
        assertEquals("Hello", openAiDelta)
        assertNull(ExternalAiService.parseOpenAiSseDelta("""{"choices":[{"delta":{}}]}"""))

        val anthDelta = ExternalAiService.parseAnthropicSseEvent("""{"type":"content_block_delta","delta":{"type":"text_delta","text":"World"}}""")
        assertEquals("World", anthDelta.delta)
        assertFalse(anthDelta.done)
        assertTrue(ExternalAiService.parseAnthropicSseEvent("""{"type":"message_stop"}""").done)
    }

    @Test
    fun testGeminiNativeRequestFormattingAndSseParsing() {
        assertEquals(ExternalAiWireFormat.GEMINI, ExternalAiProvider.GEMINI.wireFormat)
        assertEquals("https://generativelanguage.googleapis.com/v1beta", ExternalAiProvider.GEMINI.defaultBaseUrl)
        assertEquals("gemini-4-hydrogen", ExternalAiProvider.GEMINI.defaultModel)

        val geminiBody = ExternalAiService.buildGeminiRequestBody(
            messages = listOf(
                ExternalAiMessage("system", "Be concise."),
                ExternalAiMessage("user", "ping"),
                ExternalAiMessage("user", "second line"),
                ExternalAiMessage("assistant", "pong")
            ),
            maxTokens = 256,
            temperature = 0.25,
            jsonMode = false
        )
        val gJson = Json.parseToJsonElement(geminiBody).jsonObject
        val sysText = gJson["systemInstruction"]?.jsonObject?.get("parts")?.jsonArray?.get(0)?.jsonObject?.get("text")?.jsonPrimitive?.content
        assertEquals("Be concise.", sysText)
        val contents = gJson["contents"]!!.jsonArray
        assertEquals(2, contents.size)
        assertEquals("user", contents[0].jsonObject["role"]?.jsonPrimitive?.content)
        assertEquals("ping\n\nsecond line", contents[0].jsonObject["parts"]!!.jsonArray[0].jsonObject["text"]?.jsonPrimitive?.content)
        assertEquals("model", contents[1].jsonObject["role"]?.jsonPrimitive?.content)
        assertEquals("pong", contents[1].jsonObject["parts"]!!.jsonArray[0].jsonObject["text"]?.jsonPrimitive?.content)
        assertEquals(256, gJson["generationConfig"]?.jsonObject?.get("maxOutputTokens")?.jsonPrimitive?.content?.toInt())

        val sseDelta = ExternalAiService.parseGeminiSseDelta(
            """{"candidates":[{"content":{"parts":[{"text":"internal thought","thought":true},{"text":"Hello "},{"text":"world!"}]}}]}"""
        )
        assertEquals("Hello world!", sseDelta)
    }

    @Test
    fun testGeminiThinkingConfigKeepsThinkingShort() {
        fun cfg(model: String) = ExternalAiService.geminiThinkingConfig(model)?.toString()
        assertEquals("""{"thinkingLevel":"medium"}""", cfg("gemini-4-hydrogen"))
        assertEquals("""{"thinkingLevel":"medium"}""", cfg("models/gemini-3-flash-preview"))
        assertEquals("""{"thinkingBudget":1024}""", cfg("gemini-2.5-flash"))
        assertEquals("""{"thinkingBudget":2048}""", cfg("gemini-2.5-pro"))
        assertEquals(null, cfg("gemini-2.0-flash"))
        assertEquals(null, cfg("gemma-3-27b-it"))

        val body = ExternalAiService.buildGeminiRequestBody(
            messages = listOf(ExternalAiMessage("user", "ping")),
            maxTokens = null,
            temperature = null,
            jsonMode = false,
            thinkingConfig = ExternalAiService.geminiThinkingConfig("gemini-4-hydrogen")
        )
        val gen = Json.parseToJsonElement(body).jsonObject["generationConfig"]!!.jsonObject
        assertEquals("medium", gen["thinkingConfig"]!!.jsonObject["thinkingLevel"]!!.jsonPrimitive.content)
    }
}
