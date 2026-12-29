package com.obsidianscout.db.orchestration

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.PostgresConfig
import java.io.File
import java.io.FileOutputStream
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URI
import java.nio.file.Files
import java.util.zip.ZipInputStream
import kotlinx.coroutines.*
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import org.jetbrains.exposed.v1.jdbc.selectAll

private val consoleLog = org.slf4j.LoggerFactory.getLogger("com.obsidianscout.db.orchestration.CockroachOrchestrator")


data class PeerStatus(val dbReady: Boolean, val isDbActive: Boolean)

class CockroachOrchestrator(private val appConfig: AppConfig) {

    private data class SingleNode(val port: Int, val database: String)

    /** Set once this instance has been started in single-node mode, so [restart] brings it back the same way. */
    private var singleNode: SingleNode? = null

    /** Generous because a first start on a Raspberry Pi can be slow. Tests shorten it. */
    internal var singleNodeStartTimeoutSeconds = 120

    /** Tests replace these so nothing is downloaded and no real database runs. */
    internal var installer: (() -> Unit)? = null
    internal var launcher: ((List<String>) -> Process)? = null

    @Volatile
    private var process: Process? = null
    @Volatile
    private var singleNodeMonitorJob: Job? = null
    /** Held while the monitor's restart is allowed and launched, so [stop] sees either no new process or all of it. */
    private val launchLock = Any()
    private val rootDir: File = resolveRootDir()
    private val isWindows = System.getProperty("os.name").lowercase().contains("win")
    private val isArm = System.getProperty("os.arch").lowercase().let { it.contains("arm") || it.contains("aarch64") }
    private val binaryFile = resolveBinaryFile()
    private val cluster get() = appConfig.database.cockroach.cluster
    private var replicationJob: Job? = null
    private var healthProbeJob: Job? = null
    private var tailscaleIp: String = "127.0.0.1"
    private var port: Int = 26257
    private var isInsecure: Boolean = true

    private val version = "v26.4.2"
    private val linuxDownloadUrl = if (isArm) {
        "https://binaries.cockroachdb.com/cockroach-$version.linux-arm64.tgz"
    } else {
        "https://binaries.cockroachdb.com/cockroach-$version.linux-amd64.tgz"
    }
    private val windowsDownloadUrl = "https://binaries.cockroachdb.com/cockroach-$version.windows-6.2-amd64.zip"

    /**
     * Orchestrates the startup sequence of CockroachDB in a leaderless gateway architecture.
     * Starts the local CockroachDB node, joins cluster peers, and returns a DatabaseConfig
     * configured to connect directly to this local CockroachDB gateway.
     */
    fun orchestrate(): DatabaseConfig {
        consoleLog.info("[Cockroach] Starting autonomous leaderless database lifecycle...")

        // Clean up any orphaned processes from previous runs
        consoleLog.warn("[Cockroach] Cluster mode is on (database.cockroach.cluster.google_sheet_url is set): stopping every cockroach process on this machine before starting this node. " +
            "If you run CockroachDB here yourself, clear that setting in config/app-config.json to connect to it directly.")
        killExistingProcesses()

        // 1. Ensure binary is installed and executable
        ensureInstalled()

        // 2. Identify local Tailscale IP
        val tailscaleIp = getTailscaleIp()
        this.tailscaleIp = tailscaleIp
        val port = appConfig.database.cockroach.port.coerceIn(1, 65534)
        this.port = port
        val (effectiveUser, effectivePassword, isInsecure) = resolveAutonomousAuth(appConfig)
        consoleLog.info("[Cockroach] Bound to local Tailscale gateway IP: $tailscaleIp on port $port")

        // Check local firewall rules for active ports
        val portsToCheck = mutableListOf(appConfig.server.port, port)
        if (appConfig.server.https.enabled) {
            portsToCheck.add(appConfig.server.https.port)
        }
        checkFirewallRules(portsToCheck)

        // 3. Fetch cluster peers from Google Sheet for dynamic node discovery
        var peers = emptyList<Pair<String, Int>>()
        val fetchStart = System.currentTimeMillis()
        while (System.currentTimeMillis() - fetchStart < 45_000) {
            try {
                peers = GoogleSheetsManager.fetchPeers(cluster.google_sheet_url, cluster.google_sheet_password)
                break
            } catch (e: Exception) {
                consoleLog.error("[Cockroach] Failed to fetch peers from Google Sheet, retrying: ${e.message}")
                Thread.sleep(2000)
            }
        }
        consoleLog.info("[Cockroach] Fetched ${peers.size} cluster peers from Google Sheet: ${peers.joinToString { "${it.first}:${it.second}" }}")

        // 4. Handle secure/insecure certificates
        this.isInsecure = isInsecure
        if (!isInsecure) {
            generateCertificates(tailscaleIp, peers.map { it.first }.filter { it != tailscaleIp })
        }

        // 5. Start the local CockroachDB process, joining all known cluster peers
        val joinPeers = if (peers.isNotEmpty()) peers else listOf(Pair(tailscaleIp, port))
        val dbProcess = startCockroachProcess(tailscaleIp, port, joinPeers, isInsecure)
        this.process = dbProcess
        isDbActive = true
        if (!isInsecure) {
            CockroachSecurityService.markCaLoaded()
            CockroachSecurityService.reloadHook = ::reloadCertificates
        }

        // 6. Wait for CockroachDB port to open
        consoleLog.info("[Cockroach] Waiting for CockroachDB to start listening...")
        if (!waitForPort(tailscaleIp, port, 45)) {
            val logFile = File(rootDir, "cockroach.log")
            val logSnippet = if (logFile.exists()) logFile.readLines().takeLast(20).joinToString("\n") else "No logs found."
            throw IllegalStateException("CockroachDB failed to bind to $tailscaleIp:$port within timeout. Last logs:\n$logSnippet")
        }
        consoleLog.info("[Cockroach] CockroachDB is listening on $tailscaleIp:$port")
        consoleLog.info("[Cockroach] Admin Web UI is active at http://$tailscaleIp:${port + 1}")

        // 7. Execute cluster initialization (safe on all nodes; CockroachDB handles idempotent initialization)
        consoleLog.info("[Cockroach] Initializing cluster...")
        initializeCluster(tailscaleIp, port, isInsecure)

        // 8. Wait for local SQL engine to be fully ready
        consoleLog.info("[Cockroach] Waiting for SQL engine to be ready...")
        var sqlReady = waitForSqlReady(tailscaleIp, port, isInsecure, 60)
        if (!sqlReady) {
            val isAlive = process?.isAlive ?: false
            if (!isAlive) {
                val logFile = File(rootDir, "cockroach.log")
                val logSnippet = if (logFile.exists()) logFile.readLines().takeLast(500).joinToString("\n") else "No logs found."
                throw IllegalStateException("CockroachDB process crashed during startup (exit code: ${process?.exitValue()}). Last logs:\n$logSnippet")
            } else {
                consoleLog.warn("[Cockroach] WARNING: SQL engine pending readiness (cluster Raft leader catch-up or node join in progress)...")
                sqlReady = waitForSqlReady(tailscaleIp, port, isInsecure, 30)
            }
        }

        if (sqlReady) {
            consoleLog.info("[Cockroach] SQL engine is ready.")
            configureClusterReplication(tailscaleIp, port, isInsecure)
        } else {
            consoleLog.warn("[Cockroach] WARNING: Cluster quorum recovery pending. Proceeding in degraded mode...")
            configureClusterReplication(tailscaleIp, port, isInsecure)
        }

        // 9. Setup DB User and Password if requested
        if (!isInsecure && effectiveUser.isNotBlank() && effectiveUser != "root") {
            consoleLog.info("[Cockroach] Creating application database user: $effectiveUser...")
            createDatabaseUser(tailscaleIp, port, effectiveUser, effectivePassword, isInsecure)
        }

        // Return connection config pointing directly to this local gateway
        return DatabaseConfig(
            type = "cockroach",
            cockroach = com.obsidianscout.config.CockroachConfig(
                host = tailscaleIp,
                port = port,
                database = "obsidianscoutjava",
                user = if (effectiveUser.isNotBlank()) effectiveUser else "root",
                password = effectivePassword,
                ssl = !isInsecure
            )
        )
    }

    /**
     * Installs (if missing) and starts a local single-node CockroachDB instance without requiring Tailscale or Google
     * Sheets peer discovery. It has no password, so callers must check [singleNodeBlocker] first: loopback only.
     * If it can't be brought up, its process is stopped before this throws, so a retry never leaves two running.
     */
    fun orchestrateLocalSingleNode(port: Int, databaseName: String): DatabaseConfig =
        startLocalSingleNode(port, databaseName) { true }

    /** [isWanted] is asked right before the process is launched; when it says no, this throws without starting one. */
    private fun startLocalSingleNode(port: Int, databaseName: String, isWanted: () -> Boolean): DatabaseConfig {
        val listenHost = "127.0.0.1"
        singleNode = SingleNode(port, databaseName)
        if (isProcessAlive()) stopProcess(process)
        consoleLog.info("[Cockroach] Starting local single-node CockroachDB on $listenHost:$port...")

        installer?.invoke() ?: ensureInstalled()

        val logFile = File(rootDir, "cockroach.log")
        val cmd = mutableListOf(
            binaryFile.absolutePath,
            "start-single-node",
            "--listen-addr=$listenHost:$port",
            "--http-addr=$listenHost:${port + 1}",
            // Not "data": that belongs to cluster mode, and a store can't move between the two.
            "--store=${File(rootDir, "single-node-data").absolutePath}",
            "--insecure",
            "--logtostderr=INFO",
            "--max-offset=500ms"
        )
        val isLowMem = System.getenv("LOW_RAM") == "1" || System.getenv("LOW_MEM") == "1"
        if (isLowMem) {
            cmd.add("--cache=.15")
            cmd.add("--max-sql-memory=.15")
        }

        var started: Process? = null
        try {
            consoleLog.info("[Cockroach] Executing command: ${cmd.joinToString(" ")}")
            synchronized(launchLock) {
                if (!isWanted()) throw CancellationException("The database was stopped before it could be started again")
                val dbProcess = launcher?.invoke(cmd) ?: ProcessBuilder(cmd)
                    .directory(rootDir)
                    .redirectOutput(ProcessBuilder.Redirect.appendTo(logFile))
                    .redirectError(ProcessBuilder.Redirect.appendTo(logFile))
                    .start()
                started = dbProcess
                this.process = dbProcess
            }
            this.tailscaleIp = listenHost
            this.port = port
            this.isInsecure = true
            isDbActive = true

            consoleLog.info("[Cockroach] Waiting for local single-node CockroachDB to start listening...")
            if (!waitForPort(listenHost, port, singleNodeStartTimeoutSeconds)) {
                val logSnippet = if (logFile.exists()) readTailLines(logFile, 20).joinToString("\n") else "No logs found."
                throw IllegalStateException("Local CockroachDB failed to bind to $listenHost:$port within ${singleNodeStartTimeoutSeconds}s. Last logs:\n$logSnippet")
            }

            consoleLog.info("[Cockroach] Waiting for local single-node SQL engine to be ready...")
            if (!waitForSqlReady(listenHost, port, isInsecure = true, timeoutSeconds = 60)) {
                val logSnippet = if (logFile.exists()) readTailLines(logFile, 50).joinToString("\n") else "No logs found."
                throw IllegalStateException("Local CockroachDB started but did not accept SQL within 60s. Last logs:\n$logSnippet")
            }

            runSqlViaJdbc(listenHost, port, isInsecure = true) { conn ->
                conn.createStatement().use { stmt ->
                    stmt.execute("CREATE DATABASE IF NOT EXISTS \"$databaseName\"")
                }
            }
        } catch (e: Throwable) {
            stopProcess(started)
            throw e
        }
        consoleLog.info("[Cockroach] Local single-node CockroachDB is ready at $listenHost:$port (database: $databaseName).")

        return DatabaseConfig(
            type = "cockroach",
            cockroach = com.obsidianscout.config.CockroachConfig(
                host = listenHost,
                port = port,
                database = databaseName,
                user = "root",
                password = "",
                ssl = false,
                auto_start = true
            )
        )
    }

    /** Stops the database and starts it again the way it was started: single-node or cluster. */
    fun restart(): DatabaseConfig {
        val wasMonitored = singleNodeMonitorJob?.isActive == true
        stop()
        Thread.sleep(2000)
        val local = singleNode ?: return orchestrate()
        try {
            return orchestrateLocalSingleNode(local.port, local.database)
        } finally {
            // Also after a failed start: the monitor keeps trying.
            if (wasMonitored) startSingleNodeMonitor()
        }
    }

    /**
     * Starts the local single-node database again whenever its process ends without [stop]. The connection pool finds it
     * at the same address by itself. Does nothing unless this instance started one.
     */
    fun startSingleNodeMonitor(intervalMs: Long = 5000) {
        val local = singleNode ?: return
        singleNodeMonitorJob?.cancel()
        singleNodeMonitorJob = CoroutineScope(Dispatchers.IO).launch {
            var failures = 0
            while (isActive) {
                // A database that can't start is tried less and less often, up to once a minute.
                delay((intervalMs * (failures + 1)).coerceAtMost(maxOf(60_000L, intervalMs)))
                if (isProcessAlive()) {
                    failures = 0
                    continue
                }
                // Someone else's database has taken the address, and the app is connected to that one now.
                if (isTcpReachable("127.0.0.1", local.port)) continue
                isDbActive = false
                consoleLog.warn("[ProcessMonitor] The local single-node CockroachDB has stopped. Starting it again...")
                try {
                    startLocalSingleNode(local.port, local.database) { isActive }
                    failures = 0
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    failures++
                    if (isActive) consoleLog.error("[ProcessMonitor] Failed to restart the local CockroachDB: ${e.message}")
                }
            }
        }
    }

    /**
     * Terminates the local database process.
     */
    fun stop() {
        replicationJob?.cancel()
        singleNodeMonitorJob?.cancel()
        stopProcess(synchronized(launchLock) { process })
    }

    private fun stopProcess(target: Process?) {
        target?.let {
            if (it.isAlive) {
                consoleLog.info("[Cockroach] Stopping local database process...")
                it.destroy()
                if (!it.waitFor(5, java.util.concurrent.TimeUnit.SECONDS)) {
                    consoleLog.info("[Cockroach] Database process did not terminate. Forcing shutdown...")
                    it.destroyForcibly()
                }
                consoleLog.info("[Cockroach] Database process stopped.")
            }
        }
        // A newer process may have replaced this one already.
        if (target === process) isDbActive = false
    }

    fun isProcessAlive(): Boolean {
        return process?.isAlive ?: false
    }

    private fun killExistingProcesses() {
        try {
            val os = System.getProperty("os.name").lowercase()
            if (os.contains("win")) {
                ProcessBuilder("taskkill", "/F", "/IM", "cockroach.exe")
                    .redirectErrorStream(true)
                    .start()
                    .waitFor()
            } else {
                ProcessBuilder("killall", "-9", "cockroach")
                    .redirectErrorStream(true)
                    .start()
                    .waitFor()
            }
            consoleLog.info("[Cockroach] Cleaned up any existing cockroach processes.")
        } catch (e: Exception) {
            // ignore
        }
    }

    private fun checkFirewallRules(ports: List<Int>) {
        if (!isWindows) {
            try {
                val p = ProcessBuilder("sudo", "ufw", "status").start()
                if (p.waitFor(2, java.util.concurrent.TimeUnit.SECONDS) && p.exitValue() == 0) {
                    val status = p.inputStream.bufferedReader().use { it.readText() }
                    consoleLog.info("[Firewall] UFW status:\n$status")
                }
            } catch (e: Exception) {
                // ignore
            }
            return
        }
        
        consoleLog.info("[Firewall] Checking local Windows Firewall rules for ports: $ports...")
        try {
            val portsString = ports.joinToString(",")
            val pb = ProcessBuilder("powershell", "-Command", 
                "Get-NetFirewallRule -Enabled True -Direction Inbound -Action Allow | Get-NetFirewallPortFilter | Where-Object { \$_.LocalPort -in @($portsString) } | Select-Object Protocol, LocalPort"
            )
            val p = pb.start()
            if (p.waitFor(5, java.util.concurrent.TimeUnit.SECONDS) && p.exitValue() == 0) {
                val output = p.inputStream.bufferedReader().use { it.readText() }.trim()
                if (output.isNotEmpty()) {
                    consoleLog.info("[Firewall] Found inbound allow rules:\n$output")
                } else {
                    consoleLog.warn("[Firewall] WARNING: No inbound allow rules found for ports $ports. Nodes might not be able to connect to us!")
                }
            } else {
                val err = p.errorStream.bufferedReader().use { it.readText() }.trim()
                consoleLog.warn("[Firewall] Warning checking firewall rules: $err")
            }
        } catch (e: Exception) {
            consoleLog.warn("[Firewall] Could not check Windows Firewall rules: ${e.message}")
        }
    }

    private fun testBinaryExecution(): Boolean {
        return try {
            val testProcess = ProcessBuilder(binaryFile.absolutePath, "version")
                .start()
            val output = testProcess.inputStream.bufferedReader().use { it.readText() }
            testProcess.waitFor()
            output.contains(version.removePrefix("v"))
        } catch (e: Exception) {
            false
        }
    }

    private fun ensureInstalled() {
        if (binaryFile.exists()) {
            if (testBinaryExecution()) {
                consoleLog.info("[Cockroach] Local binary found and verified at ${binaryFile.absolutePath}")
                return
            } else {
                consoleLog.error("[Cockroach] Local binary is missing the expected version ($version) or failed to run. Deleting it to redownload...")
                binaryFile.delete()
                consoleLog.info("[Cockroach] Preserving existing CockroachDB data directory so the node keeps its persisted identity.")
            }
        }

        rootDir.mkdirs()

        if (isWindows) {
            downloadAndExtractWindowsZip()
        } else {
            downloadAndExtractLinuxTarball()
        }

        if (!binaryFile.exists()) {
            throw IllegalStateException("Failed to extract CockroachDB binary to ${binaryFile.absolutePath}")
        }

        binaryFile.setExecutable(true, false)
        consoleLog.info("[Cockroach] CockroachDB installation completed successfully.")
    }

    /**
     * Checks [archive] against the `.sha256sum` file Cockroach Labs publishes next to each binary. Best effort: if that
     * file can't be fetched the install continues with a warning; a hash that doesn't match deletes the archive and fails.
     */
    private fun verifyPublishedChecksum(archive: File, downloadUrl: String) {
        val expected = runCatching {
            val conn = URI("$downloadUrl.sha256sum").toURL().openConnection().apply { connectTimeout = 15_000; readTimeout = 15_000 }
            conn.getInputStream().use { it.readNBytes(4096) }.toString(Charsets.UTF_8)
                .trim().split(Regex("\\s+")).firstOrNull()?.lowercase()?.takeIf { it.matches(Regex("^[0-9a-f]{64}$")) }
        }.getOrNull()
        if (expected == null) {
            consoleLog.warn("[Cockroach] Could not fetch a published SHA-256 for ${archive.name}; continuing without checksum verification.")
            return
        }
        val result = com.obsidianscout.utils.UpdateValidator.validateChecksum(archive, expected)
        if (result is com.obsidianscout.utils.UpdateValidator.ValidationResult.Error) {
            archive.delete()
            throw IllegalStateException("CockroachDB download failed SHA-256 verification: ${result.message}")
        }
        consoleLog.info("[Cockroach] SHA-256 verified for ${archive.name}.")
    }

    private fun downloadAndExtractLinuxTarball() {
        val tgzFile = File(rootDir, "cockroach.tgz")
        val archLabel = if (isArm) "ARM64" else "AMD64"
        consoleLog.info("[Cockroach] Downloading stable Linux $archLabel tarball from $linuxDownloadUrl...")
        URI(linuxDownloadUrl).toURL().openStream().use { input ->
            tgzFile.outputStream().use { output ->
                input.copyTo(output)
            }
        }
        verifyPublishedChecksum(tgzFile, linuxDownloadUrl)

        consoleLog.info("[Cockroach] Extracting tarball using native tar...")
        val tarProcess = ProcessBuilder("tar", "-xzf", tgzFile.name, "-C", ".")
            .directory(rootDir)
            .redirectErrorStream(true)
            .start()

        val exitCode = tarProcess.waitFor()
        if (exitCode != 0) {
            val errorText = tarProcess.inputStream.bufferedReader().readText()
            tgzFile.delete()
            throw IllegalStateException("Failed to extract tarball. Native tar exit code: $exitCode, Error: $errorText")
        }

        tgzFile.delete()

        val extractedDir = rootDir.listFiles()?.firstOrNull { it.isDirectory && it.name.startsWith("cockroach-") }
        if (extractedDir != null) {
            val extractedBinary = File(extractedDir, "cockroach")
            if (extractedBinary.exists()) {
                Files.move(extractedBinary.toPath(), binaryFile.toPath())
            }
            extractedDir.deleteRecursively()
        }
    }

    private fun downloadAndExtractWindowsZip() {
        val zipFile = File(rootDir, "cockroach.zip")
        consoleLog.info("[Cockroach] Downloading stable Windows amd64 zip from $windowsDownloadUrl...")
        URI(windowsDownloadUrl).toURL().openStream().use { input ->
            zipFile.outputStream().use { output ->
                input.copyTo(output)
            }
        }
        verifyPublishedChecksum(zipFile, windowsDownloadUrl)

        consoleLog.info("[Cockroach] Extracting zip file...")
        ZipInputStream(zipFile.inputStream().buffered()).use { zis ->
            var entry = zis.nextEntry
            while (entry != null) {
                if (!com.obsidianscout.utils.UpdateValidator.isSafeZipPath(rootDir, entry.name)) {
                    zipFile.delete()
                    throw IllegalStateException("CockroachDB zip entry is outside the install directory: ${entry.name}")
                }
                val newFile = File(rootDir, entry.name)
                if (entry.isDirectory) {
                    newFile.mkdirs()
                } else {
                    newFile.parentFile.mkdirs()
                    newFile.outputStream().use { fos ->
                        zis.copyTo(fos)
                    }
                }
                entry = zis.nextEntry
            }
        }

        zipFile.delete()

        val extractedDir = rootDir.listFiles()?.firstOrNull { it.isDirectory && it.name.startsWith("cockroach-") }
        if (extractedDir != null) {
            val extractedBinary = File(extractedDir, "cockroach.exe")
            if (extractedBinary.exists()) {
                Files.move(extractedBinary.toPath(), binaryFile.toPath())
            }
            extractedDir.deleteRecursively()
        }
    }

    private fun getTailscaleIp(): String {
        consoleLog.info("[Cockroach] Locating Tailscale interface...")
        val maxWaitMs = 60_000
        val start = System.currentTimeMillis()
        while (System.currentTimeMillis() - start < maxWaitMs) {
            try {
                val interfaces = NetworkInterface.getNetworkInterfaces()
                if (interfaces != null) {
                    while (interfaces.hasMoreElements()) {
                        val netInterface = interfaces.nextElement()
                        val name = netInterface.name.lowercase()
                        val displayName = netInterface.displayName.lowercase()
                        if (name.contains("tailscale") || displayName.contains("tailscale") || name.startsWith("utun") || name.contains("tun")) {
                            val addresses = netInterface.inetAddresses
                            while (addresses.hasMoreElements()) {
                                val addr = addresses.nextElement()
                                if (!addr.isLoopbackAddress && addr is Inet4Address && addr.hostAddress.startsWith("100.")) {
                                    return addr.hostAddress
                                }
                            }
                        }
                    }
                }
                
                val allInterfaces = NetworkInterface.getNetworkInterfaces()
                if (allInterfaces != null) {
                    while (allInterfaces.hasMoreElements()) {
                        val netInterface = allInterfaces.nextElement()
                        val addresses = netInterface.inetAddresses
                        while (addresses.hasMoreElements()) {
                            val addr = addresses.nextElement()
                            if (!addr.isLoopbackAddress && addr is Inet4Address && addr.hostAddress.startsWith("100.")) {
                                return addr.hostAddress
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                // Ignore transient network errors during boot-time lookup
            }
            Thread.sleep(2000)
        }

        val fallbackEnv = System.getenv("COCKROACH_TAILSCALE_FALLBACK")
        if (!fallbackEnv.isNullOrBlank()) {
            consoleLog.warn("[Cockroach] WARNING: Tailscale interface not found. Using fallback env: $fallbackEnv")
            return fallbackEnv
        }
        
        throw IllegalStateException("Tailscale network interface (IP starting with 100.x.y.z) not found after waiting 60s. CockroachDB orchestration requires Tailscale to be running.")
    }

    /**
     * Makes sure this node has certificates signed by the cluster's shared CA. Every node must use the same CA or
     * they refuse each other's connections, so a node without certs first asks its peers for the CA (a node joining
     * a secure cluster). Only when no peer has one does it make its own, which is right for a single new node.
     */
    /**
     * Makes sure this node has certificates signed by the cluster's shared CA. Every node must use the same CA or
     * they refuse each other's connections, so a node without certs first gets the CA from a peer (a node joining
     * a secure cluster, or one whose certs were lost). It only makes its own CA when no peer has one.
     */
    private fun generateCertificates(tailscaleIp: String, peerIps: List<String>) {
        val certsDir = File(rootDir, "certs")
        val caCrt = File(certsDir, "ca.crt")
        val caKey = File(certsDir, "ca.key")
        if (!caCrt.exists()) {
            val deadline = System.currentTimeMillis() + 120_000
            var lastPendingLog = 0L
            var lookup = CockroachSecurityService.fetchCaFromPeers(peerIps)
            while (true) {
                when (lookup) {
                    // Waits as long as it takes for a super admin to accept this server on the cluster management page.
                    is CockroachSecurityService.CaLookup.Pending -> if (System.currentTimeMillis() - lastPendingLog > 60_000) {
                        lastPendingLog = System.currentTimeMillis()
                        consoleLog.warn("[Cockroach] This server is waiting to be accepted into the secure cluster. " +
                            "Accept $tailscaleIp under Database Security on the cluster management page.")
                    }
                    is CockroachSecurityService.CaLookup.Unreachable -> if (System.currentTimeMillis() < deadline) {
                        consoleLog.warn("[Cockroach] Waiting for a peer to share the cluster CA (unreachable: ${lookup.ips.joinToString()})...")
                    } else break
                    else -> break
                }
                Thread.sleep(5_000)
                lookup = CockroachSecurityService.fetchCaFromPeers(peerIps)
            }
            certsDir.mkdirs()
            when (lookup) {
                is CockroachSecurityService.CaLookup.Found -> {
                    consoleLog.info("[Cockroach] Using the cluster's shared CA from ${lookup.fromIp}.")
                    caCrt.writeText(lookup.caCrt)
                    caKey.writeText(lookup.caKey)
                    lookup.caSigningCrt?.let { File(certsDir, "ca-signing.crt").writeText(it) }
                }
                is CockroachSecurityService.CaLookup.NoneExists -> {
                    consoleLog.info("[Cockroach] No peer has a cluster CA; creating a new one for this node.")
                    runCommand(listOf(binaryFile.absolutePath, "cert", "create-ca", "--certs-dir=${certsDir.absolutePath}", "--ca-key=${caKey.absolutePath}")).waitFor()
                }
                is CockroachSecurityService.CaLookup.Rejected -> throw IllegalStateException(
                    "A super admin rejected this server ($tailscaleIp) from joining the secure cluster (answered by ${lookup.byIp})."
                )
                is CockroachSecurityService.CaLookup.Pending -> error("unreachable")
                is CockroachSecurityService.CaLookup.Unreachable -> throw IllegalStateException(
                    "Secure mode is on but no peer could share the cluster CA (unreachable: ${lookup.ips.joinToString()}). " +
                        "A CA of this node's own would lock it out of the cluster, so start it again once a peer is up."
                )
            }
        }
        if (!caKey.exists()) {
            // Without the CA key this node can't sign anything new; use whatever certs are already here.
            return
        }
        CockroachSecurityService.ensureNodeAndRootCerts(binaryFile, certsDir, caKey, tailscaleIp) { runCommand(it).waitFor() }
    }

    private fun startCockroachProcess(
        tailscaleIp: String,
        port: Int,
        peers: List<Pair<String, Int>>,
        isInsecure: Boolean
    ): Process {
        val logFile = File(rootDir, "cockroach.log")
        
        val cmd = mutableListOf(
            binaryFile.absolutePath,
            "start",
            "--listen-addr=$tailscaleIp:$port",
            "--advertise-addr=$tailscaleIp:$port",
            "--http-addr=$tailscaleIp:${port + 1}",
            "--store=${File(rootDir, "data").absolutePath}",
            "--logtostderr=INFO",
            "--vmodule=replicate_queue=1,allocator=1,rebalancer=1",
            "--max-offset=500ms"
        )

        if (isInsecure) {
            cmd.add("--insecure")
        } else {
            val certsDir = File(rootDir, "certs")
            cmd.add("--certs-dir=${certsDir.absolutePath}")
        }

        if (peers.isNotEmpty()) {
            val joinStr = peers.joinToString(",") { "${it.first}:${it.second}" }
            cmd.add("--join=$joinStr")
        } else {
            cmd.add("--join=$tailscaleIp:$port")
        }

        consoleLog.info("[Cockroach] Executing command: ${cmd.joinToString(" ")}")

        val pb = ProcessBuilder(cmd)
            .directory(rootDir)
            .redirectOutput(ProcessBuilder.Redirect.appendTo(logFile))
            .redirectError(ProcessBuilder.Redirect.appendTo(logFile))

        return pb.start()
    }

    private fun initializeCluster(tailscaleIp: String, port: Int, isInsecure: Boolean) {
        val logFile = File(rootDir, "cockroach.log")
        val cmd = mutableListOf(
            binaryFile.absolutePath,
            "init",
            "--host=$tailscaleIp:$port"
        )

        if (isInsecure) {
            cmd.add("--insecure")
        } else {
            val certsDir = File(rootDir, "certs")
            cmd.add("--certs-dir=${certsDir.absolutePath}")
        }

        val initPb = ProcessBuilder(cmd)
            .directory(rootDir)
            .redirectOutput(ProcessBuilder.Redirect.appendTo(logFile))
            .redirectError(ProcessBuilder.Redirect.appendTo(logFile))

        val initProcess = initPb.start()
        val exitCode = initProcess.waitFor()
        consoleLog.info("[Cockroach] Cluster initialization returned exit code: $exitCode")
    }

    private var certRenewalJob: Job? = null

    /**
     * Twice a day, renews this node's certificates when they are within 30 days of expiring. CockroachDB reloads
     * certificates on SIGHUP on Linux and macOS; Windows has no SIGHUP, so the server restarts instead, at a time
     * spread by its IP so the nodes don't all restart together and the cluster keeps quorum.
     */
    private fun startCertRenewalMonitor() {
        if (isInsecure || certRenewalJob?.isActive == true) return
        certRenewalJob = CoroutineScope(Dispatchers.IO).launch {
            while (isActive) {
                try {
                    CockroachSecurityService.pruneExpiredCas()
                    if (CockroachSecurityService.renewLocalCertsIfDue(tailscaleIp)) {
                        // Spread over 6 hours by IP so Windows nodes, which restart to load certs, don't go down together.
                        reloadCertificates((tailscaleIp.hashCode().toLong() and 0x7fffffff) % (6 * 60 * 60 * 1000L))
                    }
                    // Replaces the cluster CA about 6 months before it expires (only the lowest-IP node acts).
                    CockroachSecurityService.rotateCaIfDue()
                } catch (e: Exception) {
                    consoleLog.error("[Cockroach] Certificate check failed: ${e.message}")
                }
                // Check hourly while a CA rotation is under way so it finishes promptly, else twice a day.
                delay(if (CockroachSecurityService.hasPendingCaRotation()) 60 * 60 * 1000L else 12 * 60 * 60 * 1000L)
            }
        }
    }

    /**
     * Makes the running CockroachDB load changed certificate files. Linux and macOS reload on SIGHUP right away;
     * Windows has no SIGHUP, so this server restarts after [delayMs].
     */
    private fun reloadCertificates(delayMs: Long) {
        val pid = process?.pid()
        if (!isWindows && pid != null) {
            ProcessBuilder("kill", "-HUP", pid.toString()).start().waitFor()
            CockroachSecurityService.markCaLoaded()
            consoleLog.info("[Cockroach] Told CockroachDB to reload its certificates.")
        } else {
            CockroachSecurityService.restartScheduled = true
            consoleLog.warn("[Cockroach] Certificates changed; restarting in ${delayMs / 60_000} minutes to load them.")
            com.obsidianscout.admin.ClusterManagementService.restartLocalProcess(delayMs)
        }
    }

    fun startReplicationMonitor() {
        startCertRenewalMonitor()
        replicationJob?.cancel()
        healthProbeJob?.cancel()

        // Proactive Raft health probe running every 3s (healthy) or 5s (offline)
        healthProbeJob = CoroutineScope(Dispatchers.IO).launch {
            while (isActive) {
                try {
                    val wasLost = isQuorumLost
                    checkQuorumStatus()
                    if (!wasLost && isQuorumLost) {
                        consoleLog.info("[Cockroach] Cluster quorum loss proactively detected by health probe! Switched read transactions to AS OF SYSTEM TIME offline mode.")
                    } else if (wasLost && !isQuorumLost) {
                        consoleLog.info("[Cockroach] Cluster quorum restored! Resumed live read/write mode.")
                    }
                } catch (_: Exception) {}
                delay(if (isQuorumLost) 5000L else 3000L)
            }
        }

        replicationJob = CoroutineScope(Dispatchers.IO).launch {
            var currentReplicas = getReplicationFactorFromDb().let { if (it > 0) it else 1 }
            var nodesBelowThreeStart = 0L
            var lastDiagnosticsTime = 0L
            var lastLeaseHealTime = 0L
            var lastQueueHealTime = 0L
            var lastClockSyncTime = 0L
            var consecutiveInvalidLeaseRounds = 0
            consoleLog.info("[Cockroach] Starting background replication monitor (current replication factor: $currentReplicas)...")
            while (isActive) {
                try {
                    val now = System.currentTimeMillis()

                    // ── Self-Healing: Local Process Crash ─────────────────────────────
                    val localProcess = process
                    if (localProcess != null && !localProcess.isAlive) {
                        val exitCode = localProcess.exitValue()
                        consoleLog.info("[ProcessMonitor] Local CockroachDB process has died (exit=$exitCode). Preserving data directory and restarting...")
                        try {
                            val peers = try {
                                GoogleSheetsManager.fetchPeers(cluster.google_sheet_url, cluster.google_sheet_password)
                            } catch (e: Exception) {
                                emptyList<Pair<String, Int>>()
                            }
                            val joinPeers = if (peers.isNotEmpty()) peers else listOf(Pair(tailscaleIp, port))
                            val newProc = startCockroachProcess(tailscaleIp, port, joinPeers, isInsecure)
                            process = newProc
                            isDbActive = true
                            consoleLog.info("[ProcessMonitor] CockroachDB restarted. Waiting for port to open...")
                            waitForPort(tailscaleIp, port, 45)
                            consoleLog.info("[ProcessMonitor] CockroachDB port open. Node rejoining cluster with preserved identity.")
                        } catch (e: Exception) {
                            consoleLog.error("[ProcessMonitor] Failed to restart CockroachDB: ${e.message}")
                        }
                    }

                    checkQuorumStatus()

                    val activeNodes = getActiveNodesCount()
                    if (activeNodes >= 3) {
                        nodesBelowThreeStart = 0L
                        if (currentReplicas < 3) {
                            consoleLog.info("[Cockroach] $activeNodes active nodes detected. Upgrading cluster replication factor to 3...")
                            if (setReplicationFactor(3)) {
                                currentReplicas = 3
                                consoleLog.info("[Cockroach] Replication factor successfully set to 3.")
                                applySnapshotRateLimits()
                            }
                        }
                    } else if (activeNodes < 3) {
                        if (nodesBelowThreeStart == 0L) {
                            nodesBelowThreeStart = now
                        }
                        // Intentionally keep cluster replication factor at 3 without downscaling to 1.
                        // This prevents split-brain writes/divergent histories and ensures seamless Raft consensus catch-up upon node reconnection,
                        // while readTransaction safely serves latest available committed reads via AS OF SYSTEM TIME.
                    }

                    // ── Self-Healing: Invalid Leases ──────────────────────────────────
                    if (now - lastLeaseHealTime > 30_000) {
                        val invalidLeases = getMetricValue("replicas.leaders_invalid_lease")
                        val totalLeaders  = getMetricValue("replicas.leaders")
                        val leaseholders  = getMetricValue("replicas.leaseholders")
                        if (invalidLeases != null && totalLeaders != null && leaseholders != null) {
                            val allInvalid = totalLeaders > 0 && leaseholders == 0L && invalidLeases >= totalLeaders
                            if (allInvalid) {
                                consecutiveInvalidLeaseRounds++
                                consoleLog.info("[LeaseHealer] All $invalidLeases leases are invalid (round $consecutiveInvalidLeaseRounds). Leaseholders=0. Triggering lease re-acquisition...")
                                healInvalidLeases()
                            } else {
                                if (consecutiveInvalidLeaseRounds > 0)
                                    consoleLog.info("[LeaseHealer] Leases recovered. Leaseholders=$leaseholders, Invalid=$invalidLeases")
                                consecutiveInvalidLeaseRounds = 0
                            }
                        }
                        lastLeaseHealTime = now
                    }

                    // ── Self-Healing: Frozen Replicate Queue ─────────────────────────
                    if (now - lastQueueHealTime > 60_000) {
                        val pending     = getMetricValue("queue.replicate.pending")
                        val addReplica  = getMetricValue("queue.replicate.addreplica")
                        val snapshots   = getMetricValue("range.snapshots.generated")
                        val underRep    = getMetricValue("ranges.underreplicated")
                        if (pending != null && addReplica != null && snapshots != null && underRep != null) {
                            val queueFrozen = pending > 0 && addReplica == 0L && snapshots == 0L && underRep > 0
                            if (queueFrozen) {
                                consoleLog.info("[QueueHealer] Replicate queue frozen: pending=$pending, addreplica=0, snapshots=0, underRep=$underRep. Applying remediation...")
                                healFrozenReplicateQueue()
                            } else if (underRep == 0L) {
                                consoleLog.info("[QueueHealer] Cluster fully replicated.")
                            }
                        }
                        lastQueueHealTime = now
                    }

                    // ── Self-Healing: Clock Drift Check ──────────────────────────────
                    if (now - lastClockSyncTime > 60_000) {
                        val closedTsLagMs = (getMetricValue("kv.closed_timestamp.max_behind_nanos") ?: 0L) / 1_000_000
                        if (closedTsLagMs > 3000) {
                            consoleLog.info("[ClockHealer] ℹ️ Closed_ts=${closedTsLagMs}ms behind. Verifying system clock sync...")
                            forceNtpSync()
                        }
                        lastClockSyncTime = now
                    }

                    if (now - lastDiagnosticsTime > 30_000) {
                        runReplicationDiagnostics()
                        lastDiagnosticsTime = now
                    }
                } catch (e: Exception) {
                    consoleLog.error("[ReplicationMonitor] Error in monitor loop: ${e.message}")
                }
                delay(10_000)
            }
        }
    }

    private fun getMetricValue(metricName: String): Long? {
        if (isQuorumLost) return null
        return try {
            val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return null
            ds.connection.use { conn ->
                conn.createStatement().use { stmt ->
                    stmt.queryTimeout = 2
                    try { stmt.execute("SET allow_unsafe_internals = true") } catch (_: Exception) {}
                    stmt.executeQuery(
                        "SELECT value FROM crdb_internal.node_metrics WHERE name = '$metricName' LIMIT 1"
                    ).use { rs ->
                        if (rs.next()) rs.getLong(1) else null
                    }
                }
            }
        } catch (e: Exception) {
            null
        }
    }

    internal fun readTailLines(file: File, maxLines: Int): List<String> {
        if (!file.exists() || file.length() == 0L) return emptyList()
        return try {
            val fileLength = file.length()
            val maxBytesToRead = (maxLines * 300L).coerceAtMost(2_000_000L)
            val buffer = ArrayDeque<String>(maxLines)

            if (fileLength > maxBytesToRead) {
                java.io.RandomAccessFile(file, "r").use { raf ->
                    raf.seek(fileLength - maxBytesToRead)
                    raf.readLine() // Discard first line since seek might start mid-line
                    var line: String? = raf.readLine()
                    while (line != null) {
                        if (buffer.size >= maxLines) {
                            buffer.removeFirst()
                        }
                        buffer.addLast(line)
                        line = raf.readLine()
                    }
                }
            } else {
                file.useLines { lineSequence ->
                    for (line in lineSequence) {
                        if (buffer.size >= maxLines) {
                            buffer.removeFirst()
                        }
                        buffer.addLast(line)
                    }
                }
            }
            buffer.toList()
        } catch (e: Exception) {
            emptyList()
        }
    }

    internal fun checkForFatalDiskError(linesToScan: List<String>? = null): Boolean {
        return try {
            val lines = linesToScan ?: run {
                val logFile = File(rootDir, "cockroach.log")
                if (!logFile.exists()) return false
                readTailLines(logFile, 200)
            }
            lines.any { line ->
                val isPebbleOrFatal = line.startsWith("F") || line.contains("fatal error") || line.contains("hard disk failure")
                val isTransientSlowness = line.contains("disk_slowness_detected") || line.contains("disk slowness detected") ||
                        line.contains("disk_slowness_cleared") || line.contains("slow heartbeat") || line.contains("disk write failed")
                isPebbleOrFatal && !isTransientSlowness && (line.contains("faulty hardware") || line.contains("storage/pebble: fatal") || line.contains("terminating due to a fatal"))
            }
        } catch (e: Exception) {
            false
        }
    }

    private fun healInvalidLeases() {
        try {
            val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return
            ds.connection.use { conn ->
                conn.createStatement().use { stmt ->
                    stmt.execute("SET allow_unsafe_internals = true")

                    try {
                        stmt.execute("SET CLUSTER SETTING kv.snapshot_rebalance.max_rate = '32 MiB'")
                        consoleLog.info("[LeaseHealer] Reset snapshot rates to 32 MiB")
                    } catch (e: Exception) {
                        consoleLog.warn("[LeaseHealer] Could not set snapshot rates: ${e.message}")
                    }

                    consoleLog.info("[LeaseHealer] Lease healing check complete.")
                }
            }
        } catch (e: Exception) {
            consoleLog.error("[LeaseHealer] Healing failed: ${e.message}")
        }
    }

    private fun healFrozenReplicateQueue() {
        try {
            val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return
            ds.connection.use { conn ->
                conn.createStatement().use { stmt ->
                    stmt.execute("SET allow_unsafe_internals = true")

                    try {
                        stmt.execute("SET CLUSTER SETTING kv.snapshot_rebalance.max_rate = '32 MiB'")
                        consoleLog.info("[QueueHealer] Set snapshot rates to 32 MiB to maintain transfer speed")
                    } catch (e: Exception) {
                        consoleLog.warn("[QueueHealer] Could not set snapshot rates: ${e.message}")
                    }

                    consoleLog.info("[QueueHealer] Queue heal check complete.")
                }
            }
        } catch (e: Exception) {
            consoleLog.error("[QueueHealer] Healing failed: ${e.message}")
        }
    }

    private fun forceNtpSync() {
        try {
            val cmd = if (isWindows) {
                listOf("w32tm", "/resync", "/force")
            } else {
                val chronyAvailable = try {
                    ProcessBuilder("which", "chronyc").start().waitFor() == 0
                } catch (e: Exception) { false }
                if (chronyAvailable) listOf("sudo", "chronyc", "makestep")
                else listOf("sudo", "ntpdate", "-s", "time.cloudflare.com")
            }
            val p = ProcessBuilder(cmd).redirectErrorStream(true).start()
            val exited = p.waitFor(10, java.util.concurrent.TimeUnit.SECONDS)
            val output = p.inputStream.bufferedReader().use { it.readText() }.trim()
            if (exited && p.exitValue() == 0) {
                consoleLog.info("[ClockHealer] NTP resync succeeded: $output")
            } else {
                consoleLog.info("[ClockHealer] NTP resync exited=${if(exited) p.exitValue() else -1}: $output")
            }
        } catch (e: Exception) {
            consoleLog.error("[ClockHealer] Failed to run NTP resync: ${e.message}")
        }
    }

    private fun runReplicationDiagnostics() {
        if (isQuorumLost) return
        val invalidLeases = getMetricValue("replicas.leaders_invalid_lease") ?: -1L
        val leaseholders  = getMetricValue("replicas.leaseholders") ?: -1L
        val snapGenerated = getMetricValue("range.snapshots.generated") ?: -1L
        val queuePending  = getMetricValue("queue.replicate.pending") ?: -1L
        val addReplica    = getMetricValue("queue.replicate.addreplica") ?: -1L
        val closedTsLagMs = (getMetricValue("kv.closed_timestamp.max_behind_nanos") ?: 0L) / 1_000_000

        val recentLogLines = try {
            val logFile = File(rootDir, "cockroach.log")
            if (logFile.exists()) {
                val allLines = readTailLines(logFile, 3000)
                val matchedLines = mutableListOf<String>()
                val maxLines = allLines.size
                var i = 0
                while (i < maxLines) {
                    val line = allLines[i]
                    if (line.contains("new range lease") || line.contains("replica_proposal.go")) { i++; continue }
                    val lower = line.lowercase()
                    if (lower.contains("warning") || lower.contains("error") || lower.contains("allocator") ||
                        lower.contains("replicate") || lower.contains("raft") || lower.contains("purgatory")) {
                        matchedLines.add(line)
                        var j = i + 1
                        while (j < maxLines && j < i + 6) {
                            val nextLine = allLines[j]
                            if (nextLine.startsWith(" ") || nextLine.startsWith("\t") ||
                                nextLine.contains("Error types:") || nextLine.contains("wrapper:") ||
                                nextLine.contains("failed:")) {
                                matchedLines.add("    $nextLine"); j++
                            } else break
                        }
                        i = j - 1
                    }
                    i++
                }
                matchedLines.takeLast(30)
            } else emptyList()
        } catch (e: Exception) { emptyList() }

        try {
            val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return
            ds.connection.use { conn ->
                conn.createStatement().use { stmt ->
                    stmt.queryTimeout = 3
                    try { stmt.execute("SET allow_unsafe_internals = true;") } catch (_: Exception) {}

                    consoleLog.info("=========================================================================")
                    consoleLog.info("[Replication Diagnostics] Running cluster health check...")

                    val peerIps = mutableListOf<String>()
                    consoleLog.info("[Replication Diagnostics] Gossip Nodes:")
                    try {
                        stmt.executeQuery("SELECT node_id, address FROM crdb_internal.gossip_nodes;").use { rs ->
                            var count = 0
                            while (rs.next()) {
                                val id = rs.getInt("node_id")
                                val address = rs.getString("address")
                                consoleLog.info("  - Node #$id: $address")
                                peerIps.add(address)
                                count++
                            }
                            consoleLog.info("  Total Gossip Nodes: $count")
                        }
                    } catch (e: Exception) {
                        consoleLog.warn("  Could not query gossip nodes: ${e.message?.substringBefore("\n")}")
                    }

                    consoleLog.info("[Replication Diagnostics] Outbound Network Connectivity Check (Port 26257):")
                    for (addr in peerIps) {
                        val ip = addr.substringBefore(":")
                        val p  = addr.substringAfter(":").toIntOrNull() ?: 26257
                        try {
                            java.net.Socket().use { socket ->
                                socket.connect(java.net.InetSocketAddress(ip, p), 3000)
                                consoleLog.info("  - Connection to $ip:$p: SUCCESS")
                            }
                        } catch (e: Exception) {
                            consoleLog.error("  - Connection to $ip:$p: FAILED (${e.message})")
                        }
                    }

                    try {
                        stmt.executeQuery("SELECT count(*) FROM crdb_internal.ranges WHERE array_length(replicas, 1) < 3;").use { rs ->
                            if (rs.next()) consoleLog.info("[Replication Diagnostics] Under-replicated ranges: ${rs.getInt(1)}")
                        }
                    } catch (e: Exception) {
                        val msg = e.message ?: ""
                        if (msg.contains("lost quorum") || msg.contains("replica unavailable") || msg.contains("poisoned latch")) {
                            consoleLog.info("[Replication Diagnostics] ⚠️  QUORUM LOSS — ${msg.substringBefore("\n").take(120)}")
                        } else {
                            consoleLog.info("[Replication Diagnostics] Under-replicated count unavailable: ${msg.substringBefore("\n").take(80)}")
                        }
                    }

                    consoleLog.info("[Replication Diagnostics] Lease health: leaseholders=$leaseholders, invalid=$invalidLeases")
                    consoleLog.info("[Replication Diagnostics] Snapshot queue: generated=$snapGenerated, pending=$queuePending, addreplica=$addReplica")
                    consoleLog.info("[Replication Diagnostics] Raft commit lag: closed_ts=${closedTsLagMs}ms behind")
                    if (invalidLeases > 0 && leaseholders == 0L)
                        consoleLog.info("[Replication Diagnostics] ⚠️  ALL LEASES INVALID — replication queue frozen")
                    if (snapGenerated == 0L && queuePending > 0L)
                        consoleLog.info("[Replication Diagnostics] ⚠️  QUEUE FROZEN — ${queuePending} pending but 0 snapshots sent")
                }
            }
        } catch (e: Exception) {
            consoleLog.warn("[Replication Diagnostics] Could not complete diagnostics: ${e.message}")
        }

        consoleLog.error("[Replication Diagnostics] Recent CockroachDB Warnings/Errors (From Log):")
        if (recentLogLines.isEmpty()) {
            consoleLog.info("  No recent warnings or replication events found in log.")
        } else {
            for (line in recentLogLines) consoleLog.info("  $line")
        }
        consoleLog.info("=========================================================================")
    }

    private fun runSqlViaJdbc(tailscaleIp: String, port: Int, isInsecure: Boolean, block: (java.sql.Connection) -> Unit) {
        val url = rootJdbcUrl(tailscaleIp, port, "defaultdb", isInsecure)
        try {
            Class.forName("org.postgresql.Driver")
            java.sql.DriverManager.getConnection(url, "root", "").use { conn ->
                block(conn)
            }
        } catch (e: Exception) {
            consoleLog.error("[Cockroach] JDBC connection failed to $tailscaleIp:$port: ${e.message}")
            throw e
        }
    }

    private fun getActiveNodesCount(): Int {
        if (isQuorumLost) return 1
        var count = 1
        try {
            val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource
            if (ds != null) {
                ds.connection.use { conn ->
                    conn.createStatement().use { stmt ->
                        stmt.queryTimeout = 2
                        try { stmt.execute("SET allow_unsafe_internals = true;") } catch (_: Exception) {}
                        stmt.executeQuery("SELECT count(*) FROM crdb_internal.gossip_nodes;").use { rs ->
                            if (rs.next()) {
                                count = rs.getInt(1)
                            }
                        }
                    }
                }
            }
        } catch (e: Exception) {
            // Ignored during quorum loss
        }
        return count
    }

    private fun applySnapshotRateLimits() {
        try {
            val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return
            ds.connection.use { conn ->
                conn.createStatement().use { stmt ->
                    try { stmt.execute("SET CLUSTER SETTING kv.snapshot_rebalance.max_rate = '32 MiB'") } catch (_: Exception) {}
                    try { stmt.execute("SET CLUSTER SETTING kv.replication_reports.interval = '30s'") } catch (_: Exception) {}
                    try { stmt.execute("SET CLUSTER SETTING kv.closed_timestamp.target_duration = '1s'") } catch (_: Exception) {}
                    try { stmt.execute("SET CLUSTER SETTING kv.closed_timestamp.side_transport_interval = '200ms'") } catch (_: Exception) {}
                    consoleLog.info("[Cockroach] Snapshot rate limits, follower read defaults, closed timestamp targets, and Tailscale VPN liveness thresholds applied.")
                }
            }
        } catch (e: Exception) {
            consoleLog.warn("[Cockroach] Warning: could not apply snapshot rate limits: ${e.message}")
        }
    }

    private fun getReplicationFactorFromDb(): Int {
        try {
            val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return 0
            ds.connection.use { conn ->
                conn.createStatement().use { stmt ->
                    stmt.executeQuery("SHOW ZONE CONFIGURATION FROM RANGE default").use { rs ->
                        while (rs.next()) {
                            val config = rs.getString("raw_config_sql") ?: rs.getString(1) ?: ""
                            val match = Regex("""num_replicas\s*=\s*(\d+)""").find(config)
                            if (match != null) {
                                return match.groupValues[1].toInt()
                            }
                        }
                    }
                }
            }
        } catch (e: Exception) {
            // ignore
        }
        return 0
    }

    fun isClusterHealthy(): Boolean {
        return try {
            val unavailable = getMetricValue("ranges.unavailable") ?: 0L
            val underRep    = getMetricValue("ranges.underreplicated") ?: 0L
            unavailable == 0L && underRep < 5L
        } catch (e: Exception) {
            true
        }
    }

    private fun setReplicationFactor(replicas: Int): Boolean {
        try {
            val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return false
            val current = getReplicationFactorFromDb()
            if (current == replicas) {
                return true
            }
            val dbName = appConfig.database.cockroach.database.lowercase()
            ds.connection.use { conn ->
                conn.createStatement().use { stmt ->
                    consoleLog.info("[Cockroach] Upgrading cluster replication factor (default, system, database) to $replicas (was $current)...")
                    try { stmt.execute("ALTER RANGE default CONFIGURE ZONE USING num_replicas = $replicas") } catch (e: Exception) {}
                    try { stmt.execute("ALTER RANGE system CONFIGURE ZONE USING num_replicas = $replicas") } catch (e: Exception) {}
                    try {
                        stmt.execute("CREATE DATABASE IF NOT EXISTS \"$dbName\"")
                        stmt.execute("ALTER DATABASE \"$dbName\" CONFIGURE ZONE USING num_replicas = $replicas")
                    } catch (e: Exception) {
                        consoleLog.info("[Cockroach] Note configuring zone for $dbName: ${e.message}")
                    }
                    if (dbName != "obsidianscoutjava") {
                        try {
                            stmt.execute("CREATE DATABASE IF NOT EXISTS \"obsidianscoutjava\"")
                            stmt.execute("ALTER DATABASE \"obsidianscoutjava\" CONFIGURE ZONE USING num_replicas = $replicas")
                        } catch (e: Exception) {}
                    }
                }
            }
            return true
        } catch (e: Exception) {
            consoleLog.error("[Cockroach] Error setting replication factor: ${e.message}")
            return false
        }
    }

    private fun configureClusterReplication(
        tailscaleIp: String,
        port: Int,
        isInsecure: Boolean
    ) {
        try {
            val current = getReplicationFactorFromDb()
            consoleLog.info("[Cockroach] Initial cluster replication factor check: currently at $current replicas.")
            if (current == 0) {
                setReplicationFactor(1)
            }
        } catch (e: Exception) {
            consoleLog.error("[Cockroach] Failed checking cluster replication factor: ${e.message}")
        }
    }

    private fun createDatabaseUser(
        tailscaleIp: String,
        port: Int,
        dbUser: String,
        dbPass: String,
        isInsecure: Boolean
    ) {
        try {
            runSqlViaJdbc(tailscaleIp, port, isInsecure) { conn ->
                conn.createStatement().use { stmt ->
                    val quotedPass = dbPass.replace("'", "''")
                    stmt.execute("CREATE USER IF NOT EXISTS \"$dbUser\" WITH PASSWORD '$quotedPass'")
                    // Keep the password in step with app-config.json, which is where every node reads it from.
                    stmt.execute("ALTER USER \"$dbUser\" WITH PASSWORD '$quotedPass'")
                }
            }
        } catch (e: Exception) {
            consoleLog.error("[Cockroach] Failed database user setup: ${e.message}")
            return
        }

        // Give the app user a least-privilege role instead of admin. This runs on every startup so new
        // grants land automatically. Admin is only taken away once a test login as the app user proves the
        // role covers what the app does; otherwise the user keeps admin and we try again next startup.
        val grantsApplied = try {
            applyAppRoleGrants(tailscaleIp, port, dbUser, isInsecure)
        } catch (e: Exception) {
            consoleLog.error("[Cockroach] Failed applying $APP_ROLE grants: ${e.message}")
            false
        }
        val probeError = if (grantsApplied) probeAppUserPrivileges(tailscaleIp, port, dbUser, dbPass, isInsecure) else "grants not applied"

        try {
            runSqlViaJdbc(tailscaleIp, port, isInsecure) { conn ->
                conn.createStatement().use { stmt ->
                    if (probeError == null) {
                        stmt.execute("REVOKE admin FROM \"$dbUser\"")
                        consoleLog.info("[Cockroach] '$dbUser' now runs with role $APP_ROLE (admin revoked).")
                    } else {
                        stmt.execute("GRANT admin TO \"$dbUser\"")
                        consoleLog.warn("[Cockroach] Keeping admin on '$dbUser' because the $APP_ROLE check failed: $probeError")
                    }
                }
            }
        } catch (e: Exception) {
            // GRANT/REVOKE are rejected while a major-version upgrade is not yet finalized; the user keeps
            // whatever it had and this is retried on the next startup.
            consoleLog.warn("[Cockroach] Could not update admin membership for '$dbUser' (will retry next startup): ${e.message}")
        }
    }

    /** Creates [APP_ROLE], grants it what the app needs, and makes [dbUser] a member. Returns true if every grant succeeded. */
    private fun applyAppRoleGrants(tailscaleIp: String, port: Int, dbUser: String, isInsecure: Boolean): Boolean {
        val databases = linkedSetOf("obsidianscoutjava", appConfig.database.cockroach.database.lowercase())
            .filter { it.matches(Regex("[a-z0-9_]+")) }
        var ok = true
        runSqlViaJdbc(tailscaleIp, port, isInsecure) { conn ->
            conn.createStatement().use { stmt ->
                fun run(sql: String) {
                    try { stmt.execute(sql) } catch (e: Exception) {
                        ok = false
                        consoleLog.warn("[Cockroach] Grant step failed ($sql): ${e.message}")
                    }
                }
                run("CREATE ROLE IF NOT EXISTS $APP_ROLE")
                // Role options are not inherited from roles, so CREATEDB goes on the user itself.
                run("ALTER ROLE \"$dbUser\" WITH CREATEDB")
                for (db in databases) {
                    run("CREATE DATABASE IF NOT EXISTS \"$db\"")
                    // Owning the database covers its tables, schema changes and its zone config.
                    run("ALTER DATABASE \"$db\" OWNER TO \"$dbUser\"")
                    run("GRANT ALL ON DATABASE \"$db\" TO $APP_ROLE")
                    run("GRANT ALL ON \"$db\".public.* TO $APP_ROLE")
                    // Since 26.4 only an object's owner may ALTER it, and schema updates ALTER existing tables.
                    // Tables made while the app ran as root are root's, so hand them to the app user.
                    val objects = try {
                        stmt.executeQuery("SELECT table_name, type, owner FROM [SHOW TABLES FROM \"$db\"] WHERE schema_name = 'public'").use { rs ->
                            buildList { while (rs.next()) add(Triple(rs.getString(1), rs.getString(2), rs.getString(3))) }
                        }
                    } catch (e: Exception) {
                        ok = false
                        consoleLog.warn("[Cockroach] Could not list tables in $db: ${e.message}")
                        emptyList()
                    }
                    for ((name, type, owner) in objects) {
                        if (owner == dbUser) continue
                        val kind = when (type.lowercase()) { "view" -> "VIEW"; "sequence" -> "SEQUENCE"; else -> "TABLE" }
                        run("ALTER $kind \"$db\".public.\"${name.replace("\"", "\"\"")}\" OWNER TO \"$dbUser\"")
                    }
                }
                // Cluster-level work the app does: snapshot/liveness settings, range zone configs
                // (replication healing), and crdb_internal health reads.
                for (priv in APP_SYSTEM_PRIVILEGES) run("GRANT SYSTEM $priv TO $APP_ROLE")
                run("GRANT $APP_ROLE TO \"$dbUser\"")
            }
        }
        return ok
    }

    /**
     * Logs in as [dbUser] and runs the same kinds of statements the app does at runtime. Returns null if they all
     * work, else the first error. Settings are re-applied with their current values, so nothing changes.
     */
    private fun probeAppUserPrivileges(tailscaleIp: String, port: Int, dbUser: String, dbPass: String, isInsecure: Boolean): String? {
        val ssl = if (isInsecure) "sslmode=disable" else "sslmode=require"
        val url = "jdbc:postgresql://$tailscaleIp:$port/obsidianscoutjava?$ssl"
        return try {
            java.sql.DriverManager.getConnection(url, dbUser, dbPass).use { conn ->
                conn.createStatement().use { stmt ->
                    // Membership in admin would make every check pass, so test the role on its own.
                    stmt.execute("SET ROLE $APP_ROLE")
                    try { stmt.execute("SET allow_unsafe_internals = true") } catch (_: Exception) {}
                    stmt.executeQuery("SELECT count(*) FROM crdb_internal.gossip_nodes").close()
                    stmt.executeQuery("SELECT count(*) FROM crdb_internal.ranges").close()
                    stmt.executeQuery("SELECT value FROM crdb_internal.node_metrics LIMIT 1").close()
                    stmt.executeQuery("SHOW ZONE CONFIGURATION FROM RANGE default").close()
                    val rate = stmt.executeQuery("SHOW CLUSTER SETTING kv.snapshot_rebalance.max_rate").use { rs ->
                        if (rs.next()) rs.getString(1) else null
                    }
                    if (rate != null) stmt.execute("SET CLUSTER SETTING kv.snapshot_rebalance.max_rate = '$rate'")
                    val notOwned = stmt.executeQuery("SELECT table_name FROM [SHOW TABLES FROM obsidianscoutjava] WHERE schema_name = 'public' AND owner != '$dbUser'").use { rs ->
                        buildList { while (rs.next()) add(rs.getString(1)) }
                    }
                    if (notOwned.isNotEmpty()) throw IllegalStateException("tables not owned by $dbUser: ${notOwned.take(5).joinToString()}")
                    stmt.execute("CREATE TABLE IF NOT EXISTS _role_probe (id INT PRIMARY KEY)")
                    stmt.execute("DROP TABLE IF EXISTS _role_probe")
                    stmt.execute("RESET ROLE")
                }
            }
            null
        } catch (e: Exception) {
            e.message ?: e.javaClass.simpleName
        }
    }

    private fun runCommand(cmd: List<String>): Process {
        val logFile = File(rootDir, "cockroach.log")
        return ProcessBuilder(cmd)
            .directory(rootDir)
            .redirectOutput(ProcessBuilder.Redirect.appendTo(logFile))
            .redirectError(ProcessBuilder.Redirect.appendTo(logFile))
            .start()
    }

    private fun waitForPort(ip: String, port: Int, timeoutSeconds: Int): Boolean {
        val start = System.currentTimeMillis()
        while (System.currentTimeMillis() - start < timeoutSeconds * 1000) {
            if (process != null && !process!!.isAlive) {
                return false
            }
            try {
                java.net.Socket().use { socket ->
                    socket.connect(java.net.InetSocketAddress(ip, port), 1000)
                    return true
                }
            } catch (e: Exception) {
                Thread.sleep(500)
            }
        }
        return false
    }

    private fun waitForSqlReady(tailscaleIp: String, port: Int, isInsecure: Boolean, timeoutSeconds: Int): Boolean {
        val start = System.currentTimeMillis()
        val cmd = mutableListOf(
            binaryFile.absolutePath,
            "sql",
            "--host=$tailscaleIp:$port",
            "-e",
            "SELECT 1"
        )
        if (isInsecure) {
            cmd.add("--insecure")
        } else {
            val certsDir = File(rootDir, "certs")
            cmd.add("--certs-dir=${certsDir.absolutePath}")
        }

        while (System.currentTimeMillis() - start < timeoutSeconds * 1000) {
            if (process != null && !process!!.isAlive) {
                return false
            }
            try {
                val p = ProcessBuilder(cmd)
                    .directory(rootDir)
                    .start()
                val exitCode = p.waitFor()
                if (exitCode == 0) {
                    return true
                }
            } catch (e: Exception) {
                // ignore
            }
            Thread.sleep(1000)
        }
        return false
    }

    private fun executeProbe(): Pair<Boolean, Throwable?> {
        val ds = com.obsidianscout.db.DatabaseFactory.activeDataSource ?: return Pair(false, null)
        return try {
            ds.connection.use { conn ->
                conn.createStatement().use { stmt ->
                    stmt.queryTimeout = 3
                    stmt.executeQuery("SELECT (SELECT count(*) FROM users LIMIT 1) + (SELECT count(*) FROM app_settings LIMIT 1)").use { rs ->
                        rs.next()
                    }
                }
            }
            Pair(true, null)
        } catch (e: Throwable) {
            Pair(false, e)
        }
    }

    fun checkQuorumStatus() {
        val (firstSuccess, firstErr) = executeProbe()
        val (isHealthy, error) = if (firstSuccess) {
            Pair(true, null)
        } else {
            // Immediate short-delay retry to discard instantaneous micro-spikes
            try { Thread.sleep(500) } catch (_: Exception) {}
            val (retrySuccess, retryErr) = executeProbe()
            if (retrySuccess) Pair(true, null) else Pair(false, retryErr ?: firstErr)
        }

        if (isHealthy) {
            if (isQuorumLost) {
                markQuorumRestored()
            } else {
                consecutiveQuorumLossFailures = 0
                quorumLossStartTime = 0L
            }
        } else if (error != null && isQuorumLossException(error)) {
            val failCount = ++consecutiveQuorumLossFailures
            if (!isQuorumLost) {
                consoleLog.error("[Cockroach] ⚠️ Quorum probe failed (check $failCount). Routing reads to local SQLite fallback mirror...")
                markQuorumLost(error.message ?: "Database cluster quorum lost.")
            }
        }
    }

    companion object {
        /** The .cockroach folder next to the server jar: binary, data, certs and logs. */
        fun resolveRootDir(): File = try {
            val uri = CockroachOrchestrator::class.java.protectionDomain.codeSource.location.toURI()
            val jarFile = File(uri)
            val parent = if (jarFile.isFile) jarFile.parentFile else File(".")
            File(parent, ".cockroach")
        } catch (e: Exception) {
            File(".cockroach")
        }

        fun resolveBinaryFile(): File =
            File(resolveRootDir(), if (System.getProperty("os.name").lowercase().contains("win")) "cockroach.exe" else "cockroach")

        /**
         * JDBC URL for logging in as root with its client certificate. Secure clusters reject root without one,
         * and pgjdbc needs the key in PKCS#8 form (client.root.key.pk8).
         */
        fun rootJdbcUrl(host: String, port: Int, database: String, isInsecure: Boolean): String {
            if (isInsecure) return "jdbc:postgresql://$host:$port/$database?sslmode=disable"
            val certs = File(resolveRootDir(), "certs")
            fun enc(f: String) = java.net.URLEncoder.encode(File(certs, f).absolutePath, "UTF-8")
            return "jdbc:postgresql://$host:$port/$database?sslmode=verify-full" +
                "&sslrootcert=${enc("ca.crt")}&sslcert=${enc("client.root.crt")}&sslkey=${enc("client.root.key.pk8")}"
        }

        /** Role the app's database user runs as instead of admin. */
        const val APP_ROLE = "obsidianscout_app"

        /** Cluster-wide privileges the app needs beyond its own databases. */
        val APP_SYSTEM_PRIVILEGES = listOf(
            "MODIFYCLUSTERSETTING", // snapshot rates, liveness and closed-timestamp tuning
            "VIEWCLUSTERSETTING",
            "VIEWCLUSTERMETADATA",  // crdb_internal.gossip_nodes / ranges / node_metrics
            "VIEWACTIVITY",
            "REPAIRCLUSTER",        // ALTER RANGE default/system CONFIGURE ZONE during replication healing
        )

        @Volatile
        var isDbActive = false

        @Volatile
        var isQuorumLost: Boolean = false

        @Volatile
        var quorumLossDetails: String? = null

        @Volatile
        var consecutiveQuorumLossFailures: Int = 0

        @Volatile
        var isQuorumLossAlertSent: Boolean = false

        @Volatile
        var quorumLossStartTime: Long = 0L

        fun markQuorumLost(details: String? = null) {
            val now = System.currentTimeMillis()
            val wasLost = isQuorumLost
            if (!isQuorumLost) {
                isQuorumLost = true
                quorumLossStartTime = now
            } else if (quorumLossStartTime == 0L) {
                quorumLossStartTime = now
            }
            if (details != null) {
                quorumLossDetails = details
            }
            if (!wasLost || !isQuorumLossAlertSent) {
                isQuorumLossAlertSent = true
                consoleLog.warn("[Cockroach] Database quorum loss detected. Dispatching quorum lost alert...")
                try {
                    com.obsidianscout.admin.NodeMonitoringService.dispatchQuorumLostAlert(quorumLossDetails)
                } catch (_: Exception) {}
            }
        }

        fun markQuorumRestored() {
            val wasLost = isQuorumLost
            val wasAlertSent = isQuorumLossAlertSent
            val durationSec = if (quorumLossStartTime > 0L) (System.currentTimeMillis() - quorumLossStartTime) / 1000 else 0
            isQuorumLost = false
            quorumLossDetails = null
            consecutiveQuorumLossFailures = 0
            quorumLossStartTime = 0L
            isQuorumLossAlertSent = false
            if (wasLost) {
                consoleLog.info("[Cockroach] Quorum restored${if (durationSec > 0) " after ${durationSec}s" else ""}! Resumed standard CockroachDB read/write operations.")
            }
            if (wasAlertSent) {
                try {
                    com.obsidianscout.admin.NodeMonitoringService.dispatchQuorumRecoveredAlert()
                } catch (_: Exception) {}
            }
        }

        fun isQuorumLossException(e: Throwable): Boolean {
            var curr: Throwable? = e
            while (curr != null) {
                val msg = curr.message?.lowercase() ?: ""
                val className = curr::class.java.simpleName.lowercase()
                if (msg.contains("lost quorum") ||
                    msg.contains("quorum lost") ||
                    msg.contains("quorum is lost") ||
                    msg.contains("range unavailable") ||
                    msg.contains("ranges unavailable") ||
                    msg.contains("range is unavailable") ||
                    msg.contains("under-quorum") ||
                    msg.contains("under quorum") ||
                    msg.contains("poisoned latch") ||
                    msg.contains("cannot write because range") ||
                    msg.contains("cannot write because replica") ||
                    msg.contains("cannot serve requests") ||
                    msg.contains("leaderless for") ||
                    msg.contains("range is leaderless") ||
                    msg.contains("leader unavailable") ||
                    msg.contains("lost leader") ||
                    (msg.contains("ambiguous") && (msg.contains("leader") || msg.contains("result"))) ||
                    (msg.contains("rpc error") && msg.contains("unavailable")) ||
                    msg.contains("transport is closing") ||
                    msg.contains("no lease holder") ||
                    msg.contains("no leaseholder") ||
                    msg.contains("replica descriptor for range") ||
                    className.contains("rangeunavailable") ||
                    className.contains("notleaseholder") ||
                    className.contains("quorumlost") ||
                    (msg.contains("replica") && msg.contains("unavailable")) ||
                    (msg.contains("deadline exceeded") && (msg.contains("range") || msg.contains("replica") || msg.contains("lease") || msg.contains("raft") || msg.contains("liveness") || msg.contains("heartbeat"))) ||
                    msg.contains("connection refused") ||
                    msg.contains("the connection attempt failed") ||
                    msg.contains("connection is not available, request timed out")
                ) {
                    return true
                }
                curr = curr.cause
            }
            return false
        }

        internal fun isTcpReachable(host: String, port: Int, timeoutMs: Int = 2000): Boolean =
            try {
                java.net.Socket().use { socket ->
                    socket.connect(java.net.InetSocketAddress(host, port), timeoutMs)
                }
                true
            } catch (_: Exception) {
                false
            }

        /** What to do about a CockroachDB that isn't managed as a cluster. [message] is for the operator, if there is something to say. */
        internal data class LocalStartPlan(val startLocal: Boolean, val message: String? = null)

        /**
         * Why this app must not start its own database for [db], or null if it may. The one it starts has no password,
         * so it is loopback only, and configured credentials are refused rather than ignored.
         */
        internal fun singleNodeBlocker(db: DatabaseConfig): String? {
            val ck = db.cockroach
            val host = ck.host.trim().lowercase()
            return when {
                ck.url.isNotBlank() -> "a connection url is set"
                host.isNotEmpty() && host != "localhost" && host != "127.0.0.1" -> "host is \"${ck.host}\" (it must be \"localhost\")"
                ck.user.isNotBlank() && ck.user.trim() != "root" -> "user is \"${ck.user}\" (it must be \"root\")"
                // Release bundles used to ship this placeholder, so it isn't a password someone chose.
                ck.password.isNotBlank() && ck.password !in setOf("changeme", "change-me") -> "a password is set (the local database has none; leave it empty)"
                ck.ssl -> "ssl is true (it must be false)"
                !ck.database.matches(Regex("[a-z0-9_]+")) -> "database is \"${ck.database}\" (use only lowercase letters, digits and underscores)"
                else -> null
            }
        }

        /** Starts a local database only when `auto_start` asks for it; otherwise the app keeps trying the configured one. */
        internal fun planLocalStart(db: DatabaseConfig, attempt: Int, reachable: Boolean, configPath: String): LocalStartPlan {
            val ck = db.cockroach
            if (reachable) return LocalStartPlan(false)
            val blocker = singleNodeBlocker(db)
            if (ck.auto_start) {
                if (blocker == null) return LocalStartPlan(true)
                val message = "[Cockroach] database.cockroach.auto_start is on, but ObsidianScout won't start a local CockroachDB because $blocker. " +
                    "Fix that in $configPath, or set auto_start to false. Trying the configured database instead."
                return LocalStartPlan(false, message.takeIf { attempt % 10 == 1 })
            }
            val hasUrl = ck.url.isNotBlank()
            // The third attempt, then every tenth after it: a database that is only slow to boot shouldn't trigger this.
            if (attempt < 3 || attempt % 10 != 3 || hasUrl || !isLocalHost(ck.host)) return LocalStartPlan(false)
            return LocalStartPlan(false, buildString {
                appendLine("[Cockroach] Still can't reach CockroachDB at ${ck.host.ifBlank { "localhost" }}:${ck.port} (attempt #$attempt).")
                appendLine("  If you already have a CockroachDB, make sure it is running. This server will keep retrying.")
                appendLine("  To have ObsidianScout install and run one for you:")
                appendLine("    1. Open $configPath")
                appendLine("    2. In the \"cockroach\" section inside \"database\", set (or add):  \"auto_start\": true")
                if (blocker != null) appendLine("       Also change this, or it won't start: $blocker")
                appendLine("    3. Save the file and restart the server")
                append("  This creates a new, empty database, so leave it off if your data is in an existing CockroachDB.")
            })
        }

        internal fun isLocalHost(host: String): Boolean {
            val h = host.trim().lowercase().removePrefix("[").removeSuffix("]")
            if (h.isBlank() || h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "0.0.0.0") {
                return true
            }
            try {
                val interfaces = NetworkInterface.getNetworkInterfaces()
                if (interfaces != null) {
                    while (interfaces.hasMoreElements()) {
                        val addresses = interfaces.nextElement().inetAddresses
                        while (addresses.hasMoreElements()) {
                            val addr = addresses.nextElement().hostAddress.lowercase().substringBefore('%')
                            if (addr == h) return true
                        }
                    }
                }
            } catch (_: Exception) {
                // ignore
            }
            return runCatching { java.net.InetAddress.getByName(h).isLoopbackAddress }.getOrDefault(false)
        }

        /** The login a cluster node uses: user, password, and whether the cluster runs without encryption or passwords. */
        internal fun resolveAutonomousAuth(appConfig: AppConfig): Triple<String, String, Boolean> {
            val ck = appConfig.database.cockroach
            val namedUser = ck.user.trim().takeUnless { it == "root" }.orEmpty()
            val isInsecure = namedUser.isEmpty() && ck.password.isBlank()
            // root logs in with a certificate, so an app password belongs to the app's own user.
            val user = if (isInsecure) "" else namedUser.ifEmpty { com.obsidianscout.config.CockroachConfig.CLUSTER_APP_USER }
            return Triple(user, if (isInsecure) "" else ck.password, isInsecure)
        }
    }
}

