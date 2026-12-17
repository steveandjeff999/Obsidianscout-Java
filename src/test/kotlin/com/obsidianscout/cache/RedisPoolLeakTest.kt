package com.obsidianscout.cache

import com.obsidianscout.db.DataVersion
import redis.clients.jedis.DefaultJedisClientConfig
import redis.clients.jedis.RedisClient
import redis.clients.jedis.RedisProtocol
import redis.clients.jedis.exceptions.JedisException
import java.io.BufferedInputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** Runs the real client and pool settings against a stand-in that speaks just enough of the Redis protocol. */
class RedisPoolLeakTest {
    private val server = ServerSocket(0, 200, InetAddress.getLoopbackAddress())
    private val client: RedisClient

    init {
        thread(isDaemon = true) {
            while (true) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                thread(isDaemon = true) { runCatching { serve(socket) } }
            }
        }
        client = RedisClient.builder()
            .hostAndPort("127.0.0.1", server.localPort)
            .clientConfig(DefaultJedisClientConfig.builder().timeoutMillis(2000).protocol(RedisProtocol.RESP2).build())
            .poolConfig(RedisClusterCoordinator.newPoolConfig())
            .build()
    }

    @AfterTest
    fun tearDown() {
        client.close()
        server.close()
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
        while (true) {
            val args = List((readLine(input) ?: return).drop(1).toInt()) {
                val bytes = input.readNBytes(readLine(input)!!.drop(1).toInt())
                input.readNBytes(2)
                String(bytes)
            }
            val reply = when (args[0].uppercase()) {
                "HELLO" -> "*4\r\n\$6\r\nserver\r\n\$5\r\nredis\r\n\$5\r\nproto\r\n:2\r\n"
                "HINCRBY" -> ":1\r\n"
                "PING" -> "+PONG\r\n"
                else -> "+OK\r\n"
            }
            socket.getOutputStream().write(reply.toByteArray())
        }
    }

    @Test
    fun versionBumpsGiveTheirConnectionBack() {
        val writes = RedisClusterCoordinator.newPoolConfig().maxTotal * 2
        repeat(writes) { DataVersion.bumpCounters(client, setOf("users", "scouting_entries"), raw = it % 2 == 0) }
        assertEquals(0, client.pool.numActive, "every connection should be back in the pool")
        assertEquals("PONG", client.ping())
    }

    @Test
    fun anExhaustedPoolFailsInsteadOfWaitingForever() {
        val held = List(RedisClusterCoordinator.newPoolConfig().maxTotal) { client.pipelined() }
        try {
            val start = System.nanoTime()
            assertFailsWith<JedisException> { client.ping() }
            val waitedMs = (System.nanoTime() - start) / 1_000_000
            assertTrue(waitedMs < RedisClusterCoordinator.POOL_MAX_WAIT_MS + 5_000, "gave up after ${waitedMs}ms")
        } finally {
            held.forEach { it.close() }
        }
    }
}
