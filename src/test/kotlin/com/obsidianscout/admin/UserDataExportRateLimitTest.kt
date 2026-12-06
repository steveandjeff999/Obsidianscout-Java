package com.obsidianscout.admin

import com.obsidianscout.auth.ApiException
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** #87: one export per person per 15 minutes, shared through Redis when it's up. */
class UserDataExportRateLimitTest {
    private val realClaim = UserDataExportService.redisClaim
    private val realRelease = UserDataExportService.redisRelease

    @BeforeTest fun noRedis() {
        UserDataExportService.redisClaim = { _, _ -> null }
        UserDataExportService.redisRelease = { }
    }

    @AfterTest fun reset() {
        UserDataExportService.clearRateLimitForTests()
        UserDataExportService.redisClaim = realClaim
        UserDataExportService.redisRelease = realRelease
    }

    @Test fun `without Redis a second export within 15 minutes is refused, later is fine`() {
        val t0 = Instant.parse("2026-03-01T10:00:00Z")
        UserDataExportService.checkRateLimit("u1", t0)
        val e = assertFailsWith<ApiException> { UserDataExportService.checkRateLimit("u1", t0.plusSeconds(600)) }
        assertTrue(e.message!!.contains("5 minutes"), e.message)
        UserDataExportService.checkRateLimit("u2", t0.plusSeconds(600))
        UserDataExportService.checkRateLimit("u1", t0.plusSeconds(901))
    }

    @Test fun `releasing after a failed export allows a retry at once`() {
        val t0 = Instant.parse("2026-03-01T10:00:00Z")
        UserDataExportService.checkRateLimit("u1", t0)
        UserDataExportService.releaseRateLimit("u1")
        UserDataExportService.checkRateLimit("u1", t0.plusSeconds(5))
    }

    /** Two servers sharing one Redis: the claim made on the first refuses the second. */
    @Test fun `with Redis the claim is shared between servers`() {
        val redis = ConcurrentHashMap<String, Long>() // key -> expiry ms
        var nowMs = 0L
        UserDataExportService.redisClaim = { key, ttl ->
            val exp = redis[key]
            if (exp != null && exp > nowMs) false to (exp - nowMs)
            else { redis[key] = nowMs + ttl; true to ttl }
        }
        UserDataExportService.redisRelease = { redis.remove(it) }

        UserDataExportService.checkRateLimit("u1")
        // "Another server": nothing in this server's memory decides it, only Redis.
        UserDataExportService.clearRateLimitForTests()
        nowMs = 14 * 60_000L
        val e = assertFailsWith<ApiException> { UserDataExportService.checkRateLimit("u1") }
        assertTrue(e.message!!.contains("1 minute."), e.message)
        UserDataExportService.releaseRateLimit("u1")
        UserDataExportService.checkRateLimit("u1")
    }

    @Test fun `size labels`() {
        assertEquals("512 B", UserExportJobs.formatSize(512))
        assertEquals("2 KB", UserExportJobs.formatSize(2048))
        assertEquals("1.5 MB", UserExportJobs.formatSize(1_572_864))
    }

    @Test fun `next allowed time without Redis`() {
        val t0 = Instant.parse("2026-03-01T10:00:00Z")
        assertNull(UserDataExportService.nextAllowedAt("u9", t0))
    }

    @Test fun `only zips that fit easily in the heap go to blob storage`() {
        val mb = 1024L * 1024
        assertEquals(64 * mb, UserExportJobs.blobLimit(512 * mb))
        assertEquals(512 * mb, UserExportJobs.blobLimit(16 * 1024 * mb))
    }

    @Test fun `only the entry team's own photos go into an export`() {
        val s = UserDataExportService
        assertTrue(s.photoBelongs("scouting_photo", 9999, "FRC", 9999, "FRC"))
        assertTrue(s.photoBelongs("pit_photo", 9999, null, 9999, "FRC"))
        assertTrue(!s.photoBelongs("scouting_photo", 1234, "FRC", 9999, "FRC"))
        assertTrue(!s.photoBelongs("scouting_photo", 9999, "FTC", 9999, "FRC"))
        assertTrue(!s.photoBelongs("user_export", null, null, 9999, "FRC"))
        assertTrue(!s.photoBelongs("avatar", 9999, "FRC", 9999, "FRC"))
        assertTrue(!s.photoBelongs("scouting_photo", null, "FRC", 9999, "FRC"))
    }
}
