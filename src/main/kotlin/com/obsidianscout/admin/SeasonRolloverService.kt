package com.obsidianscout.admin

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigMigrationService
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.db.Banners
import com.obsidianscout.db.PitScoutingEntries
import com.obsidianscout.db.QualitativeScoutingEntries
import com.obsidianscout.db.ScoutingEntries
import com.obsidianscout.db.SeasonRollovers
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.ApiSettings
import com.obsidianscout.integrations.SettingsService
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.serializer
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.isNull
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Duration
import java.time.Instant
import java.util.UUID

@Serializable
data class RolloverEventSummary(val eventKey: String, val matchEntries: Int, val pitEntries: Int, val qualEntries: Int)

@Serializable
data class RolloverLast(val id: String, val fromYear: Int, val toYear: Int, val performedBy: String, val performedAt: String, val canUndo: Boolean, val undoneAt: String? = null)

@Serializable
data class RolloverSummary(
    val currentYear: Int,
    val suggestedYear: Int,
    val events: List<RolloverEventSummary>,
    val totalEntries: Int,
    /** Rough size of last season's entry data, in bytes. */
    val approxBytes: Long,
    val activeBanners: Int,
    val last: RolloverLast? = null
)

@Serializable
data class RolloverRequest(
    val toYear: Int,
    /** New event code (without the year), blank to leave unset. */
    val eventCode: String = "",
    /** Per form: "default" (server preset for the new season), "copy" (keep last season's form) or "blank". */
    val matchConfig: String = "default",
    val pitConfig: String = "default",
    val qualConfig: String = "default",
    val keepBanners: Boolean = false,
    /** The user downloaded a backup, or explicitly chose to skip it. */
    val backupConfirmed: Boolean = false
)

@Serializable
data class RolloverResult(val id: String, val fromYear: Int, val toYear: Int, val steps: List<String>)

@Serializable
private data class SavedConfigs(val match: String, val pit: String, val qual: String, val bannerIds: List<String> = emptyList())

/**
 * Season rollover wizard (#98). Users, roles, theme, integration keys, gamepad profiles, checklists and chat carry
 * over untouched (they aren't season data). The old forms are saved as config revisions labelled "<year> season",
 * the new forms are applied, and the season year / event change. Scouting entries are never deleted: they stay
 * under last season's event keys, which the event pickers still offer. Undo restores the settings, forms and
 * banners for 7 days.
 */
object SeasonRolloverService {
    private val UNDO_WINDOW: Duration = Duration.ofDays(7)
    private val running = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private val CHOICES = setOf("default", "copy", "blank")

    private fun lastRow(team: Int, program: String) = readTransaction {
        SeasonRollovers.selectAll().where { (SeasonRollovers.teamNumber eq team) and (SeasonRollovers.program eq program) }
            .orderBy(SeasonRollovers.performedAt, SortOrder.DESC).firstOrNull()
    }

    fun summary(session: UserSession): RolloverSummary {
        val program = session.program.uppercase()
        val team = session.teamNumber
        val settings = SettingsService.getSettingsRaw(team, program)
        val prefix = settings.year.toString()
        data class Count(var m: Int = 0, var p: Int = 0, var q: Int = 0)
        val counts = sortedMapOf<String, Count>()
        var bytes = 0L
        readTransaction {
            ScoutingEntries.selectAll().where { (ScoutingEntries.ownerTeamNumber eq team) and (ScoutingEntries.program eq program) }
                .forEach { r ->
                    val k = r[ScoutingEntries.eventKey] ?: return@forEach
                    if (!k.startsWith(prefix)) return@forEach
                    counts.getOrPut(k) { Count() }.m++
                    bytes += r[ScoutingEntries.dataJson].length
                }
            PitScoutingEntries.selectAll().where { (PitScoutingEntries.ownerTeamNumber eq team) and (PitScoutingEntries.program eq program) }
                .forEach { r ->
                    val k = r[PitScoutingEntries.eventKey] ?: return@forEach
                    if (!k.startsWith(prefix)) return@forEach
                    counts.getOrPut(k) { Count() }.p++
                    bytes += r[PitScoutingEntries.dataJson].length
                }
            QualitativeScoutingEntries.selectAll().where { (QualitativeScoutingEntries.ownerTeamNumber eq team) and (QualitativeScoutingEntries.program eq program) }
                .forEach { r ->
                    val k = r[QualitativeScoutingEntries.eventKey] ?: return@forEach
                    if (!k.startsWith(prefix)) return@forEach
                    counts.getOrPut(k) { Count() }.q++
                    bytes += r[QualitativeScoutingEntries.dataJson].length
                }
        }
        val banners = readTransaction {
            Banners.selectAll().where { (Banners.teamNumber eq team) and (Banners.program eq program) and (Banners.isActive eq true) }.count().toInt()
        }
        val events = counts.map { (k, c) -> RolloverEventSummary(k, c.m, c.p, c.q) }
        return RolloverSummary(
            currentYear = settings.year,
            suggestedYear = maxOf(settings.year + 1, java.time.Year.now().value),
            events = events,
            totalEntries = events.sumOf { it.matchEntries + it.pitEntries + it.qualEntries },
            approxBytes = bytes,
            activeBanners = banners,
            last = lastRow(team, program)?.let { toLast(it) }
        )
    }

    private fun toLast(r: org.jetbrains.exposed.v1.core.ResultRow) = RolloverLast(
        id = r[SeasonRollovers.id].value.toString(),
        fromYear = r[SeasonRollovers.fromYear],
        toYear = r[SeasonRollovers.toYear],
        performedBy = r[SeasonRollovers.performedBy],
        performedAt = r[SeasonRollovers.performedAt].toString(),
        canUndo = r[SeasonRollovers.undoneAt] == null && Duration.between(r[SeasonRollovers.performedAt], Instant.now()) < UNDO_WINDOW,
        undoneAt = r[SeasonRollovers.undoneAt]?.toString()
    )

    private fun parse(json: String): ScoutingConfig = JsonSupport.json.decodeFromString(ScoutingConfig.serializer(), json)

    /** The new form for one kind: the server's preset, last season's form, or an empty one with the same title. */
    private fun apply(team: Int, program: String, kind: String, choice: String, oldJson: String) {
        when (choice) {
            "copy" -> Unit
            "default" -> ConfigService.resetToDefaultConfig(team, program, kind)
            "blank" -> {
                val old = parse(oldJson)
                val json = JsonSupport.json.encodeToString(ScoutingConfig.serializer(), old.copy(fields = emptyList(), analytics = emptyList(), version = old.version + 1))
                when (kind) {
                    "match" -> ConfigService.updateConfig(team, program, json)
                    "pit" -> ConfigService.updatePitConfig(team, program, json)
                    else -> ConfigService.updateQualitativeConfig(team, program, json)
                }
            }
        }
    }

    fun run(session: UserSession, req: RolloverRequest): RolloverResult {
        val program = session.program.uppercase()
        val team = session.teamNumber
        if (!req.backupConfirmed) throw ApiException(HttpStatusCode.BadRequest, "Download a backup first, or confirm you want to skip it.")
        if (listOf(req.matchConfig, req.pitConfig, req.qualConfig).any { it !in CHOICES }) throw ApiException(HttpStatusCode.BadRequest, "Unknown form choice")
        val before = SettingsService.getSettingsRaw(team, program)
        if (req.toYear <= before.year || req.toYear > java.time.Year.now().value + 1) {
            throw ApiException(HttpStatusCode.BadRequest, "The new season must be after ${before.year} and no later than ${java.time.Year.now().value + 1}.")
        }
        val code = req.eventCode.trim().lowercase()
        if (code.isNotEmpty() && !code.matches(Regex("^[a-z0-9]{2,32}$"))) throw ApiException(HttpStatusCode.BadRequest, "Invalid event code")
        val lockKey = "$program:$team"
        if (!running.add(lockKey)) throw ApiException(HttpStatusCode.Conflict, "A season rollover is already running for your team.")
        try {
            val steps = mutableListOf<String>()
            val oldMatch = ConfigService.getConfigJson(team, program, local = true)
            val oldPit = ConfigService.getPitConfigJson(team, program, local = true)
            val oldQual = ConfigService.getQualitativeConfigJson(team, program, local = true)
            val label = "${before.year} season"
            ConfigMigrationService.saveRevision(team, program, "match", parse(oldMatch), label, session.username)
            ConfigMigrationService.saveRevision(team, program, "pit", parse(oldPit), label, session.username)
            ConfigMigrationService.saveRevision(team, program, "qual", parse(oldQual), label, session.username)
            steps += "Saved last season's forms as \"$label\" revisions"

            apply(team, program, "match", req.matchConfig, oldMatch)
            apply(team, program, "pit", req.pitConfig, oldPit)
            apply(team, program, "qualitative", req.qualConfig, oldQual)
            steps += "Applied the new forms (match: ${req.matchConfig}, pit: ${req.pitConfig}, qual: ${req.qualConfig})"

            val bannerIds = if (req.keepBanners) emptyList() else transaction {
                val ids = Banners.selectAll().where { (Banners.teamNumber eq team) and (Banners.program eq program) and (Banners.isActive eq true) }
                    .map { it[Banners.id].value.toString() }
                if (ids.isNotEmpty()) Banners.update({ (Banners.teamNumber eq team) and (Banners.program eq program) and (Banners.isActive eq true) }) {
                    it[isActive] = false
                    it[updatedAt] = Instant.now()
                }
                ids
            }
            if (bannerIds.isNotEmpty()) steps += "Turned off ${bannerIds.size} banners"

            SettingsService.updateSettings(team, before.copy(
                year = req.toYear,
                eventCode = code,
                alternateEventCode = "",
                eventKey = if (code.isEmpty()) "" else "${req.toYear}$code"
            ))
            steps += "Season set to ${req.toYear}" + if (code.isNotEmpty()) ", event ${req.toYear}$code" else ""

            val id = UUID.randomUUID()
            val now = Instant.now()
            transaction {
                SeasonRollovers.insert {
                    it[SeasonRollovers.id] = id
                    it[teamNumber] = team
                    it[SeasonRollovers.program] = program
                    it[fromYear] = before.year
                    it[toYear] = req.toYear
                    it[previousSettingsJson] = JsonSupport.json.encodeToString(ApiSettings.serializer(), before)
                    it[previousConfigsJson] = JsonSupport.json.encodeToString(SavedConfigs.serializer(), SavedConfigs(oldMatch, oldPit, oldQual, bannerIds))
                    it[summaryJson] = JsonSupport.json.encodeToString(kotlinx.serialization.builtins.ListSerializer(String.serializer()), steps)
                    it[performedBy] = session.username.take(64)
                    it[performedAt] = now
                }
            }
            return RolloverResult(id.toString(), before.year, req.toYear, steps)
        } finally {
            running.remove(lockKey)
        }
    }

    /** Restores the settings, forms and banners from the latest rollover, within 7 days. Entries were never touched. */
    fun undo(session: UserSession): RolloverLast {
        val program = session.program.uppercase()
        val team = session.teamNumber
        // Same lock as run(): two undos (or an undo during a rollover) would race on the settings and banners.
        val lockKey = "$program:$team"
        if (!running.add(lockKey)) throw ApiException(HttpStatusCode.Conflict, "A season rollover or undo is already running for your team.")
        try {
            return undoLocked(team, program)
        } finally {
            running.remove(lockKey)
        }
    }

    private fun undoLocked(team: Int, program: String): RolloverLast {
        val row = lastRow(team, program) ?: throw ApiException(HttpStatusCode.NotFound, "There is no season rollover to undo.")
        val last = toLast(row)
        if (!last.canUndo) throw ApiException(HttpStatusCode.BadRequest, "Undo is only available for 7 days after a rollover, once.")
        val settings = JsonSupport.json.decodeFromString(ApiSettings.serializer(), row[SeasonRollovers.previousSettingsJson])
        val configs = JsonSupport.json.decodeFromString(SavedConfigs.serializer(), row[SeasonRollovers.previousConfigsJson])
        ConfigService.updateConfig(team, program, configs.match)
        ConfigService.updatePitConfig(team, program, configs.pit)
        ConfigService.updateQualitativeConfig(team, program, configs.qual)
        SettingsService.updateSettings(team, settings)
        val now = Instant.now()
        transaction {
            configs.bannerIds.mapNotNull { runCatching { UUID.fromString(it) }.getOrNull() }.forEach { bid ->
                Banners.update({ (Banners.id eq bid) and (Banners.teamNumber eq team) and (Banners.program eq program) }) {
                    it[isActive] = true
                    it[updatedAt] = now
                }
            }
            SeasonRollovers.update({ (SeasonRollovers.id eq row[SeasonRollovers.id]) and SeasonRollovers.undoneAt.isNull() }) { it[undoneAt] = now }
        }
        return toLast(lastRow(team, program)!!)
    }
}
