package com.obsidianscout.calendar

import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.CalendarFeedTokens
import com.obsidianscout.db.Users
import com.obsidianscout.scouting.ScoutingAssignmentRecord
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AssignmentCalendarTest {
    private val start = 1_772_000_000L

    private fun match(n: Int, minutes: Long, team: Int? = 100 + n, status: String = "PENDING", notes: String? = null, event: String = "2026cttd") =
        ScoutingAssignmentRecord(
            id = "a$n", ownerTeamNumber = 254, program = "FRC", eventKey = event, assignedUserId = "u", assignedUsername = "scout",
            assignmentType = "MATCH", matchKey = "${event}_qm$n", matchNumber = n, compLevel = "qm", targetTeamNumber = team,
            allianceColor = "red", status = status, notes = notes, createdAt = "", updatedAt = "", scheduledTime = start + minutes * 60
        )

    @Test
    fun `back to back matches become one shift and a break starts another`() {
        val shifts = AssignmentCalendar.shifts(
            listOf(match(9, 60), match(1, 0), match(2, 8), match(3, 16), match(4, 24, status = "SKIPPED"), match(5, 0, event = "2026other"))
        )
        assertEquals(listOf(listOf("a1", "a2", "a3"), listOf("a5"), listOf("a9")), shifts.map { s -> s.assignments.map { it.id } }.sortedBy { it.first() })
        val first = shifts.first { it.assignments.size == 3 }
        assertEquals(start, first.start)
        assertEquals(start + 24 * 60, first.end)
    }

    @Test
    fun `assignments without a time are left out, and a predicted time wins`() {
        val untimed = match(1, 0).copy(scheduledTime = null)
        assertTrue(AssignmentCalendar.shifts(listOf(untimed)).isEmpty())
        assertEquals(start + 600, AssignmentCalendar.shifts(listOf(match(1, 0).copy(predictedTime = start + 600))).single().start)
    }

    @Test
    fun `renders a valid calendar`() {
        val ics = AssignmentCalendar.render(listOf(match(1, 0, notes = "Watch the arm; it breaks, often\nreally " + "é".repeat(80)), match(2, 8)), "https://example.test", Instant.EPOCH)
        assertTrue(ics.startsWith("BEGIN:VCALENDAR\r\n") && ics.endsWith("END:VCALENDAR\r\n"))
        assertFalse(Regex("(?<!\r)\n").containsMatchIn(ics))
        ics.split("\r\n").forEach { assertTrue(it.toByteArray().size <= 75, it) }
        val unfolded = ics.replace("\r\n ", "")
        assertTrue("SUMMARY:Scouting: Qual 1 to Qual 2\r\n" in unfolded)
        assertTrue("Qual 1: team 101 (red)\\nQual 2: team 102 (red)\\nWatch the arm\\; it breaks\\, often\\nreally é" in unfolded, unfolded)
        assertTrue("DTSTART:20260225T061320Z" in unfolded, unfolded)
        assertEquals(1, Regex("BEGIN:VEVENT").findAll(ics).count())
    }

    @Test
    fun `a site address can't add lines`() {
        val ics = AssignmentCalendar.render(listOf(match(1, 0)), "https://example.test\r\nATTENDEE:x", Instant.EPOCH)
        assertFalse(ics.split("\r\n").any { it.startsWith("ATTENDEE") })
    }

    @Test
    fun `playoff matches go by their bracket number`() {
        assertEquals("Playoff 7", AssignmentCalendar.matchName(match(1, 0).copy(compLevel = "sf", matchKey = "2026cttd_sf7m1")))
    }

    @Test
    fun `links work until turned off, follow the account, and are capped`() {
        val file = File("build/test_calendar_${System.nanoTime()}.db").also { it.parentFile?.mkdirs() }
        try {
            Database.connect("jdbc:sqlite:${file.absolutePath}", driver = "org.sqlite.JDBC")
            val id = UUID.randomUUID()
            transaction {
                SchemaUtils.create(Users, CalendarFeedTokens)
                Users.insert {
                    it[Users.id] = id
                    it[username] = "scout"
                    it[teamNumber] = 254
                    it[program] = "FRC"
                    it[passwordHash] = "x"
                    it[role] = "SCOUT"
                    it[createdAt] = Instant.now()
                }
            }
            val session = UserSession(id.toString(), "scout", 254, "FRC", UserRole.SCOUT)
            val t0 = Instant.parse("2026-03-01T00:00:00Z")
            val tokens = (0L..10L).map { CalendarFeedService.create(session, t0.plusSeconds(it)) }
            assertEquals(CalendarFeedService.MAX_LINKS, CalendarFeedService.count(session))
            assertNull(CalendarFeedService.resolve(tokens.first()))
            assertFalse(transaction { CalendarFeedTokens.selectAll().any { it[CalendarFeedTokens.tokenHash] in tokens } })
            transaction { Users.update({ Users.id eq id }) { it[teamNumber] = 1678 } }
            assertEquals(1678, assertNotNull(CalendarFeedService.resolve(tokens.last())).teamNumber)
            assertNull(CalendarFeedService.resolve("cal_nope"))
            assertNull(CalendarFeedService.resolve("wt_" + tokens.last().drop(4)))
            CalendarFeedService.revokeForUser(id)
            assertNull(CalendarFeedService.resolve(tokens.last()))
        } finally {
            file.delete()
        }
    }
}
