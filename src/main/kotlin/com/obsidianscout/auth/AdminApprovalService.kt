package com.obsidianscout.auth

import com.obsidianscout.db.AdminApprovalCodes
import com.obsidianscout.db.Users
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.greater
import org.jetbrains.exposed.v1.core.inList
import org.jetbrains.exposed.v1.core.lessEq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Duration
import java.time.Instant

@Serializable
data class AdminApprovalCodeRequest(val teamNumber: Int? = null, val program: String? = null, val role: UserRole = UserRole.SCOUT)

@Serializable
data class AdminApprovalCodeResponse(val code: String, val teamNumber: Int, val program: String, val expiresAt: String, val role: UserRole)

/**
 * One-time codes that let someone sign up to a team that already has an admin. Team numbers are public, so without a
 * code anyone could join a team and read its chat. A code is for one role, so a scout's code can't make an admin. Only a
 * hash is stored; a code works once and for 24 hours.
 */
object AdminApprovalService {
    val VALID_FOR: Duration = Duration.ofHours(24)

    /** Tells the sign-up forms to add a link to the contact page. */
    const val ERROR_CODE = "ADMIN_APPROVAL_NEEDED"

    /** No 0/O, 1/I/L or U, so a code can be read out loud. */
    private const val ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789"
    private const val LENGTH = 12
    private val random = SecureRandom()

    /** Makes a code for the caller's own team, or for any team when the caller is a superadmin. */
    fun create(session: UserSession, request: AdminApprovalCodeRequest, now: Instant = Instant.now()): AdminApprovalCodeResponse {
        if (!session.role.isAtLeast(UserRole.ADMIN)) {
            throw ApiException(HttpStatusCode.Forbidden, "Only a team admin can make an approval code")
        }
        val anyTeam = session.role == UserRole.SUPERADMIN
        val team = if (anyTeam) request.teamNumber ?: session.teamNumber else session.teamNumber
        val program = AuthService.requireProgram(if (anyTeam) request.program ?: session.program else session.program)
        // An old account stored as "frc" isn't on the FRC team of that number, so it can't let people into it.
        if (!anyTeam && program != session.program) {
            throw ApiException(HttpStatusCode.Forbidden, "This account can't make approval codes. Please contact us.")
        }
        if (team <= 0) throw ApiException(HttpStatusCode.BadRequest, "A valid team number is required")
        ProgramAccess.require(team, program, request.role)

        val settings = com.obsidianscout.integrations.SettingsService.getSettings(team, program)
        val roles = com.obsidianscout.integrations.normalizeSelfRegisterRoles(settings.selfRegisterRoles)
        if (settings.registrationLocked || request.role.name !in roles) {
            throw ApiException(
                HttpStatusCode.Conflict,
                "This team's settings don't let people sign up with that role, so a code wouldn't work. Create the account on this page, or change the setting first."
            )
        }

        val code = newCode()
        val expires = now.plus(VALID_FOR)
        transaction {
            AdminApprovalCodes.deleteWhere { expiresAt lessEq now }
            AdminApprovalCodes.insert {
                it[teamNumber] = team
                it[AdminApprovalCodes.program] = program
                it[codeHash] = hash(code)
                it[role] = request.role.name
                it[createdBy] = session.username
                it[expiresAt] = expires
            }
        }
        return AdminApprovalCodeResponse(display(code), team, program, expires.toString(), request.role)
    }

    /**
     * Uses up [code] when the team already has an admin. Runs inside the registration's transaction, so a sign-up that
     * fails afterwards leaves the code usable. Deleting the row is the claim: only one sign-up can get it.
     */
    internal fun requireToJoin(teamNumber: Int, program: String, role: UserRole, code: String?, now: Instant = Instant.now()) {
        @Suppress("NAME_SHADOWING") val program = AuthService.requireProgram(program)
        val hasAdmin = Users.selectAll().where {
            (Users.teamNumber eq teamNumber) and (Users.program eq program) and
                (Users.role inList listOf(UserRole.ADMIN.name, UserRole.SUPERADMIN.name))
        }.limit(1).any()
        if (!hasAdmin) return
        val given = normalize(code)
        if (given.isEmpty()) {
            throw ApiException(
                HttpStatusCode.BadRequest,
                "This team already has an admin. Ask them for an approval code, which they can create on the Users page (/users). If you don't have access to that admin account, contact us.",
                ERROR_CODE
            )
        }
        val claimed = AdminApprovalCodes.deleteWhere {
            (AdminApprovalCodes.teamNumber eq teamNumber) and (AdminApprovalCodes.program eq program) and
                (codeHash eq hash(given)) and (AdminApprovalCodes.role eq role.name) and (expiresAt greater now)
        }
        if (claimed != 1) {
            throw ApiException(
                HttpStatusCode.BadRequest,
                "That approval code is wrong, expired, already used or for a different role. Ask a team admin to create a new one on the Users page (/users). If you don't have access to that admin account, contact us.",
                ERROR_CODE
            )
        }
    }

    internal fun newCode(): String = (1..LENGTH).map { ALPHABET[random.nextInt(ALPHABET.length)] }.joinToString("")

    internal fun display(code: String): String = code.chunked(4).joinToString("-")

    internal fun normalize(code: String?) = code.orEmpty().uppercase().filter { it.isLetterOrDigit() }

    internal fun hash(code: String): String =
        MessageDigest.getInstance("SHA-256").digest(code.toByteArray()).joinToString("") { "%02x".format(it) }
}
