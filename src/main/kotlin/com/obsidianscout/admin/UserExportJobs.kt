package com.obsidianscout.admin

import com.obsidianscout.auth.ApiException
import com.obsidianscout.blob.BlobService
import com.obsidianscout.cache.RedisClusterCoordinator
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.BlobObjects
import com.obsidianscout.db.PushNotificationService
import com.obsidianscout.db.readTransaction
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.less
import org.jetbrains.exposed.v1.jdbc.select
import org.slf4j.LoggerFactory
import java.io.File
import java.time.Duration
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

@Serializable
data class UserExportJob(
    val id: String,
    /** Who asked for it and may download it. */
    val requesterId: String,
    /** Whose data it holds (the requester, or a member an admin exported). */
    val subjectId: String,
    val subjectName: String,
    /** queued | running | ready | failed | expired */
    val status: String,
    val createdAt: String,
    val finishedAt: String? = null,
    /** Until when the file can be downloaded. */
    val expiresAt: String? = null,
    val sizeBytes: Long? = null,
    val error: String? = null,
    /** Where the zip is: a blob id (any server can serve it) or, without blob storage, a file on [node]. */
    val blobId: String? = null,
    val node: String? = null
)

@Serializable
data class UserExportStatus(
    /** none | queued | running | ready | failed | expired */
    val status: String,
    val jobId: String? = null,
    val createdAt: String? = null,
    val finishedAt: String? = null,
    val expiresAt: String? = null,
    val sizeBytes: Long? = null,
    val error: String? = null,
    /** GET this to download the zip once status is ready. */
    val downloadUrl: String? = null,
    /** When the next export may start, if the 15-minute window is still running. */
    val nextAllowedAt: String? = null
)

/**
 * Export my data (#87), lazily: asking starts a background job and returns at once. The zip is written to a
 * temporary file, stored in blob storage (so whichever server the download request reaches can serve it), and the
 * requester gets a notification (app push, Web Push and a socket message to open pages) with a download link that
 * works for 24 hours. Job records live in Redis when it's up, so every server sees them; otherwise on this server.
 * One export per 15 minutes per person exported ([UserDataExportService.checkRateLimit]).
 */
object UserExportJobs {
    private val log = LoggerFactory.getLogger("com.obsidianscout.admin.UserExportJobs")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    const val BLOB_KIND = "user_export"
    val KEEP_FOR: Duration = Duration.ofHours(24)
    /** A job still "running" after this died with its server. */
    private val STALE_AFTER: Duration = Duration.ofMinutes(30)
    /** Zips bigger than this aren't stored (they would have to fit in memory once to be stored). */
    private const val MAX_BYTES = 512L * 1024 * 1024
    /**
     * Blob storage takes the whole zip as one array (and so does serving it back), so only zips that fit
     * comfortably in this server's heap go there. Bigger ones stay as a file on this server, streamed on download.
     */
    internal fun blobLimit(maxHeap: Long = Runtime.getRuntime().maxMemory()): Long = minOf(MAX_BYTES, maxHeap / 8)
    /** One zip in memory at a time, however many exports finish together. */
    private val blobPutLock = Any()
    private const val REDIS_JOB = "obsidianscout:export:job:"
    private const val REDIS_LATEST = "obsidianscout:export:latest:"

    private val localJobs = ConcurrentHashMap<String, UserExportJob>()
    private val localLatest = ConcurrentHashMap<String, String>()
    private val localDir: File by lazy { File(System.getProperty("java.io.tmpdir"), "obsidianscout-exports").apply { mkdirs() } }
    @Volatile private var janitorStarted = false

    private fun node(): String = runCatching { ClusterManagementService.getLocalTailscaleIp() }.getOrNull()
        ?: runCatching { java.net.InetAddress.getLocalHost().hostName }.getOrDefault("local")

    // ------------------------------------------------------------ job records

    private fun latestKey(requesterId: String, subjectId: String) = "$requesterId:$subjectId"

    private fun save(job: UserExportJob) {
        localJobs[job.id] = job
        localLatest[latestKey(job.requesterId, job.subjectId)] = job.id
        if (!RedisClusterCoordinator.isReady) return
        runCatching {
            val ttl = KEEP_FOR.plusHours(1).seconds
            RedisClusterCoordinator.withRedis { jedis ->
                jedis.set(REDIS_JOB + job.id, JsonSupport.json.encodeToString(UserExportJob.serializer(), job), redis.clients.jedis.params.SetParams().ex(ttl))
                jedis.set(REDIS_LATEST + latestKey(job.requesterId, job.subjectId), job.id, redis.clients.jedis.params.SetParams().ex(ttl))
            }
        }.onFailure { log.warn("[Export] Couldn't save job {} to Redis: {}", job.id, it.message) }
    }

    fun job(id: String): UserExportJob? {
        if (RedisClusterCoordinator.isReady) {
            runCatching {
                RedisClusterCoordinator.withRedis { it.get(REDIS_JOB + id) }
                    ?.let { JsonSupport.json.decodeFromString(UserExportJob.serializer(), it) }
            }.getOrNull()?.let { return it }
        }
        return localJobs[id]
    }

    private fun latest(requesterId: String, subjectId: String): UserExportJob? {
        val key = latestKey(requesterId, subjectId)
        val id = (if (RedisClusterCoordinator.isReady) runCatching { RedisClusterCoordinator.withRedis { it.get(REDIS_LATEST + key) } }.getOrNull() else null)
            ?: localLatest[key] ?: return null
        return job(id)
    }

    /** Running jobs whose server went away, and ready jobs past their 24 hours, as the user should see them. */
    private fun effective(job: UserExportJob, now: Instant = Instant.now()): UserExportJob = when {
        (job.status == "running" || job.status == "queued") && Instant.parse(job.createdAt).plus(STALE_AFTER).isBefore(now) ->
            job.copy(status = "failed", error = "The export stopped before it finished. Try again.")
        job.status == "ready" && job.expiresAt != null && Instant.parse(job.expiresAt).isBefore(now) -> job.copy(status = "expired")
        else -> job
    }

    fun status(requesterId: String, subjectId: String, rateKey: String): UserExportStatus {
        val job = latest(requesterId, subjectId)?.let { effective(it) }
        val next = UserDataExportService.nextAllowedAt(rateKey)?.toString()
        return if (job == null) UserExportStatus("none", nextAllowedAt = next) else UserExportStatus(
            status = job.status,
            jobId = job.id,
            createdAt = job.createdAt,
            finishedAt = job.finishedAt,
            expiresAt = job.expiresAt,
            sizeBytes = job.sizeBytes,
            error = job.error,
            downloadUrl = if (job.status == "ready") "/api/user/export/${job.id}/download" else null,
            nextAllowedAt = next
        )
    }

    // ------------------------------------------------------------ start / run

    /**
     * Starts an export of [subjectId]'s data for [requesterId]. Returns the running job if one is already going,
     * otherwise claims the 15-minute window (throws 429 inside it) and starts a new one.
     */
    fun start(requesterId: String, subjectId: String, subjectName: String, rateKey: String, notifyUrl: String): UserExportStatus {
        latest(requesterId, subjectId)?.let { effective(it) }?.takeIf { it.status == "queued" || it.status == "running" }?.let {
            return status(requesterId, subjectId, rateKey)
        }
        UserDataExportService.checkRateLimit(rateKey)
        startJanitor()
        val job = UserExportJob(
            id = UUID.randomUUID().toString(),
            requesterId = requesterId,
            subjectId = subjectId,
            subjectName = subjectName,
            status = "running",
            createdAt = Instant.now().toString(),
            node = node()
        )
        save(job)
        scope.launch { run(job, rateKey, notifyUrl) }
        return status(requesterId, subjectId, rateKey)
    }

    private fun run(job: UserExportJob, rateKey: String, notifyUrl: String) {
        val tmp = File(localDir, "${job.id}.zip")
        try {
            val found = tmp.outputStream().buffered().use { UserDataExportService.write(job.subjectId, it) }
            if (!found) throw ApiException(HttpStatusCode.NotFound, "User not found")
            val size = tmp.length()
            if (size > MAX_BYTES) throw IllegalStateException("The export is ${size / (1024 * 1024)} MB, over the ${MAX_BYTES / (1024 * 1024)} MB limit.")
            val now = Instant.now()
            val stored = if (BlobService.isEnabled && size <= blobLimit()) {
                val id = synchronized(blobPutLock) { BlobService.put(tmp.readBytes(), "application/zip", BLOB_KIND, null, null) }
                tmp.delete()
                job.copy(blobId = id.toString())
            } else job // kept as the local file (too big for memory, or no blob storage); only this server can serve it
            val ready = stored.copy(status = "ready", finishedAt = now.toString(), expiresAt = now.plus(KEEP_FOR).toString(), sizeBytes = size)
            save(ready)
            deleteOlderFiles(job)
            notifyReady(ready, notifyUrl)
        } catch (e: Exception) {
            log.warn("[Export] Export {} failed: {}", job.id, e.message)
            tmp.delete()
            save(job.copy(status = "failed", finishedAt = Instant.now().toString(), error = e.message?.take(300) ?: "Export failed"))
            UserDataExportService.releaseRateLimit(rateKey)
            notifyFailed(job, notifyUrl)
        }
    }

    private fun notifyReady(job: UserExportJob, url: String) {
        val uuid = runCatching { UUID.fromString(job.requesterId) }.getOrNull() ?: return
        val self = job.requesterId == job.subjectId
        val title = if (self) "Your data export is ready" else "Data export for ${job.subjectName} is ready"
        val body = "Download it within 24 hours (${formatSize(job.sizeBytes ?: 0)})."
        val socket = buildJsonObject {
            put("type", "user_export")
            put("status", "ready")
            put("jobId", job.id)
            put("subjectId", job.subjectId)
            put("title", title)
            put("body", body)
            put("downloadUrl", "/api/user/export/${job.id}/download")
        }.toString()
        PushNotificationService.sendTypedNotification(
            uuid, "user_export", title, body, url, "user-export-${job.subjectId}", "Export",
            extraData = mapOf("jobId" to job.id, "subjectId" to job.subjectId, "status" to "ready"),
            socketPayload = socket
        )
    }

    private fun notifyFailed(job: UserExportJob, url: String) {
        val uuid = runCatching { UUID.fromString(job.requesterId) }.getOrNull() ?: return
        val socket = buildJsonObject {
            put("type", "user_export")
            put("status", "failed")
            put("jobId", job.id)
            put("subjectId", job.subjectId)
        }.toString()
        PushNotificationService.sendTypedNotification(
            uuid, "user_export", "Data export failed", "Something went wrong making the export. You can try again now.", url,
            "user-export-${job.subjectId}", "Export",
            extraData = mapOf("jobId" to job.id, "subjectId" to job.subjectId, "status" to "failed"),
            socketPayload = socket
        )
    }

    internal fun formatSize(bytes: Long): String = when {
        bytes >= 1024L * 1024 -> String.format(java.util.Locale.ROOT, "%.1f MB", bytes / (1024.0 * 1024))
        bytes >= 1024 -> "${bytes / 1024} KB"
        else -> "$bytes B"
    }

    // ------------------------------------------------------------ download

    class Download(val fileName: String, val bytes: ByteArray?, val file: File?)

    /** The zip for [jobId] if [requesterId] asked for it and it's still available. */
    fun download(jobId: String, requesterId: String): Download {
        val job = job(jobId)?.let { effective(it) }
        if (job == null || job.requesterId != requesterId) throw ApiException(HttpStatusCode.NotFound, "Export not found")
        when (job.status) {
            "ready" -> Unit
            "expired" -> throw ApiException(HttpStatusCode.Gone, "This export has expired. Start a new one.")
            "failed" -> throw ApiException(HttpStatusCode.Conflict, job.error ?: "This export failed. Start a new one.")
            else -> throw ApiException(HttpStatusCode.Conflict, "The export isn't ready yet.")
        }
        val safe = job.subjectName.replace(Regex("[^A-Za-z0-9_.-]"), "_").take(40)
        val name = "obsidianscout-data-$safe-${job.createdAt.take(10)}.zip"
        job.blobId?.let { id ->
            val blob = BlobService.get(UUID.fromString(id)) ?: throw ApiException(HttpStatusCode.Gone, "This export is no longer available. Start a new one.")
            return Download(name, blob.bytes, null)
        }
        val file = File(localDir, "${job.id}.zip")
        if (!file.isFile) {
            throw ApiException(HttpStatusCode.Gone, if (job.node != null && job.node != node()) "This export is on another server. Start a new one." else "This export is no longer available. Start a new one.")
        }
        return Download(name, null, file)
    }

    // ------------------------------------------------------------ cleanup

    /** When a new export for the same person is ready, the previous file goes at once. */
    private fun deleteOlderFiles(current: UserExportJob) {
        val previous = localJobs.values.filter {
            it.id != current.id && it.requesterId == current.requesterId && it.subjectId == current.subjectId
        }
        for (p in previous) {
            p.blobId?.let { id -> runCatching { BlobService.delete(UUID.fromString(id)) } }
            File(localDir, "${p.id}.zip").delete()
            localJobs.remove(p.id)
        }
    }

    /** Hourly: export blobs and local files older than 24 hours are deleted. */
    fun startJanitor() {
        if (janitorStarted) return
        synchronized(this) {
            if (janitorStarted) return
            janitorStarted = true
        }
        scope.launch {
            while (true) {
                runCatching { sweep() }.onFailure { log.warn("[Export] Cleanup failed: {}", it.message) }
                delay(Duration.ofHours(1).toMillis())
            }
        }
    }

    internal fun sweep(now: Instant = Instant.now()) {
        val cutoff = now.minus(KEEP_FOR)
        localDir.listFiles()?.filter { it.isFile && it.lastModified() < cutoff.toEpochMilli() }?.forEach { it.delete() }
        localJobs.values.filter { Instant.parse(it.createdAt).isBefore(cutoff.minus(Duration.ofHours(1))) }.forEach { localJobs.remove(it.id) }
        if (!BlobService.isEnabled) return
        val old = readTransaction {
            BlobObjects.select(BlobObjects.id).where { (BlobObjects.kind eq BLOB_KIND) and (BlobObjects.createdAt less cutoff) }
                .map { it[BlobObjects.id].value }
        }
        old.forEach { runCatching { BlobService.delete(it) } }
        if (old.isNotEmpty()) log.info("[Export] Removed {} expired export file(s).", old.size)
    }
}
