package com.obsidianscout.ai

import com.obsidianscout.auth.ClusterCryptoUtils
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LocalAiModelPassTest {
    private val now = 1_800_000_000_000L
    private val secret = "test-secret"

    @Test
    fun acceptsItsOwnPassUntilItExpires() {
        val pass = LocalAiModelPass.issue(now, secret)
        assertTrue(LocalAiModelPass.isValid(pass, now, secret))
        assertTrue(LocalAiModelPass.isValid(pass, now + LocalAiModelPass.LIFETIME_SECONDS * 1000L - 1, secret))
        assertFalse(LocalAiModelPass.isValid(pass, now + LocalAiModelPass.LIFETIME_SECONDS * 1000L, secret))
    }

    @Test
    fun refusesAnythingElse() {
        val pass = LocalAiModelPass.issue(now, secret)
        val later = "${now * 2}" + pass.substring(pass.indexOf('.'))
        val payload = "${now + 1000}.x"
        val unlabelled = "$payload.${ClusterCryptoUtils.hmacSha256(payload, secret)}"
        for (bad in listOf(null, "", ".", "a.b.c", pass.dropLast(1), later, unlabelled, "9".repeat(500))) {
            assertFalse(LocalAiModelPass.isValid(bad, now, secret), "$bad")
        }
        assertFalse(LocalAiModelPass.isValid(pass, now, "another-secret"))
        assertFalse(LocalAiModelPass.isValid(LocalAiModelPass.issue(now, " "), now, " "), "no secret set up yet")
    }
}
