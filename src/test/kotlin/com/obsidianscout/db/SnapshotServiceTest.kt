package com.obsidianscout.db

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.AutoBackupConfig
import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.SqliteConfig
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.deleteAll
import org.jetbrains.exposed.v1.jdbc.transactions.TransactionManager
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.test.*

class SnapshotServiceTest {

    private val testDir = File("build/test_snapshots_dir_")
    private val testPrimaryDbFile = File("build/test_primary_.db")

    @BeforeTest
    fun setUp() {
        testDir.mkdirs()
        testPrimaryDbFile.parentFile?.mkdirs()
        if (testPrimaryDbFile.exists()) testPrimaryDbFile.delete()

        val dbConfig = DatabaseConfig(
            type = "sqlite",
            sqlite = SqliteConfig(file = testPrimaryDbFile.absolutePath)
        )
        DatabaseFactory.init(dbConfig, runMigration = true, isCockroach = false)

        SnapshotService.customStorageDirectory = testDir
    }

    @AfterTest
    fun tearDown() {
        SnapshotService.customStorageDirectory = null
        DatabaseFactory.close()
        if (testPrimaryDbFile.exists()) testPrimaryDbFile.delete()
        if (testDir.exists()) testDir.deleteRecursively()
    }

    @Test
    fun testCreateSnapshotAndPruning() {
        val superAdminId = UUID.randomUUID()
        transaction {
            Users.insert {
                it[id] = EntityID(superAdminId, Users)
                it[username] = "superadmin_test"
                it[teamNumber] = 9999
                it[program] = "FRC"
                it[passwordHash] = "hash123"
                it[role] = "SUPERADMIN"
                it[createdAt] = Instant.now()
            }
        }

        val res = SnapshotService.createSnapshot(isAutoBackup = false)
        assertTrue(res.success)
        assertTrue(res.sizeBytes > 0)
        assertTrue(res.fileName.isNotBlank())

        val snapshotFile = SnapshotService.getSnapshotFile(res.fileName)
        assertNotNull(snapshotFile)
        assertTrue(snapshotFile.exists())

        val status = SnapshotService.getLocalNodeStatus()
        assertEquals(1, status.snapshots.size)
        assertEquals(res.fileName, status.snapshots[0].fileName)
        assertFalse(status.snapshots[0].isAutoBackup)

        val deleted = SnapshotService.deleteSnapshot(res.fileName)
        assertTrue(deleted)
        assertFalse(snapshotFile.exists())
        assertEquals(0, SnapshotService.listSnapshots().size)
    }

    @Test
    fun testFullDatabaseRestoration() {
        val adminId = UUID.randomUUID()
        val scouterId = UUID.randomUUID()

        transaction {
            Users.insert {
                it[id] = EntityID(adminId, Users)
                it[username] = "seed_admin"
                it[teamNumber] = 100
                it[program] = "FRC"
                it[passwordHash] = "pass_admin"
                it[role] = "SUPERADMIN"
                it[createdAt] = Instant.now()
            }
            Users.insert {
                it[id] = EntityID(scouterId, Users)
                it[username] = "john_scouter"
                it[teamNumber] = 100
                it[program] = "FRC"
                it[passwordHash] = "pass_scouter"
                it[role] = "SCOUTER"
                it[createdAt] = Instant.now()
            }
            AppSettings.insert {
                it[id] = EntityID(UUID.randomUUID(), AppSettings)
                it[teamNumber] = 100
                it[program] = "FRC"
                it[settingsJson] = "{\"eventCode\":\"2026TEST\"}"
                it[updatedAt] = Instant.now()
            }
            ScoutingEntries.insert {
                it[id] = EntityID(UUID.randomUUID(), ScoutingEntries)
                it[ownerTeamNumber] = 100
                it[targetTeamNumber] = 254
                it[matchNumber] = 1
                it[program] = "FRC"
                it[eventKey] = "2026test"
                it[dataJson] = "{\"auto_score\": 12}"
                it[submittedByUserId] = EntityID(scouterId, Users)
                it[createdAt] = Instant.now()
            }
        }

        val snapshotRes = SnapshotService.createSnapshot(isAutoBackup = true)
        val snapshotFile = SnapshotService.getSnapshotFile(snapshotRes.fileName)
        assertNotNull(snapshotFile)

        transaction {
            ScoutingEntries.deleteAll()
            Users.deleteAll()
            AppSettings.deleteAll()
        }

        transaction {
            assertEquals(0, Users.selectAll().count())
            assertEquals(0, ScoutingEntries.selectAll().count())
            assertEquals(0, AppSettings.selectAll().count())
        }

        val report = SnapshotService.restoreFromSnapshot(snapshotFile)
        assertTrue(report.success)
        assertTrue(report.totalRecordsRestored >= 4)

        transaction {
            val users = Users.selectAll().toList()
            // Users count will include seed_admin, john_scouter, and optionally seed superadmin
            assertTrue(users.size >= 2)
            val usernames = users.map { it[Users.username] }.toSet()
            assertTrue(usernames.contains("seed_admin"))
            assertTrue(usernames.contains("john_scouter"))

            val entries = ScoutingEntries.selectAll().toList()
            assertEquals(1, entries.size)
            assertEquals(254, entries[0][ScoutingEntries.targetTeamNumber])
            assertEquals(1, entries[0][ScoutingEntries.matchNumber])

            val settings = AppSettings.selectAll().toList()
            assertEquals(1, settings.size)
            assertTrue(settings[0][AppSettings.settingsJson].contains("2026TEST"))
        }
    }

    @Test
    fun testPruneOldSnapshotsRetention() {
        val oldFile = File(testDir, "obsidianscout_snapshot_old.db")
        oldFile.writeBytes(ByteArray(1024))
        oldFile.setLastModified(System.currentTimeMillis() - 45L * 24 * 60 * 60 * 1000)

        val freshFile = File(testDir, "obsidianscout_snapshot_fresh.db")
        freshFile.writeBytes(ByteArray(1024))
        freshFile.setLastModified(System.currentTimeMillis())

        val pruned = SnapshotService.pruneOldSnapshots(retentionDays = 30)
        assertEquals(1, pruned)
        assertFalse(oldFile.exists())
        assertTrue(freshFile.exists())
    }

    @Test
    fun testAutoBackupSchedulerNextRunCalculation() {
        val nextUtc = AutoBackupScheduler.computeNextRunUtc("02:54")
        assertTrue(nextUtc.isNotBlank())
        assertTrue(nextUtc.contains("02:54") || nextUtc.contains("T02:54"))
    }

    /** These belong to users but aren't in snapshots, so they used to stop the restore from replacing the users. */
    @Test
    fun testRestoreKeepsWhatBelongsToRemainingUsers() {
        fun user(name: String): UUID = transaction {
            Users.insertAndGetId {
                it[username] = name
                it[teamNumber] = 100
                it[program] = "FRC"
                it[passwordHash] = "x"
                it[role] = "ADMIN"
                it[createdAt] = Instant.now()
            }.value
        }
        val staying = user("staying")
        val snapshot = assertNotNull(SnapshotService.getSnapshotFile(SnapshotService.createSnapshot(isAutoBackup = true).fileName))
        val later = user("joined_later")
        transaction {
            for (owner in listOf(staying, later)) {
                CalendarFeedTokens.insert {
                    it[userId] = EntityID(owner, Users)
                    it[tokenHash] = "cal-$owner"
                    it[createdAt] = Instant.now()
                }
                WidgetTokens.insert {
                    it[userId] = EntityID(owner, Users)
                    it[sessionId] = UUID.randomUUID()
                    it[tokenHash] = "widget-$owner"
                    it[createdAt] = Instant.now()
                    it[expiresAt] = Instant.now()
                }
                PasskeyCredentials.insert {
                    it[userId] = EntityID(owner, Users)
                    it[credentialId] = "key-$owner"
                    it[publicKeyCose] = "x"
                    it[createdAt] = Instant.now()
                }
                ScoutingAssignments.insert {
                    it[ownerTeamNumber] = 100
                    it[eventKey] = "2026test"
                    it[assignedUserId] = EntityID(owner, Users)
                    it[assignmentType] = "PIT"
                    it[createdByUserId] = EntityID(later, Users)
                    it[createdAt] = Instant.now()
                    it[updatedAt] = Instant.now()
                }
            }
            PasskeyChallenges.insert {
                it[challenge] = "c"
                it[userId] = EntityID(staying, Users)
                it[flow] = "register"
                it[expiresAt] = Instant.now()
            }
        }

        val report = SnapshotService.restoreFromSnapshot(snapshot)
        assertTrue(report.success, report.toString())
        transaction {
            assertEquals(staying, CalendarFeedTokens.selectAll().single()[CalendarFeedTokens.userId].value)
            assertEquals(staying, WidgetTokens.selectAll().single()[WidgetTokens.userId].value)
            assertEquals(staying, PasskeyCredentials.selectAll().single()[PasskeyCredentials.userId].value)
            val assignment = ScoutingAssignments.selectAll().single()
            assertEquals(staying, assignment[ScoutingAssignments.assignedUserId].value)
            assertNull(assignment[ScoutingAssignments.createdByUserId])
        }
    }

    @Test
    fun aRestoreDoesNotSignLockedOrDeletedAccountsBackIn() {
        val ids = listOf("held", "deleted", "released", "mate").associateWith { UUID.randomUUID() }
        transaction {
            for ((name, userId) in ids) {
                Users.insert {
                    it[id] = EntityID(userId, Users)
                    it[username] = name
                    it[teamNumber] = 100
                    it[passwordHash] = "x"
                    it[role] = "SCOUT"
                    it[createdAt] = Instant.now()
                }
                FcmDeviceTokens.insert {
                    it[FcmDeviceTokens.userId] = EntityID(userId, Users)
                    it[deviceToken] = "token-$name"
                    it[platform] = "android"
                    it[updatedAt] = Instant.now()
                }
            }
        }
        ids.values.forEach { com.obsidianscout.auth.AuthService.createSession(it) }
        val snapshot = assertNotNull(SnapshotService.getSnapshotFile(SnapshotService.createSnapshot(isAutoBackup = false).fileName))
        transaction {
            for (name in listOf("held", "deleted", "released")) AgeHolds.insert {
                it[userId] = ids.getValue(name).toString()
                it[teamNumber] = 100
                it[origin] = "ADMIN"
                it[status] = name.uppercase()
                it[createdAt] = Instant.now()
            }
        }

        assertTrue(SnapshotService.restoreFromSnapshot(snapshot).success)
        val signedIn = setOf(ids["released"], ids["mate"])
        transaction {
            assertEquals(signedIn, UserSessions.selectAll().map { it[UserSessions.userId].value }.toSet())
            assertEquals(signedIn, FcmDeviceTokens.selectAll().map { it[FcmDeviceTokens.userId].value }.toSet())
        }
    }
}
