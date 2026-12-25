package com.obsidianscout.ai

import com.obsidianscout.auth.ClusterCryptoUtils
import com.obsidianscout.auth.ClusterSecretService
import java.util.UUID

/**
 * Lets a browser without a session download the files under `/models/`, and nothing else.
 *
 * The app's hidden assistant page has no session cookie on purpose. When it runs a model on the device, the app asks
 * for a pass with the user's session, and the page trades it for a cookie that is only sent to `/models/`. Signed with
 * the cluster's session secret, so any node accepts it.
 */
object LocalAiModelPass {
    const val COOKIE = "obsidian_model_pass"

    /** Long enough to finish a multi-GB download on a slow connection. */
    const val LIFETIME_SECONDS = 12 * 60 * 60

    fun issue(now: Long = System.currentTimeMillis(), secret: String = ClusterSecretService.getSessionSecret()): String {
        val payload = "${now + LIFETIME_SECONDS * 1000L}.${UUID.randomUUID()}"
        return "$payload.${ClusterCryptoUtils.hmacSha256(signed(payload), secret)}"
    }

    fun isValid(pass: String?, now: Long = System.currentTimeMillis(), secret: String = ClusterSecretService.getSessionSecret()): Boolean {
        if (pass == null || pass.length > 200 || secret.isBlank()) return false
        val payload = pass.substringBeforeLast('.', "")
        val expires = payload.substringBefore('.').toLongOrNull() ?: return false
        return expires > now && ClusterCryptoUtils.verifyHmac(signed(payload), pass.substringAfterLast('.'), secret)
    }

    // The label keeps this signature from ever passing for another one made with the same secret.
    private fun signed(payload: String) = "obsidianscout/model-pass/v1|$payload"
}
