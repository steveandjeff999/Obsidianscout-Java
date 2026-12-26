package com.obsidianscout.calendar

import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.CalendarFeedTokens
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import com.obsidianscout.widgets.WidgetTokenService
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.security.SecureRandom
import java.time.Duration
import java.time.Instant
import java.util.Base64
import java.util.UUID

/**
 * Secret links that let a calendar app read one scout's shifts without signing in. A link can do nothing else. It works
 * until the scout turns their links off, signs out everywhere, or the account is deleted. Only its hash is stored, so a
 * link can't be shown again: connecting another calendar makes another link.
 */
object CalendarFeedService {
    const val MAX_LINKS = 10
    private val TOUCH_INTERVAL: Duration = Duration.ofHours(1)
    private val random = SecureRandom()

    fun create(session: UserSession, now: Instant = Instant.now()): String {
        val user = UUID.fromString(session.userId)
        val token = "cal_" + Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also(random::nextBytes))
        transaction {
            val stale = CalendarFeedTokens.selectAll().where { CalendarFeedTokens.userId eq user }
                .orderBy(CalendarFeedTokens.createdAt, SortOrder.DESC)
                .map { it[CalendarFeedTokens.id].value }.drop(MAX_LINKS - 1)
            if (stale.isNotEmpty()) CalendarFeedTokens.deleteWhere { CalendarFeedTokens.id inList stale }
            CalendarFeedTokens.insert {
                it[userId] = user
                it[tokenHash] = WidgetTokenService.hash(token)
                it[createdAt] = now
            }
        }
        return token
    }

    fun count(session: UserSession): Int = readTransaction {
        CalendarFeedTokens.selectAll().where { CalendarFeedTokens.userId eq UUID.fromString(session.userId) }.count().toInt()
    }

    fun revokeForUser(userId: UUID): Int = transaction { CalendarFeedTokens.deleteWhere { CalendarFeedTokens.userId eq userId } }

    /** The account a link belongs to as it is now, or null when the link is unknown or turned off. */
    fun resolve(token: String, now: Instant = Instant.now()): UserSession? {
        if (!token.startsWith("cal_") || token.length > 128) return null
        val hash = WidgetTokenService.hash(token)
        val (session, lastUsed) = readTransaction {
            val row = CalendarFeedTokens.selectAll().where { CalendarFeedTokens.tokenHash eq hash }.firstOrNull()
                ?: return@readTransaction null
            val user = Users.selectAll().where { Users.id eq row[CalendarFeedTokens.userId] }.firstOrNull()
                ?: return@readTransaction null
            val role = runCatching { UserRole.valueOf(user[Users.role]) }.getOrNull() ?: return@readTransaction null
            UserSession(
                userId = user[Users.id].value.toString(),
                username = user[Users.username],
                teamNumber = user[Users.teamNumber],
                program = user[Users.program],
                role = role
            ) to row[CalendarFeedTokens.lastUsedAt]
        } ?: return null
        if (lastUsed == null || Duration.between(lastUsed, now) >= TOUCH_INTERVAL) {
            runCatching {
                transaction { CalendarFeedTokens.update({ CalendarFeedTokens.tokenHash eq hash }) { it[lastUsedAt] = now } }
            }
        }
        return session
    }
}
