package com.obsidianscout.cache

import com.obsidianscout.admin.ClusterManagementService
import com.obsidianscout.auth.ClusterCryptoUtils
import com.obsidianscout.auth.ClusterSecretService
import com.obsidianscout.cache.orchestration.RedisOrchestrator
import com.obsidianscout.config.AppConfig
import com.obsidianscout.integrations.ClusterLease
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.withLock
import org.slf4j.LoggerFactory
import redis.clients.jedis.ConnectionPoolConfig
import redis.clients.jedis.DefaultJedisClientConfig
import redis.clients.jedis.Jedis
import redis.clients.jedis.RedisClient
import redis.clients.jedis.UnifiedJedis
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets

object RedisClusterCoordinator {
    private val log = LoggerFactory.getLogger("com.obsidianscout.cache.RedisClusterCoordinator")
    private const val LEASE_KEY = "redis_host"
    private const val LEASE_TTL_SECONDS = 15L
    private const val RENEW_INTERVAL_MS = 5_000L
    private const val DEAD_MAN_TIMEOUT_MS = 8_000L
    private const val DEFAULT_PORT = 6379
    internal const val POOL_MAX_WAIT_MS = 2_000L
    private const val REPLICA_MIN_BACKOFF_MS = 10_000L
    private const val REPLICA_MAX_BACKOFF_MS = 10 * 60_000L
    /** A replica that stays up this long is healthy, so earlier failures stop counting. */
    private const val REPLICA_STABLE_MS = 60_000L
    private const val VERSION_CHECK_MS = 30 * 60_000L
    private const val CAPABILITY_RECHECK_MIN_MS = 60_000L
    private const val CAPABILITY_RECHECK_MAX_MS = 30 * 60_000L

    private lateinit var appConfig: AppConfig
    private lateinit var orchestrator: RedisOrchestrator
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    @Volatile var isReady: Boolean = false; private set
    @Volatile var isHost: Boolean = false; private set
    @Volatile var canHostRedis: Boolean = false; private set
    val installProgress: String? get() = RedisOrchestrator.installProgress

    /** Starts installing Redis in the background. Returns false if this node is not set up yet or an install is already running. */
    fun triggerInstall(sudoPassword: String?): Boolean {
        if (!::orchestrator.isInitialized || RedisOrchestrator.isInstalling) return false
        scope.launch(Dispatchers.IO) {
            if (orchestrator.runInstall(sudoPassword)) {
                // Re-detect on the current orchestrator: a settings save may have rebuilt it mid-install.
                canHostRedis = orchestrator.detectHostCapability(getEffectivePassword())
                log.info("[RedisClusterCoordinator] Installation succeeded. Host capability now canHost={}", canHostRedis)
            }
        }
        return true
    }
    @Volatile var activeEndpoint: String? = null; private set // Format: "hostIp:port"
    @Volatile private var localPort: Int = DEFAULT_PORT
    @Volatile private var jedisPool: RedisClient? = null
    @Volatile private var lastRenewalTimestampMs: Long = 0L
    @Volatile private var warnedNoTailnet: Boolean = false
    @Volatile private var loopJob: Job? = null
    @Volatile private var replicaStartedAtMs: Long = 0L
    @Volatile private var replicaFailures: Int = 0
    @Volatile private var nextReplicaAttemptMs: Long = 0L
    @Volatile private var standbyReplicaDisabledReason: String? = null
    private val reloadMutex = kotlinx.coroutines.sync.Mutex()
    @Volatile private var nextVersionCheckMs: Long = 0L
    /** The password the Redis this node launched (or adopted) currently requires; null when there is none. */
    @Volatile private var localRedisPassword: String? = null
    /** The password [jedisPool] was built with. */
    @Volatile private var poolPassword: String? = null
    /** Consecutive attempts to restore access for other nodes; 0 while they can connect. */
    @Volatile private var peerAccessAttempts: Int = 0
    @Volatile private var nextPeerAccessAttemptMs: Long = 0L
    @Volatile private var nextCapabilityCheckMs: Long = 0L
    @Volatile private var capabilityRecheckMs: Long = CAPABILITY_RECHECK_MIN_MS

    fun getEffectivePassword(): String {
        if (!::appConfig.isInitialized) return ""
        if (!appConfig.redis.require_password) return ""
        if (appConfig.redis.password.isNotBlank()) return appConfig.redis.password
        val secret = ClusterSecretService.getSessionSecret().ifBlank { appConfig.server.sessionSecret }
        return ClusterCryptoUtils.sha256Hex((secret + "_redis_cluster_pwd").toByteArray(StandardCharsets.UTF_8))
    }

    fun init(bootConfig: AppConfig) {
        // The redis section may have been changed from the Redis Cache page since boot.
        val config = bootConfig.copy(redis = com.obsidianscout.config.AppConfigLoader.load().redis)
        configure(config)
        this.canHostRedis = orchestrator.detectHostCapability(getEffectivePassword())
        log.info("[RedisClusterCoordinator] Host capability verified: canHost={}", canHostRedis)

        if (!config.redis.enabled) {
            log.info("[RedisClusterCoordinator] Redis is disabled in configuration. Running in Direct-DB Fallback mode.")
            return
        }

        if (canHostRedis && !orchestrator.isExternalRunning && config.redis.host.isBlank()) {
            scope.launch(Dispatchers.IO) {
                if (orchestrator.autoUpgradeIfNeeded()) {
                    resetReplicaBackoff()
                    canHostRedis = orchestrator.detectHostCapability(getEffectivePassword())
                }
            }
        }

        // Statically configured external Redis: continuously monitor & reconnect via lifecycle loop
        if (config.redis.host.isNotBlank()) {
            val staticEndpoint = "${config.redis.host}:${config.redis.port}"
            log.info("[RedisClusterCoordinator] Using statically configured external Redis at {}", staticEndpoint)
            loopJob = startStaticHostLoop(config.redis.host, config.redis.port)
            return
        }

        loopJob = startLifecycleLoop()
    }

    /** Points the coordinator at [config] without probing this machine or starting any loop. */
    internal fun configure(config: AppConfig) {
        appConfig = config
        orchestrator = RedisOrchestrator(config)
        localPort = configuredPort()
        localRedisPassword = null
        peerAccessAttempts = 0
        capabilityRecheckMs = CAPABILITY_RECHECK_MIN_MS
        nextCapabilityCheckMs = 0L
        resetReplicaBackoff()
    }

    private fun configuredPort(): Int = appConfig.redis.port.takeIf { it in 1..65535 } ?: DEFAULT_PORT

    private fun startStaticHostLoop(host: String, port: Int) = scope.launch {
        val endpoint = "$host:$port"
        activeEndpoint = endpoint
        while (isActive) {
            try {
                if (!isReady) {
                    connectAsClient(host, port, endpoint)
                } else {
                    verifyConnection()
                }
            } catch (e: Exception) {
                log.warn("[RedisClusterCoordinator] Static Redis connection check error: {}", e.message)
                isReady = false
            }
            delay(RENEW_INTERVAL_MS)
        }
    }

    private fun startLifecycleLoop() = scope.launch {
        while (isActive) {
            try {
                coordinate()
                checkDeadManSwitch()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                // Redis is an optional cache: nothing that goes wrong here may end the loop or the server.
                log.warn("[RedisClusterCoordinator] Coordination tick error: {}", e.toString())
            }
            delay(RENEW_INTERVAL_MS)
        }
    }

    internal fun coordinate() {
        followPasswordChange()
        val myIp = ClusterManagementService.getLocalTailscaleIp()
        // getLocalTailscaleIp falls back to loopback when Tailscale is down. Advertising that would send
        // every other node to its own localhost, so this node only hosts while it has a tailnet address.
        val onTailnet = myIp != "127.0.0.1"
        if (!onTailnet && canHostRedis && !warnedNoTailnet) {
            log.warn("[RedisClusterCoordinator] No Tailscale IP found. Not hosting Redis until this node is on the tailnet.")
            warnedNoTailnet = true
        } else if (onTailnet) {
            warnedNoTailnet = false
        }

        // 1. Upfront Port Resolution:
        // Use running port, or an existing Redis on configured port if peers can reach it, otherwise probe loopback
        val configuredPort = configuredPort()
        val targetPort = if (orchestrator.isAlive() || orchestrator.isExternalRunning) {
            localPort
        } else if (onTailnet && isLocalPortOpen(configuredPort) && orchestrator.isRedisReachable(myIp, configuredPort, getEffectivePassword())) {
            orchestrator.markExternalRunning(true)
            localPort = configuredPort
            configuredPort
        } else {
            findAvailablePort(configuredPort).also { localPort = it }
        }
        val myEndpoint = "$myIp:$targetPort"

        // 2. Capability-Gated Election: Only capable nodes attempt to claim the host lease
        val leaseResult = if (canHostRedis && onTailnet) {
            ClusterLease.tryAcquire(LEASE_KEY, LEASE_TTL_SECONDS, holder = myEndpoint)
        } else {
            ClusterLease.Result.HELD_ELSEWHERE
        }

        when (leaseResult) {
            ClusterLease.Result.ACQUIRED -> {
                lastRenewalTimestampMs = System.currentTimeMillis()
                if (!isHost) {
                    becomeHost(myIp, targetPort)
                } else {
                    // Already host: continuously verify health and recover if connection blipped
                    // An adopted Redis can go away too, e.g. one a previous run of this server was still shutting down.
                    val externalUp = orchestrator.isExternalRunning && isLocalPortOpen(targetPort)
                    if (!orchestrator.isAlive() && !externalUp) {
                        // The Redis this node launched or adopted has exited. Re-checking the connection can never bring it
                        // back, so hand the lease back and step down; the next election starts a fresh master
                        // (here or on another capable node) instead of leaving the cluster degraded forever.
                        log.error("[RedisClusterCoordinator] Local Redis master on {} is not running. Releasing the host lease.", myEndpoint)
                        ClusterLease.release(LEASE_KEY, myEndpoint)
                        stepDownAsHost()
                        activeEndpoint = null
                        repairRedisInBackground()
                    } else {
                        keepConnected("127.0.0.1", targetPort, myEndpoint)
                        ensurePeersCanConnect(myIp, targetPort)
                    }
                }
            }
            ClusterLease.Result.HELD_ELSEWHERE -> {
                if (isHost) {
                    stepDownAsHost()
                }

                val holder = ClusterLease.holderOf(LEASE_KEY)
                if (holder != null) {
                    val parts = holder.split(":")
                    keepConnected(parts[0], parts.getOrNull(1)?.toIntOrNull() ?: DEFAULT_PORT, holder)
                }
                recheckHostCapability(hasMaster = holder != null)

                matchMasterVersion()

                // Standby Warm Replica: If capable and not running, launch a replica on a free dynamic port
                if (canHostRedis && onTailnet && !orchestrator.isExternalRunning && activeEndpoint != null) {
                    maintainStandbyReplica(myIp)
                }
            }
            ClusterLease.Result.UNAVAILABLE -> {
                log.warn("[RedisClusterCoordinator] Database lease unavailable. Operating in Direct-DB Fallback mode.")
                isReady = false
            }
        }
    }

    /**
     * Checks the connection to the master on every tick, and builds a new client whenever it is down, the master
     * moved, or the password changed. Re-checking the old client is not enough: it keeps the password (and the
     * protocol Jedis settled on) from the moment it was built, so a node that started before the master was up or
     * before the cluster secret had synced would stay disconnected until someone re-applied the Redis settings.
     */
    private fun keepConnected(host: String, port: Int, endpoint: String) {
        if (isReady && endpoint == activeEndpoint && poolPassword == getEffectivePassword()) {
            verifyConnection()
        } else {
            connectAsClient(host, port, endpoint)
        }
    }

    /**
     * The default password comes from the cluster secret, which can arrive or be regenerated after this node's
     * Redis started. Moves the running Redis to the new password so every node keeps agreeing on it.
     */
    private fun followPasswordChange() {
        val current = localRedisPassword ?: return
        val wanted = getEffectivePassword()
        if (current == wanted) return
        if (!orchestrator.isAlive() && !orchestrator.isExternalRunning) {
            localRedisPassword = null
            return
        }
        if (orchestrator.changePassword(localPort, current, wanted)) {
            log.info("[RedisClusterCoordinator] The cluster secret changed. Local Redis on port {} now uses the new password.", localPort)
            localRedisPassword = wanted
        } else {
            // Stopped here, so this tick or the next one starts it again with the right password.
            log.warn("[RedisClusterCoordinator] Could not change the password of local Redis on port {}. Restarting it.", localPort)
            orchestrator.stop()
            localRedisPassword = null
            resetReplicaBackoff()
        }
    }

    /** The host talks to its own Redis over loopback, which says nothing about whether other nodes can reach it. */
    private fun ensurePeersCanConnect(myIp: String, port: Int) {
        if (!isReady) return
        if (orchestrator.isRedisReachable(myIp, port, getEffectivePassword())) {
            peerAccessAttempts = 0
            return
        }
        // Each attempt starts netsh processes and briefly drops the forwarding rule, so back off if it doesn't help.
        val now = System.currentTimeMillis()
        if (peerAccessAttempts > 0 && now < nextPeerAccessAttemptMs) return
        if (peerAccessAttempts == 0) {
            log.warn("[RedisClusterCoordinator] Local Redis works on loopback but not on {}:{}, so other nodes can't connect. Trying to restore it.", myIp, port)
        }
        peerAccessAttempts++
        nextPeerAccessAttemptMs = now + retryBackoffMs(peerAccessAttempts)
        orchestrator.restorePeerAccess(myIp)
    }

    /**
     * Docker or WSL may not be up yet when this server boots, which used to rule the node out as a host for good.
     * While the cluster has no Redis host, look again, less and less often. A Redis package that is installed but
     * can't run is repaired either way, so the node can host or keep a standby replica again.
     */
    private fun recheckHostCapability(hasMaster: Boolean) {
        val now = System.currentTimeMillis()
        if (canHostRedis || !appConfig.redis.enabled || RedisOrchestrator.isInstalling || now < nextCapabilityCheckMs) return
        nextCapabilityCheckMs = now + capabilityRecheckMs
        if (!hasMaster) capabilityRecheckMs = (capabilityRecheckMs * 2).coerceAtMost(CAPABILITY_RECHECK_MAX_MS)
        val checked = orchestrator
        scope.launch(Dispatchers.IO) {
            val repaired = checked.repairIfBroken()
            if (!repaired && hasMaster) return@launch
            val capable = checked.detectHostCapability(getEffectivePassword())
            // A settings save may have replaced the orchestrator while this was probing.
            if (capable && checked === orchestrator) {
                if (repaired) resetReplicaBackoff()
                canHostRedis = true
            }
        }
    }

    /** For a Redis package that stopped running while this server was up, e.g. after a bad system upgrade. */
    private fun repairRedisInBackground() {
        val checked = orchestrator
        scope.launch(Dispatchers.IO) {
            if (checked.repairIfBroken() && checked === orchestrator) resetReplicaBackoff()
        }
    }

    /**
     * Keeps the warm standby replica running, backing off when it keeps dying. A replica that could not stay up
     * used to be relaunched on every tick (about every 8s, thousands of times a day), and each launch spawns
     * several wsl/netsh processes, which wore the host and WSL down until the server itself died.
     */
    private fun maintainStandbyReplica(myIp: String) {
        if (RedisOrchestrator.isInstalling || standbyReplicaDisabledReason != null) return

        val now = System.currentTimeMillis()
        if (orchestrator.isAlive()) {
            if (replicaStartedAtMs != 0L && replicaFailures > 0 && now - replicaStartedAtMs >= REPLICA_STABLE_MS) {
                log.info("[RedisClusterCoordinator] Standby Redis replica has stayed up; clearing {} earlier failure(s).", replicaFailures)
                replicaFailures = 0
            }
            return
        }

        if (replicaStartedAtMs != 0L) {
            // A replica launched earlier has died (or never came up).
            val livedMs = now - replicaStartedAtMs
            recordReplicaFailure(now, livedMs, stopProcess = true)
            if (standbyReplicaDisabledReason != null) return
        }

        if (now < nextReplicaAttemptMs) return

        val parts = activeEndpoint!!.split(":")
        val masterHost = parts[0]
        val configuredPort = configuredPort()
        val masterPort = parts.getOrNull(1)?.toIntOrNull() ?: configuredPort
        val replicaPort = findAvailablePort((configuredPort + 1).coerceAtMost(65535))
        localPort = replicaPort
        replicaStartedAtMs = now
        // Pass myIp so replica binds to Tailscale IP, ready for immediate promotion without restart
        val pwd = getEffectivePassword()
        localRedisPassword = pwd
        val started = orchestrator.startReplica(myIp, replicaPort, masterHost, masterPort, pwd)
        if (!started) {
            recordReplicaFailure(now, livedMs = 0L, stopProcess = false)
        }
    }

    private fun recordReplicaFailure(now: Long, livedMs: Long, stopProcess: Boolean) {
        replicaStartedAtMs = 0L
        if (livedMs >= REPLICA_STABLE_MS) replicaFailures = 0
        replicaFailures++
        val backoffMs = retryBackoffMs(replicaFailures)
        nextReplicaAttemptMs = now + backoffMs
        log.warn(
            "[RedisClusterCoordinator] Standby Redis replica stopped after {}s ({} failure(s) in a row). Retrying in {}s. {}",
            livedMs / 1000, replicaFailures, backoffMs / 1000, orchestrator.describeLastExit()
        )
        if (stopProcess) {
            // Clean up its port proxy and any leftover process now rather than leaving them until the retry.
            runCatching { orchestrator.stop() }
        }
        repairRedisInBackground()
        if (orchestrator.hasIncompatibleRdbError()) {
            scope.launch(Dispatchers.IO) {
                if (orchestrator.autoUpgradeIfNeeded(masterVersion())) {
                    resetReplicaBackoff()
                } else if (!RedisOrchestrator.isInstalling) {
                    standbyReplicaDisabledReason = "Incompatible RDB format version with master"
                    log.error(
                        "[RedisClusterCoordinator] Disabling standby Redis replica for this session: local Redis cannot load the master's RDB format and auto-upgrade did not resolve it."
                    )
                }
            }
        }
    }

    private fun masterVersion(): Triple<Int, Int, Int>? {
        val endpoint = activeEndpoint ?: return null
        val host = endpoint.substringBeforeLast(":")
        val port = endpoint.substringAfterLast(":").toIntOrNull() ?: DEFAULT_PORT
        return orchestrator.remoteRedisVersion(host, port, getEffectivePassword())
    }

    /**
     * Every [VERSION_CHECK_MS], a node that could host Redis compares its own Redis with the master's and
     * upgrades when it is behind. A node on an older Redis can't load the master's snapshot, so it could neither
     * keep a standby replica nor take over cleanly; this keeps every node on at least the master's version.
     */
    private fun matchMasterVersion() {
        val now = System.currentTimeMillis()
        if (now < nextVersionCheckMs) return
        if (!canHostRedis || orchestrator.isExternalRunning || appConfig.redis.host.isNotBlank() || RedisOrchestrator.isInstalling) return
        if (activeEndpoint == null) return
        nextVersionCheckMs = now + VERSION_CHECK_MS
        scope.launch(Dispatchers.IO) {
            val master = masterVersion() ?: return@launch
            if (orchestrator.autoUpgradeIfNeeded(master)) {
                log.info("[RedisClusterCoordinator] Local Redis now matches the master's {}. Re-enabling the standby replica.", RedisOrchestrator.formatVersion(master))
                standbyReplicaDisabledReason = null
                resetReplicaBackoff()
                canHostRedis = orchestrator.detectHostCapability(getEffectivePassword())
            }
        }
    }

    /** 10s, 20s, 40s ... capped at [REPLICA_MAX_BACKOFF_MS]. */
    private fun retryBackoffMs(failures: Int): Long {
        val shift = (failures - 1).coerceIn(0, 16)
        return (REPLICA_MIN_BACKOFF_MS shl shift).coerceAtMost(REPLICA_MAX_BACKOFF_MS)
    }

    private fun resetReplicaBackoff() {
        replicaStartedAtMs = 0L
        replicaFailures = 0
        nextReplicaAttemptMs = 0L
        standbyReplicaDisabledReason = null
    }

    private fun becomeHost(myIp: String, port: Int) {
        log.info("[RedisClusterCoordinator] Node elected REDIS HOST on endpoint {}:{}", myIp, port)
        try {
            val assessment = RedisMemoryAutoSizer.calculateOptimalMaxMemory(appConfig.redis)
            val pwd = getEffectivePassword()

            if (orchestrator.isAlive()) {
                orchestrator.promoteToMaster(myIp, assessment.recommendedRedisMb * 1024 * 1024, pwd)
            } else {
                orchestrator.startMaster(myIp, port, assessment.recommendedRedisMb * 1024 * 1024, pwd)
            }

            isHost = true
            localRedisPassword = pwd
            resetReplicaBackoff()
            activeEndpoint = "$myIp:$port"

            // Wait up to 3 seconds for Redis process to become responsive
            waitForPortReady("127.0.0.1", port, 3000L)

            // Starting Redis can outlast the lease or the dead-man's switch (WSL and Docker are slow right after a
            // reboot), so make sure this node still holds the lease before settling in as host.
            if (ClusterLease.tryAcquire(LEASE_KEY, LEASE_TTL_SECONDS, holder = "$myIp:$port") != ClusterLease.Result.ACQUIRED) {
                log.warn("[RedisClusterCoordinator] Lost the host lease while Redis was starting.")
                stepDownAsHost()
                return
            }
            lastRenewalTimestampMs = System.currentTimeMillis()

            connectAsClient("127.0.0.1", port, "$myIp:$port")
            ensurePeersCanConnect(myIp, port)
        } catch (e: Exception) {
            isHost = false
            activeEndpoint = null
            log.error("[RedisClusterCoordinator] Failed to become Redis host: ${e.message}", e)
        }
    }

    private fun stepDownAsHost() {
        log.warn("[RedisClusterCoordinator] Stepping down as host.")
        isHost = false
        orchestrator.stop()
        localRedisPassword = null
        RedisPubSubListener.stop()
        isReady = false
    }

    fun triggerFailover() {
        val holder = activeEndpoint ?: ClusterLease.holderOf(LEASE_KEY)
        if (holder != null) {
            ClusterLease.release(LEASE_KEY, holder)
            log.info("[RedisClusterCoordinator] Released cluster lease for holder {}", holder)
        }
        if (isHost) {
            stepDownAsHost()
        }
        isReady = false
    }

    private fun connectAsClient(host: String, port: Int, endpoint: String) {
        // Retried every few seconds while the master is down, so only a new endpoint is worth a line.
        if (endpoint != activeEndpoint) log.info("[RedisClusterCoordinator] Connecting to Redis Master at {}:{}", host, port)
        activeEndpoint = endpoint
        updatePool(host, port)
        verifyConnection()
        if (isReady) {
            RedisPubSubListener.start(host, port, getEffectivePassword())
        }
    }

    private fun checkDeadManSwitch() {
        if (isHost) {
            val elapsed = System.currentTimeMillis() - lastRenewalTimestampMs
            if (elapsed > DEAD_MAN_TIMEOUT_MS) {
                log.error("[RedisClusterCoordinator] DEAD-MAN'S SWITCH TRIPPED: Renewal overdue ({}ms > {}ms). Forcibly terminating local Redis to prevent split-brain.", elapsed, DEAD_MAN_TIMEOUT_MS)
                stepDownAsHost()
            }
        }
    }

    private fun isLocalPortOpen(port: Int): Boolean = runCatching {
        java.net.Socket().use { s ->
            s.connect(java.net.InetSocketAddress("127.0.0.1", port), 300)
            true
        }
    }.getOrDefault(false)

    private fun waitForPortReady(host: String, port: Int, timeoutMs: Long) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (isLocalPortOpen(port)) return
            try { Thread.sleep(100) } catch (_: InterruptedException) { break }
        }
    }

    private fun findAvailablePort(startPort: Int): Int {
        val loopback = InetAddress.getByName("127.0.0.1")
        for (port in startPort..startPort + 50) {
            try {
                ServerSocket(port, 1, loopback).use { return it.localPort }
            } catch (_: Exception) {}
        }
        return DEFAULT_PORT + 10
    }

    internal fun newPoolConfig() = ConnectionPoolConfig().apply {
        maxTotal = 64
        maxIdle = 16
        minIdle = 4
        testOnBorrow = false
        testWhileIdle = true
        // The default is to wait forever, which turns an exhausted pool into a hung server: every request thread
        // ends up parked here. Failing instead lets callers fall back the way they do when Redis is down.
        setMaxWait(java.time.Duration.ofMillis(POOL_MAX_WAIT_MS))
    }

    private fun updatePool(host: String, port: Int) {
        val poolConfig = newPoolConfig()
        val oldPool = jedisPool
        val effectivePassword = getEffectivePassword()
        val password = effectivePassword.ifBlank { null }
        val clientConfig = DefaultJedisClientConfig.builder()
            .timeoutMillis(2000)
            .apply { if (password != null) password(password) }
            .build()
        jedisPool = RedisClient.builder()
            .hostAndPort(host, port)
            .clientConfig(clientConfig)
            .poolConfig(poolConfig)
            .build()
        poolPassword = effectivePassword

        if (oldPool != null) {
            scope.launch(Dispatchers.IO) {
                runCatching { oldPool.close() }
            }
        }
    }

    private fun verifyConnection() {
        try {
            withRedis { jedis ->
                val pong = jedis.ping()
                isReady = (pong == "PONG")
            }
        } catch (e: Exception) {
            log.warn("[RedisClusterCoordinator] Connection check to {} failed: {}. Operating in fallback mode.", activeEndpoint, e.message)
            isReady = false
        }
    }

    /**
     * Runs [block] against the shared pooled client. The client borrows and returns a connection per command,
     * so callers must not close it.
     */
    fun <T> withRedis(block: (UnifiedJedis) -> T): T {
        val client = jedisPool ?: throw IllegalStateException("Redis client not ready or Redis host unreachable")
        return block(client)
    }

    /**
     * Restarts Redis coordination with [config] without restarting the app. Steps down and releases the host
     * lease first so another node can take over while this one comes back with the new settings.
     */
    fun applyConfig(config: AppConfig) {
        if (!::appConfig.isInitialized) {
            // Background startup hasn't reached init yet; it reads the saved redis section when it does.
            return
        }
        scope.launch {
            reloadMutex.withLock {
                log.info("[RedisClusterCoordinator] Applying updated Redis configuration (enabled={}).", config.redis.enabled)
                loopJob?.cancelAndJoin()
                loopJob = null
                if (isHost) {
                    activeEndpoint?.let { ClusterLease.release(LEASE_KEY, it) }
                    stepDownAsHost()
                } else {
                    RedisPubSubListener.stop()
                    orchestrator.stop()
                }
                isReady = false
                activeEndpoint = null
                val poolToClose = jedisPool
                jedisPool = null
                runCatching { poolToClose?.close() }
                init(config)
            }
        }
    }

    fun stop() {
        scope.cancel()
        RedisPubSubListener.stop()
        if (isHost) orchestrator.stop()
        val poolToClose = jedisPool
        jedisPool = null
        poolToClose?.close()
        isReady = false
    }
}

/**
 * A single direct connection (no pool) for probes, admin commands and pub/sub. Jedis 8 warns on every plain
 * `Jedis(host, port)` because that class can't negotiate RESP3, so the server's default protocol is set explicitly.
 */
internal fun directJedis(host: String, port: Int, timeoutMs: Int = 2000): Jedis =
    Jedis(
        redis.clients.jedis.HostAndPort(host, port),
        DefaultJedisClientConfig.builder().timeoutMillis(timeoutMs).serverDefaultProtocol().build()
    )
