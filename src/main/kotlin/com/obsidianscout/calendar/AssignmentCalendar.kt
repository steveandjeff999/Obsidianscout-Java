package com.obsidianscout.calendar

import com.obsidianscout.scouting.ScoutingAssignmentRecord
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/** Turns a scout's assignments into an iCalendar (RFC 5545) document: one event per run of back-to-back matches. */
object AssignmentCalendar {
    /** Matches further apart than this are separate shifts. */
    const val SHIFT_GAP_SECONDS = 20 * 60L
    private const val MATCH_SECONDS = 8 * 60L
    private val utc = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'").withZone(ZoneOffset.UTC)

    data class Shift(val eventKey: String, val start: Long, val end: Long, val assignments: List<ScoutingAssignmentRecord>)

    fun timeOf(a: ScoutingAssignmentRecord): Long? = (a.predictedTime ?: a.scheduledTime)?.takeIf { it > 0 }

    /** Pit work and matches without a published time have no place on a calendar, so they are left out. */
    fun shifts(assignments: List<ScoutingAssignmentRecord>): List<Shift> =
        assignments.filter { it.status.uppercase() != "SKIPPED" && timeOf(it) != null }
            .groupBy { it.eventKey }
            .flatMap { (eventKey, rows) ->
                val runs = mutableListOf<MutableList<ScoutingAssignmentRecord>>()
                rows.sortedWith(compareBy({ timeOf(it) }, { it.id })).forEach { row ->
                    val last = runs.lastOrNull()
                    if (last != null && timeOf(row)!! - timeOf(last.last())!! <= SHIFT_GAP_SECONDS) last += row
                    else runs += mutableListOf(row)
                }
                runs.map { Shift(eventKey, timeOf(it.first())!!, timeOf(it.last())!! + MATCH_SECONDS, it) }
            }
            .sortedBy { it.start }

    fun matchName(a: ScoutingAssignmentRecord): String {
        val level = when ((a.compLevel ?: "qm").lowercase()) {
            "qm", "qual", "quals", "qualification" -> "Qual"
            "qf" -> "Quarterfinal"
            "sf" -> "Playoff"
            "f" -> "Final"
            "practice", "p", "pm" -> "Practice"
            else -> "Match"
        }
        // Double-elimination matches are sf1m1 to sf13m1: the set is the number people know them by.
        val set = Regex("_sf(\\d+)m\\d+$").find(a.matchKey.orEmpty().lowercase())?.groupValues?.get(1)
        return "$level ${set ?: a.matchNumber ?: ""}".trim()
    }

    private fun lineFor(a: ScoutingAssignmentRecord): String {
        val target = when {
            a.targetTeamNumber != null -> "team ${a.targetTeamNumber}"
            !a.allianceColor.isNullOrBlank() -> "${a.allianceColor.lowercase()} alliance"
            else -> "whole match"
        }
        val color = a.allianceColor?.takeIf { a.targetTeamNumber != null && it.lowercase() in setOf("red", "blue") }?.let { " (${it.lowercase()})" }.orEmpty()
        val kind = if (a.assignmentType.uppercase() == "QUALITATIVE") ", qualitative" else ""
        return "${matchName(a)}: $target$color$kind"
    }

    fun render(assignments: List<ScoutingAssignmentRecord>, siteUrl: String?, now: Instant = Instant.now()): String {
        // The address goes into a URL line unescaped, so it must not be able to start a new line.
        val site = siteUrl?.filterNot(Char::isISOControl)
        val lines = mutableListOf(
            "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//ObsidianScout//Scouting shifts//EN", "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH", "X-WR-CALNAME:Scouting shifts", "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M"
        )
        shifts(assignments).forEach { shift ->
            val first = shift.assignments.first()
            val last = shift.assignments.last()
            val range = if (matchName(first) == matchName(last)) matchName(first) else "${matchName(first)} to ${matchName(last)}"
            val notes = shift.assignments.mapNotNull { it.notes?.trim()?.takeIf(String::isNotEmpty) }.distinct()
            val page = site?.let { "$it/my-assignments" }
            val description = (shift.assignments.map(::lineFor) + notes + listOfNotNull(page)).joinToString("\n")
            lines += "BEGIN:VEVENT"
            lines += "UID:${first.id}@obsidianscout"
            lines += "DTSTAMP:${utc.format(now)}"
            lines += "DTSTART:${utc.format(Instant.ofEpochSecond(shift.start))}"
            lines += "DTEND:${utc.format(Instant.ofEpochSecond(shift.end))}"
            lines += "SUMMARY:${escape("Scouting: $range")}"
            lines += "DESCRIPTION:${escape(description)}"
            lines += "LOCATION:${escape(shift.eventKey.uppercase())}"
            if (page != null) lines += "URL:$page"
            lines += listOf("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Scouting shift", "TRIGGER:-PT10M", "END:VALARM", "END:VEVENT")
        }
        lines += "END:VCALENDAR"
        return lines.joinToString("") { fold(it) + "\r\n" }
    }

    fun escape(text: String): String = text.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,")
        .replace("\r\n", "\\n").replace("\n", "\\n").replace("\r", "\\n")

    /** Lines may be at most 75 bytes; longer ones continue on the next line after a space. */
    fun fold(line: String): String {
        val out = StringBuilder()
        var bytes = 0
        var i = 0
        while (i < line.length) {
            val point = line.codePointAt(i)
            val char = String(Character.toChars(point))
            val size = char.toByteArray(Charsets.UTF_8).size
            if (bytes + size > 75) {
                out.append("\r\n ")
                bytes = 1
            }
            out.append(char)
            bytes += size
            i += char.length
        }
        return out.toString()
    }
}
