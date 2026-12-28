package com.obsidianscout.config

import com.obsidianscout.analytics.AnalyticsService
import com.obsidianscout.cache.RedisMemoryAutoSizer
import com.obsidianscout.db.DatabaseFactory
import com.obsidianscout.scouting.DoubleScoutService
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ConfigEdgeCasesTest {

    @Test
    fun `effectiveDatabaseConfig honors top-level database_type when database type is default sqlite`() {
        val cfg = AppConfig(database_type = "postgres", database = DatabaseConfig(type = "sqlite"))
        assertEquals("postgres", cfg.effectiveDatabaseConfig().type)

        val crdb = AppConfig(database_type = "cockroach", database = DatabaseConfig(type = "sqlite"))
        assertEquals("cockroach", crdb.effectiveDatabaseConfig().type)
    }

    @Test
    fun `buildPostgresOrCockroachUrlWithCreds extracts userinfo and strips it from JDBC url`() {
        val dbCfg = DatabaseConfig(
            type = "postgres",
            url = "postgresql://alice:s3cr%40t@db.example.com:5432/scoutdb?sslmode=require"
        )
        val (jdbc, user, pass) = DatabaseFactory.buildPostgresOrCockroachUrlWithCreds(dbCfg, isCockroachEngine = false)
        assertEquals("jdbc:postgresql://db.example.com:5432/scoutdb?sslmode=require", jdbc)
        assertEquals("alice", user)
        assertEquals("s3cr@t", pass)
    }

    @Test
    fun `RedisMemoryAutoSizer handles inverted min and max memory bounds without throwing`() {
        val assessment = RedisMemoryAutoSizer.calculateOptimalMaxMemory(
            RedisConfig(enabled = true, min_memory_mb = 512, max_memory_mb = 128, max_memory_percent = 2.0)
        )
        assertTrue(assessment.recommendedRedisMb >= 512)
    }

    @Test
    fun `normalizeConfigJson preserves JsonNull phase and preserves timer mode and placeholder`() {
        val raw = """
            {
              "version": 1,
              "title": "Test",
              "fields": [
                {"id": "f1", "label": {"en": "Cycle Timer"}, "type": "timer", "mode": "cycle", "phase": null, "placeholder": "tap"}
              ]
            }
        """.trimIndent()
        val normalized = ConfigService.normalizeConfigJson(raw)
        val obj = JsonSupport.json.parseToJsonElement(normalized) as JsonObject
        val field = (obj["fields"] as JsonArray)[0] as JsonObject
        assertEquals("Cycle Timer", (field["label"] as JsonPrimitive).content)
        assertEquals(JsonNull, field["phase"])
        assertEquals("cycle", (field["mode"] as JsonPrimitive).content)
        assertEquals("tap", (field["placeholder"] as JsonPrimitive).content)
    }

    @Test
    fun `validateConfigStructure rejects duplicate ids, min greater than max, and non-positive step`() {
        assertFailsWith<IllegalArgumentException> {
            ConfigService.validateConfigStructure(
                ScoutingConfig(
                    fields = listOf(
                        ScoutingField(id = "a", label = "A", type = "counter"),
                        ScoutingField(id = "a", label = "B", type = "counter")
                    )
                )
            )
        }
        assertFailsWith<IllegalArgumentException> {
            ConfigService.validateConfigStructure(
                ScoutingConfig(fields = listOf(ScoutingField(id = "s", label = "S", type = "slider", min = 10, max = 5)))
            )
        }
        assertFailsWith<IllegalArgumentException> {
            ConfigService.validateConfigStructure(
                ScoutingConfig(fields = listOf(ScoutingField(id = "c", label = "C", type = "counter", step = 0)))
            )
        }
    }

    @Test
    fun `DoubleScoutService mergeValues ignores JsonNull when another entry has a value`() {
        val merged = DoubleScoutService.mergeValues(listOf(JsonNull, JsonPrimitive(5)))
        assertEquals(5.0, (merged as JsonPrimitive).doubleOrNull)
    }

    @Test
    fun `AnalyticsService fieldScore supports toggle, radio, multiselect, slider, and timer`() {
        val toggle = ScoutingField(id = "t", label = "T", type = "toggle", pointsPer = 4.0)
        assertEquals(4.0, AnalyticsService.fieldScore(toggle, JsonPrimitive(true)))
        assertEquals(0.0, AnalyticsService.fieldScore(toggle, JsonPrimitive(false)))

        val radio = ScoutingField(
            id = "r", label = "R", type = "radio",
            options = listOf(ScoutingOption("High", "high", 10.0))
        )
        assertEquals(10.0, AnalyticsService.fieldScore(radio, JsonPrimitive("high")))

        val multi = ScoutingField(
            id = "m", label = "M", type = "multiselect",
            options = listOf(ScoutingOption("A", "a", 2.0), ScoutingOption("B", "b", 3.0))
        )
        assertEquals(5.0, AnalyticsService.fieldScore(multi, JsonArray(listOf(JsonPrimitive("a"), JsonPrimitive("b")))))

        val slider = ScoutingField(id = "s", label = "S", type = "slider", pointsPer = 1.5)
        assertEquals(6.0, AnalyticsService.fieldScore(slider, JsonPrimitive(4)))

        val timer = ScoutingField(id = "tm", label = "Tm", type = "timer", pointsPer = 2.0)
        assertEquals(7.0, AnalyticsService.fieldScore(timer, JsonPrimitive(3.5)))
        assertFalse(AnalyticsService.fieldScore(toggle, JsonNull) != 0.0)
    }

    @Test
    fun `autonomous Cockroach auth ignores placeholder cockroach password when db credentials are blank`() {
        val cfg = AppConfig(
            database_type = "cockroach",
            db_username = "",
            db_password = "",
            database = DatabaseConfig(
                type = "sqlite",
                cockroach = CockroachConfig(user = "root", password = "changeme")
            )
        )
        val (user, pass, isInsecure) = com.obsidianscout.db.orchestration.CockroachOrchestrator.resolveAutonomousAuth(cfg)
        assertTrue(isInsecure)
        assertEquals("", user)
        assertEquals("", pass)

        val returnedDb = DatabaseConfig(
            type = "cockroach",
            cockroach = CockroachConfig(
                host = "100.64.0.1",
                port = 26257,
                database = "obsidianscoutjava",
                user = "root",
                password = "",
                ssl = false
            )
        )
        val (jdbc, _, _) = DatabaseFactory.buildPostgresOrCockroachUrlWithCreds(returnedDb, isCockroachEngine = true)
        assertTrue(jdbc.startsWith("jdbc:postgresql://100.64.0.1:26257/obsidianscoutjava?sslmode=disable"))
    }

    @Test
    fun `isLocalHost recognizes loopback addresses and rejects remote hosts`() {
        val isLocal = com.obsidianscout.db.orchestration.CockroachOrchestrator::isLocalHost
        assertTrue(isLocal("localhost"))
        assertTrue(isLocal("127.0.0.1"))
        assertTrue(isLocal("::1"))
        assertTrue(isLocal("0.0.0.0"))
        assertTrue(isLocal(""))
        assertFalse(isLocal("192.0.2.123"))
        assertFalse(isLocal("remote.invalid"))
    }

    @Test
    fun `isTcpReachable detects open and closed local sockets`() {
        val socket = java.net.ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1"))
        val port = socket.localPort
        try {
            assertTrue(com.obsidianscout.db.orchestration.CockroachOrchestrator.isTcpReachable("127.0.0.1", port))
        } finally {
            socket.close()
        }
        assertFalse(com.obsidianscout.db.orchestration.CockroachOrchestrator.isTcpReachable("127.0.0.1", port))
    }
}
