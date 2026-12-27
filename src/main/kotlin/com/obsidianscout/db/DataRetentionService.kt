package com.obsidianscout.db

import com.obsidianscout.admin.NodeMonitoringService
import com.obsidianscout.auth.AgeHoldService
import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.EmailService
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.AppConfigLoader
import com.obsidianscout.config.DataRetentionConfig
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.orchestration.CockroachOrchestrator
import com.obsidianscout.guest.GuestAccounts
import com.obsidianscout.routes.ChatFileCleanup
import com.obsidianscout.scouting.UserPreferenceService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.dao.id.java.UUIDTable
import org.jetbrains.exposed.v1.jdbc.*
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.slf4j.LoggerFactory
import java.io.File
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID

/**
 * Deletes personal data once it is older than the limits in [DataRetentionConfig]. The privacy policy
 * (static/privacy.html, section 10) states the same limits, so change both together.
 *
 * The first run on a server deletes nothing: it tells the superadmins what will go, and deleting starts
 * [DataRetentionConfig.first_run_notice_days] later. Security events have their own limits (SecurityLog.applyRetention).
 */
object DataRetentionService {
    private val log = LoggerFactory.getLogger("com.obsidianscout.db.DataRetentionService")

    /** app_settings row for [State] (other negative team numbers are taken by other settings). */
    private const val STATE_ROW = -6
    private const val STATE_PROGRAM = "RET"
    private const val LOCK_KEY = "data-retention"
    private const val LOCK_MINUTES = 60L
    private const val BATCH = 500
    private const val MAX_WARNINGS_PER_RUN = 200
    const val WARNING_PREF = "inactive_account_warning"

    @Serializable
    private data class State(val startsAt: String)

    /** What one run deleted, or would delete. */
    data class Result(
        val chatMessages: Long = 0,
        val chatReports: Long = 0,
        val errorReports: Long = 0,
        val linkVisits: Long = 0,
        val scoutNames: Long = 0,
        val accounts: Long = 0
    ) {
        val total get() = chatMessages + chatReports + errorReports + linkVisits + scoutNames + accounts
        override fun toString() = "$chatMessages chat messages, $chatReports chat reports, $errorReports error reports, " +
            "$linkVisits shared link visits, the scout's name on $scoutNames scouting entries, and $accounts inactive accounts"
    }

    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var job: Job? = null

    /** Replaced in tests. */
    internal var sendEmail: (to: String, subject: String, html: String) -> Unit = EmailService::sendEmail
    internal var logDir = File("logs")

    @Synchronized
    fun start() {
        if (job?.isActive == true) return
        job = scope.launch {
            delay(5 * 60_000L)
            while (isActive) {
                try {
                    if (DatabaseFactory.isReady && !CockroachOrchestrator.isQuorumLost) {
                        run(AppConfigLoader.load().data_retention, claim = { NodeMonitoringService.claimNotificationLock(LOCK_KEY, LOCK_MINUTES) })
                    }
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (e: Exception) {
                    log.error("[Retention] Cleanup failed and will be tried again: ${e.message}", e)
                }
                delay(12 * 3_600_000L)
            }
        }
    }

    @Synchronized
    fun stop() {
        job?.cancel()
        job = null
    }

    /** [claim] lets one server at a time work on the shared database; files are each server's own. */
    internal fun run(config: DataRetentionConfig, now: Instant = Instant.now(), claim: () -> Boolean = { true }): Result? {
        // Never waits: an account deleted by the age rule may have left messages in this server's files.
        ChatFileCleanup.forget(AgeHoldService.deletedAccountIds())
        if (!config.enabled) return null

        val startsAt = startsAt()
        if (startsAt == null) {
            if (claim()) announce(config, now)
            return null
        }
        if (now.isBefore(startsAt)) return null

        val fileMessages = cutoff(config.chat_days, now)?.let { ChatFileCleanup.removeOlderThan(it) } ?: 0
        cutoff(config.error_log_days, now)?.let(::deleteOldLogFiles)
        if (!claim()) return Result(chatMessages = fileMessages)
        val result = cleanDatabase(config, now, dryRun = false).let { it.copy(chatMessages = it.chatMessages + fileMessages) }
        if (result.total > 0) log.info("[Retention] Removed $result.")
        return result
    }

    /** Null when [days] is 0 or less, which keeps the data. */
    private fun cutoff(days: Int, now: Instant): Instant? = if (days <= 0) null else now.minus(days.toLong(), ChronoUnit.DAYS)

    internal fun preview(config: DataRetentionConfig, now: Instant = Instant.now()): Result {
        val inFiles = cutoff(config.chat_days, now)?.let { ChatFileCleanup.removeOlderThan(it, dryRun = true) } ?: 0
        return cleanDatabase(config, now, dryRun = true).let { it.copy(chatMessages = it.chatMessages + inFiles) }
    }

    private fun cleanDatabase(config: DataRetentionConfig, now: Instant, dryRun: Boolean): Result {
        fun clean(table: UUIDTable, days: Int, old: (Instant) -> Op<Boolean>): Long {
            val where = old(cutoff(days, now) ?: return 0)
            if (dryRun) return transaction { table.selectAll().where { where }.count() }
            var total = 0L
            while (true) {
                val deleted = transaction {
                    val ids = table.select(table.id).where { where }.limit(BATCH).map { it[table.id] }
                    if (ids.isEmpty()) 0 else table.deleteWhere { table.id inList ids }
                }
                if (deleted == 0) return total
                total += deleted
            }
        }
        return Result(
            chatMessages = clean(ChatMessages, config.chat_days) { ChatMessages.createdAt less it },
            chatReports = clean(ChatReports, config.chat_report_days) {
                (ChatReports.resolvedAt less it) or (ChatReports.resolvedAt.isNull() and (ChatReports.createdAt less it))
            },
            errorReports = clean(ReportedErrors, config.error_log_days) { ReportedErrors.createdAt less it },
            linkVisits = clean(SharedLinkAccessLogs, config.link_visit_days) { SharedLinkAccessLogs.accessedAt less it },
            scoutNames = cutoff(config.scout_name_days, now)?.let { removeScoutNames(it, now, dryRun) } ?: 0,
            accounts = if (config.inactive_account_days <= 0) 0 else inactiveAccounts(config, now, dryRun)
        )
    }

    /** Log files are only as old as their last line, so the one being written is never deleted. */
    private fun deleteOldLogFiles(cutoff: Instant) {
        logDir.listFiles { f -> f.isFile && f.name.startsWith("console-") && f.name.endsWith(".log") }.orEmpty()
            .filter { it.lastModified() in 1 until cutoff.toEpochMilli() }
            .forEach { if (!it.delete()) log.warn("[Retention] Could not delete ${it.name}") }
    }

    // ------------------------------------------------------------------------------------------------ first run

    private fun startsAt(): Instant? = readTransaction {
        AppSettings.select(AppSettings.settingsJson).where { AppSettings.teamNumber eq STATE_ROW }.firstOrNull()?.get(AppSettings.settingsJson)
    }?.let { Instant.parse(JsonSupport.json.decodeFromString(State.serializer(), it).startsAt) }

    private fun announce(config: DataRetentionConfig, now: Instant) {
        val found = preview(config, now)
        val startsAt = now.plus(config.first_run_notice_days.coerceAtLeast(0).toLong(), ChronoUnit.DAYS)
        transaction {
            AppSettings.insert {
                it[teamNumber] = STATE_ROW
                it[program] = STATE_PROGRAM
                it[settingsJson] = JsonSupport.json.encodeToString(State.serializer(), State(startsAt.toString()))
                it[updatedAt] = now
            }
        }
        val date = startsAt.toString().take(10)
        log.warn("[Retention] Automatic cleanup starts on $date. Today it would remove $found. Set data_retention.enabled to false in config/app-config.json to stop it.")
        if (found.total == 0L) return
        val people = readTransaction {
            Users.select(Users.id, Users.email).where { Users.role eq UserRole.SUPERADMIN.name }.map { it[Users.id].value to it[Users.email]?.trim().orEmpty() }
        }
        people.forEach { (id, _) ->
            runCatching {
                PushNotificationService.sendTypedNotification(
                    userId = id, type = "data_retention", title = "Old data will be deleted from $date",
                    body = "This would remove $found.", url = "/docs", tag = "data-retention", groupName = "general"
                )
            }
        }
        val html = "<div style=\"font-family:system-ui,sans-serif;max-width:640px\"><p>From $date, ObsidianScout deletes old personal data by itself, " +
            "as the privacy policy says. Today that would remove $found.</p><p>This can't be undone. To keep a copy, make a backup first. " +
            "To stop it, set <code>enabled</code> to <code>false</code> under <code>data_retention</code> in config/app-config.json on every server, " +
            "and change the privacy policy to match.</p></div>"
        people.map { it.second }.filter { it.isNotEmpty() }.distinctBy { it.lowercase() }.forEach { to ->
            runCatching { sendEmail(to, "Old data will be deleted from $date", html) }.onFailure { log.warn("[Retention] Email failed: ${it.message}") }
        }
    }

    // ------------------------------------------------------------------------------------------------ scout names

    private fun removeScoutNames(cutoff: Instant, now: Instant, dryRun: Boolean): Long =
        removeScoutNames(ScoutingEntries, ScoutingEntries.ownerTeamNumber, ScoutingEntries.program, ScoutingEntries.dataJson,
            ScoutingEntries.submittedByUserId, ScoutingEntries.createdAt, ScoutingEntries.updatedAt, cutoff, now, dryRun) +
        removeScoutNames(PitScoutingEntries, PitScoutingEntries.ownerTeamNumber, PitScoutingEntries.program, PitScoutingEntries.dataJson,
            PitScoutingEntries.submittedByUserId, PitScoutingEntries.createdAt, PitScoutingEntries.updatedAt, cutoff, now, dryRun) +
        removeScoutNames(QualitativeScoutingEntries, QualitativeScoutingEntries.ownerTeamNumber, QualitativeScoutingEntries.program, QualitativeScoutingEntries.dataJson,
            QualitativeScoutingEntries.submittedByUserId, QualitativeScoutingEntries.createdAt, QualitativeScoutingEntries.updatedAt, cutoff, now, dryRun)

    /**
     * Moves entries from before [cutoff] to the team's "Deleted User", as deleting the account would. Entries sent with a
     * guest link stay with the link: they aren't linked to a person, and the team deletes them by link.
     */
    private fun removeScoutNames(
        table: UUIDTable, owner: Column<Int>, program: Column<String>, data: Column<String>, by: Column<EntityID<UUID>>,
        created: Column<Instant>, updated: Column<Instant?>, cutoff: Instant, now: Instant, dryRun: Boolean
    ): Long {
        val old = (created less cutoff) and GuestAccounts.peopleOnly()
        val named = old and (Users.username neq AuthService.DELETED_USERNAME)
        val joined = table.join(Users, JoinType.INNER, by, Users.id)
        if (dryRun) return transaction { joined.select(table.id).where { named }.count() }

        fun strip(row: ResultRow, moveTo: EntityID<UUID>?): Boolean {
            val json = AgeHoldService.withoutScoutName(row[data])
            if (json == null && moveTo == null) return false
            table.update({ table.id eq row[table.id] }) {
                if (json != null) it[data] = json
                if (moveTo != null) it[by] = moveTo
                it[updated] = now
            }
            return true
        }
        var changed = 0L
        while (true) {
            val moved = transaction {
                val rows = joined.select(table.id, owner, program, data).where { named }.limit(BATCH).toList()
                val placeholders = HashMap<Pair<Int, String>, EntityID<UUID>>()
                rows.forEach { row ->
                    val team = row[owner] to row[program]
                    strip(row, placeholders.getOrPut(team) { AuthService.deletedUserId(team.first, team.second) })
                }
                rows.size
            }
            if (moved == 0) break
            changed += moved
        }
        // Accounts deleted earlier left their name inside the entry.
        val mayName = old and (Users.username eq AuthService.DELETED_USERNAME) and
            ((data.lowerCase() like "%\"scout%name\"%") or (data.lowerCase() like "%\"scouter\"%") or (data.lowerCase() like "%\"submittedby%"))
        val ids = transaction { joined.select(table.id).where { mayName }.map { it[table.id] } }
        for (some in ids.chunked(BATCH)) changed += transaction {
            table.select(table.id, data).where { table.id inList some }.toList().count { strip(it, null) }
        }
        return changed
    }

    // ------------------------------------------------------------------------------------------------ inactive accounts

    private data class Account(val session: UserSession, val email: String, val lastActive: Instant)

    /** Warns people whose account is about to go, and deletes the accounts that were warned long enough ago. */
    private fun inactiveAccounts(config: DataRetentionConfig, now: Instant, dryRun: Boolean): Long {
        val notice = config.inactive_warning_days.coerceIn(0, config.inactive_account_days).toLong()
        val deleteBefore = now.minus(config.inactive_account_days.toLong(), ChronoUnit.DAYS)
        val inactive = findInactive(deleteBefore.plus(notice, ChronoUnit.DAYS))
        if (dryRun) return inactive.count { it.lastActive.isBefore(deleteBefore) }.toLong()

        var deleted = 0L
        var warnings = 0
        for (account in inactive) {
            val id = account.session.userId
            val warnedAt = UserPreferenceService.get(id, WARNING_PREF)?.let { runCatching { Instant.parse(it.removeSurrounding("\"")) }.getOrNull() }
            // A warning from before they last used the account doesn't count any more.
            if (warnedAt == null || warnedAt.isBefore(account.lastActive)) {
                if (warnings++ < MAX_WARNINGS_PER_RUN && warn(account, notice)) UserPreferenceService.set(id, WARNING_PREF, "\"$now\"")
            } else if (account.lastActive.isBefore(deleteBefore) && !warnedAt.isAfter(now.minus(notice, ChronoUnit.DAYS))) {
                runCatching { AuthService.deleteUser(account.session, id) }
                    .onSuccess { deleted++ }
                    .onFailure { log.warn("[Retention] Could not delete an inactive account: ${it.message}") }
            }
        }
        return deleted
    }

    /** False when an email couldn't be sent: the account then stays until one can be. */
    private fun warn(account: Account, days: Long): Boolean {
        val text = "Your ObsidianScout account for ${account.session.program} team ${account.session.teamNumber} hasn't been used for a long time. " +
            "It will be deleted in about $days days. To keep it, just sign in."
        if (account.email.isNotEmpty()) {
            val url = runCatching { AppConfigLoader.load().getEffectiveSiteUrl() }.getOrDefault("") + "/login"
            val html = "<div style=\"font-family:system-ui,sans-serif;max-width:640px\"><p>$text</p><p><a href=\"$url\">Sign in</a></p></div>"
            runCatching { sendEmail(account.email, "Your ObsidianScout account will be deleted", html) }.onFailure {
                log.warn("[Retention] Could not email a warning about an inactive account: ${it.message}")
                return false
            }
        }
        runCatching {
            PushNotificationService.sendTypedNotification(
                userId = UUID.fromString(account.session.userId), type = "inactive_account", title = "Your account will be deleted",
                body = text, url = "/", tag = "inactive-account", groupName = "general"
            )
        }
        return true
    }

    /**
     * People who did nothing since [cutoff]. Leaves out superadmins, accounts locked by the age rule, and a team's last
     * admin: without one, the next person to sign up for the team would get its data.
     */
    private fun findInactive(cutoff: Instant): List<Account> = transaction {
        val rows = Users.select(Users.id, Users.username, Users.teamNumber, Users.program, Users.role, Users.email, Users.createdAt, Users.lastLogin).where {
            (Users.createdAt less cutoff) and (Users.lastLogin.isNull() or (Users.lastLogin less cutoff)) and
                (Users.role neq UserRole.SUPERADMIN.name) and (Users.username neq AuthService.DELETED_USERNAME) and GuestAccounts.peopleOnly()
        }.toList()
        val lastActive = HashMap<UUID, Instant>()
        rows.forEach { row -> lastActive[row[Users.id].value] = maxOf(row[Users.createdAt], row[Users.lastLogin] ?: Instant.EPOCH) }
        fun <T : Table> seen(table: T, user: Column<EntityID<UUID>>, at: Column<Instant>, extra: Op<Boolean> = Op.TRUE) {
            val latest = at.max()
            for (some in rows.map { it[Users.id] }.chunked(BATCH)) {
                table.select(user, latest).where { (user inList some) and extra }.groupBy(user).forEach { row ->
                    val time = row[latest] ?: return@forEach
                    lastActive.merge(row[user].value, time) { a, b -> maxOf(a, b) }
                }
            }
        }
        seen(UserSessions, UserSessions.userId, UserSessions.lastActiveAt)
        seen(UserPreferences, UserPreferences.userId, UserPreferences.updatedAt, UserPreferences.prefKey neq WARNING_PREF)
        seen(ScoutingEntries, ScoutingEntries.submittedByUserId, ScoutingEntries.createdAt)
        seen(PitScoutingEntries, PitScoutingEntries.submittedByUserId, PitScoutingEntries.createdAt)
        seen(QualitativeScoutingEntries, QualitativeScoutingEntries.submittedByUserId, QualitativeScoutingEntries.createdAt)
        seen(ChatMessages, ChatMessages.userId, ChatMessages.createdAt)

        val held = AgeHoldService.heldAccountIds()
        val inactive = rows.filter { lastActive.getValue(it[Users.id].value).isBefore(cutoff) && it[Users.id].value.toString() !in held }
        val inactiveIds = inactive.map { it[Users.id].value }.toSet()
        fun team(row: ResultRow) = row[Users.teamNumber] to row[Users.program].uppercase()
        val admins = Users.select(Users.id, Users.teamNumber, Users.program).where { Users.role eq UserRole.ADMIN.name }.groupBy(::team) { it[Users.id].value }
        val lastAdmins = admins.values.filter { ids -> ids.all { it in inactiveIds } }.map { ids -> ids.maxBy { lastActive.getValue(it) } }.toSet()

        inactive.filter { it[Users.id].value !in lastAdmins }.map { row ->
            Account(
                UserSession(
                    row[Users.id].value.toString(), row[Users.username], row[Users.teamNumber], row[Users.program],
                    runCatching { UserRole.valueOf(row[Users.role]) }.getOrDefault(UserRole.SCOUT)
                ),
                row[Users.email]?.trim().orEmpty(), lastActive.getValue(row[Users.id].value)
            )
        }
    }
}
