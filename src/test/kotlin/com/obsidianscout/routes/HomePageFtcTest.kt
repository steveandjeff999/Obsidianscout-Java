package com.obsidianscout.routes

import com.obsidianscout.config.FeatureFlagUpdateRequest
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.FlagTeam
import com.obsidianscout.db.FeatureFlagsTable
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import kotlinx.coroutines.runBlocking
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/** The home page only mentions FTC while this server offers it. */
class HomePageFtcTest {
    private lateinit var dbFile: File

    @BeforeTest
    fun setUp() {
        dbFile = File.createTempFile("home_page_ftc_", ".db")
        Database.connect("jdbc:sqlite:${dbFile.absolutePath}", driver = "org.sqlite.JDBC")
        transaction { SchemaUtils.create(FeatureFlagsTable) }
        FeatureFlags.clearCache()
    }

    @AfterTest
    fun tearDown() {
        FeatureFlags.clearCache()
        dbFile.delete()
    }

    @Test
    fun `FTC wording follows the flag, also for a browser that has the page cached`() {
        val server = embeddedServer(Netty, port = 0, host = "127.0.0.1") {
            routing { get("/") { call.respondStaticHtml("index.html") } }
        }.start(wait = false)
        try {
            val port = runBlocking { server.engine.resolvedConnectors().first().port }
            val client = HttpClient.newHttpClient()
            fun load(etag: String? = null): HttpResponse<String> {
                val request = HttpRequest.newBuilder(URI("http://127.0.0.1:$port/"))
                if (etag != null) request.header("If-None-Match", etag)
                return client.send(request.build(), HttpResponse.BodyHandlers.ofString())
            }

            val on = load()
            assertContains(on.body(), "FRC &amp; FTC scouting")
            assertContains(on.body(), "for FRC and FTC teams.")
            assertContains(on.body(), "(FRC) and FIRST Tech Challenge (FTC).")
            val etag = on.headers().firstValue("ETag").get()
            assertEquals(304, load(etag).statusCode())

            FeatureFlags.update(FeatureFlags.FTC_PROGRAM, FeatureFlagUpdateRequest("off"), "root")
            val off = load(etag)
            assertEquals(200, off.statusCode())
            assertFalse(off.body().contains("ftc", ignoreCase = true))
            assertFalse(off.body().contains("FIRST Tech Challenge"))
            assertContains(off.body(), "FRC scouting")
            assertContains(off.body(), "for FRC teams.")
            assertContains(off.body(), "(FRC).")

            FeatureFlags.update(FeatureFlags.FTC_PROGRAM, FeatureFlagUpdateRequest("teams", listOf(FlagTeam(16091, "FTC"))), "root")
            assertContains(load().body(), "FRC &amp; FTC scouting")
        } finally {
            server.stop(0, 0)
        }
    }
}
