package com.obsidianscout.scouting

import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.ScoutDeviceStatuses
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.SettingsService
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.greaterEq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Duration
import java.time.Instant
import java.util.UUID

@Serializable
data class DeviceStatusReport(
    val batteryPct: Int? = null,
    val charging: Boolean? = null,
    val pendingEntries: Int = 0,
    val freeStorageMb: Int? = null,
    /** "web", "android", "ios", "windows". */
    val platform: String = ""
)

@Serializable
data class DeviceStatusResponse(val stored: Boolean, val warning: DeviceWarning? = null)

@Serializable
data class DeviceWarning(
    /** "battery" or "storage". */
    val kind: String,
    /** "warn" or "urgent". */
    val level: String
)

@Serializable
data class ScoutDeviceStatusDto(
    val userId: String,
    val username: String,
    val batteryPct: Int? = null,
    val charging: Boolean? = null,
    val pendingEntries: Int = 0,
    val freeStorageMb: Int? = null,
    val platform: String = "",
    val updatedAt: String,
    val warning: DeviceWarning? = null
)

/**
 * Low-battery and low-storage warnings (#76). The thresholds live here so the site, the app and the admin view agree.
 * Devices always get their own warning back; the server keeps a report only while the team has
 * "Show scout device battery and storage" on (off by default), and drops it when the switch is off.
 */
object DeviceStatusService {
    const val BATTERY_WARN = 20
    const val BATTERY_URGENT = 10
    const val STORAGE_WARN_MB = 500
    const val STORAGE_URGENT_MB = 150
    /** Reports older than this aren't shown on Assignments: the scout probably closed the app. */
    val STALE_AFTER: Duration = Duration.ofHours(6)

    /** The most pressing warning, or null. No battery warning while charging. Battery wins over storage at the same level. */
    fun warningFor(batteryPct: Int?, charging: Boolean?, freeStorageMb: Int?): DeviceWarning? {
        val battery = when {
            batteryPct == null || charging == true -> null
            batteryPct <= BATTERY_URGENT -> "urgent"
            batteryPct <= BATTERY_WARN -> "warn"
            else -> null
        }
        val storage = when {
            freeStorageMb == null -> null
            freeStorageMb < STORAGE_URGENT_MB -> "urgent"
            freeStorageMb < STORAGE_WARN_MB -> "warn"
            else -> null
        }
        return when {
            battery == "urgent" -> DeviceWarning("battery", "urgent")
            storage == "urgent" -> DeviceWarning("storage", "urgent")
            battery == "warn" -> DeviceWarning("battery", "warn")
            storage == "warn" -> DeviceWarning("storage", "warn")
            else -> null
        }
    }

    fun report(session: UserSession, report: DeviceStatusReport): DeviceStatusResponse {
        val battery = report.batteryPct?.coerceIn(0, 100)
        val storage = report.freeStorageMb?.coerceIn(0, 10_000_000)
        val pending = report.pendingEntries.coerceIn(0, 100_000)
        val warning = warningFor(battery, report.charging, storage)
        val uuid = runCatching { UUID.fromString(session.userId) }.getOrNull() ?: return DeviceStatusResponse(false, warning)
        val optedIn = SettingsService.getSettings(session.teamNumber, session.program).showScoutDeviceStatus
        val cleanPlatform = report.platform.take(16)
        transaction {
            if (!optedIn) {
                ScoutDeviceStatuses.deleteWhere { ScoutDeviceStatuses.userId eq uuid }
                return@transaction
            }
            val now = Instant.now()
            val changed = ScoutDeviceStatuses.update({ ScoutDeviceStatuses.userId eq uuid }) {
                it[teamNumber] = session.teamNumber
                it[program] = session.program
                it[batteryPct] = battery
                it[charging] = report.charging
                it[pendingEntries] = pending
                it[freeStorageMb] = storage
                it[platform] = cleanPlatform
                it[updatedAt] = now
            }
            if (changed == 0) {
                ScoutDeviceStatuses.insert {
                    it[userId] = EntityID(uuid, Users)
                    it[teamNumber] = session.teamNumber
                    it[program] = session.program
                    it[batteryPct] = battery
                    it[charging] = report.charging
                    it[pendingEntries] = pending
                    it[freeStorageMb] = storage
                    it[platform] = cleanPlatform
                    it[updatedAt] = now
                }
            }
        }
        if (optedIn && ((battery != null && battery <= 20 && report.charging != true) || pending >= 5)) {
            runCatching {
                com.obsidianscout.ai.agent.AgentAutomationService.emitEvent(
                    triggerType = "device_low_battery",
                    teamNumber = session.teamNumber,
                    program = session.program,
                    reason = "${session.username}'s device ($cleanPlatform) reported battery=${battery ?: "?"}%, queued=$pending",
                    context = mapOf(
                        "device" to session.username,
                        "battery_pct" to (battery?.toString() ?: ""),
                        "pending_uploads" to pending.toString()
                    )
                )
            }
        }
        return DeviceStatusResponse(optedIn, warning)
    }

    /** Fresh reports for the team (admins, on Assignments). Empty while the team setting is off. */
    fun forTeam(teamNumber: Int, program: String): List<ScoutDeviceStatusDto> {
        if (!SettingsService.getSettings(teamNumber, program).showScoutDeviceStatus) return emptyList()
        val since = Instant.now().minus(STALE_AFTER)
        return readTransaction {
            val names = Users.selectAll().where { (Users.teamNumber eq teamNumber) and (Users.program eq program) }
                .associate { it[Users.id].value to it[Users.username] }
            ScoutDeviceStatuses.selectAll().where {
                (ScoutDeviceStatuses.teamNumber eq teamNumber) and (ScoutDeviceStatuses.program eq program) and
                    (ScoutDeviceStatuses.updatedAt greaterEq since)
            }.mapNotNull { row ->
                val id = row[ScoutDeviceStatuses.userId].value
                val name = names[id] ?: return@mapNotNull null
                ScoutDeviceStatusDto(
                    userId = id.toString(),
                    username = name,
                    batteryPct = row[ScoutDeviceStatuses.batteryPct],
                    charging = row[ScoutDeviceStatuses.charging],
                    pendingEntries = row[ScoutDeviceStatuses.pendingEntries],
                    freeStorageMb = row[ScoutDeviceStatuses.freeStorageMb],
                    platform = row[ScoutDeviceStatuses.platform],
                    updatedAt = row[ScoutDeviceStatuses.updatedAt].toString(),
                    warning = warningFor(row[ScoutDeviceStatuses.batteryPct], row[ScoutDeviceStatuses.charging], row[ScoutDeviceStatuses.freeStorageMb])
                )
            }.sortedBy { it.username.lowercase() }
        }
    }
}
