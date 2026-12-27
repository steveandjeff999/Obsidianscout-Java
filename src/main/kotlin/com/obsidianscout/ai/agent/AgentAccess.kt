package com.obsidianscout.ai.agent

import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.SettingsService
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.selectAll
import java.util.UUID

/**
 * What a proposal kind needs, stated as the same check its normal route makes. The assistant acts with the requesting
 * user's own access: it can only draft what that user could do on the page, and an approved proposal is applied as
 * that user. A reviewer must also be able to make the change themselves.
 */
sealed class AccessRule {
    /** Same as `requireAdminOrPage(page)`: ADMIN or SUPERADMIN, or a CUSTOM user who was given [page]. */
    data class AdminOrPage(val page: String) : AccessRule()

    /** Same as `requireAnalyticsOrAbove()` with no page: ANALYTICS, ADMIN or SUPERADMIN. */
    data object AnalyticsOrAbove : AccessRule()

    /** Same as `requireAnalyticsOrAbove(page)`: ANALYTICS and above, or a CUSTOM user who was given [page] (not elevated). */
    data class AnalyticsOrPage(val page: String) : AccessRule()

    /** Same as `requireAdmin()`: ADMIN or SUPERADMIN only. */
    data object Admin : AccessRule()

    /** Same as `requireSession()` on a page every signed-in member can use (match plans, checklists, batteries). */
    data object AnyMember : AccessRule()

    /** Same as the chat routes' `requireChatSession()`: any member, while the team has chat turned on. */
    data object TeamChat : AccessRule()

    /** Plain words for the Features and Reviews pages. */
    fun describe(): String = when (this) {
        is AdminOrPage -> "Admins, and users given the ${page.replace('-', ' ')} page"
        AnalyticsOrAbove -> "Analytics users and admins"
        is AnalyticsOrPage -> "Analytics users and admins, and users given the ${page.replace('-', ' ')} page"
        Admin -> "Team admins"
        AnyMember -> "Everyone on the team"
        TeamChat -> "Everyone on the team, when team chat is on"
    }
}

object AgentAccess {

    /**
     * The session the change runs with, or null when [session] may not make it. Mirrors the route guards exactly, so
     * the assistant never gets more than its user: a CUSTOM user with the page acts as a team admin for this one change,
     * just as `requireAdminOrPage` does.
     */
    fun acting(session: UserSession, rule: AccessRule): UserSession? {
        if (session.publicView) return null
        return when (rule) {
            is AccessRule.AdminOrPage -> when {
                session.role.isAtLeast(UserRole.ADMIN) -> session
                session.role == UserRole.CUSTOM -> {
                    val pages = SettingsService.customPagesFor(session.teamNumber, session.program, session.userId)
                    if (rule.page in pages) session.copy(role = UserRole.ADMIN, actingCustomPages = pages) else null
                }
                else -> null
            }
            AccessRule.AnalyticsOrAbove -> if (session.role.isAtLeast(UserRole.ANALYTICS)) session else null
            is AccessRule.AnalyticsOrPage -> when {
                session.role.isAtLeast(UserRole.ANALYTICS) -> session
                session.role == UserRole.CUSTOM &&
                    rule.page in SettingsService.customPagesFor(session.teamNumber, session.program, session.userId) -> session
                else -> null
            }
            AccessRule.Admin -> if (session.role.isAtLeast(UserRole.ADMIN)) session else null
            AccessRule.AnyMember -> session
            AccessRule.TeamChat -> if (SettingsService.getSettings(session.teamNumber, session.program).chatEnabled) session else null
        }
    }

    /**
     * [acting] for one kind: also requires the kind's feature flag to be on for the team, the way its route's
     * `requireFeature` does. Null when either check fails.
     */
    fun forKind(session: UserSession, kind: ProposalKind): UserSession? {
        if (!kind.featureOn(session.teamNumber, session.program)) return null
        return acting(session, kind.access)
    }

    /**
     * A session for [userId] as the user is now: current role and team from the database, so a role taken away after
     * the draft was made is respected when it is approved. Null if the user is gone or moved team.
     */
    fun currentSession(userId: String, teamNumber: Int, program: String): UserSession? {
        val uuid = runCatching { UUID.fromString(userId) }.getOrNull() ?: return null
        val row = readTransaction {
            Users.selectAll().where { (Users.id eq uuid) and (Users.teamNumber eq teamNumber) }.firstOrNull()
        } ?: return null
        if (!row[Users.program].equals(program, ignoreCase = true)) return null
        val role = runCatching { UserRole.valueOf(row[Users.role].trim().uppercase()) }.getOrNull() ?: return null
        return UserSession(
            userId = userId,
            username = row[Users.username],
            teamNumber = row[Users.teamNumber],
            program = row[Users.program].uppercase(),
            role = role
        )
    }

    /** Team members (id, name, role) for user pickers and reviewer notifications. */
    fun teamMembers(teamNumber: Int, program: String): List<UserSession> = readTransaction {
        Users.selectAll().where { (Users.teamNumber eq teamNumber) and com.obsidianscout.guest.GuestAccounts.peopleOnly() }.toList()
    }.filter { it[Users.program].equals(program, ignoreCase = true) }.mapNotNull { row ->
        val role = runCatching { UserRole.valueOf(row[Users.role].trim().uppercase()) }.getOrNull() ?: return@mapNotNull null
        UserSession(
            userId = row[Users.id].value.toString(),
            username = row[Users.username],
            teamNumber = row[Users.teamNumber],
            program = row[Users.program].uppercase(),
            role = role
        )
    }
}
