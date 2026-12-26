package com.obsidianscout.integrations

import com.obsidianscout.db.*
import org.jetbrains.exposed.v1.jdbc.*
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.time.Instant
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

/** The same alliances meet more than once in the playoffs, so those matches must stay separate. */
class PlayoffRematchTest {
    private val red = listOf("frc1", "frc2", "frc3")
    private val blue = listOf("frc4", "frc5", "frc6")
    private val dbFile = File("build/test_playoff_rematch_${System.nanoTime()}.db")

    @AfterTest
    fun tearDown() { dbFile.delete() }

    private fun record(key: String, level: String, set: Int, number: Int, source: String = "tba", json: String = """{"_source":"$source"}""", event: String = "2026test") =
        MatchSyncRecord("${event}_$key", event, level, set, number, redTeams = red, blueTeams = blue, dataJson = json, source = source)

    private fun keys(vararg records: MatchSyncRecord) = MatchCanonical.mergeAll(records.toList()).map { it.matchKey.substringAfter('_') }.sorted()

    @Test
    fun finalsBetweenTheSameAlliancesAreKept() {
        assertEquals(listOf("f1m1", "f1m2", "f1m3", "sf11m1"), keys(record("sf11m1", "sf", 11, 1), record("f1m1", "f", 1, 1), record("f1m2", "f", 1, 2), record("f1m3", "f", 1, 3)))
    }

    @Test
    fun qualificationCopiesStillMerge() {
        assertEquals(1, MatchCanonical.mergeAll(listOf(record("qm5", "qm", 1, 5), record("qm_s1_m5", "qm", 1, 5, "manual", "{}"))).size)
    }

    @Test
    fun firstsPlayoffNumbersMatchTbas() {
        fun first(number: Int, description: String, event: String = "2026test") =
            record("x$number", "Playoff", 1, number, "first", """{"_source":"first","description":"$description","matchNumber":$number}""", event)
        assertEquals(listOf("f1m1", "f1m2", "sf13m1"), keys(first(13, "Match 13 (R5)"), first(14, "Final 1"), first(15, "Final 2")))
        // The same match from both sites is still one match.
        assertEquals(listOf("sf13m1"), keys(first(13, "Match 13 (R5)"), record("sf13m1", "sf", 13, 1)))
        // Before double elimination the numbers meant something else.
        assertEquals(listOf("qf1m3"), keys(first(3, "Quarterfinal 3", "2022test")))
    }

    @Test
    fun theDatabaseCleanupKeepsThemToo() {
        dbFile.absoluteFile.parentFile.mkdirs()
        Database.connect("jdbc:sqlite:${dbFile.absolutePath}", driver = "org.sqlite.JDBC")
        fun json(teams: List<String>) = teams.joinToString(",", "[", "]") { "\"$it\"" }
        val kept = transaction {
            SchemaUtils.create(Users, ApiMatches, TeamCacheOverrides, ScoutingEntries, QualitativeScoutingEntries, ScoutingAssignments, MatchPlans, MatchChecklists, BatteryTrackers, MatchPredictions)
            for ((set, number, level) in listOf(Triple(11, 1, "sf"), Triple(1, 1, "f"), Triple(1, 2, "f"))) ApiMatches.insert {
                it[matchKey] = "2026test_$level${set}m$number"
                it[eventKey] = "2026test"
                it[compLevel] = level
                it[setNumber] = set
                it[matchNumber] = number
                it[redTeams] = json(red)
                it[blueTeams] = json(blue)
                it[dataJson] = """{"comp_level":"$level","alliances":{}}"""
                it[updatedAt] = Instant.now()
            }
            MatchCanonical.deduplicateDatabaseForEvent("2026test")
            ApiMatches.selectAll().map { it[ApiMatches.matchKey] }.sorted()
        }
        assertEquals(listOf("2026test_f1m1", "2026test_f1m2", "2026test_sf11m1"), kept)
    }

    @Test
    fun aPlayoffMatchIsNotMergedIntoAQualOrPracticeMatch() {
        assertEquals(listOf("practice2", "qm5", "sf1m1"), keys(record("practice2", "practice", 1, 2), record("qm5", "qm", 1, 5), record("sf1m1", "sf", 1, 1)))
    }
}
