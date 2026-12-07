package com.obsidianscout.integrations

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.routes.MatchRecord
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.io.ByteArrayInputStream
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.TextStyle
import java.util.Locale
import java.util.zip.ZipInputStream
import javax.xml.parsers.DocumentBuilderFactory

/** One parsed (or reviewed) match. Teams are plain numbers. */
@Serializable
data class ImportedMatch(
    /** "qm" or "practice". */
    val compLevel: String = "qm",
    val matchNumber: Int? = null,
    /** UTC epoch seconds, when a time could be read and placed on an event day. */
    val scheduledTime: Long? = null,
    /** The time as written in the source, e.g. "Fri 9:00 AM". */
    val timeText: String? = null,
    val red: List<Int> = emptyList(),
    val blue: List<Int> = emptyList(),
    /** Teams marked as surrogates ("*" or "S"). */
    val surrogates: List<Int> = emptyList(),
    /** The source line or row this came from, shown next to the row in review. */
    val source: String? = null,
    /** 1-based line, row or page-line number in the source. */
    val sourceLine: Int? = null,
    /** Set by the client for rows read by OCR with low confidence. */
    val lowConfidence: Boolean = false
)

@Serializable
data class ImportIssue(
    /** "error" (must fix) or "warning". */
    val level: String,
    /** Index into rows, or null for the whole schedule. */
    val row: Int? = null,
    val code: String,
    val message: String,
    val team: Int? = null
)

@Serializable
data class ImportDiff(
    /** new | changed | unchanged */
    val status: String,
    val old: ImportedMatch? = null
)

@Serializable
data class ImportCheckResponse(
    val format: String? = null,
    val allianceSize: Int,
    val rows: List<ImportedMatch>,
    val issues: List<ImportIssue>,
    /** Same length as rows. */
    val diffs: List<ImportDiff>,
    /** Saved matches that the file doesn't have (marked Removed; deleted only in Replace mode). */
    val removed: List<ImportedMatch>,
    /** Lines that looked like neither a header nor a match, for the "skipped lines" list. */
    val skipped: List<String> = emptyList()
)

@Serializable
data class ImportParseTextRequest(val eventKey: String, val text: String, val format: String? = null)

@Serializable
data class ImportCheckRequest(val eventKey: String, val rows: List<ImportedMatch>)

@Serializable
data class ImportCommitRequest(
    val eventKey: String,
    val rows: List<ImportedMatch>,
    /** merge (add and update, never delete) or replace (also remove saved matches the file doesn't have). */
    val mode: String = "merge"
)

@Serializable
data class ImportCommitResponse(val saved: Int, val removed: Int)

/**
 * Schedule import (#65): builds an event's match schedule from a PDF, spreadsheet, HTML page, JSON export or pasted
 * text (photos are read by OCR on the device and arrive as text). [parse] only reads; [check] re-validates edited
 * rows; [commit] saves the reviewed rows through [TeamCacheOverrideService.saveMatch] with canonical keys, so a later
 * TBA / FIRST sync merges into them.
 */
object ScheduleImportService {
    private val COMP_LEVELS = setOf("qm", "practice")
    private val TEAM_RANGE = 1..99_999
    const val MAX_BYTES = 20 * 1024 * 1024
    const val MAX_PDF_PAGES = 30
    private const val MAX_ROWS = 400
    internal const val XLSX_MAX_UNPACKED = 60L * 1024 * 1024
    internal const val XLSX_MAX_COLUMNS = 256

    // ------------------------------------------------------------------ extraction

    /** Turns a file into rows of cells. */
    internal fun extractRows(bytes: ByteArray, filename: String): Pair<String, List<List<String>>> {
        val name = filename.lowercase()
        return when {
            name.endsWith(".pdf") || bytes.startsWith("%PDF") -> "pdf" to textRows(pdfText(bytes))
            name.endsWith(".xlsx") || (bytes.size > 4 && bytes[0] == 'P'.code.toByte() && bytes[1] == 'K'.code.toByte()) -> "xlsx" to xlsxRows(bytes)
            name.endsWith(".json") -> "json" to emptyList()
            name.endsWith(".html") || name.endsWith(".htm") -> "html" to htmlRows(bytes.decodeToString())
            name.endsWith(".csv") || name.endsWith(".tsv") -> "csv" to delimitedRows(bytes.decodeToString())
            name.matches(Regex(""".*\.(jpe?g|png|heic|heif|webp|gif|bmp)$""")) ->
                throw ApiException(HttpStatusCode.UnsupportedMediaType, "Photos are read on your device. Use the photo option, or paste the text.")
            else -> {
                val text = bytes.decodeToString()
                if (text.contains("<tr", ignoreCase = true)) "html" to htmlRows(text) else "text" to textRows(text)
            }
        }
    }

    private fun ByteArray.startsWith(prefix: String) = size >= prefix.length && prefix.indices.all { this[it] == prefix[it].code.toByte() }

    private fun pdfText(bytes: ByteArray): String {
        org.apache.pdfbox.Loader.loadPDF(bytes).use { doc ->
            if (doc.isEncrypted) throw ApiException(HttpStatusCode.BadRequest, "That PDF is password-protected.")
            val stripper = org.apache.pdfbox.text.PDFTextStripper()
            // Keeps the cells of one printed row on one line.
            stripper.sortByPosition = true
            stripper.startPage = 1
            stripper.endPage = minOf(doc.numberOfPages, MAX_PDF_PAGES)
            return stripper.getText(doc)
        }
    }

    /** Pasted text and PDF text: each line split on tabs, 2+ spaces, commas, pipes, or OCR table-border brackets. */
    internal fun textRows(text: String): List<List<String>> = text.lines().map { line ->
        line.split(Regex("""\t|\s{2,}|\s*[,|;\[\]]\s*""")).map { it.trim() }.filter { it.isNotEmpty() }
    }.filter { it.isNotEmpty() }

    internal fun delimitedRows(text: String): List<List<String>> {
        val lines = text.lines().filter { it.isNotBlank() }
        val sample = lines.take(10).joinToString("\n")
        val delimiter = listOf('\t', ',', ';', '|').maxByOrNull { d -> sample.count { it == d } } ?: ','
        return lines.map { splitDelimited(it, delimiter) }
    }

    private fun splitDelimited(line: String, d: Char): List<String> {
        val out = mutableListOf<String>()
        val cur = StringBuilder()
        var quoted = false
        var i = 0
        while (i < line.length) {
            val c = line[i]
            when {
                c == '"' && quoted && i + 1 < line.length && line[i + 1] == '"' -> { cur.append('"'); i++ }
                c == '"' -> quoted = !quoted
                c == d && !quoted -> { out += cur.toString().trim(); cur.clear() }
                else -> cur.append(c)
            }
            i++
        }
        out += cur.toString().trim()
        return out
    }

    private val ROW_START = Regex("""<tr\b[^<>]{0,500}>""", RegexOption.IGNORE_CASE)
    private val ROW_END = Regex("""</tr\s*>""", RegexOption.IGNORE_CASE)
    private val CELL_START = Regex("""<t[dh]\b[^<>]{0,500}>""", RegexOption.IGNORE_CASE)
    private val CELL_END = Regex("""</t[dh]\s*>""", RegexOption.IGNORE_CASE)
    private val TAG = Regex("""<[^<>]*>""")
    private val WHITESPACE = Regex("""\s+""")

    /**
     * Table rows of an HTML page. Each row runs from its `<tr>` to its `</tr>` or the next `<tr>`, whichever comes
     * first (and cells likewise), so a page with unclosed tags is still read in one pass: a lazy regex over the
     * whole page would rescan to the end for every unclosed row.
     */
    internal fun htmlRows(html: String): List<List<String>> = segments(html, ROW_START, ROW_END).map { row ->
        segments(row, CELL_START, CELL_END)
            .map { c -> decodeEntities(c.replace(TAG, " ")).replace(WHITESPACE, " ").trim() }
    }.filter { it.any { c -> c.isNotEmpty() } }

    /** The text after each [start] match, up to the first [end] match before the next start (or the next start). */
    private fun segments(text: String, start: Regex, end: Regex): List<String> {
        val starts = start.findAll(text).toList()
        return starts.mapIndexed { i, m ->
            val limit = starts.getOrNull(i + 1)?.range?.first ?: text.length
            val body = text.substring(m.range.last + 1, limit)
            end.find(body)?.let { body.substring(0, it.range.first) } ?: body
        }
    }

    private fun decodeEntities(s: String) = s.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
        .replace("&quot;", "\"").replace("&#39;", "'")

    /** The first worksheet of an XLSX, read with the JDK's zip and XML parsers. */
    internal fun xlsxRows(bytes: ByteArray): List<List<String>> {
        val parts = mutableMapOf<String, ByteArray>()
        ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
            var total = 0L
            val buf = ByteArray(64 * 1024)
            while (true) {
                val e = zip.nextEntry ?: break
                if (e.name == "xl/sharedStrings.xml" || e.name.matches(Regex("xl/worksheets/sheet\\d+\\.xml"))) {
                    // Read in chunks and stop at the limit: a small zip can unpack to gigabytes.
                    val data = java.io.ByteArrayOutputStream()
                    while (true) {
                        val n = zip.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > XLSX_MAX_UNPACKED) throw ApiException(HttpStatusCode.BadRequest, "That spreadsheet is too large.")
                        data.write(buf, 0, n)
                    }
                    parts[e.name] = data.toByteArray()
                }
            }
        }
        val factory = DocumentBuilderFactory.newInstance().apply {
            setFeature("http://apache.org/xml/features/disallow-doctype-decl", true)
            isExpandEntityReferences = false
            isNamespaceAware = false
        }
        fun doc(b: ByteArray) = factory.newDocumentBuilder().parse(ByteArrayInputStream(b))
        val shared = parts["xl/sharedStrings.xml"]?.let { b ->
            val si = doc(b).getElementsByTagName("si")
            (0 until si.length).map { i ->
                val ts = (si.item(i) as org.w3c.dom.Element).getElementsByTagName("t")
                (0 until ts.length).joinToString("") { ts.item(it).textContent }
            }
        } ?: emptyList()
        val sheetName = parts.keys.filter { it.startsWith("xl/worksheets/") }.minByOrNull { it.filter(Char::isDigit).toIntOrNull() ?: 0 }
            ?: throw ApiException(HttpStatusCode.BadRequest, "No worksheet found in that file.")
        val rows = doc(parts.getValue(sheetName)).getElementsByTagName("row")
        return (0 until rows.length).map { r ->
            val cells = (rows.item(r) as org.w3c.dom.Element).getElementsByTagName("c")
            val out = sortedMapOf<Int, String>()
            for (i in 0 until cells.length) {
                val c = cells.item(i) as org.w3c.dom.Element
                val letters = c.getAttribute("r").takeWhile { it.isLetter() }
                // Schedules use a handful of columns; a reference past XLSX_MAX_COLUMNS would only allocate a huge row.
                val col = if (letters.length > 3) Int.MAX_VALUE
                else letters.fold(0) { acc, ch -> acc * 26 + (ch.uppercaseChar() - 'A' + 1) } - 1
                if (col >= XLSX_MAX_COLUMNS || (col < 0 && i >= XLSX_MAX_COLUMNS)) continue
                val v = c.getElementsByTagName("v").item(0)?.textContent
                    ?: c.getElementsByTagName("t").item(0)?.textContent ?: ""
                val text = if (c.getAttribute("t") == "s") shared.getOrElse(v.toIntOrNull() ?: -1) { "" } else v
                out[if (col >= 0) col else i] = text.trim()
            }
            if (out.isEmpty()) emptyList() else (0..out.lastKey()).map { out[it] ?: "" }
        }.filter { it.any { c -> c.isNotEmpty() } }
    }

    // ------------------------------------------------------------------ recognition

    private val MATCH_LABEL = Regex("""^(?:(q|qm|qual|quals|qualification|qualifications|p|pr|prac|practice|m|match)\s*[#.:-]?\s*)?(\d{1,3})$""", RegexOption.IGNORE_CASE)
    private val LABEL_PREFIX = Regex("""\b(q|qm|qual|quals|qualification|qualifications|p|pr|prac|practice|match)\s*[#.:-]?\s*(\d{1,3})\b""", RegexOption.IGNORE_CASE)
    private val TIME = Regex("""^(?:(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\.?,?\s*)?(\d{1,2}):(\d{2})\s*([ap]\.?m\.?)?$""", RegexOption.IGNORE_CASE)
    private val TEAM = Regex("""^(?:frc|ftc)?(\d{1,5})(\*|s|\(s\))?$""", RegexOption.IGNORE_CASE)

    private data class Layout(val redFirst: Boolean, val matchCol: Int?, val timeCol: Int?, val red: List<Int>, val blue: List<Int>)

    private val LEVEL_KEYWORD = Regex("""^(q|qm|qual|quals|qualification|qualifications|p|pr|prac|practice|m|match)$""", RegexOption.IGNORE_CASE)
    private val GLUED_LABEL = Regex("""^(q|qm|qual|quals|qualification|qualifications|p|pr|prac|practice|m|match)\s*[#.:-]?\s*(\d{4,8})$""", RegexOption.IGNORE_CASE)
    private val DAY_WORD = Regex("""^(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\.?,?$""", RegexOption.IGNORE_CASE)
    private val AMPM_WORD = Regex("""^[ap]\.?m\.?$""", RegexOption.IGNORE_CASE)

    /** A header row: cells like "Match", "Time", "Red 1" ... "Blue 3" (even if OCR split "Blue" and "1"). */
    private fun headerLayout(cells: List<String>): Layout? {
        val merged = mutableListOf<String>()
        var idx = 0
        while (idx < cells.size) {
            val cur = cells[idx].trim()
            val next = cells.getOrNull(idx + 1)?.trim()
            if ((cur.equals("red", true) || cur.equals("blue", true)) && next != null && next.matches(Regex("[1-3]"))) {
                merged += "$cur $next"
                idx += 2
            } else {
                merged += cur
                idx++
            }
        }
        val lower = merged.map { it.lowercase().replace(Regex("\\s+"), " ") }
        val red = lower.indices.filter { lower[it].startsWith("red") }
        val blue = lower.indices.filter { lower[it].startsWith("blue") }
        if (red.isEmpty() || blue.isEmpty()) return null
        val match = lower.indexOfFirst { it == "match" || it == "#" || it.startsWith("match ") || it == "qual" || it == "description" }
        val time = lower.indexOfFirst { it.startsWith("time") || it.startsWith("start") }
        return Layout(red.first() < blue.first(), match.takeIf { it >= 0 }, time.takeIf { it >= 0 }, red, blue)
    }

    private fun team(cell: String): Pair<Int, Boolean>? {
        val raw = cell.trim().trimStart { !it.isLetterOrDigit() }.trimEnd { !it.isLetterOrDigit() && it != '*' && it != ')' && it != '°' }
        val normalized = if (raw.endsWith('°')) raw.dropLast(1) + "*" else raw
        val m = TEAM.matchEntire(normalized) ?: return null
        val n = m.groupValues[1].toIntOrNull() ?: return null
        if (n <= 0) return null
        return n to m.groupValues[2].isNotEmpty()
    }

    private fun levelOf(word: String?): String = when (word?.lowercase()) {
        "p", "pr", "prac", "practice" -> "practice"
        else -> "qm"
    }

    /** Consumes 1-3 leading time tokens starting at [start], returning (timeText, nextIndex) or (null, start). */
    private fun consumeTime(cells: List<String>, start: Int): Pair<String?, Int> {
        var i = start
        val bits = mutableListOf<String>()
        while (i < cells.size && bits.size < 3) {
            val c = cells[i]
            val candidate = (bits + c).joinToString(" ")
            if (TIME.matches(candidate) || DAY_WORD.matches(c) || (bits.isNotEmpty() && AMPM_WORD.matches(c))) {
                bits += c; i++
            } else break
        }
        return if (bits.isNotEmpty() && TIME.matches(bits.joinToString(" "))) bits.joinToString(" ") to i else null to start
    }

    /** Splits OCR-glued "Qualification 149991" into ["Qualification 14", "9991"] when followed by enough teams. */
    private fun splitGluedLabel(kw: String, digits: String, lastMatchNumber: Int?): Pair<String, String>? {
        val expected = lastMatchNumber?.plus(1)?.toString()
        if (expected != null && expected.length in 1..3 && digits.startsWith(expected) && digits.length > expected.length) {
            val rest = digits.substring(expected.length)
            if (rest.length in 1..5 && (rest.toIntOrNull() ?: 0) > 0) return "$kw $expected" to rest
        }
        for (len in listOf(2, 1, 3)) {
            if (digits.length > len) {
                val mNum = digits.substring(0, len)
                val tNum = digits.substring(len)
                if ((mNum.toIntOrNull() ?: 0) > 0 && tNum.length in 1..5 && (tNum.toIntOrNull() ?: 0) > 0) {
                    return "$kw $mNum" to tNum
                }
            }
        }
        return null
    }

    private fun cleanToken(s: String): String = s.trim().trimStart { !it.isLetterOrDigit() }.trimEnd { !it.isLetterOrDigit() && it != '*' && it != ')' && it != '°' }

    /** Parses rows of cells into matches. [allianceSize] is 3 for FRC, 2 for FTC. */
    internal fun recognize(rows: List<List<String>>, allianceSize: Int): Pair<List<ImportedMatch>, List<String>> {
        val out = mutableListOf<ImportedMatch>()
        val skipped = mutableListOf<String>()
        var layout: Layout? = null
        var sectionLevel = "qm"
        var lastMatchNumber: Int? = null
        var index = -1
        while (++index < rows.size) {
            val rawCells = rows[index]
            val line = rawCells.joinToString("  ")
            headerLayout(rawCells)?.let { layout = it; continue }
            val lowerLine = line.lowercase()
            if (rawCells.size <= 3 && !LABEL_PREFIX.containsMatchIn(lowerLine) && Regex("""practice""").containsMatchIn(lowerLine)) { sectionLevel = "practice"; continue }
            if (rawCells.size <= 3 && !LABEL_PREFIX.containsMatchIn(lowerLine) && Regex("""qualification""").containsMatchIn(lowerLine)) { sectionLevel = "qm"; continue }
            // Split a leading or embedded "Qual 12" cell from glued text like "Qual 12 9:00 AM" or "Sat 10:45 AM Qualification 17".
            val splitCells = rawCells.flatMap { raw ->
                val c = raw.trim()
                val prefix = LABEL_PREFIX.find(c)
                if (prefix != null && prefix.value.length < c.length && !GLUED_LABEL.matches(c)) {
                    val before = c.substring(0, prefix.range.first).trim()
                    val after = c.substring(prefix.range.last + 1).trim()
                    buildList {
                        if (before.isNotEmpty()) addAll(before.split(Regex("\\s+")))
                        add(prefix.value)
                        if (after.isNotEmpty()) addAll(after.split(Regex("\\s+")))
                    }
                } else if (c.contains(' ') && c.split(' ').all { TEAM.matches(it) }) c.split(' ') else listOf(c)
            }.filter { cleanToken(it).isNotEmpty() }

            // Coalesce split match labels (e.g. ["Qualification", "1"]) and unglue OCR-merged ["Qualification", "149991"].
            val cells = mutableListOf<String>()
            var ci = 0
            while (ci < splitCells.size) {
                val curRaw = splitCells[ci]
                val cur = cleanToken(curRaw)
                val nextRaw = splitCells.getOrNull(ci + 1)
                val next = nextRaw?.let(::cleanToken)
                if (LEVEL_KEYWORD.matches(cur) && next != null && next.matches(Regex("""\d{1,3}"""))) {
                    cells += "$cur $next"
                    ci += 2
                    continue
                }
                val glued = GLUED_LABEL.matchEntire(cur)
                if (glued != null) {
                    val trailingTeams = splitCells.drop(ci + 1).count { team(it) != null }
                    if (trailingTeams >= allianceSize * 2 - 1) {
                        val split = splitGluedLabel(glued.groupValues[1], glued.groupValues[2], lastMatchNumber)
                        if (split != null) {
                            cells += split.first
                            cells += split.second
                            ci++
                            continue
                        }
                    }
                }
                if (LEVEL_KEYWORD.matches(cur) && next != null && next.matches(Regex("""\d{4,8}"""))) {
                    val trailingTeams = splitCells.drop(ci + 2).count { team(it) != null }
                    if (trailingTeams >= allianceSize * 2 - 1) {
                        val split = splitGluedLabel(cur, next, lastMatchNumber)
                        if (split != null) {
                            cells += split.first
                            cells += split.second
                            ci += 2
                            continue
                        }
                    }
                }
                cells += curRaw
                ci++
            }

            val l = layout
            if (l != null && cells.size >= (l.red.maxOrNull() ?: 0) + 1 && cells.size >= (l.blue.maxOrNull() ?: 0) + 1 && cells.size == rawCells.size) {
                val label = l.matchCol?.let { cells.getOrNull(it) }
                val lm = label?.let { val t = cleanToken(it); MATCH_LABEL.matchEntire(t) ?: LABEL_PREFIX.find(t) }
                val redT = l.red.mapNotNull { cells.getOrNull(it)?.let(::team) }
                val blueT = l.blue.mapNotNull { cells.getOrNull(it)?.let(::team) }
                if (lm != null && redT.isNotEmpty() && blueT.isNotEmpty()) {
                    val matchNum = lm.groupValues[2].toIntOrNull()
                    if (matchNum != null) lastMatchNumber = matchNum
                    out += ImportedMatch(
                        compLevel = if (lm.groupValues[1].isEmpty()) sectionLevel else levelOf(lm.groupValues[1]),
                        matchNumber = matchNum,
                        timeText = l.timeCol?.let { cells.getOrNull(it) }?.takeIf { it.isNotBlank() },
                        red = redT.map { it.first },
                        blue = blueT.map { it.first },
                        surrogates = (if (l.redFirst) redT + blueT else blueT + redT).filter { it.second }.map { it.first },
                        source = line,
                        sourceLine = index + 1
                    )
                    continue
                }
            }

            // Fallback pattern: optional leading time, match number, optional trailing time, then 2 x allianceSize teams.
            if (cells.isEmpty()) continue
            var i = 0
            var (timeText, afterTime) = consumeTime(cells, 0)
            i = afterTime
            var lm = cells.getOrNull(i)?.let { MATCH_LABEL.matchEntire(cleanToken(it)) }
            if (lm != null && lm.groupValues[1].isEmpty()) {
                // If a bare leading number is followed by a time + explicit "Qualification 9", the number was border noise.
                val (tAfterNoise, afterNoiseTime) = consumeTime(cells, i + 1)
                val nextKw = cells.getOrNull(afterNoiseTime)?.let { MATCH_LABEL.matchEntire(cleanToken(it)) }?.takeIf { it.groupValues[1].isNotEmpty() }
                if (nextKw != null) {
                    if (timeText == null && tAfterNoise != null) timeText = tAfterNoise
                    lm = nextKw
                    i = afterNoiseTime + 1
                } else {
                    i++
                }
            } else if (lm == null) {
                // Skip at most 2 leading noise/time tokens to find an explicit keyword match label (e.g. "Qualification 9").
                val scanLimit = minOf(cells.size, i + 3)
                var foundIdx: Int? = null
                for (k in i until scanLimit) {
                    val m = MATCH_LABEL.matchEntire(cleanToken(cells[k]))
                    if (m != null && m.groupValues[1].isNotEmpty()) {
                        lm = m
                        foundIdx = k
                        break
                    }
                }
                if (foundIdx != null) {
                    i = foundIdx + 1
                } else {
                    skipped += line
                    continue
                }
            } else {
                i++
            }
            if (timeText == null) {
                val (postTime, afterPost) = consumeTime(cells, i)
                if (postTime != null) {
                    timeText = postTime
                    i = afterPost
                }
            }
            var teams = cells.drop(i).mapNotNull(::team)
            // If OCR split a tilted row onto a continuation line, stitch the next line's teams when it has no match header.
            if (teams.size in 1 until (allianceSize * 2) && index + 1 < rows.size) {
                val nextRaw = rows[index + 1]
                val isHeaderOrLabel = headerLayout(nextRaw) != null || nextRaw.any { LABEL_PREFIX.containsMatchIn(it) }
                if (!isHeaderOrLabel) {
                    val nextTeams = nextRaw.flatMap { it.split(Regex("\\s+")) }.mapNotNull(::team)
                    if (nextTeams.isNotEmpty() && teams.size + nextTeams.size >= allianceSize * 2) {
                        teams = teams + nextTeams
                        index++
                    }
                }
            }
            if (teams.size < allianceSize * 2) { skipped += line; continue }
            val six = teams.take(allianceSize * 2)
            val redFirst = layout?.redFirst ?: true
            val firstAlliance = six.take(allianceSize).map { it.first }
            val secondAlliance = six.drop(allianceSize).map { it.first }
            val matchResult = lm ?: continue
            val matchNum = matchResult.groupValues[2].toIntOrNull()
            if (matchNum != null) lastMatchNumber = matchNum
            out += ImportedMatch(
                compLevel = if (matchResult.groupValues[1].isEmpty()) sectionLevel else levelOf(matchResult.groupValues[1]),
                matchNumber = matchNum,
                timeText = timeText,
                red = if (redFirst) firstAlliance else secondAlliance,
                blue = if (redFirst) secondAlliance else firstAlliance,
                surrogates = six.filter { it.second }.map { it.first },
                source = line,
                sourceLine = index + 1
            )
        }
        // One past the limit, so check() reports "too_many" instead of rows going missing.
        return out.take(MAX_ROWS + 1) to skipped.take(50)
    }

    /** TBA match list or FIRST API schedule JSON. */
    internal fun fromJson(text: String): List<ImportedMatch> {
        val root = runCatching { JsonSupport.json.parseToJsonElement(text) }.getOrNull()
            ?: throw ApiException(HttpStatusCode.BadRequest, "That JSON file couldn't be read.")
        fun JsonElement?.str() = (this as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull
        val list: List<JsonElement> = when (root) {
            is JsonArray -> root
            is JsonObject -> (root["Schedule"] ?: root["schedule"] ?: root["matches"]) as? JsonArray ?: emptyList()
            else -> emptyList()
        }
        return list.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            val alliances = o["alliances"] as? JsonObject
            if (alliances != null) {
                // TBA
                val level = o["comp_level"].str() ?: "qm"
                if (level != "qm" && level != "pm") return@mapNotNull null
                fun keys(color: String) = ((alliances[color] as? JsonObject)?.get("team_keys") as? JsonArray)
                    ?.mapNotNull { it.str()?.filter(Char::isDigit)?.toIntOrNull() } ?: emptyList()
                ImportedMatch(
                    compLevel = if (level == "pm") "practice" else "qm",
                    matchNumber = o["match_number"]?.jsonPrimitive?.intOrNull,
                    scheduledTime = o["time"]?.jsonPrimitive?.longOrNull,
                    red = keys("red"), blue = keys("blue"),
                    source = o["key"].str()
                )
            } else {
                // FIRST API (FRC and FTC)
                val teams = o["teams"] as? JsonArray ?: o["Teams"] as? JsonArray ?: return@mapNotNull null
                fun side(prefix: String) = teams.mapNotNull { t ->
                    val to = t as? JsonObject ?: return@mapNotNull null
                    val station = (to["station"] ?: to["Station"]).str() ?: return@mapNotNull null
                    if (!station.startsWith(prefix, true)) return@mapNotNull null
                    station to ((to["teamNumber"] ?: to["TeamNumber"])?.jsonPrimitive?.intOrNull ?: return@mapNotNull null)
                }.sortedBy { it.first }.map { it.second }
                val surrogate = teams.mapNotNull { t ->
                    val to = t as? JsonObject ?: return@mapNotNull null
                    if ((to["surrogate"] ?: to["Surrogate"])?.jsonPrimitive?.contentOrNull == "true") (to["teamNumber"] ?: to["TeamNumber"])?.jsonPrimitive?.intOrNull else null
                }
                val level = (o["tournamentLevel"] ?: o["TournamentLevel"]).str()?.lowercase() ?: "qualification"
                if (!level.startsWith("qual") && !level.startsWith("prac")) return@mapNotNull null
                val start = (o["startTime"] ?: o["StartTime"]).str()
                ImportedMatch(
                    compLevel = if (level.startsWith("prac")) "practice" else "qm",
                    matchNumber = (o["matchNumber"] ?: o["MatchNumber"])?.jsonPrimitive?.intOrNull,
                    timeText = start,
                    red = side("Red"), blue = side("Blue"), surrogates = surrogate,
                    source = (o["description"] ?: o["Description"]).str()
                )
            }
        }.take(MAX_ROWS + 1)
    }

    // ------------------------------------------------------------------ times

    /** Places "Fri 9:00 AM", "13:05" or an ISO local time on the event's days, in the event's timezone. */
    internal fun resolveTimes(rows: List<ImportedMatch>, zone: ZoneId, start: LocalDate?, end: LocalDate?): List<ImportedMatch> {
        val days = if (start != null) generateSequence(start) { it.plusDays(1) }.takeWhile { !it.isAfter(end ?: start.plusDays(3)) }.toList() else emptyList()
        var dayIndex = 0
        var lastMinutes = -1
        return rows.map { r ->
            if (r.scheduledTime != null || r.timeText.isNullOrBlank()) return@map r
            val text = r.timeText.trim()
            runCatching { java.time.LocalDateTime.parse(text.removeSuffix("Z").take(19)) }.getOrNull()?.let { ldt ->
                return@map r.copy(scheduledTime = ldt.atZone(zone).toEpochSecond())
            }
            val m = TIME.matchEntire(text) ?: return@map r
            var hour = m.groupValues[2].toInt()
            val minute = m.groupValues[3].toInt()
            val ampm = m.groupValues[4].lowercase().replace(".", "")
            if (ampm == "pm" && hour < 12) hour += 12
            if (ampm == "am" && hour == 12) hour = 0
            if (hour > 23 || minute > 59) return@map r
            val minutes = hour * 60 + minute
            val dow = m.groupValues[1].takeIf { it.isNotEmpty() }?.let { w ->
                DayOfWeek.entries.firstOrNull { it.getDisplayName(TextStyle.SHORT, Locale.ENGLISH).lowercase().startsWith(w.lowercase().take(3)) }
            }
            if (days.isEmpty()) return@map r
            if (dow != null) {
                days.indexOfFirst { it.dayOfWeek == dow }.takeIf { it >= 0 }?.let { dayIndex = it }
            } else if (lastMinutes >= 0 && minutes + 120 < lastMinutes && dayIndex < days.size - 1) {
                // Times wrapped back to the morning: next day.
                dayIndex++
            }
            lastMinutes = minutes
            r.copy(scheduledTime = days[dayIndex].atTime(LocalTime.of(hour, minute)).atZone(zone).toEpochSecond())
        }
    }

    // ------------------------------------------------------------------ check / parse / commit

    private data class EventContext(val eventKey: String, val allianceSize: Int, val zone: ZoneId, val start: LocalDate?, val end: LocalDate?,
                                    val teams: Set<Int>, val existing: List<ImportedMatch>)

    private fun context(session: UserSession, eventKeyRaw: String): EventContext {
        val eventKey = eventKeyRaw.trim().lowercase()
        if (eventKey.isBlank()) throw ApiException(HttpStatusCode.BadRequest, "Pick an event first.")
        val event = IntegrationService.getEvent(eventKey, session.teamNumber, session.program)
        val zone = runCatching { ZoneId.of(event?.timezone ?: "America/Chicago") }.getOrDefault(ZoneId.of("America/Chicago"))
        val isFtc = session.program.equals("FTC", true)
        val teams = runCatching { IntegrationService.listTeams(eventKey, session).map { it.teamNumber }.toSet() }.getOrDefault(emptySet())
        val existing = IntegrationService.listMatches(eventKey, session.program, session.teamNumber)
            .filter { MatchCanonical.normalizeCompLevel(it.compLevel).let { l -> l == "qm" || l == "practice" } }
            .map { m ->
                ImportedMatch(
                    compLevel = MatchCanonical.normalizeCompLevel(m.compLevel),
                    matchNumber = m.matchNumber,
                    scheduledTime = m.scheduledTime,
                    red = m.redTeams.mapNotNull { it.filter(Char::isDigit).toIntOrNull() },
                    blue = m.blueTeams.mapNotNull { it.filter(Char::isDigit).toIntOrNull() },
                    source = m.matchKey
                )
            }
        return EventContext(eventKey, if (isFtc) 2 else 3, zone, event?.startDate?.let { runCatching { LocalDate.parse(it.take(10)) }.getOrNull() },
            event?.endDate?.let { runCatching { LocalDate.parse(it.take(10)) }.getOrNull() }, teams, existing)
    }

    /** Rows come back from the browser after editing, so check what the parsers would never produce. */
    internal fun shapeIssues(i: Int, r: ImportedMatch): List<ImportIssue> {
        val out = mutableListOf<ImportIssue>()
        if (r.compLevel !in COMP_LEVELS) {
            out += ImportIssue("error", i, "bad_level", "Only qualification and practice matches can be imported (got \"${r.compLevel.take(20)}\").")
        }
        (r.red + r.blue).filter { it !in TEAM_RANGE }.distinct().forEach { t ->
            out += ImportIssue("error", i, "bad_team", "$t isn't a valid team number.", t)
        }
        return out
    }

    private fun check(ctx: EventContext, rows: List<ImportedMatch>, format: String?, skipped: List<String>): ImportCheckResponse {
        val issues = mutableListOf<ImportIssue>()
        if (rows.isEmpty()) issues += ImportIssue("error", null, "empty", "No matches were found. Check the format, or paste the schedule as text.")
        if (rows.size > MAX_ROWS) issues += ImportIssue("error", null, "too_many", "At most $MAX_ROWS matches can be imported at once.")
        val seen = mutableMapOf<Pair<String, Int>, Int>()
        rows.forEachIndexed { i, r ->
            issues += shapeIssues(i, r)
            if (r.matchNumber == null || r.matchNumber <= 0) issues += ImportIssue("error", i, "no_number", "Missing match number.")
            else seen[r.compLevel to r.matchNumber]?.let { other ->
                issues += ImportIssue("error", i, "duplicate_number", "Match number ${r.matchNumber} is used twice (also row ${other + 1}).")
            } ?: run { seen[r.compLevel to r.matchNumber] = i }
            if (r.red.size != ctx.allianceSize || r.blue.size != ctx.allianceSize) {
                issues += ImportIssue("error", i, "alliance_size", "Each alliance needs ${ctx.allianceSize} teams (red has ${r.red.size}, blue has ${r.blue.size}).")
            }
            (r.red + r.blue).groupingBy { it }.eachCount().filter { it.value > 1 }.keys.forEach { t ->
                issues += ImportIssue("error", i, "team_twice", "Team $t is in this match twice.", t)
            }
            if (ctx.teams.isNotEmpty()) (r.red + r.blue).filter { it !in ctx.teams }.distinct().forEach { t ->
                issues += ImportIssue("warning", i, "unknown_team", "Team $t isn't on this event's team list.", t)
            }
            r.surrogates.forEach { t -> issues += ImportIssue("warning", i, "surrogate", "Team $t plays this match as a surrogate.", t) }
            if (r.lowConfidence) issues += ImportIssue("warning", i, "low_confidence", "Read from a photo with low confidence; check this row.")
        }
        // Times out of order within each level.
        rows.withIndex().groupBy { it.value.compLevel }.values.forEach { group ->
            group.sortedBy { it.value.matchNumber ?: 0 }.zipWithNext().forEach { (a, b) ->
                val ta = a.value.scheduledTime
                val tb = b.value.scheduledTime
                if (ta != null && tb != null && tb < ta) issues += ImportIssue("warning", b.index, "time_order", "This match is timed before match ${a.value.matchNumber}.")
            }
        }
        // Teams playing noticeably more or fewer quals than the rest.
        val counts = rows.filter { it.compLevel == "qm" }.flatMap { (it.red + it.blue).distinct() }.groupingBy { it }.eachCount()
        if (counts.size >= 6) {
            val sorted = counts.values.sorted()
            val median = sorted[sorted.size / 2]
            counts.filter { kotlin.math.abs(it.value - median) >= 2 }.forEach { (t, c) ->
                issues += ImportIssue("warning", null, "match_count", "Team $t plays $c qualification matches; most teams play $median.", t)
            }
        }
        val existingBy = ctx.existing.filter { it.matchNumber != null }.associateBy { it.compLevel to it.matchNumber!! }
        val diffs = rows.map { r ->
            val old = r.matchNumber?.let { existingBy[r.compLevel to it] }
            when {
                old == null -> ImportDiff("new")
                old.red == r.red && old.blue == r.blue && (r.scheduledTime == null || old.scheduledTime == r.scheduledTime) -> ImportDiff("unchanged", old)
                else -> ImportDiff("changed", old)
            }
        }
        val fileKeys = rows.mapNotNull { r -> r.matchNumber?.let { r.compLevel to it } }.toSet()
        val removed = ctx.existing.filter { it.matchNumber != null && (it.compLevel to it.matchNumber) !in fileKeys &&
            rows.any { r -> r.compLevel == it.compLevel } }
        return ImportCheckResponse(format, ctx.allianceSize, rows, issues, diffs, removed, skipped)
    }

    fun parseFile(session: UserSession, eventKey: String, bytes: ByteArray, filename: String): ImportCheckResponse {
        if (bytes.size > MAX_BYTES) throw ApiException(HttpStatusCode.PayloadTooLarge, "Files can be at most 20 MB.")
        val ctx = context(session, eventKey)
        val (format, cells) = extractRows(bytes, filename)
        val (rows, skipped) = if (format == "json") fromJson(bytes.decodeToString()) to emptyList() else recognize(cells, ctx.allianceSize)
        return check(ctx, resolveTimes(rows, ctx.zone, ctx.start, ctx.end), format, skipped)
    }

    fun parseText(session: UserSession, req: ImportParseTextRequest): ImportCheckResponse {
        if (req.text.length > MAX_BYTES) throw ApiException(HttpStatusCode.PayloadTooLarge, "That text is too long.")
        val ctx = context(session, req.eventKey)
        val text = req.text
        val (format, result) = when {
            text.trimStart().startsWith("[") || text.trimStart().startsWith("{") -> "json" to (fromJson(text) to emptyList())
            text.contains("<tr", true) -> "html" to recognize(htmlRows(text), ctx.allianceSize)
            else -> (req.format ?: "text") to recognize(if (text.lines().count { it.contains('\t') || it.contains(',') } > text.lines().size / 2) delimitedRows(text) else textRows(text), ctx.allianceSize)
        }
        return check(ctx, resolveTimes(result.first, ctx.zone, ctx.start, ctx.end), format, result.second)
    }

    fun recheck(session: UserSession, req: ImportCheckRequest): ImportCheckResponse {
        val ctx = context(session, req.eventKey)
        return check(ctx, req.rows, null, emptyList())
    }

    fun commit(session: UserSession, req: ImportCommitRequest): ImportCommitResponse {
        val ctx = context(session, req.eventKey)
        val result = check(ctx, req.rows, null, emptyList())
        val errors = result.issues.filter { it.level == "error" }
        if (errors.isNotEmpty()) throw ApiException(HttpStatusCode.BadRequest, "Fix ${errors.size} error(s) before saving: ${errors.first().message}")
        var saved = 0
        var removed = 0
        // One transaction: saveMatch joins it, so a failure part-way saves nothing.
        org.jetbrains.exposed.v1.jdbc.transactions.transaction {
        req.rows.forEachIndexed { i, r ->
            if (result.diffs[i].status == "unchanged") return@forEachIndexed
            val key = MatchCanonical.Identity(ctx.eventKey, r.compLevel, 1, r.matchNumber!!).toMatchKey()
            TeamCacheOverrideService.saveMatch(session, MatchRecord(
                matchKey = key,
                eventKey = ctx.eventKey,
                compLevel = r.compLevel,
                setNumber = 1,
                matchNumber = r.matchNumber,
                scheduledTime = r.scheduledTime ?: result.diffs[i].old?.scheduledTime,
                redTeams = r.red.map { "$it" },
                blueTeams = r.blue.map { "$it" }
            ))
            saved++
        }
        if (req.mode == "replace") {
            result.removed.forEach { old -> old.source?.let { key -> if (TeamCacheOverrideService.deleteMatch(session, key)) removed++ } }
        }
        }
        return ImportCommitResponse(saved, removed)
    }
}
