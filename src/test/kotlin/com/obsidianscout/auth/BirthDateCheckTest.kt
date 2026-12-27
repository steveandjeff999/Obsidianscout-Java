package com.obsidianscout.auth

import io.ktor.http.HttpStatusCode
import java.time.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class BirthDateCheckTest {
    private val today = LocalDate.of(2026, 12, 26)

    @Test
    fun theAnswerChangesOnTheThirteenthBirthday() {
        assertTrue(BirthDateCheck.isOldEnough("2013-12-26", today))
        assertFalse(BirthDateCheck.isOldEnough("2013-12-27", today))
        assertTrue(BirthDateCheck.isOldEnough("1960-02-29", today))
    }

    @Test
    fun aMissingOrImpossibleDateIsAnErrorThatDoesNotRepeatTheDate() {
        for (bad in listOf(null, "", "2010-02-30", "05/17/2010", "2027-05-17", "1850-05-17")) {
            val error = assertFailsWith<ApiException>(bad) { BirthDateCheck.isOldEnough(bad, today) }
            assertEquals(HttpStatusCode.BadRequest, error.status)
            assertFalse(!bad.isNullOrEmpty() && bad in error.message)
        }
        val refused = assertFailsWith<ApiException> { BirthDateCheck.requireOldEnough(LocalDate.now().minusYears(5).toString()) }
        assertEquals(BirthDateCheck.REFUSED_CODE, refused.errorCode)
    }
}
