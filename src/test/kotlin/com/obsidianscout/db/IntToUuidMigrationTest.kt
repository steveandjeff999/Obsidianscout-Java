package com.obsidianscout.db

import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.SqliteConfig
import java.io.File
import java.sql.DriverManager
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFails

/** Databases from before UUID ids are copied into new tables on start, then the old tables are dropped. */
class IntToUuidMigrationTest {

    private val dbFile = File("build/test_int_migration_${System.nanoTime()}.db")
    private val config = DatabaseConfig(type = "sqlite", sqlite = SqliteConfig(file = dbFile.path))

    private fun <T> sql(block: (java.sql.Statement) -> T): T =
        DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}").use { c -> c.createStatement().use(block) }

    private fun count(table: String, where: String = "1=1"): Int =
        sql { st -> st.executeQuery("SELECT COUNT(*) FROM $table WHERE $where").use { it.next(); it.getInt(1) } }

    @BeforeTest
    fun setUp() {
        dbFile.parentFile?.mkdirs()
        val now = "2026-03-01 12:00:00.000"
        sql { st ->
            st.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, team_number INT, password_hash TEXT, role TEXT, created_at TEXT, email TEXT, profile_picture TEXT, notification_preference TEXT, tour_progress TEXT)")
            st.execute("INSERT INTO users VALUES (1, 'scout', 9999, 'x', 'SCOUT', '$now', NULL, NULL, 'all', NULL)")
            for (table in listOf("scouting_configs", "pit_scouting_configs", "qualitative_scouting_configs")) {
                st.execute("CREATE TABLE $table (id INTEGER PRIMARY KEY, team_number INT, config_json TEXT, updated_at TEXT)")
                st.execute("INSERT INTO $table VALUES (1, 9999, '{\"title\":\"Our form\",\"fields\":[]}', '$now')")
            }
            st.execute("CREATE TABLE pit_scouting_entries (id INTEGER PRIMARY KEY, owner_team_number INT, target_team_number INT, event_key TEXT, data_json TEXT, submitted_by_user_id INT, created_at TEXT, is_prescout BOOLEAN, has_discrepancy BOOLEAN, conflicting_teams TEXT)")
            st.execute("INSERT INTO pit_scouting_entries VALUES (1, 9999, 254, '2026test', '{}', 1, '$now', 0, 0, '')")
        }
    }

    @AfterTest
    fun tearDown() {
        DatabaseFactory.close()
        listOf("", "-wal", "-shm").forEach { File(dbFile.path + it).delete() }
    }

    @Test
    fun teamFormsAndEntriesSurviveTheMigration() {
        DatabaseFactory.init(config)
        assertEquals(1, count("pit_scouting_entries", "target_team_number = 254"))
        for (table in listOf("scouting_configs", "pit_scouting_configs", "qualitative_scouting_configs")) {
            assertEquals(1, count(table, "team_number = 9999 AND config_json LIKE '%Our form%'"), table)
        }
        assertEquals(0, count("sqlite_master", "name = 'old_users'"))
    }

    @Test
    fun aFailedCopyStopsTheMigrationAndKeepsTheOldRows() {
        sql { it.execute("ALTER TABLE pit_scouting_entries DROP COLUMN data_json") }
        assertFails { DatabaseFactory.init(config) }
        DatabaseFactory.close()
        assertEquals(1, count("old_pit_scouting_entries"))
        assertEquals(1, count("old_users"))
    }
}
