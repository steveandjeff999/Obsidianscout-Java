package com.obsidianscout.cache

import com.obsidianscout.cache.orchestration.RedisOrchestrator
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RedisOrchestratorVersionTest {
    @Test
    fun `parseRedisVersion parses standard redis-server --version output`() {
        assertEquals(
            Triple(7, 0, 15),
            RedisOrchestrator.parseRedisVersion("Redis server v=7.0.15 sha=00000000:0 malloc=jemalloc bits=64 build=abc")
        )
        assertEquals(
            Triple(7, 4, 2),
            RedisOrchestrator.parseRedisVersion("Redis server v=7.4.2 sha=00000000:0 malloc=jemalloc bits=64 build=def")
        )
        assertEquals(
            Triple(8, 0, 1),
            RedisOrchestrator.parseRedisVersion("Redis server v=8.0.1 sha=00000000:0 malloc=jemalloc bits=64 build=123")
        )
        assertNull(RedisOrchestrator.parseRedisVersion("not a redis version"))
    }

    @Test
    fun `isVersionSupported requires at least 7_4_0 for RDB v12`() {
        assertFalse(RedisOrchestrator.isVersionSupported(Triple(6, 2, 14)))
        assertFalse(RedisOrchestrator.isVersionSupported(Triple(7, 0, 15)))
        assertFalse(RedisOrchestrator.isVersionSupported(Triple(7, 2, 5)))
        assertTrue(RedisOrchestrator.isVersionSupported(Triple(7, 4, 0)))
        assertTrue(RedisOrchestrator.isVersionSupported(Triple(7, 4, 2)))
        assertTrue(RedisOrchestrator.isVersionSupported(Triple(8, 0, 0)))
    }

    @Test
    fun `requiredVersion follows a newer master and never drops below the floor`() {
        assertEquals(Triple(7, 4, 0), RedisOrchestrator.requiredVersion(null))
        assertEquals(Triple(7, 4, 0), RedisOrchestrator.requiredVersion(Triple(7, 0, 15)))
        assertEquals(Triple(8, 10, 3), RedisOrchestrator.requiredVersion(Triple(8, 10, 3)))
    }

    @Test
    fun `an 8_0 node is behind an 8_10 master`() {
        // The prod outage: Debian's 8.0.2 could not load the snapshot of a master on 8.10.3.
        val required = RedisOrchestrator.requiredVersion(Triple(8, 10, 3))
        assertTrue(RedisOrchestrator.compareVersions(Triple(8, 0, 2), required) < 0)
        assertEquals(0, RedisOrchestrator.compareVersions(Triple(8, 10, 3), required))
        assertTrue(RedisOrchestrator.compareVersions(Triple(9, 0, 0), required) > 0)
        assertTrue(RedisOrchestrator.compareVersions(Triple(8, 9, 99), required) < 0)
    }

    @Test
    fun `parseInfoVersion reads redis_version from INFO server`() {
        val info = "# Server\r\nredis_version:8.10.3\r\nredis_git_sha1:00000000\r\nredis_mode:standalone\r\n"
        assertEquals(Triple(8, 10, 3), RedisOrchestrator.parseInfoVersion(info))
        assertNull(RedisOrchestrator.parseInfoVersion("# Server\r\nredis_mode:standalone\r\n"))
    }
}
