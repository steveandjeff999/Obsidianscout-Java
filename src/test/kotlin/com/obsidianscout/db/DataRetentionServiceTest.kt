package com.obsidianscout.db

import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.EmailService
import com.obsidianscout.auth.UserRole
import com.obsidianscout.config.DataRetentionConfig
import com.obsidianscout.guest.GuestAccounts
import com.obsidianscout.routes.ChatFileCleanup
import com.obsidianscout.scouting.LegalService
import com.obsidianscout.scouting.UserPreferenceService
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.io.File
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID
import kotlin.test.*

class DataRetentionServiceTest {
    private val file = File("build/test_retention_${System.nanoTime()}.db")
    private val files = File("build/test_retention_files_${System.nanoTime()}")
    private val now = Instant.parse("2027-03-01T12:00:00Z")
    private val config = DataRetentionConfig()
    private val emails = mutableListOf<Pair<String, String>>()

    private fun daysAgo(days: Long) = now.minus(days, ChronoUnit.DAYS)

    @BeforeTest
    fun setUp() {
        file.parentFile?.mkdirs()
        Database.connect("jdbc:sqlite:${file.absolutePath}", driver = "org.sqlite.JDBC")
        transaction { SchemaUtils.create(*DatabaseFactory.allTables.toTypedArray()) }
        DataRetentionService.sendEmail = { to, subject, _ -> emails += to to subject }
        DataRetentionService.logDir = File(files, "logs").apply { mkdirs() }
        ChatFileCleanup.root = File(files, "chat")
    }

    @AfterTest
    fun tearDown() {
        DataRetentionService.sendEmail = EmailService::sendEmail
        DataRetentionService.logDir = File("logs")
        ChatFileCleanup.root = File("instance/chat")
        file.delete()
        files.deleteRecursively()
    }

    private fun user(name: String, role: UserRole = UserRole.SCOUT, seen: Instant = now, mail: String? = null, team: Int = 254): EntityID<UUID> = transaction {
        Users.insertAndGetId {
            it[username] = name
            it[teamNumber] = team
            it[passwordHash] = "x"
            it[Users.role] = role.name
            it[email] = mail
            it[createdAt] = daysAgo(3000)
            it[lastLogin] = seen
        }
    }

    private fun message(from: EntityID<UUID>, at: Instant) = transaction {
        ChatMessages.insert {
            it[teamNumber] = 254
            it[groupName] = "main"
            it[userId] = from
            it[username] = "someone"
            it[content] = "hi"
            it[createdAt] = at
        }
    }

    private fun report(made: Instant, closed: Instant?) = transaction {
        ChatReports.insert {
            it[teamNumber] = 254
            it[messageId] = UUID.randomUUID().toString()
            it[groupName] = "main"
            it[messageContent] = "x"
            it[messageSentAt] = made
            it[reportedUserId] = ""
            it[reportedUsername] = "a"
            it[reporterUserId] = ""
            it[reporterUsername] = "b"
            it[reason] = "other"
            it[createdAt] = made
            it[resolvedAt] = closed
        }
    }

    private fun entry(by: EntityID<UUID>, at: Instant, data: String = """{"auto":3,"scoutName":"ann"}""") = transaction {
        ScoutingEntries.insertAndGetId {
            it[ownerTeamNumber] = 254
            it[targetTeamNumber] = 118
            it[eventKey] = "2024test"
            it[matchKey] = "2024test_qm1"
            it[dataJson] = data
            it[submittedByUserId] = by
            it[createdAt] = at
        }
    }

    private fun entryRow(id: EntityID<UUID>) = transaction { ScoutingEntries.selectAll().where { ScoutingEntries.id eq id }.single() }
    private fun exists(id: EntityID<UUID>) = transaction { Users.selectAll().where { Users.id eq id }.any() }

    /** Past the first-run notice. */
    private fun clean(at: Instant = now): DataRetentionService.Result {
        val started = transaction { AppSettings.selectAll().where { AppSettings.teamNumber eq -6 }.any() }
        if (!started) DataRetentionService.run(config, at.minus(8, ChronoUnit.DAYS))
        return assertNotNull(DataRetentionService.run(config, at))
    }

    @Test
    fun theFirstRunOnlySaysWhatWillGo() {
        val site = user("site", UserRole.SUPERADMIN, mail = "site@example.com", team = 1)
        message(site, daysAgo(500))
        assertNull(DataRetentionService.run(config, now))
        assertEquals("site@example.com", emails.single().first)
        assertNull(DataRetentionService.run(config, now.plus(6, ChronoUnit.DAYS)))
        assertEquals(1, transaction { ChatMessages.selectAll().count() })
        assertNull(DataRetentionService.run(config.copy(enabled = false), now.plus(8, ChronoUnit.DAYS)))
        assertEquals(1, transaction { ChatMessages.selectAll().count() })
        assertEquals(1, DataRetentionService.run(config, now.plus(8, ChronoUnit.DAYS))?.chatMessages)
        assertEquals(1, emails.size, "announced once")
    }

    @Test
    fun oldRecordsGoAndNewerOnesStay() {
        val ann = user("ann")
        message(ann, daysAgo(366)); message(ann, daysAgo(364))
        report(daysAgo(1900), null); report(daysAgo(1900), daysAgo(1800)); report(daysAgo(1900), daysAgo(1830)); report(daysAgo(1800), null)
        transaction {
            for (days in listOf(91L, 89L)) ReportedErrors.insert { it[errorType] = "SERVER"; it[errorMessage] = "x"; it[createdAt] = daysAgo(days) }
        }
        val old = File(DataRetentionService.logDir, "console-000001.log").apply { writeText("x"); setLastModified(daysAgo(91).toEpochMilli()) }
        val new = File(DataRetentionService.logDir, "console-000002.log").apply { writeText("x"); setLastModified(daysAgo(89).toEpochMilli()) }
        val result = clean()
        assertEquals(1, result.chatMessages)
        assertEquals(2, result.chatReports, "counted from when it was closed, or made if it never was")
        assertEquals(1, result.errorReports)
        assertEquals(2, transaction { ChatReports.selectAll().count() })
        assertTrue(!old.exists() && new.exists())
        assertEquals(0, clean().total)
    }

    @Test
    fun oldEntriesStayWithoutTheScoutsName() {
        val ann = user("ann"); val bob = user("bob")
        val guest = transaction { GuestAccounts.create(254, "FRC") }
        val old = entry(ann, daysAgo(731)); val same = entry(bob, daysAgo(731)); val recent = entry(ann, daysAgo(729))
        val sent = entry(guest, daysAgo(900), "{}")
        val leftOver = entry(transaction { AuthService.deletedUserId(254, "FRC") }, daysAgo(900))
        assertEquals(3, clean().scoutNames)
        val placeholder = transaction { AuthService.deletedUserId(254, "FRC") }
        for (id in listOf(old, same, leftOver)) {
            assertEquals(placeholder, entryRow(id)[ScoutingEntries.submittedByUserId])
            assertEquals("""{"auto":3}""", entryRow(id)[ScoutingEntries.dataJson].filterNot { it.isWhitespace() })
        }
        assertEquals(ann, entryRow(recent)[ScoutingEntries.submittedByUserId])
        assertTrue("ann" in entryRow(recent)[ScoutingEntries.dataJson])
        assertEquals(guest, entryRow(sent)[ScoutingEntries.submittedByUserId])
        assertEquals(0, clean().scoutNames)

        // Two scouts' matching entries now have the same owner, which must not make one a copy of the other.
        com.obsidianscout.scouting.DeduplicationScheduler.runCleanup()
        assertEquals(5, transaction { ScoutingEntries.selectAll().count() })
    }

    @Test
    fun inactiveAccountsAreWarnedFirst() {
        val lead = user("lead", UserRole.ADMIN, daysAgo(900))
        val oldLead = user("oldlead", UserRole.ADMIN, daysAgo(1200))
        val gone = user("gone", seen = daysAgo(900), mail = "gone@example.com")
        val quiet = user("quiet", seen = daysAgo(690))
        val scouted = user("scouted", seen = daysAgo(900)); entry(scouted, daysAgo(100))
        val held = user("held", seen = daysAgo(900))
        val site = user("site", UserRole.SUPERADMIN, daysAgo(900), team = 1)
        transaction { AgeHolds.insert { it[userId] = held.value.toString(); it[teamNumber] = 254; it[origin] = "ADMIN"; it[status] = "HELD"; it[createdAt] = now } }

        assertEquals(0, clean().accounts)
        assertEquals(listOf("gone@example.com"), emails.map { it.first }.filter { it.startsWith("gone") })
        assertEquals(0, clean(now.plus(29, ChronoUnit.DAYS)).accounts)
        assertEquals(1, emails.count { it.first == "gone@example.com" }, "warned once")
        assertEquals(2, clean(now.plus(30, ChronoUnit.DAYS)).accounts)
        assertTrue(!exists(gone) && !exists(oldLead))
        assertTrue(exists(lead), "the team's last admin stays")
        for (id in listOf(quiet, scouted, held, site)) assertTrue(exists(id))
    }

    @Test
    fun signingInOrAFailedEmailKeepsAnAccount() {
        val back = user("back", seen = daysAgo(900))
        val unreachable = user("unreachable", seen = daysAgo(900), mail = "x@example.com")
        DataRetentionService.sendEmail = { _, _, _ -> error("no mail server") }
        clean()
        assertNull(UserPreferenceService.get(unreachable.value.toString(), DataRetentionService.WARNING_PREF))
        transaction { Users.update({ Users.id eq back }) { it[lastLogin] = now.plus(1, ChronoUnit.DAYS) } }
        assertEquals(0, clean(now.plus(40, ChronoUnit.DAYS)).accounts)
        assertTrue(exists(back) && exists(unreachable))
        // Two years on, the old warning doesn't count.
        assertEquals(0, clean(now.plus(800, ChronoUnit.DAYS)).accounts)
        assertTrue(exists(back))
    }

    @Test
    fun acceptingWithoutABirthDateOnlyCountsInTheApp() {
        val ann = user("ann").value.toString()
        val session = com.obsidianscout.auth.UserSession(ann, "ann", 254, "FRC", UserRole.SCOUT)
        assertTrue(LegalService.accept(ann, LegalService.CURRENT_VERSION, ageChecked = false))
        assertFalse(LegalService.hasAccepted(ann))
        assertFalse(LegalService.hasAcceptedCached(ann))
        com.obsidianscout.config.FeatureFlags.update("app_age_check", com.obsidianscout.config.FeatureFlagUpdateRequest("off"), "site")
        try {
            assertTrue(LegalService.hasAcceptedInApp(session) && LegalService.appMayWrite(session))
            com.obsidianscout.config.FeatureFlags.update("app_age_check", com.obsidianscout.config.FeatureFlagUpdateRequest("on"), "site")
            assertFalse(LegalService.hasAcceptedInApp(session) || LegalService.appMayWrite(session))
            assertTrue(LegalService.accept(ann, LegalService.CURRENT_VERSION, ageChecked = true))
            assertTrue(LegalService.hasAcceptedInApp(session) && LegalService.appMayWrite(session) && LegalService.hasAccepted(ann))
            assertEquals(1, LegalService.acceptances(ann).size)
        } finally {
            com.obsidianscout.config.FeatureFlags.clearCache()
        }
    }
}
