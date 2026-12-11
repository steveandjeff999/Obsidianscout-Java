package com.obsidianscout.utils

import com.obsidianscout.config.AppConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.jsonArray
import org.slf4j.LoggerFactory
import java.io.File
import java.io.FileOutputStream
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.time.Instant
import java.time.format.DateTimeParseException
import java.util.zip.ZipInputStream

/**
 * GistUpdateService
 *
 * Polls a GitHub Gist JSON endpoint on a configurable interval. When:
 *   - update.required == true AND latest_version > current_version: downloads and stages the
 *     update, then exits so the run script can apply it.
 *   - scheduled_restart.enabled == true AND restart_at_utc is in the past: exits cleanly so
 *     the run script can restart the process.
 *
 * The service is a no-op unless gist_update.enabled == true in app-config.json.
 */
object GistUpdateService {
    private val log = LoggerFactory.getLogger("GistUpdateService")
    private var scope: CoroutineScope? = null

    /** Lenient parser used for all network responses. */
    private val lenientJson = Json { ignoreUnknownKeys = true }

    /** Pretty printer used when writing merged config files. */
    private val prettyJson = Json { prettyPrint = true }

    // Tracks the boot time of the JVM to prevent restarting if the scheduled time is in the past
    // relative to when this process started.
    private val bootInstant = Instant.now()

    // Tracks the scheduled-restart timestamp we have already acted on so we don't
    // trigger the same restart more than once per configured window.
    @Volatile
    private var lastActedRestartTimestamp: String? = null

    fun start(appConfig: AppConfig) {
        if (!appConfig.gist_update.enabled) {
            log.info("[GistUpdate] Remote update polling is disabled. Set gist_update.enabled=true in app-config.json to enable.")
            return
        }
        val intervalMinutes = appConfig.gist_update.check_interval_minutes.coerceAtLeast(1L)
        log.info("[GistUpdate] Starting — will poll every $intervalMinutes min. Current version: ${appConfig.current_version}")
        val handler = kotlinx.coroutines.CoroutineExceptionHandler { _, throwable ->
            if (throwable is OutOfMemoryError || throwable.cause is OutOfMemoryError) {
                log.warn("[GistUpdate] OutOfMemoryError in coroutine. Resetting HttpClient & System.gc()", throwable)
                resetHttpClient()
                System.gc()
            }
        }
        val newScope = CoroutineScope(Dispatchers.IO + SupervisorJob() + handler)
        scope = newScope
        newScope.launch {
            // Slight delay on first check to let the server fully start up.
            delay(30_000L)
            while (isActive) {
                try {
                    checkGist(appConfig)
                } catch (e: Throwable) {
                    if (e is OutOfMemoryError || e.cause is OutOfMemoryError) {
                        log.warn("[GistUpdate] OutOfMemoryError during check. Resetting HttpClient & System.gc()", e)
                        resetHttpClient()
                        System.gc()
                    } else {
                        log.warn("[GistUpdate] Check failed: ${e.message}")
                    }
                }
                delay(intervalMinutes * 60_000L)
            }
        }
    }

    fun stop() {
        scope?.cancel()
        scope = null
    }

    @Volatile
    private var cachedHttpClient: HttpClient? = null

    internal fun getHttpClient(): HttpClient {
        var client = cachedHttpClient
        if (client == null) {
            synchronized(this) {
                client = cachedHttpClient
                if (client == null) {
                    client = buildNewHttpClient()
                    cachedHttpClient = client
                }
            }
        }
        return client!!
    }

    private fun buildNewHttpClient(): HttpClient {
        return HttpClient.newBuilder()
            .connectTimeout(java.time.Duration.ofSeconds(15))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build()
    }

    internal fun resetHttpClient() {
        try {
            synchronized(this) {
                cachedHttpClient = buildNewHttpClient()
            }
        } catch (e: Exception) {
            log.warn("[GistUpdate] Failed to recreate HttpClient: ${e.message}")
        }
    }

    private fun checkGist(appConfig: AppConfig) {
        log.info("[GistUpdate] Polling gist...")

        val request = HttpRequest.newBuilder()
            .uri(URI.create(appConfig.gist_update.gist_url))
            .header("Cache-Control", "no-cache")
            .header("User-Agent", "ObsidianScout-GistUpdater")
            .timeout(java.time.Duration.ofSeconds(15))
            .build()
        val response = try {
            getHttpClient().send(request, HttpResponse.BodyHandlers.ofString())
        } catch (e: Exception) {
            log.warn("[GistUpdate] Failed to reach gist URL: ${e.message}")
            if (e.message?.contains("selector manager closed") == true || e is java.io.IOException) {
                resetHttpClient()
            }
            return
        }

        if (response.statusCode() != 200) {
            log.warn("[GistUpdate] Gist returned HTTP ${response.statusCode()}, skipping.")
            return
        }

        val json = try {
            lenientJson.parseToJsonElement(response.body()).jsonObject
        } catch (e: Exception) {
            log.warn("[GistUpdate] Failed to parse gist JSON: ${e.message}")
            return
        }

        // ── Update check ──────────────────────────────────────────────────────────────────
        val updateBlock = json["update"]?.jsonObject
        val updateRequired = updateBlock?.get("required")?.jsonPrimitive?.boolean ?: false
        val latestVersion = updateBlock?.get("latest_version")?.jsonPrimitive?.content ?: ""
        val expectedSha256 = updateBlock?.get("sha256")?.jsonPrimitive?.content ?: ""

        if (updateRequired && latestVersion.isNotBlank()) {
            val current = appConfig.current_version
            if (UpdateValidator.isBlacklistedVersion(latestVersion)) {
                log.warn("[GistUpdate] Version $latestVersion is blacklisted due to previous boot failures. Skipping update.")
            } else if (isNewerVersion(latestVersion, current)) {
                log.info("[GistUpdate] Update available: $current -> $latestVersion. Starting download...")
                applyUpdate(latestVersion, current, expectedSha256, getHttpClient())
                return // applyUpdate calls exit() on success
            } else {
                log.info("[GistUpdate] Server is up to date (version $current, latest $latestVersion).")
            }
        }

        // ── Scheduled restart check ───────────────────────────────────────────────────────
        val restartBlock = json["scheduled_restart"]?.jsonObject
        val restartEnabled = restartBlock?.get("enabled")?.jsonPrimitive?.boolean ?: false
        val restartAtUtc = restartBlock?.get("restart_at_utc")?.jsonPrimitive?.content ?: ""

        if (restartEnabled && restartAtUtc.isNotBlank() && restartAtUtc != lastActedRestartTimestamp) {
            val restartInstant = try {
                Instant.parse(restartAtUtc)
            } catch (e: DateTimeParseException) {
                log.warn("[GistUpdate] Could not parse restart_at_utc: $restartAtUtc")
                null
            }
            if (restartInstant != null) {
                val now = Instant.now()
                // Only restart if:
                // 1. The scheduled time has passed (restartInstant <= now)
                // 2. The scheduled time was set for AFTER this server process booted (restartInstant > bootInstant)
                if (now.isAfter(restartInstant) && restartInstant.isAfter(bootInstant)) {
                    val reason = restartBlock?.get("reason")?.jsonPrimitive?.content ?: ""
                    val reasonText = if (reason.isNotBlank()) " Reason: $reason" else ""
                    log.info("[GistUpdate] Scheduled restart time ($restartAtUtc) has passed.$reasonText Shutting down for restart...")
                    lastActedRestartTimestamp = restartAtUtc
                    Thread.sleep(2000) // allow logs to flush
                    Runtime.getRuntime().exit(0)
                } else if (restartInstant.isBefore(bootInstant)) {
                    log.info("[GistUpdate] Scheduled restart time ($restartAtUtc) is in the past relative to server boot time ($bootInstant). Skipping to prevent loop.")
                    // Mark as acted so we don't spam the log about skipping it
                    lastActedRestartTimestamp = restartAtUtc
                }
            }
        }
    }

    private val allowedUpdateHosts = setOf(
        "github.com",
        "api.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "codeload.github.com",
        "gist.githubusercontent.com"
    )

    private data class ResolvedReleaseAsset(
        val name: String,
        val url: String,
        val sha256: String?,
        val checksumsUrl: String? = null,
        val signatureUrl: String? = null
    )


    private fun isTrustedUpdateUrl(url: String): Boolean = try {
        val uri = URI.create(url.trim())
        uri.scheme?.lowercase() == "https" && uri.host?.lowercase() in allowedUpdateHosts
    } catch (_: Exception) {
        false
    }

    /**
     * Queries the GitHub Releases API to find the archive asset URL and SHA-256 digest for [version],
     * then downloads, validates, extracts, merges config files, and writes .update_result for the
     * run script to pick up.
     */
    private fun applyUpdate(version: String, currentVersion: String, expectedSha256: String, httpClient: HttpClient) {
        val releaseAsset = resolveReleaseAsset(version, httpClient)
        if (releaseAsset == null) {
            log.error("[GistUpdate] Could not resolve a downloadable zip for version $version. Update aborted.")
            return
        }
        val zipUrl = releaseAsset.url
        if (!isTrustedUpdateUrl(zipUrl)) {
            log.error("[GistUpdate] Untrusted update download URL rejected: $zipUrl")
            return
        }
        // The release's per-asset hash is authoritative: the gist holds a single sha256, which can only describe one
        // of the platform packages, so it's used only when the release itself publishes no hash for this asset.
        val gistSha256 = UpdateValidator.normalizeSha256(expectedSha256)
        if (releaseAsset.sha256 != null && gistSha256 != null && gistSha256 != releaseAsset.sha256) {
            log.info("[GistUpdate] Gist sha256 is for a different package than ${releaseAsset.name}; using the release's checksum.")
        }
        var effectiveSha256 = releaseAsset.sha256 ?: gistSha256.orEmpty()

        // Optional release signature: verified when this build pins a key and the release is signed. Missing either
        // only logs a warning; a signature that doesn't verify stops the update.
        when (val sig = ReleaseSignature.check(httpClient, releaseAsset.checksumsUrl, releaseAsset.signatureUrl, releaseAsset.name)) {
            is ReleaseSignature.Result.Verified -> {
                if (sig.sha256 == null) {
                    log.error("[GistUpdate] Signed checksums.txt for $version does not list ${releaseAsset.name}. Update aborted.")
                    return
                }
                if (effectiveSha256.isNotBlank() && effectiveSha256 != sig.sha256) {
                    log.error("[GistUpdate] SHA-256 for ${releaseAsset.name} differs from the signed checksums.txt. Update aborted.")
                    return
                }
                effectiveSha256 = sig.sha256
                log.info("[GistUpdate] Release signature verified for $version.")
            }
            is ReleaseSignature.Result.Invalid -> {
                log.error("[GistUpdate] Release signature check failed for $version: ${sig.reason}. Update aborted.")
                return
            }
            is ReleaseSignature.Result.Unavailable ->
                log.warn("[GistUpdate] Release signature not verified for $version (${sig.reason}); relying on SHA-256 only.")
        }

        if (effectiveSha256.isBlank()) {
            log.error("[GistUpdate] Missing expected SHA-256 checksum for version $version (asset ${releaseAsset.name}). Update aborted.")
            return
        }

        val baseTmpDir = File(".update_tmp")
        if (!baseTmpDir.exists()) {
            baseTmpDir.mkdirs()
        }
        val tempDir = try {
            Files.createTempDirectory(baseTmpDir.toPath(), "obsidianscout-update-").toFile()
        } catch (e: Exception) {
            log.error("[GistUpdate] Failed to create temp directory: ${e.message}")
            return
        }

        val isTarGz = zipUrl.endsWith(".tar.gz") || zipUrl.endsWith(".tgz")
        val zipFile = File(tempDir, if (isTarGz) "update.tar.gz" else "update.zip")
        log.info("[GistUpdate] Downloading $zipUrl ...")

        val zipRequest = HttpRequest.newBuilder().uri(URI.create(zipUrl)).build()
        val zipResponse = try {
            httpClient.send(zipRequest, HttpResponse.BodyHandlers.ofFile(zipFile.toPath()))
        } catch (e: Exception) {
            log.error("[GistUpdate] Download failed: ${e.message}")
            if (e.message?.contains("selector manager closed") == true || e is java.io.IOException) {
                resetHttpClient()
            }
            tempDir.deleteRecursively()
            return
        }

        if (zipResponse.statusCode() != 200) {
            log.error("[GistUpdate] Download returned HTTP ${zipResponse.statusCode()}")
            tempDir.deleteRecursively()
            return
        }

        // ── Validation: Zip Integrity & SHA-256 Checksum ──────────────────────────────
        val zipIntegrity = UpdateValidator.validateZipIntegrity(zipFile)
        if (zipIntegrity is UpdateValidator.ValidationResult.Error) {
            log.error("[GistUpdate] Downloaded file failed integrity check: ${zipIntegrity.message}")
            tempDir.deleteRecursively()
            return
        }

        val checksumCheck = UpdateValidator.validateChecksum(zipFile, effectiveSha256)
        if (checksumCheck is UpdateValidator.ValidationResult.Error) {
            log.error("[GistUpdate] Downloaded file failed SHA-256 validation: ${checksumCheck.message}")
            tempDir.deleteRecursively()
            return
        }

        log.info("[GistUpdate] Extracting bundle...")
        val extractDir = File(tempDir, "extracted")
        try {
            unzipFile(zipFile, extractDir)
        } catch (e: Exception) {
            log.error("[GistUpdate] Extraction failed: ${e.message}")
            tempDir.deleteRecursively()
            return
        }

        val srcRoot = extractDir.walkTopDown()
            .firstOrNull { it.isFile && (it.name.equals("obsidianscout-server.jar", ignoreCase = true) || it.name.startsWith("obsidianscout-server-native", ignoreCase = true)) }
            ?.parentFile

        if (srcRoot == null) {
            log.error("[GistUpdate] obsidianscout-server.jar not found in extracted bundle.")
            tempDir.deleteRecursively()
            return
        }

        // ── Validation: Extracted Bundle & Executable JAR ─────────────────────────────
        val bundleCheck = UpdateValidator.validateExtractedBundle(srcRoot)
        if (bundleCheck is UpdateValidator.ValidationResult.Error) {
            log.error("[GistUpdate] Extracted update bundle failed validation: ${bundleCheck.message}")
            tempDir.deleteRecursively()
            return
        }

        // ── Recovery Staging: Backup working installation before merging configs ──
        UpdateRecoveryManager.createBackup(currentVersion)

        mergeConfigs(srcRoot)

        try {
            SafeFileUtils.atomicWriteString(File(".update_result"), srcRoot.absolutePath, createBackup = false)
            log.info("[GistUpdate] Successfully staged update for v$version in ${srcRoot.name}. Wrote .update_result")
        } catch (e: Exception) {
            log.error("[GistUpdate] Failed to write .update_result: ${e.message}")
            tempDir.deleteRecursively()
            return
        }

        log.info("[GistUpdate] Update staged successfully. Shutting down so run script can apply version $version...")
        Thread.sleep(2000)
        Runtime.getRuntime().exit(0)
    }

    /**
     * Calls the GitHub Releases API to find the appropriate downloadable package and SHA-256 digest
     * for [version] and the current platform. Tries tag with 'v' prefix first, then without 'v'.
     */
    private fun resolveReleaseAsset(version: String, httpClient: HttpClient): ResolvedReleaseAsset? {
        val cleanVersion = version.trim().lowercase().removePrefix("v")
        val tagWithV = "v$cleanVersion"
        val tagWithoutV = cleanVersion

        val tagsToTry = listOf(tagWithV, tagWithoutV)
        var releaseJson: JsonObject? = null

        for (tag in tagsToTry) {
            val apiUrl = "https://api.github.com/repos/steveandjeff999/Obsidianscout-Java/releases/tags/$tag"
            try {
                val req = HttpRequest.newBuilder()
                    .uri(URI.create(apiUrl))
                    .header("Accept", "application/vnd.github.v3+json")
                    .header("User-Agent", "ObsidianScout-GistUpdater")
                    .timeout(java.time.Duration.ofSeconds(15))
                    .build()
                val res = httpClient.send(req, HttpResponse.BodyHandlers.ofString())
                if (res.statusCode() == 200) {
                    releaseJson = lenientJson.parseToJsonElement(res.body()).jsonObject
                    break
                }
            } catch (e: Exception) {
                log.warn("[GistUpdate] Could not fetch release for tag $tag: ${e.message}")
                if (e.message?.contains("selector manager closed") == true || e is java.io.IOException) {
                    resetHttpClient()
                }
            }
        }

        if (releaseJson == null) {
            log.error("[GistUpdate] Could not find GitHub release for version $version (tried $tagWithV and $tagWithoutV)")
            return null
        }

        val osName = System.getProperty("os.name", "").lowercase()
        val osArch = System.getProperty("os.arch", "").lowercase()
        val isNativeRuntime = System.getProperty("org.graalvm.nativeimage.imagecode") != null ||
                (File(".").listFiles { _, name -> name.startsWith("obsidianscout-server-native", ignoreCase = true) }?.isNotEmpty() == true)

        val normArch = when {
            osArch.contains("arm64") || osArch.contains("aarch64") -> "arm64"
            osArch.contains("arm") || osArch.contains("aarch") -> "arm32"
            osArch.contains("64") -> "x86_64"
            else -> "x86"
        }
        val normOs = when {
            osName.contains("win") -> "windows"
            osName.contains("mac") || osName.contains("darwin") -> "macos"
            else -> "linux"
        }
        val platformKey = "$normOs-$normArch"

        var bestCandidate: ResolvedReleaseAsset? = null
        var fatjarCandidate: ResolvedReleaseAsset? = null
        var firstArchiveCandidate: ResolvedReleaseAsset? = null
        var checksumsTxtUrl: String? = null
        var signatureUrl: String? = null

        val assets = releaseJson["assets"]?.jsonArray
        if (assets != null) {
            for (asset in assets) {
                val obj = asset.jsonObject
                val rawName = obj["name"]?.jsonPrimitive?.content ?: ""
                val name = rawName.lowercase()
                val url = obj["browser_download_url"]?.jsonPrimitive?.content ?: ""
                if (url.isBlank()) continue

                if (name == "checksums.txt") {
                    checksumsTxtUrl = url
                    continue
                }
                if (name == ReleaseSignature.SIGNATURE_ASSET) {
                    signatureUrl = url
                    continue
                }

                val isArchive = name.endsWith(".zip") || name.endsWith(".tar.gz") || name.endsWith(".tgz")
                if (!isArchive) continue

                val inlineDigest = UpdateValidator.normalizeSha256(obj["digest"]?.jsonPrimitive?.content)
                val candidate = ResolvedReleaseAsset(name = rawName, url = url, sha256 = inlineDigest)

                if (firstArchiveCandidate == null) {
                    firstArchiveCandidate = candidate
                }

                val matchesOs = name.contains(normOs) || (normOs == "windows" && name.contains("win")) || (normOs == "macos" && name.contains("mac"))
                val matchesArch = name.contains(normArch)
                val isExactPlatformMatch = name.contains(platformKey) || (matchesOs && matchesArch)

                if (isExactPlatformMatch && bestCandidate == null) {
                    bestCandidate = candidate
                } else if (!isNativeRuntime && (name.contains("fatjar") || name.contains("jar")) && fatjarCandidate == null) {
                    fatjarCandidate = candidate
                }
            }
        }

        val selected = bestCandidate ?: fatjarCandidate ?: firstArchiveCandidate ?: return null
        val resolvedSha256 = selected.sha256 ?: checksumsTxtUrl?.let { fetchChecksumForAsset(it, selected.name, httpClient) }

        log.info("[GistUpdate] Resolved download asset '${selected.name}' for platform '$platformKey': ${selected.url} (sha256 ${if (resolvedSha256 != null) "resolved" else "missing"})")
        return selected.copy(sha256 = resolvedSha256, checksumsUrl = checksumsTxtUrl, signatureUrl = signatureUrl)
    }

    private fun fetchChecksumForAsset(checksumsUrl: String, assetName: String, httpClient: HttpClient): String? {
        if (!isTrustedUpdateUrl(checksumsUrl)) {
            log.warn("[GistUpdate] Untrusted checksums.txt URL rejected: $checksumsUrl")
            return null
        }
        return try {
            val req = HttpRequest.newBuilder()
                .uri(URI.create(checksumsUrl))
                .header("User-Agent", "ObsidianScout-GistUpdater")
                .timeout(java.time.Duration.ofSeconds(15))
                .build()
            val res = httpClient.send(req, HttpResponse.BodyHandlers.ofString())
            if (res.statusCode() != 200) return null
            UpdateValidator.findChecksumForAsset(res.body(), assetName)
        } catch (e: Exception) {
            log.warn("[GistUpdate] Could not fetch checksums.txt: ${e.message}")
            null
        }
    }

    private fun mergeConfigs(srcRoot: File) {
        val srcConfig = File(srcRoot, "config")
        if (!srcConfig.exists() || !srcConfig.isDirectory) return
        val destConfig = File("config")
        destConfig.mkdirs()

        srcConfig.walkTopDown().filter { it.isFile }.forEach { srcFile ->
            val relPath = srcFile.relativeTo(srcConfig).path
            val userFile = File(destConfig, relPath)
            userFile.parentFile?.mkdirs()

            val isDefaultConfigFile = srcFile.name.startsWith("default-") || relPath.startsWith("defaults") || relPath.startsWith("defaults/") || relPath.startsWith("defaults\\")
            if (isDefaultConfigFile) {
                log.info("[GistUpdate] Updating default configuration file to latest from source: config/$relPath")
                srcFile.copyTo(userFile, overwrite = true)
            } else if (srcFile.name.endsWith(".json")) {
                if (userFile.exists() && userFile.length() > 0) {
                    try {
                        val userJson = lenientJson.parseToJsonElement(userFile.readText())
                        val defaultJson = lenientJson.parseToJsonElement(srcFile.readText())
                        var merged = deepMergeJson(userJson, defaultJson)

                        // Force current_version to use the new default value so the server knows it updated
                        if (srcFile.name == "app-config.json" && merged is JsonObject) {
                            val newVersionVal = defaultJson.jsonObject["current_version"]
                            if (newVersionVal != null) {
                                val mutableMap = merged.toMutableMap()
                                mutableMap["current_version"] = newVersionVal
                                merged = JsonObject(mutableMap)
                            }
                        }

                        val mergedText = prettyJson.encodeToString(JsonElement.serializer(), merged) + "\n"
                        SafeFileUtils.atomicWriteString(userFile, mergedText)
                        runCatching { SafeFileUtils.atomicWriteString(srcFile, mergedText, createBackup = false) }
                        log.info("[GistUpdate] Merged config/$relPath")
                    } catch (e: Exception) {
                        log.warn("[GistUpdate] Failed to merge config/$relPath, overwriting with default.")
                        srcFile.copyTo(userFile, overwrite = true)
                    }
                } else {
                    log.info("[GistUpdate] Adding new config config/$relPath")
                    srcFile.copyTo(userFile)
                }
            } else {
                if (userFile.exists()) {
                    srcFile.copyTo(File(destConfig, "$relPath.new"), overwrite = true)
                } else {
                    srcFile.copyTo(userFile)
                }
            }
        }
    }

    private fun unzipFile(archiveFile: File, destDir: File) {
        destDir.mkdirs()
        if (archiveFile.name.endsWith(".tar.gz") || archiveFile.name.endsWith(".tgz")) {
            val pb = ProcessBuilder("tar", "-xzf", archiveFile.absolutePath, "-C", destDir.absolutePath)
            val proc = pb.start()
            val exitCode = proc.waitFor()
            if (exitCode != 0) {
                throw IllegalStateException("tar extraction command failed with exit code $exitCode")
            }
        } else {
            ZipInputStream(archiveFile.inputStream().buffered()).use { zip ->
                var entry = zip.nextEntry
                while (entry != null) {
                    val entryName = entry.name.replace('\\', '/')
                    if (!UpdateValidator.isSafeZipPath(destDir, entryName)) {
                        throw IllegalArgumentException("Zip entry is outside target directory: $entryName")
                    }
                    val file = File(destDir, entryName)
                    if (entry.isDirectory) {
                        file.mkdirs()
                    } else {
                        file.parentFile?.mkdirs()
                        FileOutputStream(file).use { out -> zip.copyTo(out) }
                    }
                    zip.closeEntry()
                    entry = zip.nextEntry
                }
            }
        }
    }

    private fun deepMergeJson(user: JsonElement, default: JsonElement): JsonElement {
        if (user is JsonObject && default is JsonObject) {
            val map = mutableMapOf<String, JsonElement>()
            for ((key, defaultValue) in default) {
                val userValue = user[key]
                map[key] = if (userValue == null) defaultValue else deepMergeJson(userValue, defaultValue)
            }
            for ((key, userValue) in user) {
                if (!map.containsKey(key)) map[key] = userValue
            }
            return JsonObject(map)
        }
        return user
    }

    /**
     * Returns true if [candidate] is strictly newer than [current] using
     * numeric segment-by-segment comparison (supports N.N.N.N style versions).
     */
    private fun isNewerVersion(candidate: String, current: String): Boolean {
        val c = candidate.trimStart('v').split(".").mapNotNull { it.toIntOrNull() }
        val cur = current.trimStart('v').split(".").mapNotNull { it.toIntOrNull() }
        val maxLen = maxOf(c.size, cur.size)
        for (i in 0 until maxLen) {
            val cv = c.getOrElse(i) { 0 }
            val curv = cur.getOrElse(i) { 0 }
            if (cv > curv) return true
            if (cv < curv) return false
        }
        return false
    }
}
