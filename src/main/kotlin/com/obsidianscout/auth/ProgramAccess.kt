package com.obsidianscout.auth

import com.obsidianscout.config.FeatureFlags
import io.ktor.http.HttpStatusCode

/**
 * Which programs this server serves. FTC can be turned off, or limited to some teams, with [FeatureFlags.FTC_PROGRAM].
 * Nothing is deleted: a team's accounts and data are back as soon as the flag allows it again.
 */
object ProgramAccess {
    const val ERROR_CODE = "PROGRAM_OFF"
    const val MESSAGE = "FTC isn't available on this server."

    fun isServed(teamNumber: Int, program: String): Boolean =
        !program.equals("FTC", ignoreCase = true) || FeatureFlags.isOn(FeatureFlags.FTC_PROGRAM, teamNumber, "FTC")

    /** Superadmins keep access whatever their own program is, or turning the flag off could lock them out of it. */
    fun allows(teamNumber: Int, program: String, role: UserRole): Boolean = role == UserRole.SUPERADMIN || isServed(teamNumber, program)

    fun require(teamNumber: Int, program: String, role: UserRole) {
        if (!allows(teamNumber, program, role)) throw ApiException(HttpStatusCode.BadRequest, MESSAGE, ERROR_CODE)
    }
}
