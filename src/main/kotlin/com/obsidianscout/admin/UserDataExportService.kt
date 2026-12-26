package com.obsidianscout.admin

import com.obsidianscout.blob.BlobService
import com.obsidianscout.db.AnalyticsReports
import com.obsidianscout.db.AssistantThreads
import com.obsidianscout.db.ChatGroups
import com.obsidianscout.db.ChatMessages
import com.obsidianscout.db.ChatReports
import com.obsidianscout.db.FcmDeviceTokens
import com.obsidianscout.db.MatchPredictions
import com.obsidianscout.db.PasskeyChallenges
import com.obsidianscout.db.PasskeyCredentials
import com.obsidianscout.db.PasswordResetTokens
import com.obsidianscout.db.PickListComments
import com.obsidianscout.db.PitScoutingEntries
import com.obsidianscout.db.PushSubscriptions
import com.obsidianscout.db.QualitativeScoutingEntries
import com.obsidianscout.db.ScoutDeviceStatuses
import com.obsidianscout.db.ScoutingAssignments
import com.obsidianscout.db.ScoutingEntries
import com.obsidianscout.db.SlackUserPreferences
import com.obsidianscout.db.UserChatLastRead
import com.obsidianscout.db.UserPreferences
import com.obsidianscout.db.UserSessions
import com.obsidianscout.db.Users
import com.obsidianscout.db.WidgetTokens
import com.obsidianscout.db.CalendarFeedTokens
import com.obsidianscout.db.readTransaction
import com.obsidianscout.utils.CSVHelper
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.jetbrains.exposed.v1.core.Column
import org.jetbrains.exposed.v1.core.Table
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.selectAll
import java.io.OutputStream
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Export my data (#87): everything the server holds about one user, as a zip of JSON files with CSV copies, the
 * user's photos as image files, and a README. Written one table at a time to a stream ([UserExportJobs] writes it to
 * a temporary file in the background, then stores it), so a big photo set never sits in memory while it is built. Never includes password hashes, session or widget token values, push endpoints,
 * device tokens, passkey keys, or reset tokens.
 */
object UserDataExportService {
    /**
     * One export per user per 15 minutes. With Redis up the claim is shared by every server (SET NX PX), so a second
     * click on another server is refused too; without Redis each server keeps its own.
     */
    private val lastExport = ConcurrentHashMap<String, Instant>()
    val RATE_LIMIT: java.time.Duration = java.time.Duration.ofMinutes(15)
    private const val REDIS_LIMIT_PREFIX = "obsidianscout:export:limit:"

    /** How a user-linked table is exported. */
    internal data class Part(
        val file: String,
        val table: Table,
        val match: (UUID, String) -> org.jetbrains.exposed.v1.core.Op<Boolean>,
        /** Columns left out because they are secrets or not the user's data. */
        val omit: Set<String> = emptySet(),
        val description: String
    )

    private fun refEq(column: Column<EntityID<UUID>>) =
        { id: UUID, _: String -> column eq EntityID(id, Users) }

    private fun nullableRefEq(column: Column<EntityID<UUID>?>) =
        { id: UUID, _: String -> column eq EntityID(id, Users) }

    /** Every table linked to a user, and how it is handled. [UserDataExportServiceTest] fails when a new one is missing. */
    internal val parts: List<Part> = listOf(
        Part("sessions.json", UserSessions, refEq(UserSessions.userId), setOf("id", "ip_address"), "Devices you are signed in on (no session keys)."),
        Part("passkeys.json", PasskeyCredentials, refEq(PasskeyCredentials.userId), setOf("credential_id", "public_key_cose", "sign_count", "aaguid"), "Passkey names and dates (no keys)."),
        Part("preferences.json", UserPreferences, refEq(UserPreferences.userId), description = "Synced preferences such as pinned pages, and the terms you accepted."),
        Part("slack_preferences.json", SlackUserPreferences, refEq(SlackUserPreferences.userId), description = "Your Slack notification preference."),
        Part("match_entries.json", ScoutingEntries, refEq(ScoutingEntries.submittedByUserId), description = "Match scouting entries you submitted (photos are in photos/)."),
        Part("pit_entries.json", PitScoutingEntries, refEq(PitScoutingEntries.submittedByUserId), description = "Pit and prescout-pit entries you submitted (photos are in photos/)."),
        Part("qual_entries.json", QualitativeScoutingEntries, refEq(QualitativeScoutingEntries.submittedByUserId), description = "Qualitative entries you submitted."),
        Part("assignments.json", ScoutingAssignments, refEq(ScoutingAssignments.assignedUserId), description = "Scouting assignments given to you."),
        Part("assignments_created.json", ScoutingAssignments, nullableRefEq(ScoutingAssignments.createdByUserId), description = "Assignments you created for others."),
        Part("match_predictions.json", MatchPredictions, { _, s -> MatchPredictions.userId eq s }, description = "Your match winner picks."),
        Part("chat_messages.json", ChatMessages, refEq(ChatMessages.userId), description = "Chat messages you sent."),
        Part("chat_reports.json", ChatReports, { _, s -> ChatReports.reporterUserId eq s }, setOf("reported_user_id", "resolved_by"), "Chat messages you reported."),
        Part("chat_read.json", UserChatLastRead, refEq(UserChatLastRead.userId), description = "When you last read each chat group."),
        Part("chat_groups_created.json", ChatGroups, nullableRefEq(ChatGroups.createdByUserId), description = "Chat groups you created."),
        Part("pick_list_comments.json", PickListComments, { _, s -> PickListComments.authorUserId eq s }, description = "Pick-list comments you wrote."),
        Part("assistant_chats.json", AssistantThreads, { _, s -> AssistantThreads.userId eq s }, description = "Your chats with the AI assistant."),
        Part("analytics_reports.json", AnalyticsReports, refEq(AnalyticsReports.userId), description = "Custom analytics reports you saved."),
        Part("device_status.json", ScoutDeviceStatuses, refEq(ScoutDeviceStatuses.userId), description = "The last battery and storage report from your device, if your team turned that on."),
        Part("app_widgets.json", WidgetTokens, refEq(WidgetTokens.userId), setOf("id", "session_id", "token_hash"), "Home-screen widgets you set up (no keys)."),
        Part("calendar_links.json", CalendarFeedTokens, refEq(CalendarFeedTokens.userId), setOf("id", "token_hash"), "Calendar links you made for your shifts (not the links themselves)."),
        Part("push_devices.json", FcmDeviceTokens, refEq(FcmDeviceTokens.userId), setOf("device_token"), "Phones registered for notifications (no device tokens)."),
        Part("browser_push.json", PushSubscriptions, refEq(PushSubscriptions.userId), setOf("endpoint", "auth"), "Browsers registered for notifications (no endpoints or keys).")
    )

    /** User-linked tables left out on purpose, with the reason (also checked by the test). */
    internal val excluded: Map<Table, String> = mapOf(
        PasswordResetTokens to "Short-lived reset secrets.",
        PasskeyChallenges to "Short-lived sign-in challenges."
    )

    /** Redis result of the shared claim: true claimed, false already held, null when Redis can't be used. */
    internal var redisClaim: (key: String, ttlMs: Long) -> Pair<Boolean, Long>? = { key, ttlMs ->
        if (!com.obsidianscout.cache.RedisClusterCoordinator.isReady) null
        else runCatching {
            com.obsidianscout.cache.RedisClusterCoordinator.withRedis { jedis ->
                val ok = jedis.set(REDIS_LIMIT_PREFIX + key, Instant.now().toString(), redis.clients.jedis.params.SetParams().nx().px(ttlMs)) == "OK"
                ok to (if (ok) ttlMs else jedis.pttl(REDIS_LIMIT_PREFIX + key).coerceAtLeast(0))
            }
        }.getOrNull()
    }

    internal var redisRelease: (key: String) -> Unit = { key ->
        if (com.obsidianscout.cache.RedisClusterCoordinator.isReady) {
            runCatching { com.obsidianscout.cache.RedisClusterCoordinator.withRedis { it.del(REDIS_LIMIT_PREFIX + key) } }
        }
    }

    /** Claims the 15-minute export window for [key], or throws 429 with the minutes left. */
    fun checkRateLimit(key: String, now: Instant = Instant.now()) {
        val shared = redisClaim(key, RATE_LIMIT.toMillis())
        if (shared != null) {
            if (!shared.first) throw tooSoon((shared.second + 59_999) / 60_000)
            lastExport[key] = now
            return
        }
        val last = lastExport[key]
        if (last != null && last.plus(RATE_LIMIT).isAfter(now)) {
            throw tooSoon(java.time.Duration.between(now, last.plus(RATE_LIMIT)).toMinutes() + 1)
        }
        lastExport[key] = now
    }

    /** When [key] may export again, or null if it may now. */
    fun nextAllowedAt(key: String, now: Instant = Instant.now()): Instant? {
        if (com.obsidianscout.cache.RedisClusterCoordinator.isReady) {
            val ms = runCatching {
                com.obsidianscout.cache.RedisClusterCoordinator.withRedis { it.pttl(REDIS_LIMIT_PREFIX + key) }
            }.getOrNull()
            if (ms != null) return if (ms > 0) now.plusMillis(ms) else null
        }
        return lastExport[key]?.plus(RATE_LIMIT)?.takeIf { it.isAfter(now) }
    }

    /** Gives the window back, after an export that failed, so the user can try again at once. */
    fun releaseRateLimit(key: String) {
        lastExport.remove(key)
        redisRelease(key)
    }

    private fun tooSoon(minutes: Long) = com.obsidianscout.auth.ApiException(
        io.ktor.http.HttpStatusCode.TooManyRequests,
        "You can export once every 15 minutes. Try again in ${minutes.coerceAtLeast(1)} minute${if (minutes == 1L) "" else "s"}."
    )

    internal fun clearRateLimitForTests() = lastExport.clear()

    private fun cell(value: Any?): kotlinx.serialization.json.JsonElement = when (value) {
        null -> JsonNull
        is EntityID<*> -> JsonPrimitive(value.value.toString())
        is Number -> JsonPrimitive(value)
        is Boolean -> JsonPrimitive(value)
        else -> JsonPrimitive(value.toString())
    }

    private fun rowsOf(part: Part, uuid: UUID): List<Map<String, kotlinx.serialization.json.JsonElement>> = readTransaction {
        part.table.selectAll().where { part.match(uuid, uuid.toString()) }.map { row ->
            part.table.columns.filter { it.name !in part.omit }.associate { col -> col.name to cell(row[col]) }
        }
    }

    /** The account file: never the password hash. Returns null when the user doesn't exist. */
    private fun account(uuid: UUID): Map<String, kotlinx.serialization.json.JsonElement>? = readTransaction {
        Users.selectAll().where { Users.id eq uuid }.firstOrNull()?.let { row ->
            Users.columns.filter { it.name !in setOf("password_hash", "profile_picture") }.associate { col -> col.name to cell(row[col]) }
        }
    }

    private val blobId = Regex("/api/blobs/([0-9a-f-]{36})")
    private val dataImage = Regex("data:image/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)", RegexOption.IGNORE_CASE)

    /** Writes the zip for [userId] to [out]. Returns false when the user doesn't exist. */
    private val PHOTO_KINDS = setOf(BlobService.KIND_SCOUTING_PHOTO, BlobService.KIND_PIT_PHOTO)

    /** A blob found in an entry is exported only if it is a scouting or pit photo stored for that entry's team. */
    internal fun photoBelongs(kind: String, blobTeam: Int?, blobProgram: String?, entryTeam: Int?, entryProgram: String?): Boolean =
        kind in PHOTO_KINDS && blobTeam != null && blobTeam == entryTeam &&
            (blobProgram == null || entryProgram == null || blobProgram.equals(entryProgram, ignoreCase = true))

    fun write(userId: String, out: OutputStream): Boolean {
        val uuid = runCatching { UUID.fromString(userId) }.getOrNull() ?: return false
        val acct = account(uuid) ?: return false
        val zip = ZipOutputStream(out)
        val json = com.obsidianscout.config.JsonSupport.wireJson
        fun put(name: String, bytes: ByteArray) {
            zip.putNextEntry(ZipEntry(name))
            zip.write(bytes)
            zip.closeEntry()
        }
        put("account.json", json.encodeToString(JsonObject.serializer(), JsonObject(acct)).toByteArray())

        val readme = StringBuilder()
        readme.appendLine("Obsidianscout data export")
        readme.appendLine("Made ${Instant.now()} for user ${acct["username"]?.toString()?.trim('"')}.")
        readme.appendLine()
        readme.appendLine("account.json  Your account: username, team, role, email, created date and last sign-in. Never your password.")
        var photoCount = 0
        val seenPhotos = HashSet<String>()
        for (part in parts) {
            val rows = rowsOf(part, uuid)
            put(part.file, json.encodeToString(JsonArray.serializer(), JsonArray(rows.map { JsonObject(it) })).toByteArray())
            if (rows.isNotEmpty()) {
                val headers = rows.first().keys.toList()
                val csv = CSVHelper.toCSV(headers, rows.map { r -> headers.map { h -> (r[h] as? JsonPrimitive)?.content ?: "" } })
                put(part.file.removeSuffix(".json") + ".csv", csv.toByteArray())
            }
            readme.appendLine("${part.file.padEnd(28)}${part.description} (${rows.size})")

            // Photos inside entries become files: photos/<entry id>-<n>.<ext>
            if (part.table == ScoutingEntries || part.table == PitScoutingEntries || part.table == QualitativeScoutingEntries) {
                for (row in rows) {
                    val entryId = (row["id"] as? JsonPrimitive)?.content ?: continue
                    val data = (row["data_json"] as? JsonPrimitive)?.content ?: continue
                    val owner = (row["owner_team_number"] as? JsonPrimitive)?.content?.toIntOrNull()
                    val ownerProgram = (row["program"] as? JsonPrimitive)?.content
                    var n = 0
                    for (m in blobId.findAll(data)) {
                        val id = m.groupValues[1]
                        if (!seenPhotos.add(id)) continue
                        val blobUuid = runCatching { UUID.fromString(id) }.getOrNull() ?: continue
                        // Entry data is user-written, so an id in it proves nothing: only export photos of this entry's team.
                        val meta = runCatching { BlobService.meta(blobUuid) }.getOrNull() ?: continue
                        if (!photoBelongs(meta.kind, meta.teamNumber, meta.program, owner, ownerProgram)) continue
                        val blob = runCatching { BlobService.get(blobUuid) }.getOrNull() ?: continue
                        val ext = blob.meta.contentType.substringAfter('/', "bin").substringBefore(';').take(8)
                        put("photos/$entryId-${++n}.$ext", blob.bytes)
                        photoCount++
                    }
                    for (m in dataImage.findAll(data)) {
                        val bytes = runCatching { java.util.Base64.getMimeDecoder().decode(m.groupValues[2]) }.getOrNull() ?: continue
                        put("photos/$entryId-${++n}.${m.groupValues[1].take(8)}", bytes)
                        photoCount++
                    }
                }
            }
        }
        readme.appendLine("photos/                     Photos from your entries, named <entry id>-<n> ($photoCount).")
        readme.appendLine()
        readme.appendLine("Each .json file has a .csv copy when it has rows. Not included: password hashes, session and widget keys,")
        readme.appendLine("push notification endpoints and device tokens, passkey keys, and password reset tokens.")
        put("README.txt", readme.toString().toByteArray())
        zip.finish()
        zip.flush()
        return true
    }
}
