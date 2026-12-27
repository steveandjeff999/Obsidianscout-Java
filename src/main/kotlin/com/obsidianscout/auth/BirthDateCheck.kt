package com.obsidianscout.auth

import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import java.time.LocalDate
import java.time.ZoneOffset

@Serializable
data class AgeCheckRequest(val birthDate: String = "")

@Serializable
data class AgeCheckResponse(val passed: Boolean)

/**
 * Checks a birth date for signing up and accepting the terms. The date is looked at and dropped: it must never be stored,
 * logged or put in an error message.
 */
object BirthDateCheck {
    const val MIN_AGE = 13L
    const val REFUSED_CODE = "AGE_REFUSED"

    /** Whether someone born on [birthDate] (yyyy-MM-dd) is old enough. Throws when it isn't a believable date. */
    fun isOldEnough(birthDate: String?, today: LocalDate = LocalDate.now(ZoneOffset.UTC)): Boolean {
        if (birthDate.isNullOrBlank()) {
            // Also what apps from before this check get to see.
            throw ApiException(HttpStatusCode.BadRequest, "Enter your birth date. If this app doesn't ask for one, update it or sign up on the website.")
        }
        val born = runCatching { LocalDate.parse(birthDate.trim()) }.getOrNull()
        if (born == null || born.isAfter(today.plusDays(1)) || born.isBefore(today.minusYears(120))) {
            throw ApiException(HttpStatusCode.BadRequest, "Enter a valid birth date.")
        }
        return !born.isAfter(today.minusYears(MIN_AGE))
    }

    fun requireOldEnough(birthDate: String?) {
        if (!isOldEnough(birthDate)) {
            throw ApiException(HttpStatusCode.BadRequest, "This can't be done because it would violate our Terms of Service.", REFUSED_CODE)
        }
    }
}
