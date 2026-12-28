package com.obsidianscout.db.orchestration

import com.obsidianscout.admin.ActionResultResponse
import com.obsidianscout.admin.ClusterManagementService
import com.obsidianscout.admin.ServerLogService
import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.AppConfigLoader
import com.obsidianscout.config.JsonSupport
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import java.io.File
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.time.Duration

@Serializable
data class DbSecurityPrepareRequest(val caCrt: String, val caKey: String)

@Serializable
data class DbSecurityCommitRequest(val user: String, val password: String, val delayMs: Long)

@Serializable
data class DbSecurityCaPayload(
    val caCrt: String,
    val caKey: String,
    /** The CA cert that matches caKey, when caCrt is a bundle of several (during and after a CA rotation). */
    val caSigningCrt: String? = null
)

@Serializable
data class CaRotateTrustRequest(val caCrt: String, val caKey: String, val delayMs: Long)

@Serializable
data class DbSecurityNodeStatus(
    val ip: String,
    val reachable: Boolean,
    /** "secure", "insecure" or "unknown" (node unreachable). */
    val mode: String,
    val dbUser: String = "",
    val hasSharedCa: Boolean = false,
    val canRollback: Boolean = false,
    val lastChange: String? = null,
    val nodeCertExpires: String? = null,
    /** When the CA that signs this node's certificates expires. */
    val caExpires: String? = null,
    val signingCaFingerprint: String? = null,
    /** Set while a CA rotation is under way: the new CA this node has been told to trust. */
    val caNextFingerprint: String? = null,
    /** The CAs the running CockroachDB has loaded (changes on reload or restart). */
    val loadedCaFingerprints: List<String> = emptyList(),
    val error: String? = null
)

/** What this node keeps so a switch to secure mode can be undone. */
@Serializable
private data class RollbackRecord(
    val previousUser: String,
    val previousPassword: String,
    /** Folder name (inside .cockroach) the old certs were moved to, if there were any. */
    val previousCertsBackup: String? = null,
    val switchedAt: Long
)

/**
 * Switches the whole CockroachDB cluster between insecure mode and secure mode (TLS, a shared CA, and a
 * password-protected app user), and back.
 *
 * Secure and insecure nodes can't talk to each other, so the switch can't roll through nodes one at a time. It runs in
 * two phases: every node first prepares certificates signed by one new shared CA in a staging folder, without
 * touching anything that is running. Only if every node succeeds does each one swap the certs in, save the new
 * credentials to app-config.json and restart at the same moment. If any node fails to prepare, every node throws its
 * staging away and nothing changes.
 */
object CockroachSecurityService {
    private const val APP_DB_USER = "obsidianscout"
    private const val RESTART_DELAY_MS = 5_000L
    private const val LOG_SOURCE = "CockroachSecurity"

    private val rootDir get() = CockroachOrchestrator.resolveRootDir()
    private val certsDir get() = File(rootDir, "certs")
    private val stagingDir get() = File(rootDir, "certs-staging")
    private val rollbackFile get() = File(rootDir, "security-rollback.json")

    private fun isLocalSecure() = AppConfigLoader.load(forceReload = true).let(::isSecure)

    /** A login used to connect to someone else's CockroachDB directly doesn't make this a secure cluster node. */
    private fun isSecure(config: AppConfig) =
        config.database.cockroach.cluster.google_sheet_url.isNotBlank() && !CockroachOrchestrator.resolveAutonomousAuth(config).third

    // ---------------------------------------------------------------- certificates

    sealed class CaLookup {
        data class Found(val caCrt: String, val caKey: String, val fromIp: String, val caSigningCrt: String? = null) : CaLookup()
        /** Every peer answered and none has a CA (or there are no peers). */
        object NoneExists : CaLookup()
        data class Unreachable(val ips: List<String>) : CaLookup()
        /** A peer has it but is waiting for a super admin to accept this server. */
        data class Pending(val ips: List<String>) : CaLookup()
        data class Rejected(val byIp: String) : CaLookup()
    }

    /** Asks [peerIps] for the cluster's shared CA. */
    fun fetchCaFromPeers(peerIps: List<String>): CaLookup {
        val appPort = AppConfigLoader.load().server.port
        val unreachable = mutableListOf<String>()
        val pending = mutableListOf<String>()
        for (ip in peerIps.distinct()) {
            try {
                val req = ClusterManagementService.buildSignedClusterRequest("http://$ip:$appPort$LOCAL_PATH/ca", "GET")
                    .timeout(Duration.ofSeconds(5)).GET().build()
                val resp = ClusterManagementService.sendClusterRequest(req)
                when (resp.statusCode()) {
                    200 -> {
                        val ca = JsonSupport.json.decodeFromString(DbSecurityCaPayload.serializer(), resp.body())
                        return CaLookup.Found(ca.caCrt, ca.caKey, ip, ca.caSigningCrt)
                    }
                    404 -> {}
                    202 -> pending += ip
                    403 -> return CaLookup.Rejected(ip)
                    else -> unreachable += ip
                }
            } catch (e: Exception) {
                unreachable += ip
            }
        }
        return when {
            pending.isNotEmpty() -> CaLookup.Pending(pending)
            unreachable.isEmpty() -> CaLookup.NoneExists
            else -> CaLookup.Unreachable(unreachable)
        }
    }

    // ---------------------------------------------------------------- join approval

    sealed class CaAnswer {
        data class Granted(val ca: DbSecurityCaPayload) : CaAnswer()
        object NoCa : CaAnswer()
        object AwaitingApproval : CaAnswer()
        object Rejected : CaAnswer()
    }

    /**
     * Decides whether a server asking for the CA gets it. A server the cluster already knows (it is in CockroachDB's
     * gossip, so it was a member before and only lost its certs) gets it straight away. Any other server is recorded
     * as a join request, visible on every node, and only gets the CA once a super admin accepts it.
     */
    fun answerCaRequest(requesterIp: String): CaAnswer {
        val ca = localCa() ?: return CaAnswer.NoCa
        if (requesterIp in knownMemberIps()) return CaAnswer.Granted(ca)
        return when (joinRequestStatus(requesterIp)) {
            "approved" -> CaAnswer.Granted(ca)
            "rejected" -> CaAnswer.Rejected
            null -> {
                recordJoinRequest(requesterIp)
                ServerLogService.appendLog("WARN", LOG_SOURCE, "New server $requesterIp asked to join the secure cluster; waiting for a super admin to accept it.")
                CaAnswer.AwaitingApproval
            }
            else -> CaAnswer.AwaitingApproval
        }
    }

    @Serializable
    data class JoinRequest(val ip: String, val status: String, val requestedAt: String, val decidedAt: String? = null, val decidedBy: String? = null)

    private fun <T> withDb(block: (java.sql.Connection) -> T): T {
        val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: throw IllegalStateException("Database is not connected.")
        return ds.connection.use { c ->
            c.createStatement().use {
                it.execute("""CREATE TABLE IF NOT EXISTS cluster_join_requests (
                    ip STRING PRIMARY KEY, status STRING NOT NULL, requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    decided_at TIMESTAMPTZ, decided_by STRING)""")
            }
            block(c)
        }
    }

    private fun knownMemberIps(): Set<String> = try {
        withDb { c ->
            c.createStatement().use { st ->
                try { st.execute("SET allow_unsafe_internals = true") } catch (_: Exception) {}
                st.executeQuery("SELECT address FROM crdb_internal.gossip_nodes").use { rs ->
                    buildSet { while (rs.next()) add(rs.getString(1).substringBeforeLast(":")) }
                }
            }
        }
    } catch (e: Exception) {
        emptySet()
    }

    private fun joinRequestStatus(ip: String): String? = withDb { c ->
        c.prepareStatement("SELECT status FROM cluster_join_requests WHERE ip = ?").use { ps ->
            ps.setString(1, ip)
            ps.executeQuery().use { rs -> if (rs.next()) rs.getString(1) else null }
        }
    }

    private fun recordJoinRequest(ip: String) = withDb { c ->
        c.prepareStatement("INSERT INTO cluster_join_requests (ip, status) VALUES (?, 'pending') ON CONFLICT (ip) DO NOTHING").use { ps ->
            ps.setString(1, ip); ps.executeUpdate()
        }
    }

    fun listJoinRequests(): List<JoinRequest> = try {
        withDb { c ->
            c.createStatement().use { st ->
                st.executeQuery("SELECT ip, status, requested_at, decided_at, decided_by FROM cluster_join_requests ORDER BY requested_at DESC").use { rs ->
                    buildList {
                        while (rs.next()) add(JoinRequest(rs.getString(1), rs.getString(2), rs.getTimestamp(3).toInstant().toString(),
                            rs.getTimestamp(4)?.toInstant()?.toString(), rs.getString(5)))
                    }
                }
            }
        }
    } catch (e: Exception) {
        emptyList()
    }

    /** [decision] is "approved", "rejected", or "forget" (removes it, so the server may ask again). */
    fun decideJoinRequest(ip: String, decision: String, decidedBy: String): ActionResultResponse {
        val localIp = ClusterManagementService.getLocalTailscaleIp()
        return try {
            val changed = withDb { c ->
                if (decision == "forget") {
                    c.prepareStatement("DELETE FROM cluster_join_requests WHERE ip = ?").use { it.setString(1, ip); it.executeUpdate() }
                } else {
                    require(decision == "approved" || decision == "rejected") { "Unknown decision." }
                    c.prepareStatement("UPDATE cluster_join_requests SET status = ?, decided_at = now(), decided_by = ? WHERE ip = ?").use {
                        it.setString(1, decision); it.setString(2, decidedBy); it.setString(3, ip); it.executeUpdate()
                    }
                }
            }
            if (changed == 0) return ActionResultResponse(false, "No join request from $ip.", localIp)
            ServerLogService.appendLog("WARN", LOG_SOURCE, "Join request from $ip: $decision by $decidedBy.")
            val msg = when (decision) {
                "approved" -> "Accepted $ip. It gets the certificates on its next try, within a few seconds."
                "rejected" -> "Rejected $ip. It stops trying and won't start its database."
                else -> "Forgot $ip. It will show up again if it asks."
            }
            ActionResultResponse(true, msg, localIp)
        } catch (e: Exception) {
            ActionResultResponse(false, "Could not update the join request: ${e.message}", localIp)
        }
    }

    /** This node's CA, if it runs in secure mode. Only ever sent to signed cluster requests and super admins. */
    fun localCa(): DbSecurityCaPayload? {
        if (!isLocalSecure()) return null
        val crt = File(certsDir, "ca.crt")
        val key = File(certsDir, "ca.key")
        if (!crt.exists() || !key.exists()) return null
        val signing = File(certsDir, "ca-signing.crt").takeIf { it.exists() }?.readText()
        return DbSecurityCaPayload(crt.readText(), key.readText(), signing)
    }

    /**
     * Creates this node's certificate (for its Tailscale IP and localhost) and root's client certificate with
     * the PKCS#8 key the JDBC driver needs, wherever they are missing, lack the current IP, are close to expiring,
     * or [force] is set. They are signed in a scratch folder holding only the CA that matches [caKey], because
     * [dir]'s ca.crt can be a bundle of an old and a new CA during a rotation.
     */
    fun ensureNodeAndRootCerts(binary: File, dir: File, caKey: File, nodeIp: String, force: Boolean = false, run: (List<String>) -> Int) {
        val nodeCrt = File(dir, "node.crt")
        val rootCrt = File(dir, "client.root.crt")
        val needNode = force || !nodeCrt.exists() || nodeIp !in certIps(nodeCrt) || expiresSoon(nodeCrt)
        val needRoot = force || !rootCrt.exists() || !File(dir, "client.root.key.pk8").exists() || expiresSoon(rootCrt)
        if (!needNode && !needRoot) return
        val work = File(dir.absoluteFile.parentFile, "certs-sign-${System.nanoTime()}")
        try {
            work.mkdirs()
            File(work, "ca.crt").writeText(signingCaPem(dir))
            val args = listOf("--certs-dir=${work.absolutePath}", "--ca-key=${caKey.absolutePath}", "--overwrite")
            val base = listOf(binary.absolutePath, "cert")
            if (needNode) run(base + listOf("create-node", nodeIp, "localhost", "127.0.0.1") + args)
            if (needRoot) run(base + listOf("create-client", "root", "--also-generate-pkcs8-key") + args)
            work.listFiles()?.filter { it.name != "ca.crt" }?.forEach { f ->
                f.copyTo(File(dir, f.name), overwrite = true)
                if (f.name.endsWith(".key") || f.name.endsWith(".pk8")) restrictToOwner(File(dir, f.name))
            }
        } finally {
            work.deleteRecursively()
        }
    }

    // ---------------------------------------------------------------- PEM helpers

    private fun parseCerts(pem: String): List<X509Certificate> = try {
        CertificateFactory.getInstance("X.509").generateCertificates(pem.byteInputStream()).map { it as X509Certificate }
    } catch (e: Exception) {
        emptyList()
    }

    private fun fileCerts(f: File) = if (f.exists()) parseCerts(f.readText()) else emptyList()

    fun fingerprint(cert: X509Certificate): String =
        java.security.MessageDigest.getInstance("SHA-256").digest(cert.encoded).joinToString("") { "%02x".format(it) }

    private fun toPem(cert: X509Certificate): String =
        "-----BEGIN CERTIFICATE-----\n" + java.util.Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(cert.encoded) + "\n-----END CERTIFICATE-----\n"

    /** The CA that matches ca.key: ca-signing.crt after a rotation, else the only cert in ca.crt. */
    private fun signingCaPem(dir: File): String =
        File(dir, "ca-signing.crt").takeIf { it.exists() }?.readText() ?: fileCerts(File(dir, "ca.crt")).first().let(::toPem)

    private fun signingCa(dir: File = certsDir): X509Certificate? = try { parseCerts(signingCaPem(dir)).firstOrNull() } catch (e: Exception) { null }

    // ---------------------------------------------------------------- reload hooks (set by the orchestrator)

    /** Fingerprints of the CAs the running CockroachDB process loaded. */
    @Volatile var loadedCaFingerprints: Set<String> = emptySet()
        private set

    /** Makes CockroachDB load changed certificate files: SIGHUP where possible, else a process restart after the delay. */
    @Volatile var reloadHook: ((delayMs: Long) -> Unit)? = null

    @Volatile var restartScheduled = false

    fun markCaLoaded() {
        loadedCaFingerprints = fileCerts(File(certsDir, "ca.crt")).map(::fingerprint).toSet()
    }

    private fun reload(delayMs: Long) {
        val hook = reloadHook ?: return
        if (restartScheduled) return
        hook(delayMs)
    }

    /** Certs are renewed this long before they expire. */
    private val RENEW_BEFORE = Duration.ofDays(30)

    fun certExpiry(crtFile: File): java.time.Instant? = try {
        crtFile.inputStream().use { (CertificateFactory.getInstance("X.509").generateCertificate(it) as X509Certificate).notAfter.toInstant() }
    } catch (e: Exception) {
        null
    }

    private fun expiresSoon(crtFile: File, within: Duration = RENEW_BEFORE): Boolean =
        certExpiry(crtFile)?.let { it.isBefore(java.time.Instant.now().plus(within)) } ?: false

    /**
     * Renews this node's node and root certificates when they are within 30 days of expiring. Returns true if
     * anything was renewed, so the caller can make CockroachDB load the new files.
     */
    fun renewLocalCertsIfDue(nodeIp: String): Boolean {
        val dir = certsDir
        val caKey = File(dir, "ca.key")
        if (!caKey.exists()) return false
        val due = listOf("node.crt", "client.root.crt").any { expiresSoon(File(dir, it)) }
        if (!due) return false
        ServerLogService.appendLog("WARN", LOG_SOURCE, "Database certificates expire within ${RENEW_BEFORE.toDays()} days; renewing.")
        ensureNodeAndRootCerts(CockroachOrchestrator.resolveBinaryFile(), dir, caKey, nodeIp, run = ::runQuiet)
        return !listOf("node.crt", "client.root.crt").any { expiresSoon(File(dir, it)) }
    }

    /** The CA is replaced cluster-wide this long before it expires (see [rotateCaIfDue]). */
    private val CA_ROTATE_BEFORE = Duration.ofDays(182)

    fun hasPendingCaRotation() = File(certsDir, "ca-next.key").exists()

    /** Drops expired CAs from the trust bundle once a rotation has replaced them, keeping at least one. */
    fun pruneExpiredCas() {
        val bundle = File(certsDir, "ca.crt")
        val certs = fileCerts(bundle)
        val now = java.util.Date()
        val live = certs.filter { it.notAfter.after(now) }
        if (live.isNotEmpty() && live.size < certs.size) {
            bundle.writeText(live.joinToString("") { toPem(it) })
            ServerLogService.appendLog("INFO", LOG_SOURCE, "Removed ${certs.size - live.size} expired CA certificate(s) from the trust bundle.")
        }
    }

    private fun certIps(crtFile: File): Set<String> = try {
        val cert = crtFile.inputStream().use { CertificateFactory.getInstance("X.509").generateCertificate(it) as X509Certificate }
        cert.subjectAlternativeNames?.mapNotNull { it.getOrNull(1)?.toString() }?.toSet() ?: emptySet()
    } catch (e: Exception) {
        emptySet()
    }

    private fun runQuiet(cmd: List<String>): Int {
        val p = ProcessBuilder(cmd).directory(rootDir).redirectErrorStream(true).start()
        val out = p.inputStream.bufferedReader().readText()
        val code = p.waitFor()
        if (code != 0) ServerLogService.appendLog("WARN", LOG_SOURCE, "${cmd.drop(1).take(2).joinToString(" ")} exited $code: ${out.take(500)}")
        return code
    }

    // ---------------------------------------------------------------- per-node steps

    fun localStatus(): DbSecurityNodeStatus {
        val config = AppConfigLoader.load(forceReload = true)
        val record = readRollback()
        return DbSecurityNodeStatus(
            ip = ClusterManagementService.getLocalTailscaleIp(),
            reachable = true,
            mode = if (isLocalSecure()) "secure" else "insecure",
            dbUser = if (isSecure(config)) CockroachOrchestrator.resolveAutonomousAuth(config).first else "",
            hasSharedCa = File(certsDir, "ca.crt").exists() && File(certsDir, "ca.key").exists(),
            canRollback = isLocalSecure(),
            lastChange = record?.let { java.time.Instant.ofEpochMilli(it.switchedAt).toString() },
            nodeCertExpires = certExpiry(File(certsDir, "node.crt"))?.toString(),
            caExpires = signingCa()?.notAfter?.toInstant()?.toString(),
            signingCaFingerprint = signingCa()?.let(::fingerprint),
            caNextFingerprint = fileCerts(File(certsDir, "ca-next.crt")).firstOrNull()?.let(::fingerprint),
            loadedCaFingerprints = loadedCaFingerprints.toList()
        )
    }

    /** Phase 1: build certs from the shared CA in a staging folder. Nothing that is running is touched. */
    fun prepareLocal(req: DbSecurityPrepareRequest): ActionResultResponse {
        val ip = ClusterManagementService.getLocalTailscaleIp()
        return try {
            if (isLocalSecure()) return ActionResultResponse(false, "$ip is already in secure mode.", ip)
            val binary = CockroachOrchestrator.resolveBinaryFile()
            if (!binary.exists()) return ActionResultResponse(false, "CockroachDB binary not found on $ip.", ip)
            stagingDir.deleteRecursively()
            stagingDir.mkdirs()
            val caKey = File(stagingDir, "ca.key")
            File(stagingDir, "ca.crt").writeText(req.caCrt)
            caKey.writeText(req.caKey)
            restrictToOwner(caKey)
            ensureNodeAndRootCerts(binary, stagingDir, caKey, ip, run = ::runQuiet)
            val missing = listOf("ca.crt", "node.crt", "node.key", "client.root.crt", "client.root.key", "client.root.key.pk8")
                .filterNot { File(stagingDir, it).exists() }
            if (missing.isNotEmpty()) {
                stagingDir.deleteRecursively()
                return ActionResultResponse(false, "Could not create ${missing.joinToString()} on $ip.", ip)
            }
            ActionResultResponse(true, "Certificates ready on $ip.", ip)
        } catch (e: Exception) {
            stagingDir.deleteRecursively()
            ActionResultResponse(false, "Preparing $ip failed: ${e.message}", ip)
        }
    }

    fun abortLocal(): ActionResultResponse {
        stagingDir.deleteRecursively()
        return ActionResultResponse(true, "Discarded prepared certificates.", ClusterManagementService.getLocalTailscaleIp())
    }

    /** Phase 2: swap the staged certs in, save the credentials, restart. */
    fun commitLocal(req: DbSecurityCommitRequest): ActionResultResponse {
        val ip = ClusterManagementService.getLocalTailscaleIp()
        if (!File(stagingDir, "node.crt").exists()) return ActionResultResponse(false, "$ip has no prepared certificates.", ip)
        val config = AppConfigLoader.load(forceReload = true)
        val now = System.currentTimeMillis()
        val backupName = if (certsDir.exists()) "certs.pre-secure-$now" else null
        writeRollback(RollbackRecord(config.database.cockroach.user, config.database.cockroach.password, backupName, now))
        if (backupName != null && !certsDir.renameTo(File(rootDir, backupName))) {
            return ActionResultResponse(false, "Could not move the old certificates aside on $ip.", ip)
        }
        if (!stagingDir.renameTo(certsDir)) {
            backupName?.let { File(rootDir, it).renameTo(certsDir) }
            return ActionResultResponse(false, "Could not install the new certificates on $ip.", ip)
        }
        if (AppConfigLoader.saveDbCredentials(req.user, req.password) == null) {
            certsDir.renameTo(stagingDir)
            backupName?.let { File(rootDir, it).renameTo(certsDir) }
            return ActionResultResponse(false, "Could not write app-config.json on $ip.", ip)
        }
        ServerLogService.appendLog("WARN", LOG_SOURCE, "Switching to secure mode as '${req.user}'; restarting.")
        ClusterManagementService.restartLocalProcess(req.delayMs.coerceIn(0, 60_000))
        return ActionResultResponse(true, "$ip switched; restarting.", ip)
    }

    /** Puts this node back in insecure mode with the credentials it had before, and restarts it. */
    fun rollbackLocal(delayMs: Long): ActionResultResponse {
        val ip = ClusterManagementService.getLocalTailscaleIp()
        val record = readRollback()
        val now = System.currentTimeMillis()
        if (certsDir.exists() && !certsDir.renameTo(File(rootDir, "certs.rolled-back-$now"))) {
            return ActionResultResponse(false, "Could not move the secure certificates aside on $ip.", ip)
        }
        record?.previousCertsBackup?.let { File(rootDir, it).takeIf { f -> f.exists() }?.renameTo(certsDir) }
        if (AppConfigLoader.saveDbCredentials(record?.previousUser ?: "", record?.previousPassword ?: "") == null) {
            return ActionResultResponse(false, "Could not write app-config.json on $ip.", ip)
        }
        rollbackFile.delete()
        ServerLogService.appendLog("WARN", LOG_SOURCE, "Rolled back to insecure mode; restarting.")
        ClusterManagementService.restartLocalProcess(delayMs.coerceIn(0, 60_000))
        return ActionResultResponse(true, "$ip rolled back; restarting.", ip)
    }

    // ---------------------------------------------------------------- cluster-wide

    suspend fun clusterStatus(): List<DbSecurityNodeStatus> = withContext(Dispatchers.IO) {
        val nodes = ClusterManagementService.getClusterNodes().nodes
        val local = localStatus()
        val remote = ClusterManagementService.getFromPeers(nodes, "$LOCAL_PATH/status").map { (node, result) ->
            result.mapCatching { JsonSupport.json.decodeFromString(DbSecurityNodeStatus.serializer(), it) }
                .getOrElse { DbSecurityNodeStatus(node.ip, reachable = false, mode = "unknown", error = it.message) }
        }
        listOf(local) + remote
    }

    /** Switches every node to secure mode. Refuses unless every node is online and in insecure mode. */
    suspend fun enableSecureCluster(): List<ActionResultResponse> = withContext(Dispatchers.IO) {
        val localIp = ClusterManagementService.getLocalTailscaleIp()
        val status = clusterStatus()
        val offline = status.filter { !it.reachable }
        if (offline.isNotEmpty()) {
            return@withContext listOf(ActionResultResponse(false,
                "Every server must be online first. Unreachable: ${offline.joinToString { it.ip }}.", localIp))
        }
        val alreadySecure = status.filter { it.mode == "secure" }
        if (alreadySecure.isNotEmpty()) {
            return@withContext listOf(ActionResultResponse(false,
                "Already in secure mode: ${alreadySecure.joinToString { it.ip }}. Roll back first.", localIp))
        }

        clusterVersionProblem()?.let { return@withContext listOf(ActionResultResponse(false, it, localIp)) }

        val ca = try { createCa() } catch (e: Exception) {
            return@withContext listOf(ActionResultResponse(false, "Could not create the cluster CA: ${e.message}", localIp))
        }
        val password = ByteArray(24).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val ips = status.map { it.ip }

        val prepared = sendToAll(ips, "prepare", JsonSupport.json.encodeToString(DbSecurityPrepareRequest.serializer(), DbSecurityPrepareRequest(ca.caCrt, ca.caKey))) {
            prepareLocal(DbSecurityPrepareRequest(ca.caCrt, ca.caKey))
        }
        if (prepared.any { !it.success }) {
            sendToAll(ips, "abort", "") { abortLocal() }
            return@withContext prepared + ActionResultResponse(false, "Nothing was changed: not every server could prepare.", localIp)
        }

        // Same delay everywhere: secure and insecure nodes can't talk, so they should come back up together.
        val commit = DbSecurityCommitRequest(APP_DB_USER, password, RESTART_DELAY_MS)
        val committed = sendToAll(ips, "commit", JsonSupport.json.encodeToString(DbSecurityCommitRequest.serializer(), commit)) {
            commitLocal(commit)
        }
        if (committed.any { !it.success }) {
            // Some nodes switched and some didn't, so a split cluster would follow. Put the switched ones back.
            val switched = committed.filter { it.success }.map { it.targetIp }
            sendToAll(switched, "rollback", "") { rollbackLocal(RESTART_DELAY_MS) }
            sendToAll(ips - switched.toSet(), "abort", "") { abortLocal() }
            return@withContext committed + ActionResultResponse(false, "Not every server could switch, so all were rolled back.", localIp)
        }
        committed
    }

    /** Rolls every reachable node back to insecure mode. Unreachable nodes are reported to roll back by hand. */
    suspend fun rollbackCluster(): List<ActionResultResponse> = withContext(Dispatchers.IO) {
        val status = clusterStatus()
        val reachable = status.filter { it.reachable }.map { it.ip }
        val results = sendToAll(reachable, "rollback", "") { rollbackLocal(RESTART_DELAY_MS) }
        results + status.filter { !it.reachable }.map {
            ActionResultResponse(false, "${it.ip} is unreachable. When it is back, roll it back from this page.", it.ip)
        }
    }

    /**
     * GRANT and REVOKE fail until a major-version upgrade is finalized, which would leave the new app login with no
     * rights at all. Returns why switching must wait, or null when it can go ahead.
     */
    private fun clusterVersionProblem(): String? = try {
        val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return "The database is not connected on this server."
        val version = ds.connection.use { c ->
            c.createStatement().use { st -> st.executeQuery("SHOW CLUSTER SETTING version").use { rs -> if (rs.next()) rs.getString(1) else "" } }
        }
        if (version.contains("upgrading") || version.contains("-")) {
            "The cluster is still finishing an upgrade (version $version). Try again once it is finalized."
        } else null
    } catch (e: Exception) {
        "Could not check the cluster version: ${e.message}"
    }

    // ---------------------------------------------------------------- CA rotation

    /**
     * Rotation step 1 on this node: trust the new CA alongside the old one, and keep its key for step 2.
     * Repeating it is harmless, and it only reloads when the running CockroachDB doesn't trust the new CA yet.
     */
    fun trustNewCaLocal(req: CaRotateTrustRequest): ActionResultResponse {
        val ip = ClusterManagementService.getLocalTailscaleIp()
        return try {
            if (!isLocalSecure()) return ActionResultResponse(false, "$ip is not in secure mode.", ip)
            val newCa = parseCerts(req.caCrt).singleOrNull() ?: return ActionResultResponse(false, "Bad CA certificate.", ip)
            val fp = fingerprint(newCa)
            val bundle = File(certsDir, "ca.crt")
            val current = fileCerts(bundle)
            if (current.none { fingerprint(it) == fp }) bundle.writeText(current.joinToString("") { toPem(it) } + toPem(newCa))
            File(certsDir, "ca-next.crt").writeText(toPem(newCa))
            File(certsDir, "ca-next.key").writeText(req.caKey)
            restrictToOwner(File(certsDir, "ca-next.key"))
            if (fp !in loadedCaFingerprints) reload(req.delayMs)
            ActionResultResponse(true, "$ip trusts the new CA.", ip)
        } catch (e: Exception) {
            ActionResultResponse(false, "$ip could not trust the new CA: ${e.message}", ip)
        }
    }

    /** Rotation step 2 on this node: sign its certificates with the new CA, which every node already trusts. */
    fun switchToNewCaLocal(delayMs: Long): ActionResultResponse {
        val ip = ClusterManagementService.getLocalTailscaleIp()
        return try {
            val nextCrt = File(certsDir, "ca-next.crt")
            val nextKey = File(certsDir, "ca-next.key")
            if (!nextKey.exists() || !nextCrt.exists()) return ActionResultResponse(true, "$ip has nothing to switch.", ip)
            val fp = fileCerts(nextCrt).firstOrNull()?.let(::fingerprint)
            if (fp == null || fp !in loadedCaFingerprints) return ActionResultResponse(false, "$ip has not loaded the new CA yet.", ip)
            val caKey = File(certsDir, "ca.key")
            if (caKey.exists()) caKey.copyTo(File(certsDir, "ca.key.old-${System.currentTimeMillis()}"), overwrite = true)
            nextKey.copyTo(caKey, overwrite = true)
            restrictToOwner(caKey)
            nextCrt.copyTo(File(certsDir, "ca-signing.crt"), overwrite = true)
            ensureNodeAndRootCerts(CockroachOrchestrator.resolveBinaryFile(), certsDir, caKey, ip, force = true, run = ::runQuiet)
            nextKey.delete()
            nextCrt.delete()
            ServerLogService.appendLog("INFO", LOG_SOURCE, "This node's certificates are now signed by the new CA.")
            reload(delayMs)
            ActionResultResponse(true, "$ip switched to the new CA.", ip)
        } catch (e: Exception) {
            ActionResultResponse(false, "$ip could not switch to the new CA: ${e.message}", ip)
        }
    }

    /** Undoes step 1 before step 2 starts. The extra trusted CA is dropped at the next reload. */
    fun abortCaRotationLocal(): ActionResultResponse {
        val ip = ClusterManagementService.getLocalTailscaleIp()
        val nextCrt = File(certsDir, "ca-next.crt")
        val fp = fileCerts(nextCrt).firstOrNull()?.let(::fingerprint)
        if (fp != null) {
            val bundle = File(certsDir, "ca.crt")
            val kept = fileCerts(bundle).filter { fingerprint(it) != fp }
            if (kept.isNotEmpty()) bundle.writeText(kept.joinToString("") { toPem(it) })
        }
        nextCrt.delete()
        File(certsDir, "ca-next.key").delete()
        return ActionResultResponse(true, "$ip cancelled the CA rotation.", ip)
    }

    private val rotationLock = kotlinx.coroutines.sync.Mutex()

    /**
     * Replaces the cluster CA about 6 months before it expires, with no one needing to do anything. Only one node
     * (the online node with the lowest IP) runs it, and only while every node is online and in secure mode.
     * Step 1: every node trusts old and new CA. Step 2, once every running CockroachDB has loaded that: every node
     * re-signs its certs with the new CA. A node that needs a restart to load certs (Windows) gets its own slot so
     * the cluster keeps quorum. Each step can be repeated, so if this node restarts part-way it picks up again.
     */
    suspend fun rotateCaIfDue() {
        if (!isLocalSecure() || !rotationLock.tryLock()) return
        try {
            val status = clusterStatus()
            if (status.any { !it.reachable || it.mode != "secure" }) return
            val localIp = ClusterManagementService.getLocalTailscaleIp()
            val leader = status.minByOrNull { ipSortKey(it.ip) }?.ip
            if (leader != localIp) return

            val nextCrtFile = File(certsDir, "ca-next.crt")
            val nextKeyFile = File(certsDir, "ca-next.key")
            if (!nextKeyFile.exists()) {
                val stillPending = status.filter { it.caNextFingerprint != null }
                if (stillPending.isNotEmpty()) {
                    // This node already switched; finish the nodes that didn't.
                    sendEach(stillPending.map { it.ip }, "rotate-ca/switch", "") { switchToNewCaLocal(it) }
                    return
                }
                val expires = signingCa()?.notAfter?.toInstant() ?: return
                if (expires.isAfter(java.time.Instant.now().plus(CA_ROTATE_BEFORE))) return
                ServerLogService.appendLog("WARN", LOG_SOURCE, "The cluster CA expires $expires; replacing it on every node.")
                val ca = createCa()
                nextCrtFile.writeText(ca.caCrt)
                nextKeyFile.writeText(ca.caKey)
                restrictToOwner(nextKeyFile)
            }
            val caCrt = nextCrtFile.readText()
            val caKey = nextKeyFile.readText()
            val fp = parseCerts(caCrt).first().let(::fingerprint)
            val ips = status.map { it.ip }

            val trusted = sendEach(ips, "rotate-ca/trust", null) { delay ->
                trustNewCaLocal(CaRotateTrustRequest(caCrt, caKey, delay))
            }
            if (trusted.any { !it.success }) {
                ServerLogService.appendLog("WARN", LOG_SOURCE, "CA rotation cancelled: ${trusted.filter { !it.success }.joinToString { it.message }}")
                sendEach(ips, "rotate-ca/abort", "") { abortCaRotationLocal() }
                return
            }

            // Wait until every running CockroachDB trusts the new CA (restarts included).
            val deadline = System.currentTimeMillis() + 90 * 60_000L
            while (System.currentTimeMillis() < deadline) {
                val now = clusterStatus()
                if (now.all { it.reachable && fp in it.loadedCaFingerprints }) break
                kotlinx.coroutines.delay(15_000)
            }
            if (!clusterStatus().all { it.reachable && fp in it.loadedCaFingerprints }) {
                ServerLogService.appendLog("WARN", LOG_SOURCE, "Not every node has loaded the new CA yet; the rotation continues at the next check.")
                return
            }
            val switched = sendEach(ips, "rotate-ca/switch", "") { switchToNewCaLocal(it) }
            val failed = switched.filter { !it.success }
            if (failed.isEmpty()) ServerLogService.appendLog("INFO", LOG_SOURCE, "Every node now uses the new cluster CA.")
            else ServerLogService.appendLog("WARN", LOG_SOURCE, "CA switch incomplete, retried at the next check: ${failed.joinToString { it.message }}")
        } catch (e: Exception) {
            ServerLogService.appendLog("WARN", LOG_SOURCE, "CA rotation check failed: ${e.message}")
        } finally {
            rotationLock.unlock()
        }
    }

    private fun ipSortKey(ip: String): String = ip.split('.').joinToString(".") { it.padStart(3, '0') }

    /**
     * Sends [action] to each node, this node last, giving each its own restart slot a minute apart so nodes
     * that must restart to load certificates never go down together. [body] null means build the trust request.
     */
    private suspend fun sendEach(ips: List<String>, action: String, body: String?, local: (delayMs: Long) -> ActionResultResponse): List<ActionResultResponse> {
        val localIp = ClusterManagementService.getLocalTailscaleIp()
        val ordered = ips.filter { it != localIp } + ips.filter { it == localIp }
        return ordered.mapIndexed { i, ip ->
            val delayMs = RESTART_DELAY_MS + i * 60_000L
            if (ip == localIp) local(delayMs)
            else {
                val payload = body ?: run {
                    val trust = File(certsDir, "ca-next.crt").readText() to File(certsDir, "ca-next.key").readText()
                    JsonSupport.json.encodeToString(CaRotateTrustRequest.serializer(), CaRotateTrustRequest(trust.first, trust.second, delayMs))
                }
                postToNode(ip, "$action?delayMs=$delayMs", payload)
            }
        }
    }

    private fun postToNode(ip: String, actionAndQuery: String, body: String): ActionResultResponse = try {
        val appPort = AppConfigLoader.load().server.port
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val req = ClusterManagementService.buildSignedClusterRequest("http://$ip:$appPort$LOCAL_PATH/$actionAndQuery", "POST", bytes)
            .timeout(Duration.ofSeconds(60))
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofByteArray(bytes))
            .build()
        val resp = ClusterManagementService.sendClusterRequest(req)
        if (resp.statusCode() == 200) JsonSupport.json.decodeFromString(ActionResultResponse.serializer(), resp.body())
        else ActionResultResponse(false, "$ip returned HTTP ${resp.statusCode()}", ip)
    } catch (e: Exception) {
        ActionResultResponse(false, "Could not reach $ip: ${e.message}", ip)
    }

    private data class Ca(val caCrt: String, val caKey: String)

    private fun createCa(): Ca {
        val dir = File(rootDir, "ca-new-${System.currentTimeMillis()}")
        try {
            dir.mkdirs()
            val key = File(dir, "ca.key")
            val code = runQuiet(listOf(CockroachOrchestrator.resolveBinaryFile().absolutePath, "cert", "create-ca",
                "--certs-dir=${dir.absolutePath}", "--ca-key=${key.absolutePath}"))
            val crt = File(dir, "ca.crt")
            if (code != 0 || !crt.exists() || !key.exists()) throw IllegalStateException("cockroach cert create-ca exited $code")
            return Ca(crt.readText(), key.readText())
        } finally {
            dir.deleteRecursively()
        }
    }

    private suspend fun sendToAll(ips: List<String>, action: String, body: String, local: () -> ActionResultResponse): List<ActionResultResponse> {
        val localIp = ClusterManagementService.getLocalTailscaleIp()
        val appPort = AppConfigLoader.load().server.port
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val query = if (action == "rollback") "?delayMs=$RESTART_DELAY_MS" else ""
        return coroutineScope {
            ips.map { ip ->
                async(Dispatchers.IO) {
                    if (ip == localIp) return@async local()
                    try {
                        val req = ClusterManagementService.buildSignedClusterRequest("http://$ip:$appPort$LOCAL_PATH/$action$query", "POST", bytes)
                            .timeout(Duration.ofSeconds(60))
                            .header("Content-Type", "application/json")
                            .POST(HttpRequest.BodyPublishers.ofByteArray(bytes))
                            .build()
                        val resp = ClusterManagementService.sendClusterRequest(req)
                        if (resp.statusCode() == 200) JsonSupport.json.decodeFromString(ActionResultResponse.serializer(), resp.body())
                        else ActionResultResponse(false, "$ip returned HTTP ${resp.statusCode()}", ip)
                    } catch (e: Exception) {
                        ActionResultResponse(false, "Could not reach $ip: ${e.message}", ip)
                    }
                }
            }.awaitAll()
        }
    }

    // ---------------------------------------------------------------- files

    private fun readRollback(): RollbackRecord? = try {
        if (rollbackFile.exists()) JsonSupport.json.decodeFromString(RollbackRecord.serializer(), rollbackFile.readText()) else null
    } catch (e: Exception) {
        null
    }

    private fun writeRollback(record: RollbackRecord) {
        rootDir.mkdirs()
        rollbackFile.writeText(JsonSupport.json.encodeToString(RollbackRecord.serializer(), record))
        restrictToOwner(rollbackFile)
    }

    private fun restrictToOwner(file: File) {
        file.setReadable(false, false); file.setReadable(true, true)
        file.setWritable(false, false); file.setWritable(true, true)
    }

    const val LOCAL_PATH = "/api/admin/cluster/nodes/local/db-security"
}
