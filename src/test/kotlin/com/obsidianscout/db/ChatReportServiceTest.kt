package com.obsidianscout.db

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.scouting.LegalService
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.test.*

class ChatReportServiceTest {
    private val testDbFile = File("build/test_chat_reports_${System.nanoTime()}.db")
    private lateinit var scout: UserSession
    private lateinit var author: UserSession
    private lateinit var admin: UserSession
    private lateinit var otherAdmin: UserSession
    private lateinit var siteAdmin: UserSession

    @BeforeTest
    fun setUp() {
        testDbFile.parentFile?.mkdirs()
        Database.connect("jdbc:sqlite:${testDbFile.absolutePath}", driver = "org.sqlite.JDBC")
        transaction {
            SchemaUtils.create(Users, ChatMessages, ChatGroups, ChatReports, UserChatLastRead, UserPreferences, PushSubscriptions, FcmDeviceTokens, FcmConfigs)
        }
        scout = user("scout", 254, UserRole.SCOUT)
        author = user("author", 254, UserRole.SCOUT)
        admin = user("admin", 254, UserRole.ADMIN)
        otherAdmin = user("other", 1678, UserRole.ADMIN)
        siteAdmin = user("site", 1, UserRole.SUPERADMIN)
    }

    @AfterTest
    fun tearDown() {
        testDbFile.delete()
    }

    private fun user(name: String, team: Int, role: UserRole, address: String? = null): UserSession {
        val id = transaction {
            Users.insertAndGetId {
                it[username] = name
                it[teamNumber] = team
                it[passwordHash] = "x"
                it[Users.role] = role.name
                it[createdAt] = Instant.now()
                it[email] = address
            }.value
        }
        return UserSession(id.toString(), name, team, "FRC", role)
    }

    private fun message(from: UserSession, text: String = "something mean", group: String = "main"): String = transaction {
        ChatMessages.insertAndGetId {
            it[teamNumber] = from.teamNumber
            it[program] = from.program
            it[groupName] = group
            it[userId] = EntityID(UUID.fromString(from.userId), Users)
            it[username] = from.username
            it[content] = text
            it[createdAt] = Instant.now()
        }.value.toString()
    }

    private fun report(by: UserSession, id: String, reason: String = "harassment") =
        ChatReportService.report(by, id, ChatReportRequest(reason, "details"))

    @Test
    fun onlyTheTeamsAdminsAndSuperadminsSeeAReport() {
        report(scout, message(author))
        assertEquals("something mean", ChatReportService.open(admin).single().messageContent)
        assertEquals(1, ChatReportService.open(siteAdmin).size)
        assertTrue(ChatReportService.open(otherAdmin).isEmpty())
    }

    @Test
    fun anAdminNeitherSeesNorClosesAReportAboutThemselves() {
        report(scout, message(admin))
        assertTrue(ChatReportService.open(admin).isEmpty())
        val id = ChatReportService.open(siteAdmin).single().id
        assertFailsWith<ApiException> { ChatReportService.resolve(admin, id, false) }
        assertFailsWith<ApiException> { ChatReportService.resolve(otherAdmin, id, false) }
        assertEquals(1, ChatReportService.open(siteAdmin).size)
    }

    @Test
    fun aRepeatedReportIsKeptOnceAndBadReportsAreRefused() {
        val id = message(author)
        report(scout, id)
        report(scout, id)
        assertEquals(1, ChatReportService.open(admin).size)
        assertFailsWith<ApiException> { report(author, id) }
        assertFailsWith<ApiException> { report(otherAdmin, id) }
        assertFailsWith<ApiException> { report(scout, id, "because") }
        assertFailsWith<ApiException> { report(scout, "not-an-id") }
    }

    @Test
    fun theReportKeepsItsCopyWhenTheAuthorDeletesTheMessage() {
        val id = message(author)
        report(scout, id)
        ChatService.deleteMessage(id, author.userId, author.role, 254, "FRC")
        val open = ChatReportService.open(admin).single()
        assertEquals("something mean", open.messageContent)
        assertFalse(open.messageExists)
        ChatReportService.resolve(admin, open.id, false)
        assertTrue(ChatReportService.open(admin).isEmpty())
    }

    @Test
    fun aSuperadminCanDeleteAnotherTeamsReportedMessage() {
        val id = message(author)
        report(scout, id)
        ChatReportService.resolve(siteAdmin, ChatReportService.open(siteAdmin).single().id, true)
        transaction {
            assertFalse(ChatMessages.selectAll().where { ChatMessages.id eq UUID.fromString(id) }.any())
            assertEquals("REMOVED", ChatReports.selectAll().single()[ChatReports.status])
        }
    }

    @Test
    fun aReviewerCanEditAReportedMessageAndTheReportKeepsTheOriginal() {
        val id = message(author)
        report(scout, id)
        val reportId = ChatReportService.open(admin).single().id
        assertFailsWith<ApiException> { ChatReportService.resolve(otherAdmin, reportId, false, "x") }
        assertFailsWith<ApiException> { ChatReportService.resolve(author, reportId, true, "x") }
        assertFailsWith<ApiException> { ChatReportService.resolve(admin, reportId, false, "  ") }
        ChatService.editMessage(id, author.userId, 254, "changed since")
        assertEquals("changed since", ChatReportService.open(admin).single().currentContent)
        ChatReportService.resolve(admin, reportId, false, " something nicer ")
        assertTrue(ChatReportService.open(admin).isEmpty())
        transaction {
            val row = ChatMessages.selectAll().where { ChatMessages.id eq UUID.fromString(id) }.single()
            assertEquals("something nicer", row[ChatMessages.content])
            assertTrue(row[ChatMessages.isEdited])
            val saved = ChatReports.selectAll().single()
            assertEquals(listOf("EDITED", "something mean", "admin"), listOf(saved[ChatReports.status], saved[ChatReports.messageContent], saved[ChatReports.resolvedBy]))
        }
    }

    @Test
    fun aHiddenMessageReachesOnlyAdmins() {
        val id = message(author, "hey @scout", "general")
        report(scout, id)
        fun seenBy(who: UserSession) = ChatService.getMessages(254, "FRC", "general", who.userId, who.role).map { it.isHidden }
        fun unread(who: UserSession) = ChatService.getUnreadStatus(who.userId, 254, who.username, who.role).unreadCount
        assertEquals(1, unread(scout))
        val reportId = ChatReportService.open(admin).single().id
        assertFailsWith<ApiException> { ChatReportService.resolve(admin, reportId, true, hideMessage = true) }
        ChatReportService.resolve(admin, reportId, false, hideMessage = true)
        transaction { assertEquals("HIDDEN", ChatReports.selectAll().single()[ChatReports.status]) }

        assertEquals(listOf(true), seenBy(admin))
        assertEquals(1, unread(admin))
        assertTrue(seenBy(scout).isEmpty() && seenBy(author).isEmpty())
        assertEquals(0, unread(scout))
        // Nobody else can reach it by its id either.
        assertFailsWith<ApiException> { report(scout, id) }
        assertNull(ChatService.editMessage(id, author.userId, 254, "x"))
        assertFalse(ChatService.deleteMessage(id, author.userId, author.role, 254))
        assertNull(ChatService.toggleReaction(id, "scout", "\uD83D\uDC4D", 254, "FRC", scout.userId, scout.role))
        assertFailsWith<IllegalArgumentException> { ChatService.setHidden(id, false, scout.userId, scout.role, 254, "FRC") }
        assertFalse(ChatService.setHidden(id, false, otherAdmin.userId, otherAdmin.role, 1678, "FRC"))

        assertTrue(ChatService.setHidden(id, false, admin.userId, admin.role, 254, "FRC"))
        assertEquals(listOf(false), seenBy(scout))

        val own = message(admin, group = "general")
        assertTrue(ChatService.setHidden(own, true, siteAdmin.userId, siteAdmin.role, 254, "FRC"))
        assertFailsWith<IllegalArgumentException> { ChatService.setHidden(own, false, admin.userId, admin.role, 254, "FRC") }
    }

    @Test
    fun adminsAreEmailedAboutAReportUnlessTheyAreTheOneReported() {
        val sent = java.util.concurrent.LinkedBlockingQueue<Pair<String, String>>()
        val send = ChatReportService.sendEmail
        ChatReportService.sendEmail = { to, _, html -> sent.add(to to html) }
        try {
            fun next(count: Int) = List(count) { assertNotNull(sent.poll(5, java.util.concurrent.TimeUnit.SECONDS)) }
            val bad = user("bad", 254, UserRole.ADMIN, "bad@example.com")
            user("good", 254, UserRole.ADMIN, "good@example.com")
            user("badsite", 1, UserRole.SUPERADMIN, "Bad@example.com") // the same person's other account
            user("goodsite", 1, UserRole.SUPERADMIN, "site@example.com")
            user("elsewhere", 1678, UserRole.ADMIN, "elsewhere@example.com")

            report(scout, message(bad))
            val mails = next(2)
            assertEquals(setOf("good@example.com", "site@example.com"), mails.map { it.first }.toSet())
            assertContains(mails[0].second, "/chat?reports=1")
            assertFalse(mails[0].second.contains("something mean"))

            report(scout, message(author))
            assertEquals(setOf("bad@example.com", "good@example.com", "site@example.com"), next(3).map { it.first.lowercase() }.toSet())
            assertNull(sent.poll(300, java.util.concurrent.TimeUnit.MILLISECONDS))
        } finally {
            ChatReportService.sendEmail = send
        }
    }

    @Test
    fun acceptingTheTermsIsRecordedPerUserAndOnlyForTheCurrentVersion() {
        assertFalse(LegalService.hasAccepted(scout.userId))
        assertFalse(LegalService.accept(scout.userId, "2020-01-01", true))
        assertFalse(LegalService.hasAccepted(scout.userId))
        assertTrue(LegalService.accept(scout.userId, LegalService.CURRENT_VERSION, true))
        assertTrue(LegalService.accept(scout.userId, LegalService.CURRENT_VERSION, true))
        assertEquals(1, LegalService.acceptances(scout.userId).size)
        assertFalse(LegalService.hasAccepted(author.userId))
    }

    @Test
    fun thePagesCarryTheVersionPeopleAccept() {
        fun page(name: String) = javaClass.classLoader.getResource("static/$name.html")!!.readText()
        val version = LegalService.CURRENT_VERSION
        assertContains(page("terms"), "Version $version")
        assertContains(page("privacy"), "Version $version")
        assertContains(page("login"), "data-terms-version=\"$version\"")
    }

    @Test
    fun aClosedReportCannotBeClosedAgain() {
        val id = message(author)
        report(scout, id)
        val reportId = ChatReportService.open(admin).single().id
        assertFailsWith<ApiException> { ChatReportService.resolve(admin, reportId, false, "x".repeat(ChatReportService.MAX_CONTENT + 1)) }
        ChatReportService.resolve(admin, reportId, false)
        assertFailsWith<ApiException> { ChatReportService.resolve(siteAdmin, reportId, true) }
        transaction {
            assertTrue(ChatMessages.selectAll().where { ChatMessages.id eq UUID.fromString(id) }.any())
            val saved = ChatReports.selectAll().single()
            assertEquals(listOf("DISMISSED", "admin"), listOf(saved[ChatReports.status], saved[ChatReports.resolvedBy]))
        }
    }

    @Test
    fun closingAReportFailsAsAWholeWhenItsMessageIsGone() {
        val id = message(author)
        report(scout, id)
        ChatService.deleteMessage(id, author.userId, author.role, 254, "FRC")
        val reportId = ChatReportService.open(admin).single().id
        assertFailsWith<ApiException> { ChatReportService.resolve(admin, reportId, false, "nicer") }
        assertEquals(reportId, ChatReportService.open(admin).single().id)
    }
}
