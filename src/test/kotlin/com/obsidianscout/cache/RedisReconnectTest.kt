package com.obsidianscout.cache

import com.obsidianscout.auth.ClusterSecretService
import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.RedisConfig
import com.obsidianscout.db.ClusterNotificationLocks
import com.obsidianscout.db.ClusterSecrets
import com.obsidianscout.integrations.ClusterLease
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.io.BufferedInputStream
import java.io.File
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** A client node must reach the Redis host by itself, however the two happened to boot. */
class RedisReconnectTest {
    private val dbFile = File("build/test_redis_reconnect_${System.nanoTime()}.db")
    private val config = AppConfig(redis = RedisConfig(enabled = true))
    private var master: FakeRedis? = null

    @BeforeTest
    fun setUp() {
        dbFile.absoluteFile.parentFile.mkdirs()
        Database.connect("jdbc:sqlite:${dbFile.absolutePath}", driver = "org.sqlite.JDBC")
        transaction {
            SchemaUtils.create(ClusterNotificationLocks, ClusterSecrets)
            listOf("session_secret" to "first-secret", "vapid_public_key" to "pub", "vapid_private_key" to "priv").forEach { (k, v) ->
                ClusterSecrets.insert {
                    it[keyName] = k
                    it[keyValue] = v
                    it[updatedAt] = Instant.now()
                }
            }
        }
        ClusterLease.availabilityOverride = { true }
        ClusterSecretService.syncSecrets(config)
        RedisClusterCoordinator.configure(config)
    }

    @AfterTest
    fun tearDown() {
        RedisPubSubListener.stop()
        master?.close()
        ClusterLease.availabilityOverride = null
        dbFile.delete()
    }

    private fun holdLease(port: Int) {
        ClusterLease.tryAcquire("redis_host", 300, holder = "127.0.0.1:$port")
    }

    private fun changeSecret(value: String) {
        transaction { ClusterSecrets.update({ ClusterSecrets.keyName eq "session_secret" }) { it[keyValue] = value } }
        ClusterSecretService.syncSecrets(config)
    }

    @Test
    fun connectsOnceTheClusterSecretArrives() {
        changeSecret("cluster-secret")
        val clusterPassword = RedisClusterCoordinator.getEffectivePassword()
        val redis = FakeRedis(clusterPassword).also { master = it }
        holdLease(redis.port)

        // This node booted before it could read the cluster's secret, so its password is wrong.
        changeSecret("stale-local-secret")
        RedisClusterCoordinator.coordinate()
        assertFalse(RedisClusterCoordinator.isReady)

        changeSecret("cluster-secret")
        RedisClusterCoordinator.coordinate()
        assertTrue(RedisClusterCoordinator.isReady, "should connect with the synced secret")
    }

    @Test
    fun connectsWhenTheHostComesUpLater() {
        val port = ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { it.localPort }
        holdLease(port)
        RedisClusterCoordinator.coordinate()
        assertFalse(RedisClusterCoordinator.isReady)

        master = FakeRedis(RedisClusterCoordinator.getEffectivePassword(), port)
        RedisClusterCoordinator.coordinate()
        assertTrue(RedisClusterCoordinator.isReady)
    }

    @Test
    fun noticesALostHostAndReconnects() {
        val first = FakeRedis(RedisClusterCoordinator.getEffectivePassword()).also { master = it }
        holdLease(first.port)
        RedisClusterCoordinator.coordinate()
        assertTrue(RedisClusterCoordinator.isReady)

        first.close()
        RedisClusterCoordinator.coordinate()
        assertFalse(RedisClusterCoordinator.isReady, "a dead host must not be reported as connected")

        master = FakeRedis(RedisClusterCoordinator.getEffectivePassword(), first.port)
        RedisClusterCoordinator.coordinate()
        assertTrue(RedisClusterCoordinator.isReady)
    }

    @Test
    fun changesThePasswordOfARunningRedis() {
        val redis = FakeRedis("old").also { master = it }
        val orchestrator = com.obsidianscout.cache.orchestration.RedisOrchestrator(config)
        assertFalse(orchestrator.changePassword(redis.port, "wrong", "new"))
        assertTrue(orchestrator.changePassword(redis.port, "old", "new"))
        assertTrue(redis.password == "new")
    }
}

/** Speaks just enough RESP2 for the client to connect, and checks the password like a real server. */
private class FakeRedis(@Volatile var password: String, port: Int = 0) : AutoCloseable {
    private val server = ServerSocket(port, 50, InetAddress.getLoopbackAddress())
    private val sockets = CopyOnWriteArrayList<Socket>()
    val port: Int = server.localPort

    init {
        thread(isDaemon = true) {
            while (true) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                sockets += socket
                thread(isDaemon = true) { runCatching { serve(socket) } }
            }
        }
    }

    private fun readLine(input: InputStream): String? {
        val line = StringBuilder()
        while (true) {
            val b = input.read()
            if (b < 0) return null
            if (b == '\n'.code) return line.toString().trimEnd('\r')
            line.append(b.toChar())
        }
    }

    private fun serve(socket: Socket): Unit = socket.use {
        val input = BufferedInputStream(socket.getInputStream())
        var authed = false
        while (true) {
            val args = List((readLine(input) ?: return).drop(1).toInt()) {
                val bytes = input.readNBytes(readLine(input)!!.drop(1).toInt())
                input.readNBytes(2)
                String(bytes)
            }
            val command = args[0].uppercase()
            val authAt = args.indexOfFirst { it.equals("AUTH", ignoreCase = true) }
            // AUTH <password>, AUTH <user> <password>, or HELLO <version> AUTH <user> <password>
            val given = if (authAt < 0) null else args[if (command == "HELLO") authAt + 2 else args.lastIndex]
            if (given == password) authed = true
            val reply = when {
                given != null && given != password -> "-WRONGPASS invalid username-password pair or user is disabled.\r\n"
                !authed -> "-NOAUTH Authentication required.\r\n"
                command == "HELLO" -> "*4\r\n\$6\r\nserver\r\n\$5\r\nredis\r\n\$5\r\nproto\r\n:2\r\n"
                command == "PING" -> "+PONG\r\n"
                command == "CONFIG" && args[2] == "requirepass" -> { password = args[3]; "+OK\r\n" }
                command == "SUBSCRIBE" -> "*3\r\n\$9\r\nsubscribe\r\n\$${args[1].length}\r\n${args[1]}\r\n:1\r\n"
                else -> "+OK\r\n"
            }
            socket.getOutputStream().write(reply.toByteArray())
        }
    }

    override fun close() {
        server.close()
        sockets.forEach { runCatching { it.close() } }
    }
}
