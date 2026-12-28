package com.obsidianscout.admin

import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.AppConfigLoader
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.DatabaseFactory
import com.obsidianscout.db.orchestration.GoogleSheetsManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Paths
import java.lang.management.ManagementFactory
import java.nio.charset.StandardCharsets
import java.time.Duration
import kotlin.system.exitProcess

@Serializable
data class ClusterNodeInfo(
    val nodeId: String,
    val ip: String,
    val dbPort: Int,
    val appPort: Int,
    val isLocal: Boolean,
    val status: String,
    val role: String = "Cockroach Gateway Node",
    val cockroachVersion: String = "v26.4.2",
    val isDbActive: Boolean = true,
    val serverVersion: String = "Unknown",
    val executionMode: String = "Unknown",
    val uptimeSeconds: Long? = null,
    val uptimeFormatted: String? = null,
    val cloudflaredVersion: String? = null,
    val cloudflaredUpgradeState: String? = null,
    val cloudflaredRollout: String? = null
)

@Serializable
data class ClusterNodesResponse(
    val localNodeIp: String,
    val totalNodes: Int,
    val nodes: List<ClusterNodeInfo>,
    val latestCloudflaredVersion: String? = null,
    val recommendedCloudflaredVersion: String? = null
)

@Serializable
data class ActionResultResponse(
    val success: Boolean,
    val message: String,
    val targetIp: String
)

@Serializable
data class AppConfigPayload(
    val nodeIp: String,
    val isLocal: Boolean,
    val rawJson: String,
    val config: AppConfig? = null
)

@Serializable
data class ClusterStatusResponse(
    val status: String = "online",
    val serverVersion: String = "Unknown",
    val nodeIp: String = "",
    val dbActive: Boolean = true,
    val executionMode: String = if (System.getProperty("org.graalvm.nativeimage.imagecode") != null) "Native" else "Jar",
    val uptimeSeconds: Long? = null,
    val uptimeFormatted: String? = null,
    val cloudflaredVersion: String? = null,
    val cloudflaredUpgradeState: String? = null,
    val cloudflaredRollout: String? = null
)

object ClusterManagementService {

    private val serverStartTimeMillis = System.currentTimeMillis()

    fun getLocalExecutionMode(): String = if (System.getProperty("org.graalvm.nativeimage.imagecode") != null) "Native" else "Jar"

    fun getLocalUptimeSeconds(): Long {
        val jvmUptime = try {
            ManagementFactory.getRuntimeMXBean().uptime / 1000L
        } catch (_: Throwable) {
            -1L
        }
        return if (jvmUptime > 0) jvmUptime else ((System.currentTimeMillis() - serverStartTimeMillis) / 1000L).coerceAtLeast(0L)
    }

    fun formatUptime(uptimeSeconds: Long?): String {
        if (uptimeSeconds == null || uptimeSeconds < 0) return "N/A"
        val days = uptimeSeconds / 86400
        val hours = (uptimeSeconds % 86400) / 3600
        val minutes = (uptimeSeconds % 3600) / 60
        val seconds = uptimeSeconds % 60

        return when {
            days > 0 -> "${days}d ${hours}h ${minutes}m"
            hours > 0 -> "${hours}h ${minutes}m ${seconds}s"
            minutes > 0 -> "${minutes}m ${seconds}s"
            else -> "${seconds}s"
        }
    }

    @Volatile
    private var cachedHttpClient: HttpClient? = null

    private val prettyJson = Json {
        prettyPrint = true
        ignoreUnknownKeys = true
        // Show and save every setting, including ones left at their defaults (site_url, additionalSans, ...).
        encodeDefaults = true
    }

    private fun getHttpClient(): HttpClient {
        var client = cachedHttpClient
        if (client == null) {
            client = buildNewHttpClient()
            cachedHttpClient = client
        }
        return client
    }

    private fun buildNewHttpClient(): HttpClient {
        return HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(4))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build()
    }

    private fun resetHttpClient() {
        try {
            cachedHttpClient = buildNewHttpClient()
        } catch (e: Exception) {
            // ignore
        }
    }

    @Volatile private var cachedTailscaleIp: Pair<String, Long>? = null

    /**
     * Walking every network interface is slow (notably on Windows) and the peer router asks on every request, so the
     * answer is kept for a minute; the loopback fallback only briefly, so a node picks up Tailscale soon after it connects.
     */
    fun getLocalTailscaleIp(): String {
        val now = System.nanoTime()
        cachedTailscaleIp?.let { (ip, expiresAt) -> if (now < expiresAt) return ip }
        val ip = lookupLocalTailscaleIp()
        val ttlMs = if (ip == "127.0.0.1") 5_000L else 60_000L
        cachedTailscaleIp = ip to (now + ttlMs * 1_000_000L)
        return ip
    }

    private fun lookupLocalTailscaleIp(): String {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            if (interfaces != null) {
                while (interfaces.hasMoreElements()) {
                    val netInterface = interfaces.nextElement()
                    val addresses = netInterface.inetAddresses
                    while (addresses.hasMoreElements()) {
                        val addr = addresses.nextElement()
                        if (!addr.isLoopbackAddress && addr is Inet4Address) {
                            val ip = addr.hostAddress
                            if (ip.startsWith("100.")) return ip
                        }
                    }
                }
            }
        } catch (e: Exception) {
            // fallback
        }
        return "127.0.0.1"
    }

    suspend fun getClusterNodes(): ClusterNodesResponse = withContext(Dispatchers.IO) {
        val appConfig = AppConfigLoader.load()
        val localIp = getLocalTailscaleIp()
        val appPort = appConfig.server.port
        val dbPort = appConfig.database.cockroach.port

        val nodesList = mutableListOf<ClusterNodeInfo>()

        // Add Local Node
        val localMode = if (System.getProperty("org.graalvm.nativeimage.imagecode") != null) "Native" else "Jar"
        val localUptime = getLocalUptimeSeconds()
        nodesList.add(
            ClusterNodeInfo(
                nodeId = "node-local-$localIp",
                ip = localIp,
                dbPort = dbPort,
                appPort = appPort,
                isLocal = true,
                status = if (DatabaseFactory.isReady) "online" else "booting",
                isDbActive = com.obsidianscout.db.orchestration.CockroachOrchestrator.isDbActive,
                serverVersion = appConfig.current_version,
                executionMode = localMode,
                uptimeSeconds = localUptime,
                uptimeFormatted = formatUptime(localUptime),
                cloudflaredVersion = CloudflaredService.getInstalledVersion(),
                cloudflaredUpgradeState = CloudflaredService.upgradeState,
                cloudflaredRollout = cloudflaredRolloutState
            )
        )

        // Query database gossip nodes if DB is active
        val gossipIps = mutableSetOf<String>()
        if (DatabaseFactory.isReady && !com.obsidianscout.db.orchestration.CockroachOrchestrator.isQuorumLost) {
            try {
                DatabaseFactory.activeDataSource?.connection?.use { conn ->
                    conn.createStatement().use { stmt ->
                        stmt.queryTimeout = 5
                        try { stmt.execute("SET allow_unsafe_internals = true;") } catch (_: Exception) {}
                        stmt.executeQuery("SELECT address FROM crdb_internal.gossip_nodes;").use { rs ->
                            while (rs.next()) {
                                val addr = rs.getString("address") ?: ""
                                val ip = addr.substringBefore(":")
                                if (ip.isNotBlank() && ip != localIp) {
                                    gossipIps.add(ip)
                                }
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                ServerLogService.appendLog("WARN", "ClusterManagementService", "Could not fetch gossip nodes: ${e.message}")
            }
        }

        // Fetch peer IPs from Google Sheet fallback
        try {
            val sheetPeers = appConfig.database.cockroach.cluster.let { GoogleSheetsManager.fetchPeers(it.google_sheet_url, it.google_sheet_password) }
            for ((peerIp, peerPort) in sheetPeers) {
                if (peerIp != localIp && peerIp.isNotBlank()) {
                    gossipIps.add(peerIp)
                }
            }
        } catch (e: Exception) {
            // sheet fetch fallback
        }

        // Ping / probe remote peer nodes concurrently
        val peerResults = coroutineScope {
            gossipIps.map { remoteIp ->
                async {
                    val probeResult = fetchNodeStatusAndVersion(remoteIp, appPort, dbPort)
                    ClusterNodeInfo(
                        nodeId = "node-peer-$remoteIp",
                        ip = remoteIp,
                        dbPort = dbPort,
                        appPort = appPort,
                        isLocal = false,
                        status = probeResult.status,
                        isDbActive = probeResult.status != NODE_OFFLINE,
                        serverVersion = probeResult.version,
                        executionMode = probeResult.executionMode,
                        uptimeSeconds = probeResult.uptimeSeconds,
                        uptimeFormatted = probeResult.uptimeFormatted ?: "Unknown",
                        cloudflaredVersion = probeResult.cloudflaredVersion,
                        cloudflaredUpgradeState = probeResult.cloudflaredUpgradeState,
                        cloudflaredRollout = probeResult.cloudflaredRollout
                    )
                }
            }.awaitAll()
        }
        nodesList.addAll(peerResults)

        ClusterNodesResponse(
            localNodeIp = localIp,
            totalNodes = nodesList.size,
            nodes = nodesList,
            latestCloudflaredVersion = CloudflaredService.getLatestVersion(),
            recommendedCloudflaredVersion = CloudflaredService.getRecommendedVersion()
        )
    }

    const val NODE_ONLINE = "online"
    /** The machine and its CockroachDB answer, but the web server doesn't: hung, crashed or still starting. */
    const val NODE_UNRESPONSIVE = "unresponsive"
    const val NODE_OFFLINE = "offline"

    /** Whether a node with this [status] can't serve requests. */
    fun isNodeDown(status: String): Boolean = status == NODE_OFFLINE || status == NODE_UNRESPONSIVE

    internal data class NodeProbeDetails(
        val status: String,
        val version: String,
        val executionMode: String,
        val uptimeSeconds: Long? = null,
        val uptimeFormatted: String? = null,
        val cloudflaredVersion: String? = null,
        val cloudflaredUpgradeState: String? = null,
        val cloudflaredRollout: String? = null
    )

    internal fun fetchNodeStatusAndVersion(ip: String, appPort: Int, dbPort: Int = 26257): NodeProbeDetails {
        // 1. HTTP Probe to ObsidianScout server port
        try {
            // Signed so the peer includes its version and uptime; an anonymous caller gets only status and dbReady.
            // If signing isn't possible (no cluster secret yet), the unsigned answer still says whether it is up.
            val statusUrl = "http://$ip:$appPort/api/cluster/status"
            val req = (runCatching { buildSignedClusterRequest(statusUrl, "GET") }.getOrNull()
                ?: HttpRequest.newBuilder().uri(URI.create(statusUrl)))
                .timeout(Duration.ofSeconds(4))
                .GET()
                .build()
            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
            if (resp.statusCode() == 200) {
                val body = resp.body()
                val jsonElem = runCatching { Json.parseToJsonElement(body).jsonObject }.getOrNull()
                val ver = jsonElem?.get("serverVersion")?.let {
                    runCatching { it.jsonPrimitive.content }.getOrNull()
                } ?: fetchNodeVersionFromEndpoint(ip, appPort)?.first ?: "Unknown"
                val mode = jsonElem?.get("executionMode")?.let {
                    runCatching { it.jsonPrimitive.content }.getOrNull()
                } ?: fetchNodeVersionFromEndpoint(ip, appPort)?.second ?: "Unknown"
                val uptimeSec = jsonElem?.get("uptimeSeconds")?.let {
                    runCatching { it.jsonPrimitive.content.toLongOrNull() }.getOrNull()
                }
                val uptimeFmt = jsonElem?.get("uptimeFormatted")?.let {
                    runCatching { it.jsonPrimitive.content }.getOrNull()
                } ?: uptimeSec?.let { formatUptime(it) }
                val cfVersion = jsonElem?.get("cloudflaredVersion")?.let {
                    runCatching { it.jsonPrimitive.contentOrNull }.getOrNull()
                }
                val cfState = jsonElem?.get("cloudflaredUpgradeState")?.let {
                    runCatching { it.jsonPrimitive.contentOrNull }.getOrNull()
                }
                val cfRollout = jsonElem?.get("cloudflaredRollout")?.let {
                    runCatching { it.jsonPrimitive.contentOrNull }.getOrNull()
                }
                return NodeProbeDetails(
                    status = NODE_ONLINE,
                    version = ver,
                    executionMode = mode,
                    uptimeSeconds = uptimeSec,
                    uptimeFormatted = uptimeFmt,
                    cloudflaredVersion = cfVersion,
                    cloudflaredUpgradeState = cfState,
                    cloudflaredRollout = cfRollout
                )
            }
        } catch (e: Exception) {
            if (e.message?.contains("selector manager closed") == true) {
                resetHttpClient()
            }
        }

        // 2. The web server didn't answer. The CockroachDB port tells a dead web server from an unreachable machine;
        // it never makes the node count as online.
        val isTcpAlive = try {
            java.net.Socket().use { socket ->
                socket.connect(java.net.InetSocketAddress(ip, dbPort), 3000)
                true
            }
        } catch (e: Exception) {
            false
        }

        return if (isTcpAlive) NodeProbeDetails(status = NODE_UNRESPONSIVE, version = "Unknown", executionMode = "Unknown", uptimeFormatted = "Unknown")
        else NodeProbeDetails(status = NODE_OFFLINE, version = "Offline", executionMode = "Offline", uptimeFormatted = "Offline")
    }

    private fun fetchNodeVersionFromEndpoint(ip: String, appPort: Int): Pair<String, String>? {
        return try {
            val req = HttpRequest.newBuilder()
                .uri(URI.create("http://$ip:$appPort/api/version"))
                .timeout(Duration.ofSeconds(3))
                .GET()
                .build()
            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
            if (resp.statusCode() == 200) {
                val jsonElem = runCatching { Json.parseToJsonElement(resp.body()).jsonObject }.getOrNull()
                val ver = jsonElem?.get("version")?.let { runCatching { it.jsonPrimitive.content }.getOrNull() } ?: "Unknown"
                val mode = jsonElem?.get("executionMode")?.let { runCatching { it.jsonPrimitive.content }.getOrNull() } ?: "Unknown"
                Pair(ver, mode)
            } else null
        } catch (e: Exception) {
            null
        }
    }

    private fun isNodeResponsive(ip: String, appPort: Int, dbPort: Int = 26257): Boolean {
        return fetchNodeStatusAndVersion(ip, appPort, dbPort).status == NODE_ONLINE
    }

    fun probeNodeFromPeer(targetIp: String, appPort: Int, dbPort: Int): Boolean {
        return isNodeResponsive(targetIp, appPort, dbPort)
    }

    fun checkNodeResponsiveFromPeerNode(peerIp: String, targetIp: String, appPort: Int, dbPort: Int): Boolean? {
        return try {
            val req = buildSignedClusterRequest(
                "http://$peerIp:$appPort/api/cluster/probe-node?targetIp=$targetIp&appPort=$appPort&dbPort=$dbPort",
                "GET"
            )
                .timeout(Duration.ofSeconds(4))
                .GET()
                .build()
            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
            if (resp.statusCode() == 200) {
                val body = resp.body()
                body.contains("\"isOnline\":true") || body.contains("\"isOnline\": true")
            } else {
                null
            }
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Signed GET of [path] (e.g. "/api/admin/cluster/nodes/local/...") on every node in [nodes] except this one,
     * in parallel. Each result is the response body, or the failure (offline, non-200).
     */
    suspend fun getFromPeers(nodes: List<ClusterNodeInfo>, path: String, timeoutSeconds: Long = 5): List<Pair<ClusterNodeInfo, Result<String>>> =
        withContext(Dispatchers.IO) {
            val localIp = getLocalTailscaleIp()
            val defaultPort = AppConfigLoader.load().server.port
            coroutineScope {
                nodes.filter { !it.isLocal && it.ip != localIp }.map { node ->
                    async {
                        val appPort = if (node.appPort > 0) node.appPort else defaultPort
                        node to runCatching {
                            val req = buildSignedClusterRequest("http://${node.ip}:$appPort$path", "GET")
                                .timeout(Duration.ofSeconds(timeoutSeconds))
                                .GET()
                                .build()
                            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                            if (resp.statusCode() != 200) throw IllegalStateException("HTTP ${resp.statusCode()}")
                            resp.body()
                        }
                    }
                }.awaitAll()
            }
        }

    /** Sends a request built with [buildSignedClusterRequest] on the shared cluster HTTP client. */
    fun sendClusterRequest(req: HttpRequest): HttpResponse<String> = try {
        getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
    } catch (e: Exception) {
        if (e.message?.contains("selector manager closed") == true) resetHttpClient()
        throw e
    }

    internal fun buildSignedClusterRequest(urlStr: String, method: String, bodyBytes: ByteArray = ByteArray(0)): HttpRequest.Builder {
        val uri = URI.create(urlStr)
        val host = uri.host ?: throw IllegalArgumentException("Cluster request URL missing host")
        if (!com.obsidianscout.auth.isTrustedProxyAddress(host)) {
            throw IllegalArgumentException("Refusing to send signed cluster request to untrusted host: $host")
        }
        val secret = com.obsidianscout.auth.ClusterSecretService.getSessionSecret()
        val timestamp = System.currentTimeMillis().toString()
        val path = uri.rawPath + (if (uri.rawQuery != null) "?${uri.rawQuery}" else "")
        val bodySha256 = com.obsidianscout.auth.ClusterCryptoUtils.sha256Hex(bodyBytes)
        val dataToSign = com.obsidianscout.auth.ClusterCryptoUtils.buildSigningData(timestamp, method, path, bodySha256)
        val signature = com.obsidianscout.auth.ClusterCryptoUtils.hmacSha256(dataToSign, secret)

        return HttpRequest.newBuilder()
            .uri(uri)
            .header("X-Cluster-Timestamp", timestamp)
            .header("X-Cluster-Signature", signature)
            .header("X-Requested-With", "XMLHttpRequest")
    }

    suspend fun getNodeLogs(targetIp: String, limit: Int = 500, filter: String? = null): ServerLogsPayload = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            val logs = ServerLogService.getLogs(limit, filter)
            ServerLogsPayload(
                nodeIp = localIp,
                isLocal = true,
                totalEntries = logs.size,
                logs = logs
            )
        } else {
            // Remote node proxy call
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val queryStr = "?limit=$limit" + (if (!filter.isNullOrBlank()) "&filter=${java.net.URLEncoder.encode(filter, "UTF-8")}" else "")
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/logs$queryStr"
            
            try {
                val req = buildSignedClusterRequest(url, "GET")
                    .timeout(Duration.ofSeconds(5))
                    .GET()
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ServerLogsPayload>(resp.body())
                } else {
                    ServerLogsPayload(
                        nodeIp = targetIp,
                        isLocal = false,
                        totalEntries = 1,
                        logs = listOf(
                            LogEntry(
                                timestamp = "",
                                level = "WARN",
                                logger = "ClusterManagementService",
                                message = "Node $targetIp is currently offline or rebooting (HTTP ${resp.statusCode()})"
                            )
                        )
                    )
                }
            } catch (e: Exception) {
                if (e.message?.contains("selector manager closed") == true) {
                    resetHttpClient()
                }
                ServerLogsPayload(
                    nodeIp = targetIp,
                    isLocal = false,
                    totalEntries = 1,
                    logs = listOf(
                        LogEntry(
                            timestamp = "",
                            level = "WARN",
                            logger = "ClusterManagementService",
                            message = "Node $targetIp is currently rebooting or unreachable."
                        )
                    )
                )
            }
        }
    }

    suspend fun getAppConfig(targetIp: String, isInterNodeCall: Boolean = false): AppConfigPayload = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            try {
                val loadedConfig = AppConfigLoader.load()
                val prettyText = prettyJson.encodeToString(loadedConfig)
                val responseJson = if (isInterNodeCall) {
                    val secret = com.obsidianscout.auth.ClusterSecretService.getSessionSecret()
                    com.obsidianscout.auth.ClusterCryptoUtils.encrypt(prettyText, secret)
                } else {
                    prettyText
                }
                AppConfigPayload(
                    nodeIp = localIp,
                    isLocal = true,
                    rawJson = responseJson,
                    config = if (isInterNodeCall) null else loadedConfig
                )
            } catch (e: Exception) {
                val configPath = Paths.get("config", "app-config.json")
                val text = if (Files.exists(configPath)) Files.readString(configPath) else "{}"
                val responseJson = if (isInterNodeCall) {
                    val secret = com.obsidianscout.auth.ClusterSecretService.getSessionSecret()
                    com.obsidianscout.auth.ClusterCryptoUtils.encrypt(text, secret)
                } else {
                    text
                }
                AppConfigPayload(
                    nodeIp = localIp,
                    isLocal = true,
                    rawJson = responseJson,
                    config = null
                )
            }
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/app-config"
            try {
                val req = buildSignedClusterRequest(url, "GET")
                    .timeout(Duration.ofSeconds(5))
                    .GET()
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    val payload = JsonSupport.json.decodeFromString<AppConfigPayload>(resp.body())
                    val secret = com.obsidianscout.auth.ClusterSecretService.getSessionSecret()
                    val decryptedRaw = try {
                        com.obsidianscout.auth.ClusterCryptoUtils.decrypt(payload.rawJson, secret)
                    } catch (e: Exception) {
                        payload.rawJson
                    }
                    val parsedConfig = runCatching { AppConfigLoader.parse(decryptedRaw) }.getOrNull()
                    AppConfigPayload(
                        nodeIp = targetIp,
                        isLocal = false,
                        rawJson = decryptedRaw,
                        config = parsedConfig
                    )
                } else {
                    AppConfigPayload(
                        nodeIp = targetIp,
                        isLocal = false,
                        rawJson = "// Failed to retrieve app-config.json from remote server $targetIp (HTTP ${resp.statusCode()})",
                        config = null
                    )
                }
            } catch (e: Exception) {
                if (e.message?.contains("selector manager closed") == true) {
                    resetHttpClient()
                }
                AppConfigPayload(
                    nodeIp = targetIp,
                    isLocal = false,
                    rawJson = "// Remote server $targetIp is unreachable or offline: ${e.message}",
                    config = null
                )
            }
        }
    }

    suspend fun updateAppConfig(targetIp: String, rawJson: String, isInterNodeCall: Boolean = false): ActionResultResponse = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())
        val secret = com.obsidianscout.auth.ClusterSecretService.getSessionSecret()

        val jsonToSave = if (isLocal && isInterNodeCall) {
            try {
                com.obsidianscout.auth.ClusterCryptoUtils.decrypt(rawJson, secret)
            } catch (e: Exception) {
                rawJson
            }
        } else {
            rawJson
        }

        // A server on an older release rewrites the config in its own layout, dropping this one's cluster settings.
        if (isLocal && isInterNodeCall && com.obsidianscout.config.ConfigUpgrade.isOldFormat(jsonToSave)) {
            return@withContext ActionResultResponse(
                success = false,
                message = "Not saved: this change is in the config layout of an older release, and server $localIp uses the new one. " +
                    "Make the change from an updated server.",
                targetIp = localIp
            )
        }

        // Validate JSON payload
        val parsedConfig = try {
            AppConfigLoader.parse(jsonToSave)
        } catch (e: Exception) {
            return@withContext ActionResultResponse(
                success = false,
                message = "Invalid app-config.json format: ${e.message}",
                targetIp = targetIp
            )
        }

        if (isLocal) {
            try {
                val formattedJson = prettyJson.encodeToString(parsedConfig)
                val configPath = Paths.get("config", "app-config.json")
                configPath.parent?.let { Files.createDirectories(it) }
                Files.writeString(configPath, formattedJson)
                AppConfigLoader.updateCache(parsedConfig)

                ServerLogService.appendLog("WARN", "ClusterManagementService", "AppConfig updated on local node $localIp.")
                ActionResultResponse(
                    success = true,
                    message = "app-config.json successfully updated for server node $localIp.",
                    targetIp = localIp
                )
            } catch (e: Exception) {
                ActionResultResponse(
                    success = false,
                    message = "Failed to save app-config.json on local node: ${e.message}",
                    targetIp = localIp
                )
            }
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/app-config"
            try {
                // Sent as edited: the target may still be on a release that only reads the old layout.
                val encryptedBody = com.obsidianscout.auth.ClusterCryptoUtils.encrypt(jsonToSave, secret)
                val bodyBytes = encryptedBody.toByteArray(StandardCharsets.UTF_8)
                val req = buildSignedClusterRequest(url, "PUT", bodyBytes)
                    .timeout(Duration.ofSeconds(5))
                    .header("Content-Type", "text/plain")
                    .PUT(HttpRequest.BodyPublishers.ofByteArray(bodyBytes))
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                } else {
                    ActionResultResponse(
                        success = false,
                        message = "Remote server $targetIp returned HTTP ${resp.statusCode()} while saving config.",
                        targetIp = targetIp
                    )
                }
            } catch (e: Exception) {
                if (e.message?.contains("selector manager closed") == true) {
                    resetHttpClient()
                }
                ActionResultResponse(
                    success = false,
                    message = "Failed to dispatch app-config.json update to remote server $targetIp: ${e.message}",
                    targetIp = targetIp
                )
            }
        }
    }

    suspend fun rebootNode(targetIp: String): ActionResultResponse = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            ServerLogService.appendLog("WARN", "ClusterManagementService", "Reboot command received for local node $localIp. Restarting database & node services...")
            CoroutineScope(Dispatchers.IO).launch {
                try {
                    val orchestrator = DatabaseFactory.orchestrator
                    if (orchestrator != null) {
                        ServerLogService.appendLog("INFO", "ClusterManagementService", "Restarting CockroachDB process on $localIp...")
                        val dbConfig = orchestrator.restart()
                        DatabaseFactory.init(dbConfig, runMigration = false, isCockroach = true)
                        ServerLogService.appendLog("INFO", "ClusterManagementService", "Local node CockroachDB process successfully rebooted.")
                    } else {
                        ServerLogService.appendLog("INFO", "ClusterManagementService", "Scheduling process restart...")
                        delay(1000)
                        exitProcess(0)
                    }
                } catch (e: Exception) {
                    ServerLogService.appendLog("ERROR", "ClusterManagementService", "Local node reboot error: ${e.message}")
                }
            }
            ActionResultResponse(
                success = true,
                message = "Local node reboot initiated. CockroachDB service is restarting.",
                targetIp = localIp
            )
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/reboot"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(5))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    ActionResultResponse(true, "Reboot command successfully dispatched to remote server $targetIp.", targetIp)
                } else {
                    ActionResultResponse(false, "Remote server $targetIp returned status ${resp.statusCode()}.", targetIp)
                }
            } catch (e: Exception) {
                if (e.message?.contains("selector manager closed") == true) {
                    resetHttpClient()
                }
                ActionResultResponse(false, "Failed to send reboot command to $targetIp: ${e.message}", targetIp)
            }
        }
    }

    /**
     * Ends this server's process, and the run script starts it again. [rebootNode] can't replace this on CockroachDB: it
     * restarts the database and keeps the app running, so everything held in memory would survive.
     */
    fun restartLocalProcess(delayMs: Long) {
        ServerLogService.appendLog("WARN", "ClusterManagementService", "This server's process will restart in ${delayMs / 1000}s.")
        CoroutineScope(Dispatchers.IO).launch {
            delay(delayMs)
            exitProcess(0)
        }
    }

    /** When each node restarts: one at a time so CockroachDB can keep quorum, with the local node last (the final entry). */
    internal fun processRestartDelays(peerCount: Int): List<Long> =
        List(peerCount + 1) { FIRST_RESTART_DELAY_MS + it * RESTART_SPACING_MS }

    /** Restarts every node's process. An unreachable node is reported in the message and doesn't stop the others. */
    suspend fun restartAllProcesses(): ActionResultResponse = withContext(Dispatchers.IO) {
        val peers = try {
            getClusterNodes().nodes.filterNot { it.isLocal }
        } catch (e: Exception) {
            ServerLogService.appendLog("WARN", "ClusterManagementService", "Could not list cluster nodes for restart: ${e.message}")
            emptyList()
        }
        val delays = processRestartDelays(peers.size)
        val unreachable = peers.zip(delays).filterNot { (node, delayMs) -> requestPeerProcessRestart(node.ip, delayMs) }.map { it.first.ip }
        restartLocalProcess(delays.last())

        val failed = if (unreachable.isEmpty()) "" else " Restart these servers yourself: ${unreachable.joinToString(", ")}."
        ActionResultResponse(
            success = true,
            message = "Restarting ${peers.size - unreachable.size + 1} of ${peers.size + 1} servers.$failed",
            targetIp = "all-nodes"
        )
    }

    private fun requestPeerProcessRestart(ip: String, delayMs: Long): Boolean = try {
        val appPort = AppConfigLoader.load().server.port
        val req = buildSignedClusterRequest("http://$ip:$appPort/api/admin/cluster/nodes/local/restart-process?delayMs=$delayMs", "POST")
            .timeout(Duration.ofSeconds(5))
            .POST(HttpRequest.BodyPublishers.noBody())
            .build()
        getHttpClient().send(req, HttpResponse.BodyHandlers.ofString()).statusCode() == 200
    } catch (e: Exception) {
        if (e.message?.contains("selector manager closed") == true) {
            resetHttpClient()
        }
        ServerLogService.appendLog("WARN", "ClusterManagementService", "Could not ask $ip to restart: ${e.message}")
        false
    }

    private const val FIRST_RESTART_DELAY_MS = 3_000L
    private const val RESTART_SPACING_MS = 30_000L
    internal const val MAX_RESTART_DELAY_MS = 30L * 60 * 1000

    suspend fun forceReinstallUpdateNode(targetIp: String): ActionResultResponse = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            ServerLogService.appendLog("WARN", "ClusterManagementService", "Force reinstall / update command received for local node $localIp.")
            CoroutineScope(Dispatchers.IO).launch {
                try {
                    ServerLogService.appendLog("INFO", "ClusterManagementService", "Initiating CockroachDB binary re-verification & update check...")
                    val appConfig = AppConfigLoader.load()
                    com.obsidianscout.utils.GistUpdateService.stop()
                    com.obsidianscout.utils.GistUpdateService.start(appConfig)
                    ServerLogService.appendLog("INFO", "ClusterManagementService", "Force update check sequence scheduled successfully.")
                } catch (e: Exception) {
                    ServerLogService.appendLog("ERROR", "ClusterManagementService", "Force reinstall/update error: ${e.message}")
                }
            }
            ActionResultResponse(
                success = true,
                message = "Force reinstall and update sequence triggered for local node $localIp.",
                targetIp = localIp
            )
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/reinstall-update"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(5))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    ActionResultResponse(true, "Force reinstall/update command successfully dispatched to remote server $targetIp.", targetIp)
                } else {
                    ActionResultResponse(false, "Remote server $targetIp returned status ${resp.statusCode()}.", targetIp)
                }
            } catch (e: Exception) {
                if (e.message?.contains("selector manager closed") == true) {
                    resetHttpClient()
                }
                ActionResultResponse(false, "Failed to send force reinstall command to $targetIp: ${e.message}", targetIp)
            }
        }
    }

    suspend fun rebootEntireCluster(): ActionResultResponse = withContext(Dispatchers.IO) {
        val cluster = getClusterNodes()
        val results = mutableListOf<String>()
        var successCount = 0

        for (node in cluster.nodes) {
            try {
                val res = rebootNode(node.ip)
                if (res.success) {
                    successCount++
                    results.add("${node.ip}: Success")
                } else {
                    results.add("${node.ip}: Failed (${res.message})")
                }
            } catch (e: Exception) {
                results.add("${node.ip}: Error (${e.message})")
            }
        }

        ServerLogService.appendLog("WARN", "ClusterManagementService", "Cluster-wide reboot executed. Dispatched to $successCount of ${cluster.nodes.size} nodes.")
        ActionResultResponse(
            success = successCount > 0,
            message = "Reboot command dispatched to $successCount/${cluster.nodes.size} nodes on the cluster.",
            targetIp = "all-nodes"
        )
    }

    suspend fun forceReinstallUpdateEntireCluster(): ActionResultResponse = withContext(Dispatchers.IO) {
        val cluster = getClusterNodes()
        val results = mutableListOf<String>()
        var successCount = 0

        for (node in cluster.nodes) {
            try {
                val res = forceReinstallUpdateNode(node.ip)
                if (res.success) {
                    successCount++
                    results.add("${node.ip}: Success")
                } else {
                    results.add("${node.ip}: Failed (${res.message})")
                }
            } catch (e: Exception) {
                results.add("${node.ip}: Error (${e.message})")
            }
        }

        ServerLogService.appendLog("WARN", "ClusterManagementService", "Cluster-wide force reinstall/update executed. Dispatched to $successCount of ${cluster.nodes.size} nodes.")
        ActionResultResponse(
            success = successCount > 0,
            message = "Force reinstall/update command dispatched to $successCount/${cluster.nodes.size} nodes on the cluster.",
            targetIp = "all-nodes"
        )
    }

    /**
     * Installs cloudflared [version] on [targetIp] in the background. The node answers right away; progress and the
     * result show up in its `cloudflaredUpgradeState`.
     */
    suspend fun upgradeCloudflaredNode(targetIp: String, version: String): ActionResultResponse = withContext(Dispatchers.IO) {
        if (!CloudflaredService.isValidVersion(version)) {
            return@withContext ActionResultResponse(false, "\"$version\" is not a cloudflared version (expected e.g. 2025.10.1).", targetIp)
        }
        val localIp = getLocalTailscaleIp()
        if (isLocalTarget(targetIp, localIp)) {
            if (CloudflaredService.startUpgradeAsync(version)) {
                ServerLogService.appendLog("INFO", "ClusterManagementService", "cloudflared upgrade to $version started on $localIp.")
                ActionResultResponse(true, "cloudflared upgrade to $version started on $localIp.", localIp)
            } else {
                ActionResultResponse(false, "A cloudflared upgrade is already running on $localIp.", localIp)
            }
        } else {
            val appPort = AppConfigLoader.load().server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/cloudflared-upgrade?version=$version"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(5))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                when (resp.statusCode()) {
                    200 -> runCatching { JsonSupport.json.decodeFromString(ActionResultResponse.serializer(), resp.body()) }
                        .getOrElse { ActionResultResponse(true, "cloudflared upgrade started on $targetIp.", targetIp) }
                    404 -> ActionResultResponse(false, "$targetIp runs an older ObsidianScout without remote cloudflared upgrades; update it first.", targetIp)
                    else -> ActionResultResponse(false, "Remote server $targetIp returned status ${resp.statusCode()}.", targetIp)
                }
            } catch (e: Exception) {
                if (e.message?.contains("selector manager closed") == true) {
                    resetHttpClient()
                }
                ActionResultResponse(false, "Could not reach $targetIp: ${e.message}", targetIp)
            }
        }
    }

    private fun isLocalTarget(targetIp: String, localIp: String) =
        targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank()

    /** What the cluster-wide cloudflared rollout started from this node is doing; blank if none was started here. */
    @Volatile
    var cloudflaredRolloutState: String = ""
        private set

    const val ROLLOUT_RUNNING = "Rolling out"

    fun isRolloutBusy(state: String?) = state != null && state.startsWith(ROLLOUT_RUNNING)

    /** Longest one server may take: download (up to 3 min) plus a health check and possible rollback (90s each). */
    private const val CLOUDFLARED_NODE_TIMEOUT_MS = 8L * 60 * 1000

    /**
     * Installs cloudflared [version] on every online server, one at a time. Each server has to finish its upgrade,
     * with its tunnel connected again, before the next one starts; the first failure, rollback or timeout stops the
     * rollout, so a bad release reaches at most one server. This server goes last.
     */
    suspend fun startCloudflaredRollout(version: String): ActionResultResponse = withContext(Dispatchers.IO) {
        if (!CloudflaredService.isValidVersion(version)) {
            return@withContext ActionResultResponse(false, "\"$version\" is not a cloudflared version (expected e.g. 2025.10.1).", "all-nodes")
        }
        val cluster = getClusterNodes()
        cluster.nodes.firstOrNull { isRolloutBusy(it.cloudflaredRollout) }?.let {
            return@withContext ActionResultResponse(false, "A cloudflared rollout is already running from ${it.ip}.", "all-nodes")
        }
        cluster.nodes.firstOrNull { CloudflaredService.isUpgradeBusy(it.cloudflaredUpgradeState) }?.let {
            return@withContext ActionResultResponse(false, "${it.ip} is already upgrading cloudflared; wait for it to finish.", "all-nodes")
        }
        val online = cluster.nodes.filterNot { isNodeDown(it.status) }.sortedBy { it.isLocal }
        val offline = cluster.nodes.filter { isNodeDown(it.status) }.map { it.ip }
        synchronized(this@ClusterManagementService) {
            if (isRolloutBusy(cloudflaredRolloutState)) {
                return@withContext ActionResultResponse(false, "A cloudflared rollout is already running from this server.", "all-nodes")
            }
            cloudflaredRolloutState = "$ROLLOUT_RUNNING $version: starting (0 of ${online.size} done)"
        }
        CoroutineScope(Dispatchers.IO).launch {
            cloudflaredRolloutState = try {
                runCloudflaredRollout(version, online.map { it.ip to it.isLocal }, offline)
            } catch (e: Throwable) {
                "Stopped: ${e.message}"
            }
            ServerLogService.appendLog("INFO", "ClusterManagementService", "cloudflared rollout: $cloudflaredRolloutState")
        }
        val skipped = if (offline.isEmpty()) "" else " Offline and skipped: ${offline.joinToString(", ")}."
        ActionResultResponse(true, "Rolling out cloudflared $version to ${online.size} servers, one at a time.$skipped", "all-nodes")
    }

    private suspend fun runCloudflaredRollout(version: String, nodes: List<Pair<String, Boolean>>, offline: List<String>): String {
        val appConfig = AppConfigLoader.load()
        val results = mutableListOf<String>()
        nodes.forEachIndexed { i, (ip, isLocal) ->
            cloudflaredRolloutState = "$ROLLOUT_RUNNING $version: upgrading $ip ($i of ${nodes.size} done)"
            val start = upgradeCloudflaredNode(if (isLocal) "local" else ip, version)
            if (!start.success) return "Stopped at $ip ($i of ${nodes.size} done): ${start.message}"

            val deadline = System.currentTimeMillis() + CLOUDFLARED_NODE_TIMEOUT_MS
            var state: String? = null
            while (System.currentTimeMillis() < deadline) {
                delay(5_000)
                state = if (isLocal) CloudflaredService.upgradeState
                else fetchNodeStatusAndVersion(ip, appConfig.server.port, appConfig.database.cockroach.port).cloudflaredUpgradeState
                if (state != null && !CloudflaredService.isUpgradeBusy(state)) break
            }
            when {
                state == null || CloudflaredService.isUpgradeBusy(state) ->
                    return "Stopped at $ip ($i of ${nodes.size} done): no result within ${CLOUDFLARED_NODE_TIMEOUT_MS / 60_000} minutes"
                !CloudflaredService.isUpgradeSuccess(state) ->
                    return "Stopped at $ip ($i of ${nodes.size} done): $state"
            }
            results.add(ip)
        }
        val skipped = if (offline.isEmpty()) "" else " Offline and skipped: ${offline.joinToString(", ")}."
        return "Finished: all ${nodes.size} online servers are on cloudflared $version.$skipped"
    }

    /** [targetIp]'s load figures, or null when it can't be reached. */
    private suspend fun getNodeLoadProfile(targetIp: String, minutes: Int): NodeLoadProfile? = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        if (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank()) {
            return@withContext LoadProfiler.localProfile(minutes)
        }
        val appPort = AppConfigLoader.load().server.port
        val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/load-profile?minutes=$minutes"
        try {
            val req = buildSignedClusterRequest(url, "GET")
                .timeout(Duration.ofSeconds(5))
                .GET()
                .build()
            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
            if (resp.statusCode() == 200) JsonSupport.json.decodeFromString<NodeLoadProfile>(resp.body()) else null
        } catch (e: Exception) {
            if (e.message?.contains("selector manager closed") == true) {
                resetHttpClient()
            }
            null
        }
    }

    suspend fun getClusterLoadProfile(minutes: Int): ClusterLoadProfile = withContext(Dispatchers.IO) {
        val window = minutes.coerceIn(1, LoadProfiler.WINDOW_MINUTES)
        // A single server has no cluster to list, and is still worth profiling.
        val ips = runCatching { getClusterNodes().nodes.map { it.ip } }.getOrDefault(emptyList()).ifEmpty { listOf("local") }
        val results = coroutineScope {
            ips.map { ip -> async { ip to getNodeLoadProfile(ip, window) } }.awaitAll()
        }
        ClusterLoadProfile(
            windowMinutes = window,
            nodes = results.mapNotNull { it.second },
            unreachableNodes = results.filter { it.second == null }.map { it.first }
        )
    }

    /** [targetIp]'s analytics, or null when it can't be reached. */
    private suspend fun getNodeAnalytics(targetIp: String): NodeAnalyticsSnapshot? = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        if (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank()) {
            return@withContext ServerAnalyticsService.getLocalSnapshot()
        }
        val appPort = AppConfigLoader.load().server.port
        val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/analytics"
        try {
            val req = buildSignedClusterRequest(url, "GET")
                .timeout(Duration.ofSeconds(5))
                .GET()
                .build()
            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
            if (resp.statusCode() == 200) JsonSupport.json.decodeFromString<NodeAnalyticsSnapshot>(resp.body()) else null
        } catch (e: Exception) {
            if (e.message?.contains("selector manager closed") == true) {
                resetHttpClient()
            }
            null
        }
    }

    suspend fun getClusterAnalytics(): ClusterAnalyticsOverview = withContext(Dispatchers.IO) {
        // A single server has no cluster to list, and is still worth watching.
        val ips = runCatching { getClusterNodes().nodes.map { it.ip } }.getOrDefault(emptyList()).ifEmpty { listOf("local") }
        val results = coroutineScope {
            ips.map { ip -> async { ip to getNodeAnalytics(ip) } }.awaitAll()
        }
        val snapshots = results.mapNotNull { it.second }
        ClusterAnalyticsOverview(
            combined = ServerAnalyticsService.combineSnapshots(snapshots),
            nodes = snapshots.map { it.overview },
            unreachableNodes = results.filter { it.second == null }.map { it.first }
        )
    }

    /** A cluster member's thread dump, or this node's without a [targetIp]. Null when it can't be reached or isn't a member. */
    suspend fun getNodeThreadDump(targetIp: String?): String? = withContext(Dispatchers.IO) {
        if (targetIp.isNullOrBlank() || targetIp == getLocalTailscaleIp()) {
            return@withContext ServerAnalyticsService.getThreadDump()
        }
        if (getClusterNodes().nodes.none { it.ip == targetIp }) return@withContext null
        val appPort = AppConfigLoader.load().server.port
        val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/thread-dump"
        try {
            val req = buildSignedClusterRequest(url, "GET")
                .timeout(Duration.ofSeconds(10))
                .GET()
                .build()
            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
            if (resp.statusCode() == 200) resp.body() else null
        } catch (e: Exception) {
            if (e.message?.contains("selector manager closed") == true) {
                resetHttpClient()
            }
            null
        }
    }

    suspend fun getAllClusterLogs(limit: Int = 500, filter: String? = null): ServerLogsPayload = withContext(Dispatchers.IO) {
        val cluster = getClusterNodes()
        val nodePayloads = coroutineScope {
            cluster.nodes.map { node ->
                async {
                    Pair(node, getNodeLogs(node.ip, limit = limit, filter = filter))
                }
            }.awaitAll()
        }

        val aggregatedLogs = mutableListOf<LogEntry>()
        for ((node, nodePayload) in nodePayloads) {
            val taggedLogs = nodePayload.logs.map { entry ->
                LogEntry(
                    timestamp = entry.timestamp,
                    level = entry.level,
                    logger = if (entry.logger.isNotBlank()) "${node.ip} | ${entry.logger}" else node.ip,
                    message = entry.message
                )
            }
            aggregatedLogs.addAll(taggedLogs)
        }

        val sortedLogs = aggregatedLogs.sortedBy { it.timestamp }.takeLast(limit.coerceIn(1, 1000))

        ServerLogsPayload(
            nodeIp = "all-cluster-nodes",
            isLocal = false,
            totalEntries = sortedLogs.size,
            logs = sortedLogs
        )
    }

    suspend fun getClusterQuorumFallbackStatus(): List<com.obsidianscout.db.QuorumFallbackStatusDto> = withContext(Dispatchers.IO) {
        val cluster = getClusterNodes()
        val localIp = getLocalTailscaleIp()

        coroutineScope {
            cluster.nodes.map { node ->
                async {
                    if (node.isLocal || node.ip == localIp) {
                        com.obsidianscout.db.QuorumFallbackStore.getStatus(localIp).copy(isLocal = true, nodeIp = localIp)
                    } else {
                        val appConfig = AppConfigLoader.load()
                        val appPort = appConfig.server.port
                        val url = "http://${node.ip}:$appPort/api/admin/cluster/nodes/local/quorum-fallback/status"
                        try {
                            val req = buildSignedClusterRequest(url, "GET")
                                .timeout(Duration.ofSeconds(4))
                                .GET()
                                .build()
                            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                            if (resp.statusCode() == 200) {
                                val remoteStatus = JsonSupport.json.decodeFromString<com.obsidianscout.db.QuorumFallbackStatusDto>(resp.body())
                                remoteStatus.copy(isLocal = false, nodeIp = node.ip)
                            } else {
                                com.obsidianscout.db.QuorumFallbackStatusDto(
                                    nodeIp = node.ip,
                                    isLocal = false,
                                    enabled = false,
                                    isAvailable = false,
                                    isActiveServingReads = false,
                                    status = "Unreachable (HTTP ${resp.statusCode()})",
                                    databaseSizeBytes = 0L,
                                    freeDiskSpaceBytes = 0L,
                                    totalDiskSpaceBytes = 0L,
                                    lastSyncTimestamp = null
                                )
                            }
                        } catch (e: Exception) {
                            com.obsidianscout.db.QuorumFallbackStatusDto(
                                nodeIp = node.ip,
                                isLocal = false,
                                enabled = false,
                                isAvailable = false,
                                isActiveServingReads = false,
                                status = "Offline",
                                databaseSizeBytes = 0L,
                                freeDiskSpaceBytes = 0L,
                                totalDiskSpaceBytes = 0L,
                                lastSyncTimestamp = null
                            )
                        }
                    }
                }
            }.awaitAll()
        }
    }

    suspend fun toggleQuorumFallback(targetIp: String, enabled: Boolean): ActionResultResponse = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            if (enabled) {
                com.obsidianscout.db.QuorumFallbackStore.enableAndInitialize()
                ActionResultResponse(true, "Local Quorum Fallback enabled and initialized.", localIp)
            } else {
                com.obsidianscout.db.QuorumFallbackStore.disableAndPurge(updateConfigFile = true)
                ActionResultResponse(true, "Local Quorum Fallback disabled and storage purged.", localIp)
            }
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/quorum-fallback/toggle?enabled=$enabled"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(6))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                } else {
                    ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", targetIp)
                }
            } catch (e: Exception) {
                ActionResultResponse(false, "Failed to toggle on $targetIp: ${e.message}", targetIp)
            }
        }
    }

    suspend fun purgeQuorumFallback(targetIp: String): ActionResultResponse = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            com.obsidianscout.db.QuorumFallbackStore.disableAndPurge(updateConfigFile = true)
            ActionResultResponse(true, "Local Quorum Fallback database purged and storage reclaimed.", localIp)
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/quorum-fallback/purge"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(6))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                } else {
                    ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", targetIp)
                }
            } catch (e: Exception) {
                ActionResultResponse(false, "Failed to purge on $targetIp: ${e.message}", targetIp)
            }
        }
    }

    suspend fun syncQuorumFallback(targetIp: String): ActionResultResponse = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            // A sync an admin asks for compares full rows, so it also catches edits that left updated_at alone.
            val ok = com.obsidianscout.db.QuorumFallbackStore.syncFromCockroach(forceFull = true)
            if (ok) {
                ActionResultResponse(true, "Quorum Fallback synchronization completed successfully.", localIp)
            } else {
                ActionResultResponse(false, "Sync skipped or failed (${com.obsidianscout.db.QuorumFallbackStore.lastSyncStatus})", localIp)
            }
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/quorum-fallback/sync"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(10))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                } else {
                    ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", targetIp)
                }
            } catch (e: Exception) {
                ActionResultResponse(false, "Failed to sync on $targetIp: ${e.message}", targetIp)
            }
        }
    }

    suspend fun inspectNodeQuorumFallback(targetIp: String): com.obsidianscout.db.QuorumFallbackInspectionDto = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            com.obsidianscout.db.QuorumFallbackStore.inspect(localIp).copy(isLocal = true, nodeIp = localIp)
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/quorum-fallback/inspect"
            try {
                val req = buildSignedClusterRequest(url, "GET")
                    .timeout(Duration.ofSeconds(6))
                    .GET()
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    val remoteInspect = JsonSupport.json.decodeFromString<com.obsidianscout.db.QuorumFallbackInspectionDto>(resp.body())
                    remoteInspect.copy(isLocal = false, nodeIp = targetIp)
                } else {
                    com.obsidianscout.db.QuorumFallbackInspectionDto(
                        nodeIp = targetIp,
                        isLocal = false,
                        enabled = false,
                        isAvailable = false,
                        status = "Unreachable (HTTP ${resp.statusCode()})",
                        databaseSizeBytes = 0L,
                        freeDiskSpaceBytes = 0L,
                        totalDiskSpaceBytes = 0L,
                        lastSyncTimestamp = null,
                        tableCounts = emptyMap(),
                        activeEvents = emptyList()
                    )
                }
            } catch (e: Exception) {
                com.obsidianscout.db.QuorumFallbackInspectionDto(
                    nodeIp = targetIp,
                    isLocal = false,
                    enabled = false,
                    isAvailable = false,
                    status = "Offline (${e.message})",
                    databaseSizeBytes = 0L,
                    freeDiskSpaceBytes = 0L,
                    totalDiskSpaceBytes = 0L,
                    lastSyncTimestamp = null,
                    tableCounts = emptyMap(),
                    activeEvents = emptyList()
                )
            }
        }
    }

    suspend fun updateNodeQuorumFallbackConfig(
        req: com.obsidianscout.routes.UpdateQuorumFallbackConfigRequest
    ): ActionResultResponse = withContext(Dispatchers.IO) {
        val targetIp = req.targetIp
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            val currentConfig = com.obsidianscout.db.QuorumFallbackStore.config
            val newConfig = currentConfig.copy(
                enabled = req.enabled ?: currentConfig.enabled,
                sqlite_file = req.sqliteFile ?: currentConfig.sqlite_file,
                sync_interval_seconds = req.syncIntervalSeconds ?: currentConfig.sync_interval_seconds,
                scouting_retention_days = req.scoutingRetentionDays ?: currentConfig.scouting_retention_days,
                mirror_all_data = req.mirrorAllData ?: currentConfig.mirror_all_data,
                mirror_users = req.mirrorUsers ?: currentConfig.mirror_users,
                mirror_scouting = req.mirrorScouting ?: currentConfig.mirror_scouting,
                mirror_api_data = req.mirrorApiData ?: currentConfig.mirror_api_data,
                mirror_configs = req.mirrorConfigs ?: currentConfig.mirror_configs,
                mirror_alliances = req.mirrorAlliances ?: currentConfig.mirror_alliances,
                mirror_chat = req.mirrorChat ?: currentConfig.mirror_chat,
                mirror_notifications_secrets = req.mirrorNotificationsSecrets ?: currentConfig.mirror_notifications_secrets,
                mirror_custom_analytics = req.mirrorCustomAnalytics ?: currentConfig.mirror_custom_analytics
            )
            com.obsidianscout.db.QuorumFallbackStore.updateConfiguration(newConfig, updateConfigFile = true)
            ActionResultResponse(true, "Quorum fallback configuration updated for node $localIp.", localIp)
        } else {
            val appConfig = AppConfigLoader.load()
            val appPort = appConfig.server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/quorum-fallback/config"
            try {
                val reqBody = JsonSupport.json.encodeToString(req)
                val bodyBytes = reqBody.toByteArray(StandardCharsets.UTF_8)
                val httpRequest = buildSignedClusterRequest(url, "PUT", bodyBytes)
                    .timeout(Duration.ofSeconds(6))
                    .header("Content-Type", "application/json")
                    .PUT(HttpRequest.BodyPublishers.ofByteArray(bodyBytes))
                    .build()
                val resp = getHttpClient().send(httpRequest, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                } else {
                    ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", targetIp)
                }
            } catch (e: Exception) {
                ActionResultResponse(false, "Failed to update configuration on $targetIp: ${e.message}", targetIp)
            }
        }
    }

    suspend fun getClusterAutoBackupStatus(): List<com.obsidianscout.db.AutoBackupNodeStatusDto> = withContext(Dispatchers.IO) {
        val cluster = getClusterNodes()
        val localIp = getLocalTailscaleIp()

        coroutineScope {
            cluster.nodes.map { node ->
                async {
                    if (node.isLocal || node.ip == localIp) {
                        com.obsidianscout.db.SnapshotService.getLocalNodeStatus(localIp).copy(isLocal = true, nodeIp = localIp)
                    } else {
                        val appPort = if (node.appPort > 0) node.appPort else AppConfigLoader.load().server.port
                        val url = "http://${node.ip}:$appPort/api/admin/cluster/nodes/local/auto-backup/status"
                        try {
                            val req = buildSignedClusterRequest(url, "GET")
                                .timeout(Duration.ofSeconds(4))
                                .GET()
                                .build()
                            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                            if (resp.statusCode() == 200) {
                                val remoteStatus = JsonSupport.json.decodeFromString<com.obsidianscout.db.AutoBackupNodeStatusDto>(resp.body())
                                remoteStatus.copy(isLocal = false, nodeIp = node.ip)
                            } else {
                                com.obsidianscout.db.AutoBackupNodeStatusDto(
                                    nodeIp = node.ip,
                                    isLocal = false,
                                    enabled = false,
                                    isAvailable = false,
                                    lastBackupStatus = "Unreachable (HTTP ${resp.statusCode()})"
                                )
                            }
                        } catch (e: Exception) {
                            com.obsidianscout.db.AutoBackupNodeStatusDto(
                                nodeIp = node.ip,
                                isLocal = false,
                                enabled = false,
                                isAvailable = false,
                                lastBackupStatus = "Offline (${e.message})"
                            )
                        }
                    }
                }
            }.awaitAll()
        }
    }

    suspend fun toggleNodeAutoBackup(targetIp: String, enabled: Boolean): ActionResultResponse = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            val current = AppConfigLoader.load(forceReload = true).auto_backup
            val updated = current.copy(enabled = enabled)
            AppConfigLoader.saveAutoBackupConfig(updated)
            val msg = if (enabled) "Local auto backup enabled (02:54 UTC daily)." else "Local auto backup disabled."
            ActionResultResponse(true, msg, localIp)
        } else {
            val cluster = getClusterNodes()
            val remoteNode = cluster.nodes.find { it.ip == targetIp }
            val appPort = if (remoteNode != null && remoteNode.appPort > 0) remoteNode.appPort else AppConfigLoader.load().server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/auto-backup/toggle?enabled=$enabled"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(6))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                } else {
                    ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", targetIp)
                }
            } catch (e: Exception) {
                ActionResultResponse(false, "Failed to toggle on $targetIp: ${e.message}", targetIp)
            }
        }
    }

    suspend fun updateNodeAutoBackupConfig(req: com.obsidianscout.routes.UpdateAutoBackupConfigRequest): ActionResultResponse = withContext(Dispatchers.IO) {
        val targetIp = req.targetIp ?: "local"
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            val current = AppConfigLoader.load(forceReload = true).auto_backup
            val updated = current.copy(
                enabled = req.enabled ?: current.enabled,
                retention_days = req.retentionDays?.coerceAtLeast(0) ?: current.retention_days
            )
            AppConfigLoader.saveAutoBackupConfig(updated)
            com.obsidianscout.db.SnapshotService.pruneOldSnapshots(updated.retention_days)
            ActionResultResponse(true, "Auto backup config updated on $localIp.", localIp)
        } else {
            val cluster = getClusterNodes()
            val remoteNode = cluster.nodes.find { it.ip == targetIp }
            val appPort = if (remoteNode != null && remoteNode.appPort > 0) remoteNode.appPort else AppConfigLoader.load().server.port
            val queryParams = mutableListOf<String>()
            if (req.enabled != null) queryParams.add("enabled=${req.enabled}")
            if (req.retentionDays != null) queryParams.add("retentionDays=${req.retentionDays}")
            val qStr = if (queryParams.isNotEmpty()) "?" + queryParams.joinToString("&") else ""
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/auto-backup/config$qStr"
            try {
                val bodyStr = JsonSupport.json.encodeToString(com.obsidianscout.routes.UpdateAutoBackupConfigRequest.serializer(), req)
                val bodyBytes = bodyStr.toByteArray(StandardCharsets.UTF_8)
                val reqHttp = buildSignedClusterRequest(url, "PUT", bodyBytes)
                    .timeout(Duration.ofSeconds(6))
                    .header("Content-Type", "application/json")
                    .PUT(HttpRequest.BodyPublishers.ofByteArray(bodyBytes))
                    .build()
                val resp = getHttpClient().send(reqHttp, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                } else {
                    ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", targetIp)
                }
            } catch (e: Exception) {
                ActionResultResponse(false, "Failed to update configuration on $targetIp: ${e.message}", targetIp)
            }
        }
    }

    suspend fun updateNodeAutoBackupConfig(targetIp: String, retentionDays: Int): ActionResultResponse = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            val current = AppConfigLoader.load(forceReload = true).auto_backup
            val updated = current.copy(retention_days = retentionDays.coerceAtLeast(0))
            AppConfigLoader.saveAutoBackupConfig(updated)
            com.obsidianscout.db.SnapshotService.pruneOldSnapshots(updated.retention_days)
            ActionResultResponse(true, "Auto backup retention updated to $retentionDays days on $localIp.", localIp)
        } else {
            val cluster = getClusterNodes()
            val remoteNode = cluster.nodes.find { it.ip == targetIp }
            val appPort = if (remoteNode != null && remoteNode.appPort > 0) remoteNode.appPort else AppConfigLoader.load().server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/auto-backup/config?retentionDays=$retentionDays"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(6))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                } else {
                    ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", targetIp)
                }
            } catch (e: Exception) {
                ActionResultResponse(false, "Failed to update configuration on $targetIp: ${e.message}", targetIp)
            }
        }
    }

    /** This node's saved Redis settings plus whether its cache is up. */
    fun getLocalRedisConfig(): com.obsidianscout.routes.RedisNodeConfigDto {
        val redis = AppConfigLoader.load().redis
        return com.obsidianscout.routes.RedisNodeConfigDto(
            nodeIp = getLocalTailscaleIp(),
            isLocal = true,
            enabled = redis.enabled,
            requirePassword = redis.require_password,
            host = redis.host,
            port = redis.port,
            passwordSet = redis.password.isNotBlank(),
            maxMemoryPercent = redis.max_memory_percent,
            minMemoryMb = redis.min_memory_mb,
            maxMemoryMb = redis.max_memory_mb,
            isReady = com.obsidianscout.cache.RedisClusterCoordinator.isReady,
            isHost = com.obsidianscout.cache.RedisClusterCoordinator.isHost,
            canHostRedis = com.obsidianscout.cache.RedisClusterCoordinator.canHostRedis,
            installProgress = com.obsidianscout.cache.RedisClusterCoordinator.installProgress
        )
    }

    /** Every node's Redis settings, so the Redis Cache page can show nodes that disagree. */
    suspend fun getClusterRedisConfig(): List<com.obsidianscout.routes.RedisNodeConfigDto> = withContext(Dispatchers.IO) {
        val cluster = getClusterNodes()
        val localIp = getLocalTailscaleIp()

        coroutineScope {
            cluster.nodes.map { node ->
                async {
                    if (node.isLocal || node.ip == localIp) {
                        getLocalRedisConfig()
                    } else {
                        val appPort = if (node.appPort > 0) node.appPort else AppConfigLoader.load().server.port
                        val url = "http://${node.ip}:$appPort/api/admin/cluster/nodes/local/redis/config"
                        try {
                            val req = buildSignedClusterRequest(url, "GET")
                                .timeout(Duration.ofSeconds(4))
                                .GET()
                                .build()
                            val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                            if (resp.statusCode() == 200) {
                                JsonSupport.json.decodeFromString<com.obsidianscout.routes.RedisNodeConfigDto>(resp.body())
                                    .copy(isLocal = false, nodeIp = node.ip)
                            } else {
                                com.obsidianscout.routes.RedisNodeConfigDto(nodeIp = node.ip, isLocal = false, reachable = false, error = "HTTP ${resp.statusCode()}")
                            }
                        } catch (e: Exception) {
                            com.obsidianscout.routes.RedisNodeConfigDto(nodeIp = node.ip, isLocal = false, reachable = false, error = e.message ?: "Offline")
                        }
                    }
                }
            }.awaitAll()
        }
    }

    /** Merges [req] onto [current], or returns why it can't be saved. */
    private fun mergeRedisConfig(current: com.obsidianscout.config.RedisConfig, req: com.obsidianscout.routes.RedisConfigUpdateRequest): Result<com.obsidianscout.config.RedisConfig> {
        val merged = current.copy(
            enabled = req.enabled ?: current.enabled,
            require_password = req.requirePassword ?: current.require_password,
            host = req.host?.trim() ?: current.host,
            port = req.port ?: current.port,
            password = when {
                req.clearPassword -> ""
                !req.password.isNullOrBlank() -> req.password
                else -> current.password
            },
            max_memory_percent = req.maxMemoryPercent ?: current.max_memory_percent,
            min_memory_mb = req.minMemoryMb ?: current.min_memory_mb,
            max_memory_mb = req.maxMemoryMb ?: current.max_memory_mb
        )
        val problem = when {
            merged.port !in 1..65535 -> "Port must be between 1 and 65535."
            merged.max_memory_percent !in 0.01..0.95 -> "Memory percent must be between 1% and 95%."
            merged.min_memory_mb < 16 -> "Minimum memory must be at least 16 MB."
            merged.max_memory_mb < merged.min_memory_mb -> "Maximum memory must be at least the minimum."
            merged.host.any { it.isWhitespace() || it == ':' } -> "Host must be a hostname or IP address without a port."
            else -> null
        }
        return if (problem != null) Result.failure(IllegalArgumentException(problem)) else Result.success(merged)
    }

    /** Saves [req] into this node's app-config.json and restarts its Redis coordination with it. */
    fun applyLocalRedisConfig(req: com.obsidianscout.routes.RedisConfigUpdateRequest): ActionResultResponse {
        val localIp = getLocalTailscaleIp()
        val merged = mergeRedisConfig(AppConfigLoader.load(forceReload = true).redis, req)
            .getOrElse { return ActionResultResponse(false, it.message ?: "Invalid Redis settings.", localIp) }
        val saved = AppConfigLoader.saveRedisConfig(merged)
            ?: return ActionResultResponse(false, "Could not write app-config.json on $localIp.", localIp)
        com.obsidianscout.cache.RedisClusterCoordinator.applyConfig(saved)
        return ActionResultResponse(true, "Saved and applied on $localIp.", localIp)
    }

    /** Applies [req] on every node. Each node merges it onto its own settings, so unset fields stay per node. */
    suspend fun pushRedisInstallToCluster(req: com.obsidianscout.routes.RedisInstallRequest): List<ActionResultResponse> = withContext(Dispatchers.IO) {
        val cluster = getClusterNodes()
        val localIp = getLocalTailscaleIp()
        val bodyBytes = JsonSupport.json.encodeToString(com.obsidianscout.routes.RedisInstallRequest.serializer(), req)
            .toByteArray(StandardCharsets.UTF_8)

        coroutineScope {
            cluster.nodes.map { node ->
                async {
                    if (req.targetIp != "all" && req.targetIp != node.ip && !(req.targetIp == "local" && node.isLocal)) {
                        return@async ActionResultResponse(true, "Skipped", node.ip)
                    }
                    if (node.isLocal || node.ip == localIp) {
                        applyLocalRedisInstall(req)
                    } else {
                        val appPort = if (node.appPort > 0) node.appPort else AppConfigLoader.load().server.port
                        val url = "http://${node.ip}:$appPort/api/admin/cluster/nodes/local/redis/install"
                        try {
                            val httpReq = buildSignedClusterRequest(url, "POST", bodyBytes)
                                .timeout(Duration.ofSeconds(120))
                                .header("Content-Type", "application/json")
                                .POST(HttpRequest.BodyPublishers.ofByteArray(bodyBytes))
                                .build()
                            val resp = getHttpClient().send(httpReq, HttpResponse.BodyHandlers.ofString())
                            if (resp.statusCode() == 200) {
                                JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                            } else {
                                ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", node.ip)
                            }
                        } catch (e: Exception) {
                            ActionResultResponse(false, "Failed to trigger install on ${node.ip}: ${e.message}", node.ip)
                        }
                    }
                }
            }.awaitAll()
        }
    }

    fun applyLocalRedisInstall(req: com.obsidianscout.routes.RedisInstallRequest): ActionResultResponse {
        val localIp = getLocalTailscaleIp()
        if (!com.obsidianscout.cache.RedisClusterCoordinator.triggerInstall(req.sudoPassword)) {
            return ActionResultResponse(false, "An install is already running on $localIp, or Redis is still starting up", localIp)
        }
        return ActionResultResponse(true, "Installation initiated on $localIp", localIp)
    }

    suspend fun pushRedisConfigToCluster(req: com.obsidianscout.routes.RedisConfigUpdateRequest): List<ActionResultResponse> = withContext(Dispatchers.IO) {
        // Check it once here so a bad value fails up front instead of on every node.
        mergeRedisConfig(AppConfigLoader.load().redis, req).onFailure {
            return@withContext listOf(ActionResultResponse(false, it.message ?: "Invalid Redis settings.", getLocalTailscaleIp()))
        }
        val cluster = getClusterNodes()
        val localIp = getLocalTailscaleIp()
        val bodyBytes = JsonSupport.json.encodeToString(com.obsidianscout.routes.RedisConfigUpdateRequest.serializer(), req)
            .toByteArray(StandardCharsets.UTF_8)

        coroutineScope {
            cluster.nodes.map { node ->
                async {
                    if (node.isLocal || node.ip == localIp) {
                        applyLocalRedisConfig(req)
                    } else {
                        val appPort = if (node.appPort > 0) node.appPort else AppConfigLoader.load().server.port
                        val url = "http://${node.ip}:$appPort/api/admin/cluster/nodes/local/redis/config"
                        try {
                            val httpReq = buildSignedClusterRequest(url, "PUT", bodyBytes)
                                .timeout(Duration.ofSeconds(6))
                                .header("Content-Type", "application/json")
                                .PUT(HttpRequest.BodyPublishers.ofByteArray(bodyBytes))
                                .build()
                            val resp = getHttpClient().send(httpReq, HttpResponse.BodyHandlers.ofString())
                            if (resp.statusCode() == 200) {
                                JsonSupport.json.decodeFromString<ActionResultResponse>(resp.body())
                            } else {
                                ActionResultResponse(false, "Remote server returned HTTP ${resp.statusCode()}", node.ip)
                            }
                        } catch (e: Exception) {
                            ActionResultResponse(false, "Failed to update ${node.ip}: ${e.message}", node.ip)
                        }
                    }
                }
            }.awaitAll()
        }
    }

    suspend fun createNodeSnapshot(targetIp: String): com.obsidianscout.db.SnapshotResult = withContext(Dispatchers.IO) {
        val localIp = getLocalTailscaleIp()
        val isLocal = (targetIp == localIp || targetIp == "127.0.0.1" || targetIp == "local" || targetIp.isBlank())

        if (isLocal) {
            com.obsidianscout.db.SnapshotService.createSnapshot(isAutoBackup = false)
        } else {
            val cluster = getClusterNodes()
            val remoteNode = cluster.nodes.find { it.ip == targetIp }
            val appPort = if (remoteNode != null && remoteNode.appPort > 0) remoteNode.appPort else AppConfigLoader.load().server.port
            val url = "http://$targetIp:$appPort/api/admin/cluster/nodes/local/auto-backup/create"
            try {
                val req = buildSignedClusterRequest(url, "POST")
                    .timeout(Duration.ofSeconds(30))
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build()
                val resp = getHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                if (resp.statusCode() == 200) {
                    JsonSupport.json.decodeFromString<com.obsidianscout.db.SnapshotResult>(resp.body())
                } else {
                    com.obsidianscout.db.SnapshotResult(false, "Remote server returned HTTP ${resp.statusCode()}")
                }
            } catch (e: Exception) {
                com.obsidianscout.db.SnapshotResult(false, "Failed to create snapshot on $targetIp: ${e.message}")
            }
        }
    }
}

