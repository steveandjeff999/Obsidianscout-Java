package com.obsidianscout.guest

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.db.GuestLinks
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import io.ktor.http.HttpStatusCode
import org.jetbrains.exposed.v1.core.Op
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.core.notLike
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.select
import java.time.Instant
import java.util.UUID

/**
 * The hidden account behind each guest link. Entries must belong to a row in [Users], so a link gets one of its own:
 * everything a link sent in can be found and removed together. Nobody can sign in to it, and [PREFIX] is refused for
 * people's usernames ([com.obsidianscout.auth.AuthService.validateUsername]), so the name alone marks it.
 */
object GuestAccounts {
    const val PREFIX = "external-url-"

    /** Not a BCrypt hash, so no password matches it. */
    private const val NO_PASSWORD = "GUEST_LINK_ACCOUNT"

    fun isGuestUsername(username: String): Boolean = username.trim().startsWith(PREFIX, ignoreCase = true)

    /** Add to any query that lists or counts a team's members. */
    fun peopleOnly(): Op<Boolean> = Users.username notLike "$PREFIX%"

    /** Call inside a transaction. */
    internal fun create(teamNumber: Int, program: String): EntityID<UUID> = Users.insertAndGetId {
        it[username] = PREFIX + UUID.randomUUID().toString().take(8)
        it[Users.teamNumber] = teamNumber
        it[Users.program] = program
        it[passwordHash] = NO_PASSWORD
        it[role] = UserRole.SCOUT.name
        it[createdAt] = Instant.now()
    }

    fun isGuest(userId: UUID): Boolean = readTransaction {
        Users.select(Users.username).where { Users.id eq userId }.firstOrNull()?.let { isGuestUsername(it[Users.username]) } ?: false
    }

    /** Refuses sign-ins, edits, holds and deletions meant for people's accounts. */
    fun requirePerson(userId: UUID) {
        if (com.obsidianscout.db.orchestration.CockroachOrchestrator.isQuorumLost) return
        if (isGuest(userId)) throw ApiException(HttpStatusCode.NotFound, "User not found")
    }

    /** [names] with guest accounts shown as "Guest: <link title>". Call inside a transaction. */
    fun withLabels(names: Map<UUID, String>): Map<UUID, String> {
        val guests = names.filterValues { isGuestUsername(it) }.keys
        if (guests.isEmpty()) return names
        val titles = guests.chunked(500).flatMap { ids ->
            GuestLinks.select(GuestLinks.guestUserId, GuestLinks.title).where { GuestLinks.guestUserId inList ids }
                .map { it[GuestLinks.guestUserId].value to it[GuestLinks.title] }
        }.toMap()
        return names.mapValues { (id, name) -> if (id in guests) titles[id]?.let { "Guest: $it" } ?: "Guest" else name }
    }
}
