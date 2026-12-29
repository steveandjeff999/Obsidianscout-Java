package com.obsidianscout.guest

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.FeatureFlagUpdateRequest
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.SqliteConfig
import com.obsidianscout.db.ApiEvents
import com.obsidianscout.db.ApiTeams
import com.obsidianscout.db.AppSettings
import com.obsidianscout.db.DatabaseFactory
import com.obsidianscout.db.GuestLinks
import com.obsidianscout.db.PitScoutingConfigs
import com.obsidianscout.db.PitScoutingEntries
import com.obsidianscout.db.QualitativeScoutingConfigs
import com.obsidianscout.db.QualitativeScoutingEntries
import com.obsidianscout.db.ScoutingConfigs
import com.obsidianscout.db.ScoutingEntries
import com.obsidianscout.db.Users
import com.obsidianscout.integrations.ApiSettings
import com.obsidianscout.routes.ErrorResponse
import com.obsidianscout.routes.ScoutingEntryRequest
import com.obsidianscout.routes.configureRoutes
import com.obsidianscout.scouting.PitScoutingService
import com.obsidianscout.scouting.RecentSubmissions
import com.obsidianscout.scouting.ScouterReportService
import com.obsidianscout.scouting.ScoutingService
import io.ktor.http.HttpMethod
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.netty.NettyApplicationEngine
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.response.respond
import io.ktor.server.routing.HttpMethodRouteSelector
import io.ktor.server.routing.PathSegmentConstantRouteSelector
import io.ktor.server.routing.PathSegmentParameterRouteSelector
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.RoutingRoot
import io.ktor.server.application.plugin
import io.ktor.server.sessions.Sessions
import io.ktor.server.sessions.cookie
import io.ktor.server.websocket.WebSockets
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.io.File
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Instant
import java.util.UUID
import kotlin.test.*

/** Guest links end to end: opening one, what it reaches, and what its entries are allowed to contain. */
class GuestLinksTest {
    private val dbFile = File("build/test_guest_links_${System.nanoTime()}.db")
    private val adminId = UUID.randomUUID()
    private val admin = UserSession(adminId.toString(), "boss", TEAM, "FRC", UserRole.ADMIN)
    private lateinit var server: EmbeddedServer<NettyApplicationEngine, *>
    private var port = 0
    private val client = HttpClient.newHttpClient()

    @BeforeTest
    fun setUp() {
        dbFile.parentFile.mkdirs()
        DatabaseFactory.init(DatabaseConfig(type = "sqlite", sqlite = SqliteConfig(file = dbFile.path)), runMigration = true, isCockroach = false)
        RecentSubmissions.clear(); GuestLimits.clear(); FeatureFlags.clearCache()
        val now = Instant.now()
        transaction {
            Users.insert {
                it[id] = adminId; it[username] = "boss"; it[teamNumber] = TEAM; it[program] = "FRC"
                it[passwordHash] = "hash"; it[role] = "ADMIN"; it[createdAt] = now
            }
            fun config(fields: String, extra: String = "") = """{"title":"T","tba_key":"SECRETKEY"$extra,"fields":[$fields]}"""
            ScoutingConfigs.insert { it[teamNumber] = TEAM; it[program] = "FRC"; it[updatedAt] = now; it[configJson] = config(MATCH_FIELDS) }
            PitScoutingConfigs.insert { it[teamNumber] = TEAM; it[program] = "FRC"; it[updatedAt] = now; it[configJson] = config(PIT_FIELDS) }
            QualitativeScoutingConfigs.insert { it[teamNumber] = TEAM; it[program] = "FRC"; it[updatedAt] = now; it[configJson] = config(QUAL_FIELDS, ""","enable_robot_role_collection":true""") }
            AppSettings.deleteWhere { AppSettings.teamNumber eq TEAM }
            AppSettings.insert {
                it[teamNumber] = TEAM; it[program] = "FRC"; it[updatedAt] = now
                it[settingsJson] = JsonSupport.json.encodeToString(ApiSettings.serializer(), ApiSettings(year = 2026, eventCode = "test", program = "FRC"))
            }
            ApiEvents.insert { it[eventKey] = EVENT; it[name] = "Test Event"; it[year] = 2026; it[updatedAt] = now; it[dataJson] = "{}" }
            listOf(254, 1678).forEach { n ->
                ApiTeams.insert { it[eventKey] = EVENT; it[teamKey] = "frc$n"; it[teamNumber] = n; it[nickname] = "Team $n"; it[updatedAt] = now; it[dataJson] = "{}" }
            }
        }
        flag("on")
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
        FeatureFlags.clearCache()
        DatabaseFactory.close()
        dbFile.delete()
    }

    private fun flag(state: String) { FeatureFlags.update(FeatureFlags.GUEST_LINKS, FeatureFlagUpdateRequest(state), "root"); FeatureFlags.clearCache() }

    private fun link(role: String = "SCOUT", pin: String? = null, qrOnly: Boolean = false, pages: List<String> = emptyList(), forms: List<String> = GuestForm.ALL, excluded: Map<String, List<String>> = emptyMap()) = runBlocking {
        GuestLinkService.create(admin, CreateGuestLinkRequest("Pit crew", role, forms, pages, excluded, pin, qrOnly, confirmedNoPersonalDetails = true))
    }

    private fun send(method: String, path: String, body: String? = null, session: String? = null): HttpResponse<String> {
        val request = HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path")).header("X-Mobile-App", "true")
        if (session != null) request.header("Authorization", "Guest $session")
        if (body != null) request.header("Content-Type", "application/json")
        return client.send(request.method(method, body?.let { HttpRequest.BodyPublishers.ofString(it) } ?: HttpRequest.BodyPublishers.noBody()).build(), HttpResponse.BodyHandlers.ofString())
    }

    private fun json(text: String) = JsonSupport.json.parseToJsonElement(text).jsonObject
    private fun open(token: String, pin: String? = null) = send("POST", "/api/guest/open", if (pin == null) """{"token":"$token"}""" else """{"token":"$token","pin":"$pin"}""")
    private fun sessionFor(token: String, pin: String? = null) = json(open(token, pin).body())["session"]!!.jsonPrimitive.content

    private fun match(extra: String = "", matchKey: String = "${EVENT}_qm5", event: String = EVENT) =
        """{"eventKey":"$event","targetTeamNumber":254,"matchKey":"$matchKey","matchNumber":5,"type":"scout","score":7,"climbed":true,"zone":"left","marks":["a","b"]$extra}"""
    private fun upload(data: String, clientId: String = "c1") = """{"data":$data,"clientId":"$clientId"}"""
    private fun matchData() = transaction { ScoutingEntries.selectAll().map { json(it[ScoutingEntries.dataJson]) } }

    // ---- Opening and access ----

    @Test
    fun `a PIN link says nothing about the team until the PIN is right, and locks after five wrong ones`() {
        val made = link(pin = "123456")
        val asked = json(open(made.token).body())
        assertTrue(asked["requiresPin"]!!.jsonPrimitive.boolean)
        assertFalse(asked.toString().contains(TEAM.toString()))
        val inside = sessionFor(made.token, "123456")
        repeat(5) { assertEquals(403, open(made.token, "000000").statusCode()) }
        assertEquals(429, open(made.token, "123456").statusCode())
        assertEquals(200, send("GET", "/api/guest/info", session = inside).statusCode(), "guests already in carry on")
    }

    @Test
    fun `changing the PIN, revoking, expiry and the flag end open sessions at once`() {
        val made = link(pin = "123456")
        val before = sessionFor(made.token, "123456")
        runBlocking { GuestLinkService.update(admin, made.id, UpdateGuestLinkRequest(pin = "654321")) }
        assertEquals(401, send("GET", "/api/guest/info", session = before).statusCode())
        val after = sessionFor(made.token, "654321")
        flag("off")
        assertEquals(403, send("GET", "/api/guest/info", session = after).statusCode())
        assertEquals(403, open(made.token, "654321").statusCode())
        flag("on")
        assertEquals(200, send("GET", "/api/guest/info", session = after).statusCode())
        transaction { GuestLinks.update({ GuestLinks.token eq made.token }) { it[expiresAt] = Instant.now().minusSeconds(1) } }
        assertEquals(403, send("GET", "/api/guest/info", session = after).statusCode())
        val other = link()
        val session = sessionFor(other.token)
        GuestLinkService.revoke(admin, other.id)
        assertEquals(403, send("GET", "/api/guest/info", session = session).statusCode())
        assertEquals(401, send("GET", "/api/guest/info", session = session.dropLast(1) + "x").statusCode())
        assertEquals(401, send("GET", "/api/guest/info").statusCode())
    }

    @Test
    fun `the website gets the session as a strict HttpOnly cookie, not in the body`() {
        val request = HttpRequest.newBuilder(URI("http://127.0.0.1:$port/api/guest/open")).header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString("""{"token":"${link().token}"}""")).build()
        val response = client.send(request, HttpResponse.BodyHandlers.ofString())
        val cookie = response.headers().firstValue("Set-Cookie").get()
        listOf("HttpOnly", "SameSite=Strict", "Path=/api/guest").forEach { assertContains(cookie, it) }
        assertFalse((json(response.body())["session"]?.toString() ?: "null") != "null")
    }

    @Test
    fun `every registered route outside the guest list is closed to a guest`() {
        val session = sessionFor(link().token)
        val reached = mutableListOf<String>()
        fun walk(node: RoutingNode, path: String) {
            val selector = node.selector
            val here = when (selector) {
                is PathSegmentConstantRouteSelector -> "$path/${selector.value}"
                is PathSegmentParameterRouteSelector -> "$path/x"
                else -> path
            }
            if (selector is HttpMethodRouteSelector && here.startsWith("/api/")) {
                val open = here.removePrefix("/api/guest/")
                // A scouting link's own list, and what answers anyone at all, signed in or not.
                val listed = here.startsWith("/api/guest/") && (open in setOf("open", "close", "info") || (selector.method == HttpMethod.Get && open in GuestPages.FORM_PATHS) ||
                    (selector.method == HttpMethod.Post && open in setOf("scouting", "pit-scouting", "qual-scouting", "qual-scouting/batch", "sync/outbox")))
                if (!listed && (here.startsWith("/api/guest/") || here.startsWith("/api/guest-links"))) {
                    val status = send(selector.method.value, here, if (selector.method == HttpMethod.Get) null else "{}", session).statusCode()
                    val expected = if (here.startsWith("/api/guest-links")) 401 else 404
                    if (status != expected) reached += "${selector.method.value} $here -> $status"
                }
            }
            node.children.forEach { walk(it, here) }
        }
        walk(server.application.plugin(RoutingRoot), "")
        assertEquals(emptyList(), reached)
        listOf("/api/scouting", "/api/users", "/api/settings", "/api/chat/team-members", "/api/user").forEach {
            assertNotEquals(200, send("GET", it, session = session).statusCode(), it)
        }
        assertEquals(404, send("GET", "/api/guest/matches?eventKey=2026other", session = session).statusCode())
        assertEquals(404, send("GET", "/api/guest/scouting", session = session).statusCode())
        GuestPages.FORM_PATHS.minus("field-images").forEach { assertEquals(200, send("GET", "/api/guest/$it", session = session).statusCode(), it) }
    }

    @Test
    fun `form settings mark closed fields and leave out API keys`() {
        val session = sessionFor(link(excluded = mapOf("match" to listOf("zone"))).token)
        val body = send("GET", "/api/guest/config", session = session).body()
        assertFalse(body.contains("SECRETKEY"))
        val allowed = json(body)["fields"]!!.jsonArray.associate { it.jsonObject["id"]!!.jsonPrimitive.content to it.jsonObject["guestAllowed"]!!.jsonPrimitive.boolean }
        assertEquals(mapOf("score" to true, "climbed" to true, "zone" to false, "marks" to true, "story" to false, "photo" to false, "robot" to false), allowed)
    }

    // ---- Uploads ----

    @Test
    fun `only real answers are stored, under the link's account and team`() {
        val session = sessionFor(link().token)
        val dirty = match(""","story":"$MARK","photo":"data:image/png;base64,$MARK","robot":"$MARK","scoutName":"$MARK","voiceLog":{"text":"$MARK"},"extra":["$MARK"],"teamNumber":1,"submittedByUserId":"$adminId"""")
        val saved = send("POST", "/api/guest/scouting", upload(dirty), session)
        assertEquals(200, saved.statusCode(), saved.body())
        assertEquals(json("""{"status":"saved","clientId":"c1"}"""), json(saved.body()))
        val row = transaction { ScoutingEntries.selectAll().single() }
        assertEquals(json(match()), json(row[ScoutingEntries.dataJson]))
        assertEquals(TEAM, row[ScoutingEntries.ownerTeamNumber])
        assertEquals(100f, row[ScoutingEntries.completenessPct])
        assertTrue(GuestAccounts.isGuest(row[ScoutingEntries.submittedByUserId].value))
        // Sent again after a lost answer.
        assertEquals(json(saved.body()), json(send("POST", "/api/guest/scouting", upload(dirty), session).body()))
        assertEquals(1, matchData().size)
    }

    @Test
    fun `wrong values are dropped and the rest is saved`() {
        val session = sessionFor(link().token)
        val body = upload("""{"eventKey":"$EVENT","targetTeamNumber":254,"matchKey":"${EVENT}_qm6","score":5551234567,"climbed":"$MARK","zone":"$MARK","marks":["a","$MARK"],"type":"$MARK"}""")
        assertEquals(200, send("POST", "/api/guest/scouting", body, session).statusCode())
        assertEquals(json("""{"marks":["a"],"eventKey":"$EVENT","targetTeamNumber":254,"matchKey":"${EVENT}_qm6"}"""), matchData().single())
    }

    @Test
    fun `text can't hide in the event, match or team`() {
        val session = sessionFor(link().token)
        assertEquals(400, send("POST", "/api/guest/scouting", upload(match(matchKey = "${EVENT}_call me")), session).statusCode())
        assertEquals(400, send("POST", "/api/guest/scouting", upload(match(event = "my name")), session).statusCode())
        assertEquals(409, send("POST", "/api/guest/scouting", upload(match(event = "2025old", matchKey = "2025old_qm1")), session).statusCode())
        assertEquals(400, send("POST", "/api/guest/scouting", upload(match().replace("254", "99")), session).statusCode())
        assertEquals(0, matchData().size)
    }

    @Test
    fun `a required text box or photo doesn't stop a guest but still stops a member`() {
        val session = sessionFor(link().token)
        val pit = """{"eventKey":"$EVENT","targetTeamNumber":254,"drive":"swerve","about":"$MARK"}"""
        assertEquals(200, send("POST", "/api/guest/pit-scouting", upload(pit), session).statusCode())
        assertEquals(json("""{"drive":"swerve","eventKey":"$EVENT","targetTeamNumber":254}"""), transaction { json(PitScoutingEntries.selectAll().single()[PitScoutingEntries.dataJson]) })
        val config = ConfigService.getPitConfig(TEAM, "FRC")
        assertFailsWith<ApiException> { PitScoutingService.createEntry(admin, ScoutingEntryRequest(json("""{"eventKey":"$EVENT","targetTeamNumber":1678,"drive":"tank"}""")), config) }
    }

    @Test
    fun `batches and the outbox are cleaned too, and only take guest kinds`() {
        val session = sessionFor(link().token)
        fun robot(team: Int) = """{"eventKey":"$EVENT","targetTeamNumber":$team,"matchKey":"${EVENT}_qm1","type":"qual-alliance","skill":4,"remarks":"$MARK","robotRoles":["Cycling","$MARK"]}"""
        assertEquals(200, send("POST", "/api/guest/qual-scouting/batch", """{"entries":[${robot(254)},${robot(1678)}]}""", session).statusCode())
        val qual = transaction { QualitativeScoutingEntries.selectAll().map { it[QualitativeScoutingEntries.dataJson] } }
        assertEquals(2, qual.size)
        qual.forEach { assertFalse(it.contains(MARK)); assertContains(it, "Cycling") }
        val outbox = send("POST", "/api/guest/sync/outbox", """{"items":[{"id":"1","kind":"match","payload":${upload(match())}},{"id":"2","kind":"prescout_match","payload":${upload(match())}},{"id":"3","kind":"assignment_status","payload":{"id":"x","status":"DONE"}}]}""", session)
        assertEquals(listOf(200, 400, 400), json(outbox.body())["results"]!!.jsonArray.map { it.jsonObject["status"]!!.jsonPrimitive.content.toInt() })
    }

    @Test
    fun `forms and QR-only settings are kept to, and a scanned QR code is cleaned and credited to its link`() {
        val made = link(qrOnly = true, forms = listOf("match"))
        val session = sessionFor(made.token)
        assertEquals(403, send("POST", "/api/guest/scouting", upload(match()), session).statusCode())
        val scanned = json(match(""","story":"$MARK","guest":true,"guestLinkId":"${made.id}""""))
        GuestLinkService.revoke(admin, made.id)
        ScoutingService.createEntry(admin, ScoutingEntryRequest(scanned, "q1"), ConfigService.getConfig(TEAM, "FRC"))
        assertEquals(json(match()), matchData().single())
        assertEquals("Guest: Pit crew", ScoutingService.listEntries(admin).single().username)
        assertFailsWith<ApiException> { ScoutingService.createEntry(admin.copy(teamNumber = 1), ScoutingEntryRequest(scanned, "q2"), ConfigService.getConfig(1, "FRC")) }
        val other = sessionFor(link(forms = listOf("match")).token)
        assertEquals(400, send("POST", "/api/guest/pit-scouting", upload("""{"eventKey":"$EVENT","targetTeamNumber":254}"""), other).statusCode())
    }

    @Test
    fun `member entries are stored as before`() {
        ScoutingService.createEntry(admin, ScoutingEntryRequest(json(match(""","story":"$MARK","anything":{"x":1}"""))), ConfigService.getConfig(TEAM, "FRC"))
        assertEquals(json(match(""","story":"$MARK","anything":{"x":1}""")), matchData().single())
    }

    @Test
    fun `deleting a link's entries leaves everyone else's`() {
        val made = link()
        send("POST", "/api/guest/scouting", upload(match()), sessionFor(made.token))
        ScoutingService.createEntry(admin, ScoutingEntryRequest(json(match(matchKey = "${EVENT}_qm9"))), ConfigService.getConfig(TEAM, "FRC"))
        assertEquals(1, GuestLinkService.list(admin).links.single().entryCount)
        assertEquals(1, GuestLinkService.deleteEntries(admin, made.id).deleted)
        assertEquals("${EVENT}_qm9", matchData().single()["matchKey"]!!.jsonPrimitive.content)
    }

    // ---- Analysis links ----

    @Test
    fun `no analysis page shows a guest typed text, names, photos or keys`() {
        val config = ConfigService.getConfig(TEAM, "FRC")
        (1..3).forEach { n ->
            ScoutingService.createEntry(admin, ScoutingEntryRequest(json(match(""","story":"$MARK","robot":"$MARK $n","photo":"/api/blobs/$MARK","scoutName":"$MARK","loose":"$MARK"""", "${EVENT}_qm$n"))), config)
        }
        PitScoutingService.createEntry(admin, ScoutingEntryRequest(json("""{"eventKey":"$EVENT","targetTeamNumber":254,"drive":"swerve","about":"$MARK","pic":"/api/blobs/$MARK"}""")), ConfigService.getPitConfig(TEAM, "FRC"))
        com.obsidianscout.scouting.QualitativeScoutingService.createEntry(admin, ScoutingEntryRequest(json("""{"eventKey":"$EVENT","targetTeamNumber":254,"matchKey":"${EVENT}_qm1","skill":4,"remarks":"$MARK"}""")), ConfigService.getQualitativeConfig(TEAM, "FRC"))
        val session = sessionFor(link("ANALYTICS").token)
        val paths = listOf("scouting", "pit-scouting", "qual-scouting", "analytics", "analytics/compare?teams=254,1678", "custom-analytics/dataset?eventKey=$EVENT", "config", "pit-config", "qual-config", "teams", "events", "matches", "settings")
        paths.forEach { path ->
            val response = send("GET", "/api/guest/$path", session = session)
            assertEquals(200, response.statusCode(), "$path ${response.body().take(200)}")
            listOf(MARK, "boss", "SECRETKEY").forEach { assertFalse(response.body().contains(it), "$path shows $it") }
        }
        // Every other path a guest may read. Some have nothing to show for this event, so only their text is checked.
        val others = com.obsidianscout.guest.GuestPages.pathsFor(com.obsidianscout.guest.GuestPages.ALL) - paths.map { it.substringBefore('?') }.toSet()
        others.forEach { path ->
            val body = send("GET", "/api/guest/$path?matchKey=${EVENT}_qm1&teams=254", session = session).body()
            listOf(MARK, "boss", "SECRETKEY").forEach { assertFalse(body.contains(it), "$path shows $it") }
        }
        assertContains(send("GET", "/api/guest/custom-analytics/dataset?eventKey=$EVENT", session = session).body(), "\"match_score\":7")
        assertContains(send("GET", "/api/guest/scouting", session = session).body(), "\"score\":7")
        assertContains(send("GET", "/api/guest/pit-scouting", session = session).body(), "swerve")
    }

    @Test
    fun `charts keep a guest's choices and counts but never typed text`() {
        fun chart(id: String, field: String) = """{"id":"$id","title":"$id","type":"bar","fieldId":"$field"}"""
        // One chart each on a choice, a long text, a short text and a field the team has since deleted.
        val charts = listOf(chart("zones", "zone"), chart("told", "story"), chart("robots", "robot"), chart("old", "gone"), chart("scores", "score")).joinToString(",")
        transaction {
            ScoutingConfigs.update({ ScoutingConfigs.teamNumber eq TEAM }) { it[configJson] = """{"title":"T","fields":[$MATCH_FIELDS],"analytics":[$charts]}""" }
        }
        val config = ConfigService.getConfig(TEAM, "FRC")
        val typed = ""","story":"$MARK","robot":"5551234567","gone":"$MARK""""
        ScoutingService.createEntry(admin, ScoutingEntryRequest(json(match(typed, "${EVENT}_qm1"))), config)
        // A choice that isn't one of the options, as an older form or an import can leave behind.
        ScoutingService.createEntry(admin, ScoutingEntryRequest(json(match(typed, "${EVENT}_qm2").replace("\"left\"", "\"$MARK\""))), config)
        assertContains(com.obsidianscout.analytics.AnalyticsService.compareTeams(admin, listOf(254), EVENT).toString(), MARK)

        val session = sessionFor(link("ANALYTICS").token)
        val all = json(send("GET", "/api/guest/analytics?eventKey=$EVENT", session = session).body())
        val team = json(send("GET", "/api/guest/analytics/compare?teams=254&eventKey=$EVENT", session = session).body())["teams"]!!.jsonObject["254"]!!.jsonObject
        fun points(series: kotlinx.serialization.json.JsonElement?) = series!!.jsonArray.map { it.jsonObject }.map { it["label"]!!.jsonPrimitive.content to it["value"]!!.jsonPrimitive.content.toDouble() }.toSet()
        listOf(all, team).forEach { body ->
            listOf(MARK, "5551234567").forEach { assertFalse(body.toString().contains(it), body.toString()) }
            val widgets = body["widgets"]!!.jsonArray.map { it.jsonObject }.associate { it["id"]!!.jsonPrimitive.content to points(it["series"]) }
            assertEquals(setOf("Left" to 1.0, "" to 1.0), widgets["zones"])
            assertEquals(setOf("7" to 2.0), widgets["scores"])
            listOf("told", "robots", "old").forEach { assertEquals(setOf("" to 2.0), widgets[it], it) }
        }
        assertEquals(setOf("Left" to 1.0, "" to 1.0), points(team["metricSeries"]!!.jsonObject["zone"]))
    }

    @Test
    fun `a match of another event is refused whatever event key comes with it`() {
        val session = sessionFor(link("ANALYTICS").token)
        listOf("eventKey=$EVENT&matchKey=2026other_qm1", "eventKey=&matchKey=2026other_qm1", "matchKey=2026other_qm1", "eventKey=2026other&matchKey=${EVENT}_qm1").forEach {
            val response = send("GET", "/api/guest/matches/predict?$it", session = session)
            assertEquals(404, response.statusCode(), it)
            assertContains(response.body(), "current event")
        }
        assertFalse(send("GET", "/api/guest/matches/predict?eventKey=$EVENT&matchKey=${EVENT}_qm1", session = session).body().contains("current event"))
    }

    @Test
    fun `a custom link reaches its own pages only`() {
        val session = sessionFor(link("CUSTOM", pages = listOf("pit-data")).token)
        assertEquals(200, send("GET", "/api/guest/pit-scouting", session = session).statusCode())
        listOf("scouting", "qual-scouting", "analytics", "custom-analytics/dataset").forEach { assertEquals(404, send("GET", "/api/guest/$it", session = session).statusCode(), it) }
    }

    // ---- Admins and the hidden account ----

    @Test
    fun `links need a confirmed preview, a safe role, a good PIN and an expiry`() {
        fun refused(request: CreateGuestLinkRequest) = assertFailsWith<ApiException> { runBlocking { GuestLinkService.create(admin, request) } }
        val good = CreateGuestLinkRequest("A", confirmedNoPersonalDetails = true)
        refused(good.copy(confirmedNoPersonalDetails = false))
        refused(good.copy(role = "ADMIN")); refused(good.copy(role = "SUPERADMIN"))
        refused(good.copy(pin = "12345")); refused(good.copy(pin = "abcdef"))
        refused(good.copy(expiresInDays = 121)); refused(good.copy(expiresInDays = 0))
        refused(good.copy(forms = emptyList())); refused(good.copy(role = "CUSTOM", pages = listOf("users")))
        repeat(GuestLinkService.MAX_ACTIVE) { runBlocking { GuestLinkService.create(admin, good) } }
        refused(good)
        val id = GuestLinkService.list(admin).links.first().id
        assertFailsWith<ApiException> { GuestLinkService.revoke(admin.copy(teamNumber = 1), id) }

        // Extending an expired link counts as one more; extending a working one doesn't.
        val longer = UpdateGuestLinkRequest(expiresInDays = 5)
        runBlocking { GuestLinkService.update(admin, id, longer) }
        transaction { GuestLinks.update({ GuestLinks.id eq UUID.fromString(id) }) { it[expiresAt] = Instant.now().minusSeconds(60) } }
        val replacement = runBlocking { GuestLinkService.create(admin, good) }
        assertFailsWith<ApiException> { runBlocking { GuestLinkService.update(admin, id, longer) } }
        GuestLinkService.revoke(admin, replacement.id)
        runBlocking { GuestLinkService.update(admin, id, longer) }
    }

    @Test
    fun `the hidden account can't sign in, be edited or show up as a member`() {
        val made = link()
        send("POST", "/api/guest/scouting", upload(match()), sessionFor(made.token))
        val (id, name) = transaction { Users.selectAll().map { it[Users.id].value to it[Users.username] }.single { GuestAccounts.isGuestUsername(it.second) } }
        assertFailsWith<ApiException> { AuthService.createSession(id) }
        assertFailsWith<ApiException> { AuthService.deleteUser(admin, id.toString()) }
        assertFailsWith<ApiException> { AuthService.validateUsername("External-URL-abc") }
        assertFalse(AuthService.listUsers(admin).toString().contains(name))
        assertFalse(com.obsidianscout.ai.agent.AgentAccess.teamMembers(TEAM, "FRC").any { it.username == name })
        assertEquals(1, transaction { Users.selectAll().where { GuestAccounts.peopleOnly() }.count { it[Users.teamNumber] == TEAM } })
    }

    private companion object {
        const val TEAM = 9999
        const val EVENT = "2026test"
        const val MARK = "ZEBRAWORD"
        const val OPTIONS = """"options":[{"label":"A","value":"a"},{"label":"B","value":"b"}]"""
        const val MATCH_FIELDS = """{"id":"score","label":"Score","type":"counter"},{"id":"climbed","label":"Climbed","type":"checkbox"},
            {"id":"zone","label":"Zone","type":"select","options":[{"label":"Left","value":"left"}]},{"id":"marks","label":"Marks","type":"multiselect",$OPTIONS},
            {"id":"story","label":"Story","type":"textarea"},{"id":"photo","label":"Photo","type":"image_upload"},{"id":"robot","label":"Robot","type":"text"}"""
        const val PIT_FIELDS = """{"id":"drive","label":"Drive","type":"select","required":true,"options":[{"label":"Swerve","value":"swerve"},{"label":"Tank","value":"tank"}]},
            {"id":"about","label":"About","type":"textarea","required":true},{"id":"pic","label":"Picture","type":"image","required":true}"""
        const val QUAL_FIELDS = """{"id":"skill","label":"Skill","type":"rating","min":1,"max":5},{"id":"remarks","label":"Remarks","type":"textarea"}"""
    }
}
