package com.obsidianscout.guest

import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.publicdata.PublicViewContext
import io.ktor.util.AttributeKey
import java.time.Instant

/** A guest link as one request sees it: which team it scouts for and what it may do. */
data class GuestContext(
    val linkId: String,
    val teamNumber: Int,
    val program: String,
    val title: String,
    val role: UserRole,
    /** Any of [GuestForm.MATCH], [GuestForm.PIT], [GuestForm.QUAL]. */
    val forms: Set<String>,
    val pages: Set<String>,
    val excludedFields: Map<String, Set<String>>,
    val qrOnly: Boolean,
    val guestUserId: String,
    val username: String,
    val credentialVersion: Int,
    val expiresAt: Instant
) {
    companion object {
        val AttributeKey = AttributeKey<GuestContext>("GuestContext")
    }

    fun session() = UserSession(
        userId = guestUserId,
        username = username,
        teamNumber = teamNumber,
        program = program,
        // CUSTOM's pages are settled by the gate; the handlers behind it only need to know it may read analysis.
        role = if (pages.isEmpty()) UserRole.SCOUT else UserRole.ANALYTICS,
        publicView = true,
        guest = this
    )

    /** The team's own data at its current event, without notes: the same limits public data runs under. */
    fun publicView() = PublicViewContext(teamNumber, program, eventKey = "", includeNotes = false)
}

object GuestForm {
    const val MATCH = "match"
    const val PIT = "pit"
    const val QUAL = "qual"
    val ALL = listOf(MATCH, PIT, QUAL)
}
