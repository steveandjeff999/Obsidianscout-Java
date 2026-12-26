package com.obsidianscout.auth

import com.obsidianscout.db.AgeReactivationCodes
import io.ktor.http.HttpStatusCode
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.time.Instant
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse

class AgeReactivationServiceTest {
    private val file = File("build/test-age-reactivation.db")
    private val site = UserSession("s", "site", 1, "FRC", UserRole.SUPERADMIN)

    @BeforeTest
    fun setUp() {
        file.parentFile?.mkdirs()
        file.delete()
        Database.connect("jdbc:sqlite:${file.absolutePath}", driver = "org.sqlite.JDBC")
        transaction { SchemaUtils.create(AgeReactivationCodes) }
    }

    @AfterTest
    fun tearDown() {
        file.delete()
    }

    private fun refused(code: String, now: Instant = Instant.now()) {
        assertEquals(HttpStatusCode.BadRequest, assertFailsWith<ApiException> { AgeReactivationService.redeem(code, now) }.status)
    }

    @Test
    fun aCodeWorksOnceForADayAndOnlySuperadminsMakeThem() {
        assertEquals(HttpStatusCode.Forbidden, assertFailsWith<ApiException> {
            AgeReactivationService.create(site.copy(role = UserRole.ADMIN))
        }.status)

        val made = AgeReactivationService.create(site)
        assertFalse(transaction { AgeReactivationCodes.selectAll().any { made.code.replace("-", "") in it[AgeReactivationCodes.codeHash] } })
        refused("")
        refused("ABCD-EFGH-JKMN")
        AgeReactivationService.redeem(made.code.lowercase().replace("-", " "))
        refused(made.code)

        val late = AgeReactivationService.create(site)
        refused(late.code, Instant.now().plus(AgeReactivationService.VALID_FOR))
    }
}
