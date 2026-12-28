package com.obsidianscout.config

import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.security.SecureRandom

private val consoleLog = org.slf4j.LoggerFactory.getLogger("com.obsidianscout.config.AppConfig")


@Serializable
data class AppConfig(
    val server: ServerConfig = ServerConfig(),
    val database: DatabaseConfig = DatabaseConfig(),
    val seed: SeedConfig = SeedConfig(),
    val vapid: VapidConfig = VapidConfig(),
    val site_url: String = DEFAULT_SITE_URL,
    val current_version: String = "0.7.9.3", // The version this server is running — update this on each release
    val gist_update: GistUpdateConfig = GistUpdateConfig(),
    val quorum_fallback: QuorumFallbackConfig = QuorumFallbackConfig(),
    val auto_backup: AutoBackupConfig = AutoBackupConfig(),
    val local_ai: LocalAiConfig = LocalAiConfig(),
    val redis: RedisConfig = RedisConfig(),
    val blob_storage: BlobStorageConfig = BlobStorageConfig(),
    val security: SecurityConfig = SecurityConfig(),
    val data_retention: DataRetentionConfig = DataRetentionConfig()
) {
    fun getEffectiveSiteUrl(): String {
        val trimmed = site_url.trim()
        val base = if (trimmed.isBlank()) DEFAULT_SITE_URL else trimmed
        val withScheme = if (!base.startsWith("http://") && !base.startsWith("https://")) {
            "https://$base"
        } else {
            base
        }
        return withScheme.removeSuffix("/")
    }

    companion object {
        const val DEFAULT_SITE_URL = "https://obsidianscout.com"

        /** The old default address, being retired. Configs still pointing at it are moved to [DEFAULT_SITE_URL] on load. */
        const val LEGACY_SITE_URL = "https://kotlin.obsidianscout.com"

        fun isLegacySiteUrl(url: String): Boolean {
            val normalized = url.trim().lowercase().removeSuffix("/").removePrefix("https://").removePrefix("http://")
            return normalized == LEGACY_SITE_URL.removePrefix("https://")
        }
    }
}

/**
 * Intrusion detection and response (com.obsidianscout.security). Runtime switches a superadmin can flip from Server
 * Insights (mode, automatic session revocation) live in the database; the values here are only their first defaults.
 */
@Serializable
data class SecurityConfig(
    val enabled: Boolean = true,
    /** "observe" logs and alerts but blocks nothing; "enforce" also blocks, challenges and protects accounts. */
    val mode: String = "observe",
    val watch_threshold: Int = 30,
    val challenge_threshold: Int = 60,
    val block_threshold: Int = 100,
    val score_half_life_minutes: Int = 15,
    /** Block length for the 1st, 2nd and 3rd+ block within 24 hours. Each is capped at 60 minutes, whatever is set here. */
    val block_minutes: List<Int> = listOf(5, 15, 60),
    val retention_days: Int = 90,
    val admin_action_retention_days: Int = 365,
    val auto_revoke_sessions: Boolean = false,
    val alert_email: Boolean = true,
    val alert_push: Boolean = true,
    val daily_digest: Boolean = true,
    val alert_cooldown_minutes: Int = 15,
    /** IPs or CIDR ranges never blocked automatically, merged with the allowlist kept in the database. */
    val allowlist: List<String> = emptyList(),
    val unblock_requests_enabled: Boolean = true,
    val unblock_requests_per_ip_per_day: Int = 3,
    val unblock_message_max_chars: Int = 500,
    /** Leading zero bits a proof-of-work answer needs; 16 takes a phone about a second. */
    val pow_difficulty_bits: Int = 16,
    /** Distinct API paths one client may request in a minute before it looks like scraping. */
    val scrape_paths_per_minute: Int = 400,
    /** Confirm self-declared search engine crawlers (Googlebot, Applebot, Bing...) by reverse DNS; verified ones are never blocked. */
    val verify_crawlers: Boolean = true,
    /**
     * Push and email superadmins about each high-severity event and each block (with the cooldown above). Off by
     * default: superadmins get the daily summary, one notice when blocks surge, and unblock requests.
     */
    val instant_alerts: Boolean = false,
    /** Notify superadmins of each unblock request (someone is waiting on them). */
    val alert_unblock_requests: Boolean = true,
    /** One notification when this many addresses are blocked within [surge_window_minutes]... */
    val surge_block_threshold: Int = 20,
    val surge_window_minutes: Int = 10,
    /** ...and at most one such notification per this many minutes. */
    val surge_cooldown_minutes: Int = 60,
    /** Local hour (0-23) the daily summary is sent at. */
    val digest_hour: Int = 8
)

@Serializable
data class QuorumFallbackConfig(
    val enabled: Boolean = false,
    val sqlite_file: String = "data/quorum_fallback.db",
    /** Each sync writes only changed rows; every 15 minutes one also compares full rows from every mirrored table. */
    val sync_interval_seconds: Long = 120L,
    val scouting_retention_days: Int = 7,
    val mirror_all_data: Boolean = false,
    val mirror_users: Boolean = true,
    val mirror_scouting: Boolean = true,
    val mirror_api_data: Boolean = true,
    val mirror_configs: Boolean = true,
    val mirror_alliances: Boolean = true,
    val mirror_chat: Boolean = true,
    val mirror_notifications_secrets: Boolean = true,
    val mirror_custom_analytics: Boolean = true
)

/** On-device AI model hosting. Models are only downloaded on boot when listed in [auto_install_tiers]. */
@Serializable
data class LocalAiConfig(
    /** Tier ids to download automatically at startup, e.g. ["lite", "gemma4e2b", "gemma4e4b"]. Default = ["lite", "gemma4e2b", "gemma4e4b"]. */
    val auto_install_tiers: List<String> = listOf("lite", "gemma4e2b", "gemma4e4b"),
    /** Installs are refused when they would leave less than this much free disk space. */
    val min_free_disk_mb: Long = 2048
)

@Serializable
data class RedisConfig(
    val enabled: Boolean = false,
    val host: String = "",
    val port: Int = 6379,
    val password: String = "",
    /** False runs Redis with no password, relying on it only listening on loopback and the Tailscale IP. */
    val require_password: Boolean = true,
    val max_memory_percent: Double = 0.40,
    val min_memory_mb: Long = 64L,
    val max_memory_mb: Long = 8192L
)

/**
 * Photos and attachments live in a SeaweedFS object store that every server downloads and runs itself
 * (like CockroachDB), instead of as base64 in database rows. Existing rows are moved over automatically.
 */
@Serializable
data class BlobStorageConfig(
    val enabled: Boolean = true,
    /** SeaweedFS release downloaded from github.com/seaweedfs/seaweedfs. */
    val seaweed_version: String = "4.48",
    /** gRPC listens on each port + 10000, which SeaweedFS assumes when nodes find each other. */
    val master_port: Int = 9333,
    val volume_port: Int = 9340,
    /** Where blobs go when SeaweedFS can't run on this machine (and where local-only servers keep them). */
    val local_directory: String = "data/blobs",
    /** Move existing base64 rows out of the database in the background. */
    val migrate_existing: Boolean = true,
    /** Rows moved per batch; each batch is its own short transaction. */
    val migration_batch_size: Int = 50
)

/**
 * How many days personal data is kept (com.obsidianscout.db.DataRetentionService). 0 keeps that kind of data. The privacy
 * policy (static/privacy.html, section 10) states these limits, so change both together.
 */
@Serializable
data class DataRetentionConfig(
    val enabled: Boolean = true,
    val chat_days: Int = 365,
    /** Counted from when the report was closed, or was made if nobody closed it. */
    val chat_report_days: Int = 5 * 365,
    /** Error reports, and server log files since they were last written to. */
    val error_log_days: Int = 90,
    /** Who opened a shared link. */
    val link_visit_days: Int = 90,
    /** Scouting entries stay, but lose the scout's name. */
    val scout_name_days: Int = 2 * 365,
    val inactive_account_days: Int = 2 * 365,
    /** How long before that the person is warned. */
    val inactive_warning_days: Int = 30,
    /** On a server's first run, superadmins are told what will go this long before anything is deleted. */
    val first_run_notice_days: Int = 7
)

@Serializable
data class AutoBackupConfig(
    val enabled: Boolean = false,
    val target_time_utc: String = "02:54",
    val retention_days: Int = 30,
    val storage_directory: String = "data/snapshots"
)

@Serializable
data class GistUpdateConfig(
    val enabled: Boolean = false,
    val gist_url: String = "https://gist.githubusercontent.com/steveandjeff999/41b76376d064a6893ff2644b04447d9f/raw/Public-Version.json",
    val check_interval_minutes: Long = 10
)

@Serializable
data class ServerConfig(
    val host: String = "0.0.0.0",
    val port: Int = 8080,
    val sessionSecret: String = "",
    val cookieSecure: Boolean = false,
    val https: HttpsConfig = HttpsConfig(),
    val logging: Boolean = false,
    /** Advertise the server on the LAN as <hostname>.local over multicast DNS. */
    val mdns: MdnsConfig = MdnsConfig()
)

@Serializable
data class MdnsConfig(
    val enabled: Boolean = true,
    /** Bare name without ".local"; clients reach the server at http://<hostname>.local:<port>. */
    val hostname: String = "obsidianscout"
)

@Serializable
data class HttpsConfig(
    val enabled: Boolean = false,
    val port: Int = 8443,
    val keystorePath: String = "config/obsidianscout.jks",
    val keystorePassword: String = "",
    val keyAlias: String = "obsidianscout",
    val additionalSans: List<String> = emptyList()
)

/** Only the section matching [type] is used, and each section is complete: nothing is shared between them. */
@Serializable
data class DatabaseConfig(
    /**
     * Database engine type.
     * Supported options:
     *   - "sqlite": Embedded SQLite local file (default for single-node standalone deployments)
     *   - "postgres": External or remote PostgreSQL server / cluster
     *   - "cockroach": External or remote CockroachDB cluster (uses PostgreSQL wire protocol on port 26257)
     */
    val type: String = "sqlite",
    val sqlite: SqliteConfig = SqliteConfig(),
    val postgres: PostgresConfig = PostgresConfig(),
    val cockroach: CockroachConfig = CockroachConfig()
)

@Serializable
data class SqliteConfig(
    val file: String = "data/obsidianscout.db",
    val synchronous: String = "FULL" // "FULL" ensures zero committed transaction loss on abrupt power loss; "NORMAL" is slightly faster
)

@Serializable
data class PostgresConfig(
    val host: String = "localhost",
    val port: Int = 5432,
    val database: String = "obsidianscoutjava",
    val user: String = "postgres",
    val password: String = "postgres",
    val ssl: Boolean = false,
    /** Optional connection string; when set, it replaces the host, port, database and ssl above (e.g. "jdbc:postgresql://localhost:5432/obsidianscoutjava?sslmode=disable") */
    val url: String = ""
)

/** Used to connect to a CockroachDB directly, or, with [cluster] filled in, to run this server as one node of a cluster. */
@Serializable
data class CockroachConfig(
    val host: String = "localhost",
    val port: Int = 26257,
    val database: String = "obsidianscoutjava",
    /** The login, in both modes. A cluster with user "root" and no password runs without encryption or passwords. */
    val user: String = "root",
    val password: String = "",
    val ssl: Boolean = false,
    /**
     * Install and run a single-node CockroachDB on this machine when nothing is listening on localhost. Off by default:
     * it creates a new, empty database. It has no password, so it needs host "localhost", user "root" and no password.
     */
    val auto_start: Boolean = false,
    /** Optional connection string; when set, it replaces the host, port, database and ssl above (e.g. "jdbc:postgresql://remote-host:26257/obsidianscoutjava?sslmode=require") */
    val url: String = "",
    val cluster: CockroachClusterConfig = CockroachClusterConfig()
) {
    companion object {
        /** The app's login on a cluster that has a password but no user name of its own. */
        const val CLUSTER_APP_USER = "obsidianscout"
    }
}

/**
 * Setting [google_sheet_url] turns cluster mode on: ObsidianScout installs and runs CockroachDB here and finds the other
 * servers through the sheet. Host, database, ssl, url and auto_start above are then not used.
 */
@Serializable
data class CockroachClusterConfig(
    val google_sheet_url: String = "",
    val google_sheet_password: String = ""
)

@Serializable
data class SeedConfig(
    val adminUsername: String = "superadmin",
    val adminTeamNumber: Int = 0,
    /** The password the first superadmin is created with. Blank: a random one is generated and saved here. */
    val adminPassword: String = ""
)

@Serializable
data class VapidConfig(
    val publicKey: String = "",
    val privateKey: String = "",
    val subject: String = "mailto:admin@obsidianscout.com"
)

object AppConfigLoader {
    private val defaultPath = Paths.get("config", "app-config.json")

    /** Placeholders shipped by older releases; like a blank value, they mean the secret has never been set. */
    private val DEFAULT_SECRET_VALUES = setOf("change-me", "changeme")

    @Volatile
    private var cachedConfig: AppConfig? = null

    fun load(path: Path = defaultPath, forceReload: Boolean = false): AppConfig {
        if (!forceReload && path == defaultPath && cachedConfig != null) {
            return cachedConfig!!
        }
        return synchronized(this) {
            if (!forceReload && path == defaultPath && cachedConfig != null) {
                return@synchronized cachedConfig!!
            }
            if (!Files.exists(path)) {
                path.parent?.let { Files.createDirectories(it) }
                val defaultText = JsonSupport.json.encodeToString(AppConfig())
                com.obsidianscout.utils.SafeFileUtils.atomicWriteString(path, defaultText)
            }
            
            val text = com.obsidianscout.utils.SafeFileUtils.safeReadStringWithBackupFallback(path) { str ->
                try {
                    parse(str)
                    true
                } catch (e: Exception) {
                    false
                }
            } ?: run {
                consoleLog.error("[AppConfigLoader] Primary config and backup corrupted or unreadable. Generating safe defaults...")
                val defaultText = JsonSupport.json.encodeToString(AppConfig())
                com.obsidianscout.utils.SafeFileUtils.atomicWriteString(path, defaultText)
                defaultText
            }

            var config = parse(text)

            // Generated secrets live in a separate, git-ignored secrets.json next to this file.
            // Real values found in app-config.json (older installs, operator edits, other writers)
            // take precedence and are moved into secrets.json below.
            val (storedSecrets, secretsReadable) = readStoredSecrets(path)
            val fileHadSecrets = hasRealSecrets(config)
            config = withSecrets(config, mergeSecrets(config, storedSecrets))

            // If the configuration file is missing the new fields, write them back to disk.
            var needsWrite = false
            if (ConfigUpgrade.isOldFormat(text)) {
                keepOldFormatCopy(path, text)
                needsWrite = true
            }
            if (!text.contains("site_url")) {
                needsWrite = true
            }
            // kotlin.obsidianscout.com was the shipped default and got written into every config; move it to the new address.
            if (AppConfig.isLegacySiteUrl(config.site_url)) {
                consoleLog.info("[AppConfigLoader] Moving site_url from ${config.site_url} to ${AppConfig.DEFAULT_SITE_URL}.")
                config = config.copy(site_url = AppConfig.DEFAULT_SITE_URL)
                needsWrite = true
            }
            if (!text.contains("quorum_fallback")) {
                needsWrite = true
            }
            if (!text.contains("auto_backup")) {
                needsWrite = true
            }
            // Auto-rotate any secrets that are still at their shipped default values.
            config = autoRotateSecrets(config, allowKeystoreDelete = (path == defaultPath && secretsReadable))

            val finalSecrets = secretsOf(config)
            val secretsPersisted = if (secretsReadable && finalSecrets != storedSecrets) {
                try {
                    writeStoredSecrets(path, finalSecrets)
                    true
                } catch (e: Exception) {
                    consoleLog.error("[AppConfigLoader] Failed to write ${secretsPathFor(path)}: ${e.message}. Leaving secrets in ${path.fileName}.")
                    false
                }
            } else true

            if (needsWrite || (fileHadSecrets && secretsPersisted)) {
                val toWrite = if (secretsPersisted) stripSecrets(config) else config
                com.obsidianscout.utils.SafeFileUtils.atomicWriteString(path, JsonSupport.json.encodeToString(toWrite))
            }
            if (secretsPersisted) {
                scrubSecretsFromBackup(path, config)
            }

            if (path == defaultPath) {
                cachedConfig = config
            }
            config
        }
    }

    /** Reads app-config.json text, converting files from older releases. Throws if it isn't a valid config. */
    fun parse(text: String): AppConfig = JsonSupport.json.decodeFromString<AppConfig>(ConfigUpgrade.upgrade(text))

    /** Where the original of a converted config is kept, for going back to an older release by hand. */
    fun oldFormatCopyPathFor(path: Path): Path = path.resolveSibling("app-config.old-format.json")

    /** Keeps [text] before it is converted, without the secrets that live in secrets.json. */
    private fun keepOldFormatCopy(path: Path, text: String) {
        val copyPath = oldFormatCopyPathFor(path)
        try {
            var root = JsonSupport.json.parseToJsonElement(text) as JsonObject
            fun JsonObject.with(key: String, value: String) =
                if (key in this) JsonObject(this + (key to JsonPrimitive(value))) else this
            (root["server"] as? JsonObject)?.let { server ->
                var cleaned = server.with("sessionSecret", SECRET_PLACEHOLDER)
                (server["https"] as? JsonObject)?.let { cleaned = JsonObject(cleaned + ("https" to it.with("keystorePassword", SECRET_PLACEHOLDER))) }
                root = JsonObject(root + ("server" to cleaned))
            }
            (root["vapid"] as? JsonObject)?.let {
                root = JsonObject(root + ("vapid" to it.with("publicKey", "").with("privateKey", "")))
            }
            com.obsidianscout.utils.SafeFileUtils.atomicWriteString(
                copyPath, JsonSupport.json.encodeToString(JsonObject.serializer(), root), createBackup = false
            )
            consoleLog.info("[AppConfigLoader] Converted ${path.fileName} to the new layout: each database type now has its own section. The original is in $copyPath.")
        } catch (e: Exception) {
            consoleLog.warn("[AppConfigLoader] Could not keep a copy of the old config at $copyPath: ${e.message}")
        }
    }

    fun updateCache(config: AppConfig) {
        cachedConfig = config
    }

    fun saveAutoBackupConfig(newConfig: AutoBackupConfig, path: Path = defaultPath) {
        synchronized(this) {
            try {
                val current = load(path, forceReload = true)
                val updated = current.copy(auto_backup = newConfig)
                val updatedText = JsonSupport.json.encodeToString(stripSecrets(updated))
                com.obsidianscout.utils.SafeFileUtils.atomicWriteString(path, updatedText)
                if (path == defaultPath) {
                    cachedConfig = updated
                }
                consoleLog.info("[ObsidianScout] Saved updated auto backup configuration to ${path.toAbsolutePath()}")
            } catch (e: Exception) {
                consoleLog.error("[ObsidianScout] Warning: Failed to save auto backup configuration: ${e.message}")
            }
        }
    }

    /** Writes the CockroachDB login (database.cockroach.user / password); a blank [user] means root. Returns the saved config, or null if the write failed. */
    fun saveDbCredentials(user: String, password: String, path: Path = defaultPath): AppConfig? {
        synchronized(this) {
            return try {
                val current = load(path, forceReload = true)
                val updated = current.copy(
                    database = current.database.copy(
                        cockroach = current.database.cockroach.copy(user = user.ifBlank { "root" }, password = password)
                    )
                )
                com.obsidianscout.utils.SafeFileUtils.atomicWriteString(path, JsonSupport.json.encodeToString(stripSecrets(updated)))
                if (path == defaultPath) {
                    cachedConfig = updated
                }
                consoleLog.info("[ObsidianScout] Saved database credentials to ${path.toAbsolutePath()}")
                updated
            } catch (e: Exception) {
                consoleLog.error("[ObsidianScout] Warning: Failed to save database credentials: ${e.message}")
                null
            }
        }
    }

    /** Writes the generated password of the first superadmin. Returns false if the write failed. */
    fun saveSeedPassword(password: String, path: Path = defaultPath): Boolean = synchronized(this) {
        try {
            val current = load(path, forceReload = true)
            val updated = current.copy(seed = current.seed.copy(adminPassword = password))
            com.obsidianscout.utils.SafeFileUtils.atomicWriteString(path, JsonSupport.json.encodeToString(stripSecrets(updated)))
            if (path == defaultPath) {
                cachedConfig = updated
            }
            true
        } catch (e: Exception) {
            consoleLog.error("[ObsidianScout] Warning: Failed to save the generated superadmin password: ${e.message}")
            false
        }
    }

    /** Writes [newConfig] as the redis section of app-config.json. Returns the saved config, or null if the write failed. */
    fun saveRedisConfig(newConfig: RedisConfig, path: Path = defaultPath): AppConfig? {
        synchronized(this) {
            return try {
                val current = load(path, forceReload = true)
                val updated = current.copy(redis = newConfig)
                val updatedText = JsonSupport.json.encodeToString(stripSecrets(updated))
                com.obsidianscout.utils.SafeFileUtils.atomicWriteString(path, updatedText)
                if (path == defaultPath) {
                    cachedConfig = updated
                }
                consoleLog.info("[ObsidianScout] Saved updated Redis configuration to ${path.toAbsolutePath()}")
                updated
            } catch (e: Exception) {
                consoleLog.error("[ObsidianScout] Warning: Failed to save Redis configuration: ${e.message}")
                null
            }
        }
    }

    /** The generated secrets, stored outside the version-controlled app-config.json. */
    @Serializable
    data class StoredSecrets(
        val sessionSecret: String = "",
        val keystorePassword: String = "",
        val vapidPublicKey: String = "",
        val vapidPrivateKey: String = ""
    )

    /** What app-config.json holds in place of a secret that is kept in secrets.json. */
    private const val SECRET_PLACEHOLDER = ""

    fun secretsPathFor(path: Path): Path = path.resolveSibling("secrets.json")

    private fun isPlaceholder(value: String) = value.isBlank() || value in DEFAULT_SECRET_VALUES

    private fun readStoredSecrets(path: Path): Pair<StoredSecrets, Boolean> {
        val secretsPath = secretsPathFor(path)
        if (!Files.exists(secretsPath)) return StoredSecrets() to true
        return try {
            JsonSupport.json.decodeFromString<StoredSecrets>(Files.readString(secretsPath)) to true
        } catch (e: Exception) {
            consoleLog.warn("[AppConfigLoader] Could not read $secretsPath: ${e.message}")
            StoredSecrets() to false
        }
    }

    private fun writeStoredSecrets(path: Path, secrets: StoredSecrets) {
        val secretsPath = secretsPathFor(path)
        secretsPath.parent?.let { Files.createDirectories(it) }
        com.obsidianscout.utils.SafeFileUtils.atomicWriteString(secretsPath, JsonSupport.json.encodeToString(secrets))
    }

    private fun hasRealSecrets(config: AppConfig): Boolean =
        !isPlaceholder(config.server.sessionSecret) ||
            !isPlaceholder(config.server.https.keystorePassword) ||
            config.vapid.privateKey.isNotBlank()

    private fun secretsOf(config: AppConfig) = StoredSecrets(
        sessionSecret = config.server.sessionSecret,
        keystorePassword = config.server.https.keystorePassword,
        vapidPublicKey = config.vapid.publicKey,
        vapidPrivateKey = config.vapid.privateKey
    )

    private fun mergeSecrets(config: AppConfig, stored: StoredSecrets): StoredSecrets {
        val fileHasVapid = config.vapid.publicKey.isNotBlank() && config.vapid.privateKey.isNotBlank()
        return StoredSecrets(
            sessionSecret = config.server.sessionSecret.takeUnless { isPlaceholder(it) } ?: stored.sessionSecret,
            keystorePassword = config.server.https.keystorePassword.takeUnless { isPlaceholder(it) } ?: stored.keystorePassword,
            vapidPublicKey = if (fileHasVapid) config.vapid.publicKey else stored.vapidPublicKey,
            vapidPrivateKey = if (fileHasVapid) config.vapid.privateKey else stored.vapidPrivateKey
        )
    }

    private fun withSecrets(config: AppConfig, secrets: StoredSecrets): AppConfig = config.copy(
        server = config.server.copy(
            sessionSecret = secrets.sessionSecret,
            https = config.server.https.copy(keystorePassword = secrets.keystorePassword)
        ),
        vapid = config.vapid.copy(publicKey = secrets.vapidPublicKey, privateKey = secrets.vapidPrivateKey)
    )

    /**
     * Atomic writes keep the previous file as app-config.json.bak, which is also version
     * controlled. If that backup still holds real secrets (from before they were moved to
     * secrets.json), replace it with the current secret-free config.
     */
    private fun scrubSecretsFromBackup(path: Path, config: AppConfig) {
        val backupPath = com.obsidianscout.utils.SafeFileUtils.getBackupPath(path)
        if (!Files.exists(backupPath)) return
        try {
            val backupConfig = parse(Files.readString(backupPath))
            if (hasRealSecrets(backupConfig)) {
                com.obsidianscout.utils.SafeFileUtils.atomicWriteString(
                    backupPath,
                    JsonSupport.json.encodeToString(stripSecrets(config)),
                    createBackup = false
                )
            }
        } catch (e: Exception) {
            consoleLog.warn("[AppConfigLoader] Could not check $backupPath for secrets: ${e.message}")
        }
    }

    /** Copy of [config] safe to write to the version-controlled app-config.json. */
    fun stripSecrets(config: AppConfig): AppConfig =
        withSecrets(config, StoredSecrets(SECRET_PLACEHOLDER, SECRET_PLACEHOLDER, "", ""))

    /**
     * Checks each secret field. If it is still set to a known default placeholder,
     * replaces it with a cryptographically random value. The caller persists the
     * result to secrets.json so the same secret is reused on subsequent startups.
     */
    private fun autoRotateSecrets(config: AppConfig, allowKeystoreDelete: Boolean = true): AppConfig {
        var changed = false
        var keystorePasswordRotated = false

        val sessionSecret = if (config.server.sessionSecret.isBlank() || config.server.sessionSecret in DEFAULT_SECRET_VALUES) {
            changed = true
            generateSecret()
        } else config.server.sessionSecret

        val keystorePassword = if (config.server.https.keystorePassword.isBlank() || config.server.https.keystorePassword in DEFAULT_SECRET_VALUES) {
            changed = true
            keystorePasswordRotated = true
            generateSecret()
        } else config.server.https.keystorePassword

        val (vapidPublicKey, vapidPrivateKey) = if (config.vapid.publicKey.isBlank() || config.vapid.privateKey.isBlank()) {
            changed = true
            val keys = com.obsidianscout.utils.VapidKeyGenerator.generate()
            Pair(keys.publicKey, keys.privateKey)
        } else {
            Pair(config.vapid.publicKey, config.vapid.privateKey)
        }

        // The admin password is not handled here: AuthService generates one only when it creates the account.

        if (!changed) return config

        // If the keystore password changed, delete the existing keystore file so it is
        // regenerated fresh with the new password. Without this the server crashes
        // trying to open the old file with a mismatched key.
        if (keystorePasswordRotated && allowKeystoreDelete) {
            val keystoreFile = File(config.server.https.keystorePath)
            if (keystoreFile.exists()) {
                keystoreFile.delete()
                consoleLog.info("[ObsidianScout] Deleted old keystore (${keystoreFile.path}) — it will be regenerated with the new password.")
            }
        }

        val updated = config.copy(
            server = config.server.copy(
                sessionSecret = sessionSecret,
                https = config.server.https.copy(
                    keystorePassword = keystorePassword
                )
            ),
            vapid = config.vapid.copy(
                publicKey = vapidPublicKey,
                privateKey = vapidPrivateKey
            )
        )

        consoleLog.info("[ObsidianScout] Default secrets or VAPID keys detected — auto-generated secure values (stored in config/secrets.json).")

        return updated
    }

    /**
     * Persists updated session secret and VAPID keys to config/secrets.json (not app-config.json).
     */
    fun saveSecretUpdates(
        sessionSecret: String,
        vapidPublicKey: String,
        vapidPrivateKey: String,
        path: Path = defaultPath
    ) {
        synchronized(this) {
            try {
                val current = load(path)
                val updated = current.copy(
                    server = current.server.copy(sessionSecret = sessionSecret),
                    vapid = current.vapid.copy(
                        publicKey = vapidPublicKey,
                        privateKey = vapidPrivateKey
                    )
                )
                writeStoredSecrets(path, secretsOf(updated))
                if (path == defaultPath) {
                    cachedConfig = updated
                }
                consoleLog.info("[ObsidianScout] Synchronized updated cluster secrets (Session & VAPID) to ${secretsPathFor(path).toAbsolutePath()}")
            } catch (e: Exception) {
                consoleLog.error("[ObsidianScout] Warning: Failed to save cluster secrets to config file: ${e.message}")
            }
        }
    }

    /** Generates a cryptographically secure 32-byte random hex string. */
    fun generateSecret(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }
}
