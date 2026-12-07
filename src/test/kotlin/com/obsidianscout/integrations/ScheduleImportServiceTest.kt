package com.obsidianscout.integrations

import java.time.LocalDate
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** #65 schedule import parsing. */
class ScheduleImportServiceTest {
    private val s = ScheduleImportService

    @Test fun `pasted text with times and surrogates`() {
        val text = """
            Qualification Schedule
            Match  Time  Red 1  Red 2  Red 3  Blue 1  Blue 2  Blue 3
            1  Fri 9:00 AM  254  1678  118*  971  973  1323
            2  Fri 9:07 AM  4414  2056  148  1114  3310  604
            Lunch break
        """.trimIndent()
        val (rows, skipped) = s.recognize(s.textRows(text), 3)
        assertEquals(2, rows.size)
        assertEquals(listOf(254, 1678, 118), rows[0].red)
        assertEquals(listOf(971, 973, 1323), rows[0].blue)
        assertEquals(listOf(118), rows[0].surrogates)
        assertEquals(2, rows[1].matchNumber)
        assertEquals("Fri 9:07 AM", rows[1].timeText)
        assertTrue(skipped.any { it.contains("Lunch") })
    }

    @Test fun `csv with header in a different column order`() {
        val csv = "Blue 1,Blue 2,Blue 3,Match,Red 1,Red 2,Red 3\n4,5,6,Q3,1,2,3\n"
        val (rows, _) = s.recognize(s.delimitedRows(csv), 3)
        assertEquals(1, rows.size)
        assertEquals(3, rows[0].matchNumber)
        assertEquals(listOf(1, 2, 3), rows[0].red)
        assertEquals(listOf(4, 5, 6), rows[0].blue)
    }

    @Test fun `ftc pattern with two teams per alliance and a practice section`() {
        val text = "Practice\n1  10:00  11115  16236  7244  9999\nQualification\nQ1  10:30  1  2  3  4\n"
        val (rows, _) = s.recognize(s.textRows(text), 2)
        assertEquals(listOf("practice", "qm"), rows.map { it.compLevel })
        assertEquals(listOf(11115, 16236), rows[0].red)
        assertEquals(listOf(7244, 9999), rows[0].blue)
    }

    @Test fun `quoted csv cells`() {
        val rows = s.delimitedRows("\"a, b\",c\n\"say \"\"hi\"\"\",d")
        assertEquals(listOf("a, b", "c"), rows[0])
        assertEquals(listOf("say \"hi\"", "d"), rows[1])
    }

    @Test fun `html table rows`() {
        val html = "<table><tr><th>Match</th><th>Red 1</th><th>Red 2</th><th>Red 3</th><th>Blue 1</th><th>Blue 2</th><th>Blue 3</th></tr>" +
            "<tr><td>7</td><td>1</td><td>2</td><td>3</td><td>4</td><td>5</td><td>6</td></tr></table>"
        val (rows, _) = s.recognize(s.htmlRows(html), 3)
        assertEquals(7, rows.single().matchNumber)
    }

    @Test fun `html rows and cells without closing tags`() {
        val html = "<table><tr class=h><th>Match<th>Red 1<th>Red 2<th>Red 3<th>Blue 1<th>Blue 2<th>Blue 3" +
            "<tr><td>8<td><b>1</b><td>2<td>3<td>4<td>5<td>6&nbsp;</table>"
        assertEquals(listOf("8", "1", "2", "3", "4", "5", "6"), s.htmlRows(html)[1])
        val (rows, _) = s.recognize(s.htmlRows(html), 3)
        assertEquals(8, rows.single().matchNumber)
        assertEquals(listOf(4, 5, 6), rows.single().blue)
    }

    @Test fun `many unclosed rows are read in one pass`() {
        // With a lazy whole-page regex this rescanned the page for every "<tr>" (minutes at this size).
        val html = "<tr><td>x".repeat(200_000)
        val started = System.nanoTime()
        assertEquals(200_000, s.htmlRows(html).size)
        assertTrue((System.nanoTime() - started) / 1_000_000 < 10_000, "htmlRows took too long")
    }

    @Test fun `more than 400 parsed matches are kept so the check can refuse them`() {
        val text = (1..450).joinToString("\n") { "$it  1  2  3  4  5  6" }
        val (rows, _) = s.recognize(s.textRows(text), 3)
        assertEquals(401, rows.size)
    }

    @Test fun `tba json skips playoffs`() {
        val json = """[{"key":"2026x_qm1","comp_level":"qm","match_number":1,"time":1700000000,
            "alliances":{"red":{"team_keys":["frc1","frc2","frc3"]},"blue":{"team_keys":["frc4","frc5","frc6"]}}},
            {"key":"2026x_sf1m1","comp_level":"sf","match_number":1,"alliances":{"red":{"team_keys":[]},"blue":{"team_keys":[]}}}]"""
        val rows = s.fromJson(json)
        assertEquals(1, rows.size)
        assertEquals(1700000000L, rows[0].scheduledTime)
        assertEquals(listOf(4, 5, 6), rows[0].blue)
    }

    @Test fun `first api json with stations`() {
        val json = """{"Schedule":[{"description":"Qualification 1","tournamentLevel":"Qualification","matchNumber":1,"startTime":"2026-03-06T09:00:00",
            "teams":[{"teamNumber":2,"station":"Red2","surrogate":false},{"teamNumber":1,"station":"Red1","surrogate":false},
            {"teamNumber":3,"station":"Blue1","surrogate":true},{"teamNumber":4,"station":"Blue2","surrogate":false}]}]}"""
        val r = s.fromJson(json).single()
        assertEquals(listOf(1, 2), r.red)
        assertEquals(listOf(3, 4), r.blue)
        assertEquals(listOf(3), r.surrogates)
    }

    @Test fun `times are placed on event days`() {
        val zone = ZoneId.of("America/New_York")
        val rows = s.recognize(s.textRows("1  Sat 9:00 AM  1  2  3  4  5  6"), 3).first
        val placed = s.resolveTimes(rows, zone, LocalDate.of(2026, 3, 6), LocalDate.of(2026, 3, 8))
        val t = assertNotNull(placed.single().scheduledTime)
        assertEquals(java.time.ZonedDateTime.of(2026, 3, 7, 9, 0, 0, 0, zone).toEpochSecond(), t)
    }

    @Test fun `edited rows with an unknown level or a bad team number are errors`() {
        assertTrue(s.shapeIssues(0, ImportedMatch("qm", 1, red = listOf(1, 2, 3), blue = listOf(4, 5, 6))).isEmpty())
        assertTrue(s.shapeIssues(0, ImportedMatch("practice", 1, red = listOf(99999), blue = listOf(4))).isEmpty())
        assertEquals(listOf("bad_level"), s.shapeIssues(2, ImportedMatch("sf", 1, red = listOf(1), blue = listOf(2))).map { it.code })
        val bad = s.shapeIssues(3, ImportedMatch("qm", 1, red = listOf(0, 2, -5), blue = listOf(100000, 0, 6)))
        assertEquals(listOf(0, -5, 100000), bad.map { it.team })
        assertTrue(bad.all { it.level == "error" && it.code == "bad_team" && it.row == 3 })
    }

    private fun xlsx(sheet: (java.io.OutputStream) -> Unit): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        java.util.zip.ZipOutputStream(out).use { z ->
            z.putNextEntry(java.util.zip.ZipEntry("xl/worksheets/sheet1.xml"))
            sheet(z)
            z.closeEntry()
        }
        return out.toByteArray()
    }

    @Test fun `a spreadsheet that unpacks past the limit is refused without reading it all`() {
        val bomb = xlsx { z ->
            z.write("<worksheet><sheetData>".toByteArray())
            val chunk = ByteArray(1024 * 1024) { ' '.code.toByte() }
            repeat((ScheduleImportService.XLSX_MAX_UNPACKED / chunk.size).toInt() + 2) { z.write(chunk) }
        }
        assertTrue(bomb.size < 1024 * 1024)
        val e = kotlin.test.assertFailsWith<com.obsidianscout.auth.ApiException> { s.xlsxRows(bomb) }
        assertTrue(e.message!!.contains("too large"))
    }

    @Test fun `far-off column references are ignored instead of padding the row`() {
        val book = xlsx { z ->
            z.write("""<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>1</t></is></c><c r="B1"><v>254</v></c><c r="XFD1"><v>9</v></c><c r="ZZZZZZZ1"><v>9</v></c></row></sheetData></worksheet>""".toByteArray())
        }
        assertEquals(listOf(listOf("1", "254")), s.xlsxRows(book))
    }

    @Test fun `printed FIRST schedule with time before description and blue before red`() {
        val text = """
            Qualification Match Schedule
            Ozark Mountain Brawl
            Time  Description  Blue 1  Blue 2  Blue 3  Red 1  Red 2  Red 3
            Fri 6:00 PM  Qualification 1  6424  3937  9992  5454  7483  9990
            Fri 6:45 PM  Qualification 4  3937*  9990*  5454  9067  6424  7483*
            End of Day
            Sat 9:00 AM  Qualification 10  9992  9067  9990  7483  5454  9991
        """.trimIndent()
        val (rows, skipped) = s.recognize(s.textRows(text), 3)
        assertEquals(3, rows.size)
        assertEquals(1, rows[0].matchNumber)
        assertEquals("Fri 6:00 PM", rows[0].timeText)
        assertEquals(listOf(6424, 3937, 9992), rows[0].blue)
        assertEquals(listOf(5454, 7483, 9990), rows[0].red)
        assertEquals(4, rows[1].matchNumber)
        assertEquals(listOf(3937, 9990, 7483), rows[1].surrogates)
        assertEquals(10, rows[2].matchNumber)
        assertEquals("Sat 9:00 AM", rows[2].timeText)
        assertTrue(skipped.any { it.contains("End of Day") })
    }

    @Test fun `noisy OCR with split words, bracket borders, and glued match-team`() {
        val text = """
            Time  Description  Blue  1  Blue  2  Blue  3  Red  1  Red  2  Red  3
            1  Fri  8:00  PM  Qualification  9[6424  [9990  9991  5454  16  [3937
            ]  Sat  10:00  AM  Qualification  149991  9990  3937  6424  9992  5454
        """.trimIndent()
        val (rows, _) = s.recognize(s.textRows(text), 3)
        assertEquals(2, rows.size)
        assertEquals(9, rows[0].matchNumber)
        assertEquals("Fri 8:00 PM", rows[0].timeText)
        assertEquals(listOf(6424, 9990, 9991), rows[0].blue)
        assertEquals(listOf(5454, 16, 3937), rows[0].red)
        assertEquals(14, rows[1].matchNumber)
        assertEquals("Sat 10:00 AM", rows[1].timeText)
        assertEquals(listOf(9991, 9990, 3937), rows[1].blue)
        assertEquals(listOf(6424, 9992, 5454), rows[1].red)
    }

    @Test fun `wrapped 2-line rows and OCR symbol noise on team numbers and labels`() {
        val text = """
            Time  Description  Blue 1  Blue 2  Blue 3  Red 1  Red 2  Red 3
            |. sat9:15AM  "Qualification 11 9990  ${'$'}7483  6424  3937  16  ©9991
            Sat 9:30 AM  Qualification 12 9992  5454  9067  16
            6424  3937
            Sat 10:00 AM  Qualification 14 9991  9990  3937
            6424  9992  5454
            £"Sat'10:45 AM Qualification 17,3937
            9991  9990  9067  5454  7483
            Fri 6:45 PM  Qualification 4  3937*  9990°  5454  9067  6424  7483*
        """.trimIndent()
        val (rows, _) = s.recognize(s.textRows(text), 3)
        assertEquals(listOf(11, 12, 14, 17, 4), rows.map { it.matchNumber })
        assertEquals(listOf(9990, 7483, 6424), rows[0].blue)
        assertEquals(listOf(3937, 16, 9991), rows[0].red)
        assertEquals(listOf(9992, 5454, 9067), rows[1].blue)
        assertEquals(listOf(16, 6424, 3937), rows[1].red)
        assertEquals(listOf(9991, 9990, 3937), rows[2].blue)
        assertEquals(listOf(6424, 9992, 5454), rows[2].red)
        assertEquals(listOf(3937, 9991, 9990), rows[3].blue)
        assertEquals(listOf(9067, 5454, 7483), rows[3].red)
        assertEquals(listOf(3937, 9990, 7483), rows[4].surrogates)
    }
}
