package com.obsidianscout.config

import java.nio.file.Files
import java.nio.file.Paths
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

/** Configs from older releases must keep every server connecting to the database it used before. */
class ConfigUpgradeTest {

    private fun cockroach(json: String) = AppConfigLoader.parse(json).database.cockroach

    @Test
    fun `cluster settings move into the cockroach section`() {
        val config = AppConfigLoader.parse("""
            {
              "database": { "type": "cockroach", "cockroach": { "user": "root", "password": "changeme", "port": 26257 } },
              "db_username": "scout", "db_password": "real", "cockroach_port": 26300,
              "google_sheet_url": "https://sheet.example", "google_sheet_password": "sheetpw", "site_url": "https://x.example"
            }
        """)
        val ck = config.database.cockroach
        assertEquals(CockroachClusterConfig("https://sheet.example", "sheetpw"), ck.cluster)
        assertEquals(listOf("scout", "real", 26300), listOf(ck.user, ck.password, ck.port))
        assertEquals("https://x.example", config.site_url)
    }

    @Test
    fun `an unencrypted cluster stays unencrypted even with a leftover cockroach password`() {
        val ck = cockroach("""
            { "database_type": "cockroach", "database": { "type": "sqlite", "cockroach": { "password": "changeme", "port": 26400 } },
              "db_username": "", "db_password": "", "cockroach_port": 26257, "google_sheet_url": "https://sheet.example" }
        """)
        assertEquals(listOf("root", "", 26400), listOf(ck.user, ck.password, ck.port))
    }

    @Test
    fun `a cluster with only a password keeps the obsidianscout login`() {
        val ck = cockroach("""{ "database": { "type": "cockroach" }, "db_password": "pw", "google_sheet_url": "https://s.example" }""")
        assertEquals("obsidianscout" to "pw", ck.user to ck.password)
    }

    @Test
    fun `a direct connection ignores the cluster login`() {
        val ck = cockroach("""
            { "database": { "type": "cockroach", "cockroach": { "host": "db.example", "user": "me", "password": "mine", "port": 26257 } },
              "db_username": "other", "db_password": "changeme", "google_sheet_url": "", "cockroach_port": 9999 }
        """)
        assertEquals(listOf("db.example", "me", "mine", 26257), listOf(ck.host, ck.user, ck.password, ck.port))
        assertEquals("", ck.cluster.google_sheet_url)
    }

    @Test
    fun `a leftover sheet address doesn't turn a direct connection into a cluster`() {
        // Before 0.7.9.1 only database_type "cockroach" ran a cluster, and it was always written.
        val ck = cockroach("""
            { "database_type": "sqlite", "google_sheet_url": "https://old.example", "google_sheet_password": "p",
              "db_username": "other", "db_password": "else", "cockroach_port": 9999,
              "database": { "type": "cockroach", "cockroach": { "host": "db.example", "user": "me", "password": "mine", "port": 26257 } } }
        """)
        assertEquals(listOf("db.example", "me", "mine", 26257), listOf(ck.host, ck.user, ck.password, ck.port))
        assertEquals("", ck.cluster.google_sheet_url)
    }

    @Test
    fun `postgres values cockroach used to fall back to are copied over`() {
        val ck = cockroach("""
            { "cockroach_port": 26257, "database": { "type": "cockroach",
              "postgres": { "host": "db.example", "port": 6000, "database": "pgdb", "user": "pguser", "ssl": true },
              "cockroach": { "host": "localhost", "port": 26257, "database": "", "user": "" } } }
        """)
        assertEquals(listOf("db.example", 6000, "pgdb", "pguser", true), listOf(ck.host, ck.port, ck.database, ck.user, ck.ssl))
    }

    @Test
    fun `the shared url moves to the section in use`() {
        val db = """"url": "jdbc:shared", "postgres": { "url": "jdbc:pg" }, "cockroach": { "url": "jdbc:ck" }"""
        assertEquals("jdbc:shared", cockroach("""{ "database": { "type": "cockroach", $db } }""").url)
        assertEquals("jdbc:shared", AppConfigLoader.parse("""{ "database": { "type": "postgres", $db } }""").database.postgres.url)
        // CockroachDB used PostgreSQL's url when it had none.
        assertEquals("jdbc:pg", cockroach("""{ "database": { "type": "cockroach", "url": "", "postgres": { "url": "jdbc:pg" } } }""").url)
    }

    @Test
    fun `the updater merging in the new defaults first changes nothing`() {
        val ck = cockroach("""
            { "database": { "type": "cockroach", "cockroach": { "user": "root", "password": "",
                "cluster": { "google_sheet_url": "", "google_sheet_password": "" } } },
              "db_username": "scout", "db_password": "real", "google_sheet_url": "https://s.example" }
        """)
        assertEquals(listOf("https://s.example", "scout", "real"), listOf(ck.cluster.google_sheet_url, ck.user, ck.password))
    }

    @Test
    fun `blank old keys added by a downgrade don't erase new cluster settings`() {
        val ck = cockroach("""
            { "database": { "type": "cockroach", "url": "", "cockroach": { "user": "scout", "password": "real", "port": 26300,
                "cluster": { "google_sheet_url": "https://s.example", "google_sheet_password": "p" } } },
              "db_username": "", "db_password": "", "google_sheet_url": "", "cockroach_port": 26257 }
        """)
        assertEquals(CockroachConfig(user = "scout", password = "real", port = 26300, cluster = CockroachClusterConfig("https://s.example", "p")), ck)
    }

    @Test
    fun `a current config is left alone`() {
        val current = JsonSupport.json.encodeToString(AppConfig.serializer(), AppConfig())
        assertFalse(ConfigUpgrade.isOldFormat(current))
        assertSame(current, ConfigUpgrade.upgrade(current))
        assertEquals("not json", ConfigUpgrade.upgrade("not json"))
    }

    @Test
    fun `loading converts the file once and keeps the original without generated secrets`() {
        val dir = Files.createTempDirectory("config_upgrade_test")
        try {
            val file = dir.resolve("app-config.json")
            Files.writeString(file, """
                { "server": { "sessionSecret": "${"s".repeat(64)}", "https": { "keystorePath": "${dir.resolve("x.jks").toString().replace("\\", "/")}" } },
                  "database": { "type": "cockroach" }, "db_username": "scout", "db_password": "real", "google_sheet_url": "https://s.example" }
            """)
            val loaded = AppConfigLoader.load(file, forceReload = true)
            val saved = Files.readString(file)
            assertFalse(ConfigUpgrade.isOldFormat(saved))
            val copy = AppConfigLoader.oldFormatCopyPathFor(file)
            val original = Files.readString(copy)
            assertTrue(original.contains("db_username") && original.contains("real"))
            assertFalse(original.contains("ssss"))

            Files.delete(copy)
            assertEquals(loaded, AppConfigLoader.load(file, forceReload = true))
            assertEquals(saved, Files.readString(file))
            assertFalse(Files.exists(copy), "A converted file must not be converted again")
        } finally {
            dir.toFile().deleteRecursively()
        }
    }

    @Test
    fun `the shipped config has the same settings as the defaults in code`() {
        fun keys(o: JsonObject, prefix: String = ""): Set<String> =
            o.flatMap { (k, v) -> if (v is JsonObject) keys(v, "$prefix$k.") else setOf(prefix + k) }.toSet()
        val shipped = JsonSupport.json.parseToJsonElement(
            Files.readString(Paths.get(System.getProperty("obsidianscout.projectDir") ?: ".", "config", "app-config.json"))
        ) as JsonObject
        val defaults = JsonSupport.json.encodeToJsonElement(AppConfig.serializer(), AppConfig()) as JsonObject
        assertEquals(keys(defaults), keys(shipped))
    }
}
