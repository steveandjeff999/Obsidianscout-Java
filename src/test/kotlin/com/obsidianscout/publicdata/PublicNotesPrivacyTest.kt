package com.obsidianscout.publicdata

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.SqliteConfig
import com.obsidianscout.db.*
import com.obsidianscout.integrations.ApiSettings
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.routes.ErrorResponse
import com.obsidianscout.routes.PUBLIC_DATA_ALLOWED_PATHS
import com.obsidianscout.routes.configureRoutes
import com.obsidianscout.scouting.AllianceService
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.netty.NettyApplicationEngine
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.response.respond
import io.ktor.server.sessions.Sessions
import io.ktor.server.sessions.cookie
import io.ktor.server.websocket.WebSockets
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Instant
import java.util.UUID
import kotlin.test.*

/** Long-text answers whose field ids don't say "note" or "comment", over the real /api/public routes. */
class PublicNotesPrivacyTest {
    private val dbFile = File("build/test_public_notes_${System.nanoTime()}.db")
    private lateinit var server: EmbeddedServer<NettyApplicationEngine, *>
    private var port = 0
    private val client = HttpClient.newHttpClient()

    @BeforeTest
    fun setUp() {
        dbFile.parentFile.mkdirs()
        DatabaseFactory.init(DatabaseConfig(type = "sqlite", sqlite = SqliteConfig(file = dbFile.path)), runMigration = true, isCockroach = false)
        val now = Instant.now()
        val scout = UUID.randomUUID()
        fun config(vararg fields: String, analytics: String = "") = """{"title":"T","fields":[${fields.joinToString(",")}]$analytics}"""
        fun field(id: String, type: String, extra: String = "") = """{"id":"$id","label":"$id","type":"$type"$extra}"""
        val options = ""","options":[{"label":"Left","value":"left"},{"label":"Right","value":"right"}]"""
        transaction {
            Users.insert {
                it[id] = scout; it[username] = "alice"; it[teamNumber] = TEAM; it[program] = "FRC"
                it[passwordHash] = "x"; it[role] = "SCOUT"; it[createdAt] = now
            }
            ScoutingConfigs.insert {
                it[teamNumber] = TEAM; it[program] = "FRC"; it[updatedAt] = now
                it[configJson] = config(
                    field("score", "counter"), field("zone", "select", options), field("story", "textarea"),
                    analytics = ""","analytics":[
                        {"id":"told","title":"Told","type":"bar","fieldId":"story"},
                        {"id":"zones","title":"Zones","type":"bar","fieldId":"zone"}]"""
                )
            }
            PitScoutingConfigs.insert {
                it[teamNumber] = TEAM; it[program] = "FRC"; it[updatedAt] = now
                it[configJson] = config(field("weight", "number"), field("drive", "select", options), field("about", "textarea"))
            }
            QualitativeScoutingConfigs.insert {
                it[teamNumber] = TEAM; it[program] = "FRC"; it[updatedAt] = now
                it[configJson] = config(field("skill", "rating"), field("side", "select", options), field("remarks", "textarea"))
            }
            ApiEvents.insert { it[eventKey] = EVENT; it[name] = "Test Event"; it[year] = 2026; it[updatedAt] = now; it[dataJson] = "{}" }
            ApiTeams.insert { it[eventKey] = EVENT; it[teamKey] = "frc254"; it[teamNumber] = 254; it[nickname] = "Team 254"; it[updatedAt] = now; it[dataJson] = "{}" }
            ScoutingEntries.insert {
                it[ownerTeamNumber] = TEAM; it[program] = "FRC"; it[targetTeamNumber] = 254; it[eventKey] = EVENT
                it[matchKey] = "${EVENT}_qm1"; it[matchNumber] = 1; it[submittedByUserId] = scout; it[createdAt] = now
                it[dataJson] = """{"score":7,"zone":"left","story":"$MATCH_MARK"}"""
            }
            PitScoutingEntries.insert {
                it[ownerTeamNumber] = TEAM; it[program] = "FRC"; it[targetTeamNumber] = 254; it[eventKey] = EVENT
                it[submittedByUserId] = scout; it[createdAt] = now
                it[dataJson] = """{"weight":110,"drive":"right","about":"$PIT_MARK"}"""
            }
            QualitativeScoutingEntries.insert {
                it[ownerTeamNumber] = TEAM; it[program] = "FRC"; it[targetTeamNumber] = 254; it[eventKey] = EVENT
                it[submittedByUserId] = scout; it[createdAt] = now
                it[dataJson] = """{"skill":4,"side":"left","remarks":"$QUAL_MARK"}"""
            }
        }
        server = embeddedServer(Netty, port = 0, host = "127.0.0.1") {
            install(ContentNegotiation) { json(JsonSupport.json) }
            install(Sessions) { cookie<UserSession>("obsidian_session") }
            install(WebSockets)
            install(StatusPages) { exception<ApiException> { call, e -> call.respond(e.status, ErrorResponse(e.message, e.errorCode)) } }
            configureRoutes()
        }.start(wait = false)
        port = runBlocking { server.engine.resolvedConnectors().first().port }
    }

    @AfterTest
    fun tearDown() {
        server.stop(0, 500)
        AllianceService.clearEffectiveSettingsCache()
        PublicDataService.clearDirectoryCache()
        DatabaseFactory.close()
        dbFile.delete()
    }

    private fun share(includeNotes: Boolean) {
        transaction { AppSettings.deleteWhere { AppSettings.teamNumber eq TEAM } }
        SettingsService.updateSettings(TEAM, ApiSettings(year = 2026, eventCode = "test", program = "FRC", dataPublic = true, dataPublicIncludeNotes = includeNotes))
    }

    private fun get(path: String): HttpResponse<String> = client.send(
        HttpRequest.newBuilder(URI("http://127.0.0.1:$port/api/public/$TEAM/$EVENT/$path")).build(),
        HttpResponse.BodyHandlers.ofString()
    )

    private fun ok(path: String): JsonObject {
        val response = get(path)
        assertEquals(200, response.statusCode(), "$path ${response.body().take(200)}")
        return JsonSupport.json.parseToJsonElement(response.body()).jsonObject
    }

    private fun JsonObject.entry(list: String) = getValue(list).jsonArray.single().jsonObject
    private fun JsonObject.text(key: String) = getValue(key).jsonPrimitive.content
    private fun labels(widgets: JsonArray, id: String) = widgets.map { it.jsonObject }.single { it.text("id") == id }
        .getValue("series").jsonArray.map { it.jsonObject }.associate { it.text("label") to it.text("value").toDouble() }

    private fun assertNumbersAndChoicesUnchanged(dataset: JsonObject) {
        val match = dataset.entry("matchEntries")
        assertEquals("7", match.text("match_score"))
        assertEquals("left", match.text("match_zone"))
        val pit = dataset.entry("pitEntries")
        assertEquals("110", pit.text("pit_weight"))
        assertEquals("right", pit.text("pit_drive"))
        val qual = dataset.entry("qualEntries")
        assertEquals("4", qual.text("qual_skill"))
        assertEquals("left", qual.text("qual_side"))
    }

    private fun compareWidgets() = ok("analytics/compare?teams=254&eventKey=$EVENT")
        .getValue("teams").jsonObject.getValue("254").jsonObject.getValue("widgets").jsonArray

    @Test
    fun `the dataset blanks long text with a neutral id when notes are not shared`() {
        share(includeNotes = false)
        val dataset = ok("custom-analytics/dataset?eventKey=$EVENT")
        assertEquals("", dataset.entry("matchEntries").text("match_story"))
        assertEquals("", dataset.entry("pitEntries").text("pit_about"))
        assertEquals("", dataset.entry("qualEntries").text("qual_remarks"))
        assertNumbersAndChoicesUnchanged(dataset)
    }

    @Test
    fun `charts of a long text field hide the text when notes are not shared`() {
        share(includeNotes = false)
        listOf(ok("analytics?eventKey=$EVENT").getValue("widgets").jsonArray, compareWidgets()).forEach { widgets ->
            assertEquals(mapOf("" to 1.0), labels(widgets, "told"))
            assertEquals(mapOf("Left" to 1.0, "Right" to 0.0), labels(widgets, "zones"))
        }
    }

    @Test
    fun `no public route shows long text when notes are not shared`() {
        share(includeNotes = false)
        PUBLIC_DATA_ALLOWED_PATHS.forEach { path ->
            val body = get("$path?eventKey=$EVENT&matchKey=${EVENT}_qm1&teams=254&teamNumber=254").body()
            listOf(MATCH_MARK, PIT_MARK, QUAL_MARK).forEach { assertFalse(body.contains(it), "$path shows $it") }
        }
    }

    @Test
    fun `long text is shown when notes are shared`() {
        share(includeNotes = true)
        val dataset = ok("custom-analytics/dataset?eventKey=$EVENT")
        assertEquals(MATCH_MARK, dataset.entry("matchEntries").text("match_story"))
        assertEquals(PIT_MARK, dataset.entry("pitEntries").text("pit_about"))
        assertEquals(QUAL_MARK, dataset.entry("qualEntries").text("qual_remarks"))
        assertNumbersAndChoicesUnchanged(dataset)
        assertContains(get("scouting").body(), MATCH_MARK)
        assertContains(get("pit-scouting").body(), PIT_MARK)
        assertContains(get("qual-scouting").body(), QUAL_MARK)
        assertEquals(mapOf(MATCH_MARK to 1.0), labels(ok("analytics?eventKey=$EVENT").getValue("widgets").jsonArray, "told"))
        assertEquals(mapOf(MATCH_MARK to 1.0), labels(compareWidgets(), "told"))
    }

    private companion object {
        const val TEAM = 1111
        const val EVENT = "2026test"
        const val MATCH_MARK = "zebramatch"
        const val PIT_MARK = "zebrapit"
        const val QUAL_MARK = "zebraqual"
    }
}
