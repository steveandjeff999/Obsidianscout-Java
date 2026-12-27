package com.obsidianscout.auth

import com.obsidianscout.db.*
import io.ktor.http.HttpStatusCode
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.test.*

class AgeHoldServiceTest {
    private val file = File("build/test_age_hold_${System.nanoTime()}.db")
    private lateinit var kid: UserSession
    private lateinit var mate: UserSession
    private lateinit var admin: UserSession
    private lateinit var otherAdmin: UserSession
    private lateinit var site: UserSession

    @BeforeTest
    fun setUp() {
        file.parentFile?.mkdirs()
        Database.connect("jdbc:sqlite:${file.absolutePath}", driver = "org.sqlite.JDBC")
        transaction { SchemaUtils.create(*DatabaseFactory.allTables.toTypedArray()) }
        AgeHoldService.sendEmail = { _, _, _ -> }
        kid = user("kid", 254, UserRole.SCOUT)
        mate = user("mate", 254, UserRole.SCOUT)
        admin = user("admin", 254, UserRole.ADMIN)
        otherAdmin = user("other", 1678, UserRole.ADMIN)
        site = user("site", 1, UserRole.SUPERADMIN)
    }

    @AfterTest
    fun tearDown() {
        AgeHoldService.sendEmail = EmailService::sendEmail
        file.delete()
    }

    private fun user(name: String, team: Int, role: UserRole): UserSession {
        val id = transaction {
            Users.insertAndGetId {
                it[username] = name
                it[teamNumber] = team
                it[passwordHash] = "x"
                it[Users.role] = role.name
                it[createdAt] = Instant.now()
            }.value
        }
        return UserSession(id.toString(), name, team, "FRC", role)
    }

    private fun id(user: UserSession) = EntityID(UUID.fromString(user.userId), Users)

    private fun message(from: UserSession, text: String, reactions: String = "{}") = transaction {
        ChatMessages.insert {
            it[teamNumber] = from.teamNumber
            it[groupName] = "main"
            it[userId] = id(from)
            it[username] = from.username
            it[content] = text
            it[reactionsJson] = reactions
            it[createdAt] = Instant.now()
        }
    }

    private fun entry(from: UserSession) = transaction {
        ScoutingEntries.insert {
            it[ownerTeamNumber] = from.teamNumber
            it[targetTeamNumber] = 118
            it[eventKey] = "2026test"
            it[matchKey] = "2026test_qm1"
            it[dataJson] = """{"auto":3,"scouterName":"${from.username}"}"""
            it[submittedByUserId] = id(from)
            it[createdAt] = Instant.now()
        }
    }

    private fun refused(status: HttpStatusCode, block: () -> Unit) = assertEquals(status, assertFailsWith<ApiException> { block() }.status)

    private fun json(text: String) = com.obsidianscout.config.JsonSupport.json.parseToJsonElement(text)

    private fun openHoldId() = AgeHoldService.list(site).first { it.status == "HELD" }.id

    @Test
    fun aHeldAccountIsSignedOutUntilASuperadminReleasesIt() {
        val uuid = UUID.fromString(kid.userId)
        AuthService.createSession(uuid)
        assertTrue(AgeHoldService.holdSelf(kid))
        assertTrue(AgeHoldService.holdSelf(kid), "asking twice is fine")
        assertEquals(emptyList(), AuthService.listSessionIds(uuid))
        assertEquals(AgeHoldService.ERROR_CODE, assertFailsWith<ApiException> { AuthService.createSession(uuid) }.errorCode)
        assertEquals(1, AgeHoldService.list(site).size)

        // The normal deletion keeps their messages, so it isn't a way around this one.
        refused(HttpStatusCode.Conflict) { AuthService.deleteUser(admin, kid.userId) }
        refused(HttpStatusCode.Forbidden) { AgeHoldService.list(admin) }
        val hold = openHoldId()
        refused(HttpStatusCode.Forbidden) { AgeHoldService.release(admin, hold) }
        refused(HttpStatusCode.Forbidden) { AgeHoldService.deleteAccount(admin, hold, true) }

        AgeHoldService.release(site, hold)
        AuthService.createSession(uuid)
        refused(HttpStatusCode.Conflict) { AgeHoldService.deleteAccount(site, hold, true) }
        assertNotNull(transaction { Users.selectAll().where { Users.id eq uuid }.firstOrNull() })
    }

    @Test
    fun aTeamAdminCanUndoATeamLockButNotASiteAdminsOrABirthDate() {
        val uuid = UUID.fromString(kid.userId)
        val secondAdmin = user("admin2", 254, UserRole.ADMIN)
        fun lockShown() = AuthService.listUsers(admin).first { it.id == kid.userId }.ageLock
        refused(HttpStatusCode.NotFound) { AgeHoldService.releaseByAdmin(admin, kid.userId) }

        AgeHoldService.holdByAdmin(admin, kid.userId.uppercase()) // however the id is written in the request
        assertEquals("TEAM", lockShown())
        refused(HttpStatusCode.Forbidden) { AgeHoldService.releaseByAdmin(mate, kid.userId) }
        refused(HttpStatusCode.Forbidden) { AgeHoldService.releaseByAdmin(otherAdmin, kid.userId) }
        AgeHoldService.releaseByAdmin(secondAdmin, kid.userId.uppercase())
        assertEquals(null, lockShown())
        assertEquals("RELEASED" to "admin2", AgeHoldService.list(site).single().let { it.status to it.resolvedBy })
        AuthService.createSession(uuid)

        // A custom user with the Users page can't undo an admin's lock, as they couldn't set it.
        AgeHoldService.holdByAdmin(admin, secondAdmin.userId)
        refused(HttpStatusCode.Forbidden) { AgeHoldService.releaseByAdmin(admin.copy(userId = mate.userId, actingCustomPages = listOf("users")), secondAdmin.userId) }

        AgeHoldService.holdByAdmin(site, kid.userId)
        assertEquals("SITE", lockShown())
        AgeHoldService.holdByAdmin(admin, kid.userId) // locking it again doesn't make it the team's
        refused(HttpStatusCode.Forbidden) { AgeHoldService.releaseByAdmin(admin, kid.userId) }
        AgeHoldService.releaseByAdmin(site, kid.userId)

        // A site admin takes over a team's lock.
        AgeHoldService.holdByAdmin(admin, kid.userId)
        AgeHoldService.holdByAdmin(site, kid.userId)
        refused(HttpStatusCode.Forbidden) { AgeHoldService.releaseByAdmin(admin, kid.userId) }
        AgeHoldService.releaseByAdmin(site, kid.userId)

        AgeHoldService.holdSelf(kid)
        assertEquals("SITE", lockShown())
        refused(HttpStatusCode.Forbidden) { AgeHoldService.releaseByAdmin(admin, kid.userId) }
        assertTrue(AgeHoldService.isHeld(kid.userId))
    }

    @Test
    fun onlyAdminsOfTheTeamCanLockAndNobodyCanLockASuperadmin() {
        refused(HttpStatusCode.Forbidden) { AgeHoldService.holdByAdmin(mate, kid.userId) }
        refused(HttpStatusCode.Forbidden) { AgeHoldService.holdByAdmin(otherAdmin, kid.userId) }
        refused(HttpStatusCode.Forbidden) { AgeHoldService.holdByAdmin(admin, site.userId) }
        refused(HttpStatusCode.BadRequest) { AgeHoldService.holdByAdmin(admin, admin.userId) }
        refused(HttpStatusCode.NotFound) { AgeHoldService.holdByAdmin(admin, UUID.randomUUID().toString()) }
        assertFalse(AgeHoldService.holdSelf(site))
        assertEquals(0, AgeHoldService.list(site).size)
        AgeHoldService.holdByAdmin(admin, kid.userId)
        assertEquals("ADMIN" to "kid", AgeHoldService.list(site).single().let { it.source to it.username })
    }

    @Test
    fun deletingLeavesNothingWithTheirNameAndKeepsEveryoneElsesData() {
        message(kid, "I am 11")
        message(mate, "hello", """{"👍":["kid","admin"],"🎉":["kid"]}""")
        entry(kid)
        entry(mate)
        transaction {
            for ((about, by) in listOf(kid to mate, mate to kid)) ChatReports.insert {
                it[teamNumber] = 254
                it[messageId] = UUID.randomUUID().toString()
                it[groupName] = "main"
                it[messageContent] = "text"
                it[messageSentAt] = Instant.now()
                it[reportedUserId] = about.userId
                it[reportedUsername] = about.username
                it[reporterUserId] = by.userId
                it[reporterUsername] = by.username
                it[reason] = "underage"
                it[details] = "from ${by.username}"
                it[createdAt] = Instant.now()
            }
            for (team in listOf(254, 1678)) ReportedErrors.insert {
                it[errorType] = "CLIENT_JS"
                it[errorMessage] = "x"
                it[username] = "kid"
                it[teamNumber] = team
                it[createdAt] = Instant.now()
            }
            PickListComments.insert {
                it[ownerKey] = "team_254_FRC"
                it[eventKey] = "2026test"
                it[teamNumber] = 118
                it[authorUserId] = kid.userId
                it[authorName] = "kid"
                it[body] = "x"
                it[createdAt] = Instant.now()
                it[updatedAt] = Instant.now()
            }
        }
        AgeHoldService.holdByAdmin(admin, kid.userId)
        AgeHoldService.deleteAccount(site, openHoldId(), deleteEntries = true)

        transaction {
            assertEquals(0, Users.selectAll().where { Users.username eq "kid" }.count())
            assertEquals(listOf("hello" to json("""{"👍":["admin"]}""")), ChatMessages.selectAll().map { it[ChatMessages.content] to json(it[ChatMessages.reactionsJson]) })
            assertEquals(listOf(id(mate)), ScoutingEntries.selectAll().map { it[ScoutingEntries.submittedByUserId] })
            assertEquals(listOf("mate" to "Deleted User"), ChatReports.selectAll().map { it[ChatReports.reportedUsername] to it[ChatReports.reporterUsername] })
            assertEquals("", ChatReports.selectAll().single()[ChatReports.details])
            assertEquals(listOf<Int?>(1678), ReportedErrors.selectAll().map { it[ReportedErrors.teamNumber] }, "the same name on another team is someone else")
            assertEquals(0, PickListComments.selectAll().count())
        }
        val record = AgeHoldService.list(site).single()
        assertEquals(Triple("DELETED", null, "site"), Triple(record.status, record.username, record.resolvedBy))
        // A restored backup could bring the account back.
        refused(HttpStatusCode.Forbidden) { AgeHoldService.requireNotHeld(UUID.fromString(kid.userId)) }
    }

    @Test
    fun importingABackupKeepsADeletedAccountLocked() {
        val backup = BackupService.exportBackup(254, "entire", "global")
        val csv = BackupService.exportCsv(254, "entire", "global")
        AgeHoldService.holdByAdmin(admin, kid.userId)
        AgeHoldService.deleteAccount(site, openHoldId(), deleteEntries = true)
        AuthService.deleteUser(site, mate.userId)
        // The same id twice in a file must not break the import.
        val doubled = backup.copy(users = backup.users + backup.users.first { it.username == "kid" }.copy(username = "kid2"))
        BackupService.importBackup(1, doubled, "site", isSuperAdmin = true)

        fun idOf(name: String) = transaction { Users.selectAll().where { Users.username eq name }.single()[Users.id].value }
        assertEquals(kid.userId, idOf("kid").toString())
        assertEquals(AgeHoldService.ERROR_CODE, assertFailsWith<ApiException> { AuthService.createSession(idOf("kid")) }.errorCode)
        assertNotEquals(mate.userId, idOf("mate").toString(), "anyone else gets a new id")
        AuthService.createSession(idOf("mate"))
        // It can be deleted again.
        AgeHoldService.holdByAdmin(site, kid.userId)
        AgeHoldService.deleteAccount(site, openHoldId(), deleteEntries = true)
        assertEquals(0, transaction { Users.selectAll().where { Users.username eq "kid" }.count() })

        BackupService.importCsv(254, csv, "site", isSuperAdmin = true)
        assertEquals(kid.userId, idOf("kid").toString(), "the CSV files know the id too")
    }

    @Test
    fun keptEntriesLoseTheName() {
        entry(kid)
        AgeHoldService.holdSelf(kid)
        AgeHoldService.deleteAccount(site, openHoldId(), deleteEntries = false)
        val left = transaction { ScoutingEntries.selectAll().single()[ScoutingEntries.dataJson] }
        assertEquals(json("""{"auto":3}"""), json(left))
    }
}
