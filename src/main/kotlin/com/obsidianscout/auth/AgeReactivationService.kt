package com.obsidianscout.auth

import com.obsidianscout.db.AgeReactivationCodes
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.core.greater
import org.jetbrains.exposed.v1.core.lessEq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.time.Duration
import java.time.Instant

@Serializable
data class AgeReactivationCodeResponse(val code: String, val expiresAt: String)

@Serializable
data class AgeReactivationRequest(val code: String = "")

/**
 * One-time codes for someone who picked too low an age by mistake. The block itself is kept only on their device, so
 * the server just says whether a code is good and the device then lifts it. Nothing links a code to a person or an age.
 */
object AgeReactivationService {
    val VALID_FOR: Duration = Duration.ofHours(24)

    fun create(session: UserSession, now: Instant = Instant.now()): AgeReactivationCodeResponse {
        if (session.role != UserRole.SUPERADMIN) {
            throw ApiException(HttpStatusCode.Forbidden, "Only a superadmin can make a reactivation code")
        }
        val code = AdminApprovalService.newCode()
        val expires = now.plus(VALID_FOR)
        transaction {
            AgeReactivationCodes.deleteWhere { expiresAt lessEq now }
            AgeReactivationCodes.insert {
                it[codeHash] = AdminApprovalService.hash(code)
                it[createdBy] = session.username
                it[expiresAt] = expires
            }
        }
        return AgeReactivationCodeResponse(AdminApprovalService.display(code), expires.toString())
    }

    /** Uses up [code]. Deleting the row is the claim, so a code works only once. */
    fun redeem(code: String, now: Instant = Instant.now()) {
        val given = AdminApprovalService.normalize(code)
        val claimed = if (given.isEmpty()) 0 else transaction {
            AgeReactivationCodes.deleteWhere { (codeHash eq AdminApprovalService.hash(given)) and (expiresAt greater now) }
        }
        if (claimed != 1) {
            throw ApiException(HttpStatusCode.BadRequest, "That reactivation code is wrong, expired or already used. Contact us for a new one.")
        }
    }
}
