package com.obsidianscout.scouting

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.ClusterSecretService
import com.obsidianscout.auth.ClusterSessionTransformer
import com.obsidianscout.auth.KeepMeLoggedInSessionTransport
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.ServerConfig
import com.obsidianscout.config.SqliteConfig
import com.obsidianscout.db.ApiEvents
import com.obsidianscout.db.ApiMatches
import com.obsidianscout.db.ApiTeams
import com.obsidianscout.db.DatabaseFactory
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.routes.ErrorResponse
import com.obsidianscout.routes.MobileApiException
import com.obsidianscout.routes.MobileErrorResponse
import com.obsidianscout.routes.configureMobileRoutes
import com.obsidianscout.routes.configureRoutes
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.netty.NettyApplicationEngine
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.doublereceive.DoubleReceive
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.websocket.WebSockets
import io.ktor.server.request.path
import io.ktor.server.response.respond
import io.ktor.server.sessions.CookieConfiguration
import io.ktor.server.sessions.SessionProvider
import io.ktor.server.sessions.SessionTrackerByValue
import io.ktor.server.sessions.SessionTransportCookie
import io.ktor.server.sessions.Sessions
import io.ktor.server.sessions.serialization.KotlinxSessionSerializer
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.io.File
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Instant
import java.util.UUID
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * End-to-end HTTP verification of Solo vs. Scouting Alliance workflows across
 * SCOUT, ANALYTICS, and ADMIN roles, plus ApiSettings and FeatureFlags variations.
 */
class AllianceRolesSettingsWorkflowTest {

    private val testDbFile = File("build/test_workflow_verify_${System.currentTimeMillis()}.db")
    private lateinit var server: EmbeddedServer<NettyApplicationEngine, NettyApplicationEngine.Configuration>
    private var port: Int = 0

    private val eventKey = "2026mndu"
    private val teamA = 1001
    private val teamB = 1002

    private data class HttpRes(val status: Int, val body: String) {
        fun jsonObj(): JsonObject = JsonSupport.json.parseToJsonElement(body).jsonObject
        fun jsonArr(): JsonArray = JsonSupport.json.parseToJsonElement(body).jsonArray
    }

    private inner class ActorClient(
        val username: String,
        val teamNumber: Int,
        val program: String,
        val role: UserRole
    ) {
        val cookieManager = CookieManager(null, CookiePolicy.ACCEPT_ALL)
        val http: HttpClient = HttpClient.newBuilder().cookieHandler(cookieManager).build()
        var jwt: String? = null
        var userId: String = ""

        fun req(method: String, path: String, jsonBody: String? = null, bearer: String? = null): HttpRes {
            val builder = HttpRequest.newBuilder()
                .uri(URI.create("http://127.0.0.1:$port$path"))
            if (bearer != null) {
                builder.header("Authorization", "Bearer $bearer")
            }
            if (jsonBody != null) {
                builder.header("Content-Type", "application/json")
                builder.method(method, HttpRequest.BodyPublishers.ofString(jsonBody))
            } else {
                builder.method(method, HttpRequest.BodyPublishers.noBody())
            }
            val resp = http.send(builder.build(), HttpResponse.BodyHandlers.ofString())
            return HttpRes(resp.statusCode(), resp.body())
        }

        fun get(path: String) = req("GET", path)
        fun post(path: String, body: String = "{}") = req("POST", path, body)
        fun put(path: String, body: String = "{}") = req("PUT", path, body)
        fun patch(path: String, body: String = "{}") = req("PATCH", path, body)
        fun delete(path: String) = req("DELETE", path)

        fun mGet(path: String) = req("GET", path, bearer = jwt)
        fun mPost(path: String, body: String = "{}") = req("POST", path, body, bearer = jwt)

        fun loginWebAndMobile() {
            val webRes = post(
                "/api/auth/login",
                """{"username":"$username","teamNumber":$teamNumber,"password":"Password123!","program":"$program"}"""
            )
            assertEquals(200, webRes.status, "Web login failed for $username ($teamNumber/$program): ${webRes.body}")
            userId = webRes.jsonObj()["user"]!!.jsonObject["userId"]!!.jsonPrimitive.content

            val mobRes = req(
                "POST",
                "/api/mobile/auth/login",
                """{"username":"$username","team_number":$teamNumber,"password":"Password123!","program":"$program"}"""
            )
            assertEquals(200, mobRes.status, "Mobile login failed for $username ($teamNumber/$program): ${mobRes.body}")
            jwt = mobRes.jsonObj()["token"]!!.jsonPrimitive.content
        }
    }

    private lateinit var superAdmin: ActorClient
    private lateinit var aAdmin: ActorClient
    private lateinit var aAnalytics: ActorClient
    private lateinit var aScout: ActorClient
    private lateinit var bAdmin: ActorClient
    private lateinit var bAnalytics: ActorClient
    private lateinit var bScout: ActorClient
    private lateinit var aFtcAdmin: ActorClient

    @BeforeTest
    fun setUp() {
        testDbFile.parentFile?.mkdirs()
        if (testDbFile.exists()) testDbFile.delete()

        DatabaseFactory.init(
            DatabaseConfig(type = "sqlite", sqlite = SqliteConfig(file = testDbFile.path)),
            runMigration = false,
            isCockroach = false
        )
        transaction {
            org.jetbrains.exposed.v1.jdbc.SchemaUtils.create(*DatabaseFactory.allTables.toTypedArray())
        }
        DatabaseFactory.isReady = true
        SettingsService.ensureDefaultSettings()
        AllianceService.clearLocalEffectiveSettingsCache()
        FeatureFlags.clearCache()
        // The requests here are sent like an older app's.
        FeatureFlags.update(FeatureFlags.APP_AGE_CHECK, com.obsidianscout.config.FeatureFlagUpdateRequest("off"), "test")

        val appConfig = AppConfig(server = ServerConfig(port = 0, cookieSecure = false))

        // Seed event, teams, and matches
        val now = Instant.now()
        transaction {
            ApiEvents.insert {
                it[id] = UUID.randomUUID()
                it[ApiEvents.eventKey] = this@AllianceRolesSettingsWorkflowTest.eventKey
                it[year] = 2026
                it[eventCode] = "mndu"
                it[name] = "Lake Superior Regional"
                it[dataJson] = """{"key":"${this@AllianceRolesSettingsWorkflowTest.eventKey}","name":"Lake Superior Regional","year":2026}"""
                it[updatedAt] = now
            }
            listOf(254 to "Cheesy Poofs", 1678 to "Citrus Circuits", 118 to "Robonauts", 148 to "Robowranglers", 2056 to "OP Robotics", 971 to "Spartan Robotics").forEach { (num, nick) ->
                ApiTeams.insert {
                    it[id] = UUID.randomUUID()
                    it[ApiTeams.eventKey] = this@AllianceRolesSettingsWorkflowTest.eventKey
                    it[teamKey] = "frc$num"
                    it[teamNumber] = num
                    it[name] = nick
                    it[dataJson] = """{"key":"frc$num","team_number":$num,"nickname":"$nick"}"""
                    it[updatedAt] = now
                }
            }
            ApiMatches.insert {
                it[id] = UUID.randomUUID()
                it[matchKey] = "${this@AllianceRolesSettingsWorkflowTest.eventKey}_qm1"
                it[ApiMatches.eventKey] = this@AllianceRolesSettingsWorkflowTest.eventKey
                it[compLevel] = "qm"
                it[matchNumber] = 1
                it[redTeams] = """["frc254","frc1678","frc971"]"""
                it[blueTeams] = """["frc118","frc148","frc2056"]"""
                it[dataJson] = """{"key":"${this@AllianceRolesSettingsWorkflowTest.eventKey}_qm1","comp_level":"qm","match_number":1}"""
                it[updatedAt] = now
            }
        }

        server = embeddedServer(Netty, port = 0, host = "127.0.0.1") {
            install(DoubleReceive)
            install(WebSockets)
            install(ContentNegotiation) {
                json(JsonSupport.wireJson, ContentType.Application.Json)
                json(JsonSupport.wireJson, ContentType.Any)
            }
            val cookieConfig = CookieConfiguration().apply {
                httpOnly = true
                path = "/"
                maxAgeInSeconds = 60 * 60 * 12
                extensions["SameSite"] = "Lax"
                secure = false
            }
            val clusterTransformer = ClusterSessionTransformer { ClusterSecretService.getSessionSecret() }
            val baseTransport = SessionTransportCookie(
                name = "obsidian_session",
                configuration = cookieConfig,
                transformers = listOf(clusterTransformer)
            )
            val wrappedTransport = KeepMeLoggedInSessionTransport(baseTransport)
            val sessionSerializer = KotlinxSessionSerializer(UserSession.serializer(), JsonSupport.json)
            val tracker = SessionTrackerByValue(UserSession::class, sessionSerializer)
            val sessionProvider = SessionProvider(
                name = "obsidian_session",
                type = UserSession::class,
                transport = wrappedTransport,
                tracker = tracker
            )
            install(Sessions) {
                register(sessionProvider)
            }
            install(StatusPages) {
                status(HttpStatusCode.NotFound) { call, _ ->
                    if (call.request.path().startsWith("/api")) {
                        call.respond(HttpStatusCode.NotFound, ErrorResponse("Not found"))
                    }
                }
                exception<MobileApiException> { call, cause ->
                    call.respond(cause.status, MobileErrorResponse(success = false, error = cause.message, errorCode = cause.errorCode))
                }
                exception<com.obsidianscout.security.SecurityDeniedException> { call, cause ->
                    call.respond(cause.status, cause.body)
                }
                exception<ApiException> { call, cause ->
                    call.respond(cause.status, ErrorResponse(cause.message, cause.errorCode))
                }
            }
            configureRoutes()
            configureMobileRoutes(appConfig)
        }.start(wait = false)

        port = runBlocking { server.engine.resolvedConnectors().first().port }

        // Register users directly via AuthService so we can create ADMIN/ANALYTICS/SCOUT/SUPERADMIN cleanly
        runBlocking {
            val sa = AuthService.register("superadmin", 9999, "Password123!", "FRC", UserRole.ADMIN)
            transaction {
                com.obsidianscout.db.Users.update({ com.obsidianscout.db.Users.id eq UUID.fromString(sa.id) }) {
                    it[role] = UserRole.SUPERADMIN.name
                }
            }
            val site = com.obsidianscout.auth.UserSession(sa.id, "superadmin", 9999, "FRC", UserRole.SUPERADMIN)
            fun codeFor(team: Int, role: UserRole) = com.obsidianscout.auth.AdminApprovalService
                .create(site, com.obsidianscout.auth.AdminApprovalCodeRequest(team, "FRC", role)).code
            AuthService.register("a_admin", teamA, "Password123!", "FRC", UserRole.ADMIN)
            AuthService.register("a_analytics", teamA, "Password123!", "FRC", UserRole.ANALYTICS, adminApprovalCode = codeFor(teamA, UserRole.ANALYTICS))
            AuthService.register("a_scout", teamA, "Password123!", "FRC", UserRole.SCOUT, adminApprovalCode = codeFor(teamA, UserRole.SCOUT))
            AuthService.register("b_admin", teamB, "Password123!", "FRC", UserRole.ADMIN)
            AuthService.register("b_analytics", teamB, "Password123!", "FRC", UserRole.ANALYTICS, adminApprovalCode = codeFor(teamB, UserRole.ANALYTICS))
            AuthService.register("b_scout", teamB, "Password123!", "FRC", UserRole.SCOUT, adminApprovalCode = codeFor(teamB, UserRole.SCOUT))
            AuthService.register("a_ftc_admin", teamA, "Password123!", "FTC", UserRole.ADMIN)
        }

        superAdmin = ActorClient("superadmin", 9999, "FRC", UserRole.SUPERADMIN).apply { loginWebAndMobile() }
        aAdmin = ActorClient("a_admin", teamA, "FRC", UserRole.ADMIN).apply { loginWebAndMobile() }
        aAnalytics = ActorClient("a_analytics", teamA, "FRC", UserRole.ANALYTICS).apply { loginWebAndMobile() }
        aScout = ActorClient("a_scout", teamA, "FRC", UserRole.SCOUT).apply { loginWebAndMobile() }
        bAdmin = ActorClient("b_admin", teamB, "FRC", UserRole.ADMIN).apply { loginWebAndMobile() }
        bAnalytics = ActorClient("b_analytics", teamB, "FRC", UserRole.ANALYTICS).apply { loginWebAndMobile() }
        bScout = ActorClient("b_scout", teamB, "FRC", UserRole.SCOUT).apply { loginWebAndMobile() }
        aFtcAdmin = ActorClient("a_ftc_admin", teamA, "FTC", UserRole.ADMIN).apply { loginWebAndMobile() }

        // Configure Team A and Team B base settings
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","apiKeys":{"tbaKey":"teamA_tba_secret"}}""").status)
        assertEquals(200, bAdmin.put("/api/settings", """{"year":2026,"eventCode":"other","eventKey":"2026other","program":"FRC"}""").status)
        assertEquals(200, aFtcAdmin.put("/api/settings", """{"year":2026,"eventCode":"ftc1","eventKey":"2026ftc1","program":"FTC"}""").status)
    }

    @AfterTest
    fun tearDown() {
        if (::server.isInitialized) server.stop(200, 500)
        DatabaseFactory.close()
        if (testDbFile.exists()) testDbFile.delete()
    }

    private fun matchConfigPayload(title: String, fieldId: String = "auto_pts"): String {
        val cfg = buildJsonObject {
            put("version", 1)
            put("title", title)
            putJsonArray("fields") {
                add(buildJsonObject {
                    put("id", fieldId)
                    put("label", "Auto Points")
                    put("type", "number")
                })
                add(buildJsonObject {
                    put("id", "notes")
                    put("label", "Notes")
                    put("type", "text")
                })
            }
        }.toString()
        return buildJsonObject { put("configJson", cfg) }.toString()
    }

    private fun scoutingEntryPayload(team: Int, autoPts: Int, notes: String = "ok"): String =
        buildJsonObject {
            putJsonObject("data") {
                put("eventKey", eventKey)
                put("matchKey", "${eventKey}_qm1")
                put("matchNumber", 1)
                put("targetTeamNumber", team)
                put("auto_pts", autoPts)
                put("notes", notes)
            }
        }.toString()

    private fun pitEntryPayload(team: Int, weight: Int): String =
        buildJsonObject {
            putJsonObject("data") {
                put("eventKey", eventKey)
                put("targetTeamNumber", team)
                put("weight", weight)
            }
        }.toString()

    private fun qualEntryPayload(team: Int, rating: Int): String =
        buildJsonObject {
            putJsonObject("data") {
                put("eventKey", eventKey)
                put("matchKey", "${eventKey}_qm1")
                put("matchNumber", 1)
                put("targetTeamNumber", team)
                put("driver_skill", rating)
                put("notes", "qual note")
            }
        }.toString()

    @Test
    fun verifyAllWorkflowsAcrossModesRolesAndSettings() {
        val findings = mutableListOf<String>()
        fun check(label: String, expected: Int, actual: HttpRes) {
            if (actual.status != expected) {
                findings.add("[$label] expected HTTP $expected, got ${actual.status}: ${actual.body}")
            }
        }

        // =========================================================================
        // 1. SOLO MODE + ROLE ACCESS MATRIX (SCOUT vs ANALYTICS vs ADMIN)
        // =========================================================================
        // Configs
        assertEquals(200, aAdmin.put("/api/config", matchConfigPayload("TeamA Match")).status)
        assertEquals(200, bAdmin.put("/api/config", matchConfigPayload("TeamB Match")).status)
        assertEquals(403, aScout.put("/api/config", matchConfigPayload("Nope")).status)
        assertEquals(403, aAnalytics.put("/api/config", matchConfigPayload("Nope")).status)
        assertEquals(403, aScout.put("/api/settings", """{"year":2026,"eventCode":"mndu"}""").status)
        assertEquals(403, aAnalytics.put("/api/settings", """{"year":2026,"eventCode":"mndu"}""").status)

        // Scouting entries in Solo mode
        val aMatch = aScout.post("/api/scouting", scoutingEntryPayload(254, 12, "secret scout note"))
        assertEquals(200, aMatch.status)
        val aMatchId = aMatch.jsonObj()["id"]!!.jsonPrimitive.content

        val bMatch = bScout.post("/api/scouting", scoutingEntryPayload(118, 20, "teamB private note"))
        assertEquals(200, bMatch.status)
        val bMatchId = bMatch.jsonObj()["id"]!!.jsonPrimitive.content

        // Isolation in Solo mode
        val aListSolo = aAnalytics.get("/api/scouting?eventKey=$eventKey").jsonArr()
        assertEquals(1, aListSolo.size, "Solo Team A should only see Team A entries")
        assertEquals(254, aListSolo[0].jsonObject["targetTeamNumber"]!!.jsonPrimitive.intOrNull)

        val bListSolo = bAnalytics.get("/api/scouting?eventKey=$eventKey").jsonArr()
        assertEquals(1, bListSolo.size, "Solo Team B should only see Team B entries")
        assertEquals(118, bListSolo[0].jsonObject["targetTeamNumber"]!!.jsonPrimitive.intOrNull)

        // Pit & Qual in Solo mode
        assertEquals(200, aScout.post("/api/pit-scouting", pitEntryPayload(254, 120)).status)
        assertEquals(200, bScout.post("/api/pit-scouting", pitEntryPayload(118, 115)).status)
        assertEquals(1, aAnalytics.get("/api/pit-scouting?eventKey=$eventKey").jsonArr().size)
        assertEquals(1, bAnalytics.get("/api/pit-scouting?eventKey=$eventKey").jsonArr().size)

        assertEquals(200, aScout.post("/api/qual-scouting", qualEntryPayload(254, 5)).status)
        assertEquals(200, bScout.post("/api/qual-scouting", qualEntryPayload(118, 4)).status)
        assertEquals(1, aAnalytics.get("/api/qual-scouting?eventKey=$eventKey").jsonArr().size)

        // Role checks on Assignments
        assertEquals(403, aScout.post("/api/assignments", """{"eventKey":"$eventKey","matchKey":"${eventKey}_qm1","matchNumber":1,"targetTeamNumber":254,"assignedUserId":"${aScout.userId}","assignmentType":"MATCH"}""").status)
        assertEquals(403, aAnalytics.post("/api/assignments", """{"eventKey":"$eventKey","matchKey":"${eventKey}_qm1","matchNumber":1,"targetTeamNumber":254,"assignedUserId":"${aScout.userId}","assignmentType":"MATCH"}""").status)
        val assignRes = aAdmin.post("/api/assignments", """{"eventKey":"$eventKey","matchKey":"${eventKey}_qm1","matchNumber":1,"targetTeamNumber":254,"assignedUserId":"${aScout.userId}","assignmentType":"MATCH"}""")
        assertEquals(200, assignRes.status, "Admin create assignment: ${assignRes.body}")
        assertEquals(1, aScout.get("/api/assignments/my?eventKey=$eventKey").jsonObj()["assignments"]!!.jsonArray.size)
        assertEquals(403, aScout.get("/api/assignments/coverage?eventKey=$eventKey").status)
        assertEquals(200, aAnalytics.get("/api/assignments/coverage?eventKey=$eventKey").status)
        assertEquals(200, aAdmin.get("/api/assignments/coverage?eventKey=$eventKey").status)

        // Role checks on Analytics, Custom Analytics, Alliance Selection, Pick Lists, Validation
        check("ANALYTICS GET /api/analytics", 200, aAnalytics.get("/api/analytics"))
        check("ANALYTICS GET /api/analytics/compare", 200, aAnalytics.get("/api/analytics/compare?teams=254"))
        assertEquals(403, aScout.post("/api/custom-analytics/reports", """{"title":"Test","configJson":"{}"}""").status)
        val reportRes = aAnalytics.post("/api/custom-analytics/reports", """{"title":"Auto Report","configJson":"{}"}""")
        assertTrue(reportRes.status in listOf(200, 201), "Analytics create custom report: ${reportRes.status} ${reportRes.body}")

        check("SCOUT POST /api/alliance-selection", 403, aScout.post("/api/alliance-selection", """{"eventKey":"$eventKey","selectionJson":"{}"}"""))
        check("ANALYTICS POST /api/alliance-selection", 200, aAnalytics.post("/api/alliance-selection", """{"eventKey":"$eventKey","selectionJson":"{\"alliance1\":{\"captain\":\"254\"}}"}"""))
        check("SCOUT POST /api/alliance-selection/pick-lists", 403, aScout.post("/api/alliance-selection/pick-lists", """{"eventKey":"$eventKey","pickLists":{"want":[254],"avoid":[],"dnp":[],"notes":{}}}"""))
        check("ANALYTICS POST /api/alliance-selection/pick-lists", 200, aAnalytics.post("/api/alliance-selection/pick-lists", """{"eventKey":"$eventKey","pickLists":{"want":[254],"avoid":[],"dnp":[],"notes":{}}}"""))
        check("SCOUT POST /api/pick-list/comments", 403, aScout.post("/api/pick-list/comments", """{"eventKey":"$eventKey","teamNumber":254,"body":"Strong"}"""))
        val plcRes = aAnalytics.post("/api/pick-list/comments", """{"eventKey":"$eventKey","teamNumber":254,"body":"Strong"}""")
        if (plcRes.status !in listOf(200, 201)) {
            findings.add("[ANALYTICS POST /api/pick-list/comments] expected 200/201, got ${plcRes.status}: ${plcRes.body}")
        }

        assertEquals(403, aScout.get("/api/validation?eventKey=$eventKey").status)
        assertEquals(200, aAnalytics.get("/api/validation?eventKey=$eventKey").status)
        assertEquals(403, aScout.get("/api/data-validation/disagreements?eventKey=$eventKey").status)
        assertEquals(200, aAnalytics.get("/api/data-validation/disagreements?eventKey=$eventKey").status)

        // Role checks on Admin user management & Superadmin feature flags
        assertEquals(403, aScout.get("/api/admin/users").status)
        assertEquals(403, aAnalytics.get("/api/admin/users").status)
        assertEquals(200, aAdmin.get("/api/admin/users").status)
        assertEquals(403, aAdmin.get("/api/admin/feature-flags").status)
        assertEquals(200, superAdmin.get("/api/admin/feature-flags").status)

        // Mobile API in Solo mode
        val mobTeamsRes = aScout.mGet("/api/mobile/teams/current")
        assertEquals(200, mobTeamsRes.status)
        val mobMatchesRes = aScout.mGet("/api/mobile/matches/current")
        assertEquals(200, mobMatchesRes.status)
        val mobTeamId1678 = mobTeamsRes.jsonObj()["teams"]!!.jsonArray.first { it.jsonObject["team_number"]!!.jsonPrimitive.intOrNull == 1678 }.jsonObject["id"]!!.jsonPrimitive.content
        val mobMatchId1 = mobMatchesRes.jsonObj()["matches"]!!.jsonArray.first().jsonObject["id"]!!.jsonPrimitive.content
        val mobSub = aScout.mPost("/api/mobile/scouting/submit", """{"match_id":"$mobMatchId1","team_id":"$mobTeamId1678","data":{"auto_pts":9},"offline_id":"mob-solo-1"}""")
        assertTrue(mobSub.status in listOf(200, 201), "Mobile submit: ${mobSub.status} ${mobSub.body}")
        assertEquals(2, aScout.mGet("/api/mobile/scouting/history?eventKey=$eventKey").jsonObj()["entries"]!!.jsonArray.size)

        // =========================================================================
        // 2. SCOUTING ALLIANCE LIFECYCLE & ACTIVE ALLIANCE MODE
        // =========================================================================
        assertEquals(403, aScout.post("/api/alliances", """{"name":"North Alliance","year":2026,"eventCode":"mndu"}""").status)
        assertEquals(403, aAnalytics.post("/api/alliances", """{"name":"North Alliance","year":2026,"eventCode":"mndu"}""").status)
        val createAllRes = aAdmin.post("/api/alliances", """{"name":"North Alliance","year":2026,"eventCode":"mndu","notes":"Shared scouting"}""")
        assertEquals(200, createAllRes.status, "Create alliance: ${createAllRes.body}")
        val allianceId = createAllRes.jsonObj()["id"]!!.jsonPrimitive.content

        // Invite Team B
        assertEquals(403, aScout.post("/api/alliances/$allianceId/invite", """{"partnerTeamNumber":$teamB}""").status)
        assertEquals(403, aAnalytics.post("/api/alliances/$allianceId/invite", """{"partnerTeamNumber":$teamB}""").status)
        assertEquals(204, aAdmin.post("/api/alliances/$allianceId/invite", """{"partnerTeamNumber":$teamB}""").status)

        // While INVITED: Team B sees invite, but still isolated
        assertEquals(1, bScout.get("/api/alliances/invites/count").jsonObj()["count"]!!.jsonPrimitive.intOrNull)
        assertEquals(1, bAnalytics.get("/api/scouting?eventKey=$eventKey").jsonArr().size, "Invited (not accepted) must stay isolated")

        // Accept invite (only ADMIN)
        assertEquals(403, bScout.post("/api/alliances/$allianceId/respond", """{"accept":true}""").status)
        assertEquals(403, bAnalytics.post("/api/alliances/$allianceId/respond", """{"accept":true}""").status)
        assertEquals(204, bAdmin.post("/api/alliances/$allianceId/respond", """{"accept":true}""").status)

        // Now ACTIVE ALLIANCE:
        // 1) Effective settings & API key inheritance
        val bEffSettings = bScout.get("/api/settings").jsonObj()["settings"]!!.jsonObject
        assertEquals(eventKey, bEffSettings["eventKey"]!!.jsonPrimitive.content, "Partner should inherit alliance eventKey")
        assertEquals("********", bEffSettings["apiKeys"]!!.jsonObject["tbaKey"]!!.jsonPrimitive.content, "Partner /api/settings should mask inherited TBA key as ********")
        assertEquals("teamA_tba_secret", AllianceService.getEffectiveSettings(teamB, "FRC").apiKeys.tbaKey, "Partner effectiveSettings must inherit Team A's TBA key")
        val bLocalSettings = bAdmin.get("/api/settings?local=true").jsonObj()["settings"]!!.jsonObject
        assertEquals("2026other", bLocalSettings["eventKey"]!!.jsonPrimitive.content, "?local=true must return partner's local eventKey")
        assertEquals("", bLocalSettings["apiKeys"]!!.jsonObject["tbaKey"]!!.jsonPrimitive.content, "?local=true must show partner has no local TBA key")

        // 2) Shared configs & alliance admin permissions
        val sharedCfgPayload = """{"version":1,"title":"Alliance Shared Form","fields":[{"id":"auto_pts","label":"Auto Points","type":"number"},{"id":"notes","label":"Notes","type":"text"}]}"""
        assertEquals(403, bAdmin.put("/api/alliances/$allianceId/config/game", sharedCfgPayload).status, "Non-promoted partner ADMIN cannot edit alliance config")
        assertEquals(204, aAdmin.put("/api/alliances/$allianceId/config/game", sharedCfgPayload).status)
        assertEquals("Alliance Shared Form", bScout.get("/api/config").jsonObj()["title"]!!.jsonPrimitive.content)
        assertEquals("TeamB Match", bScout.get("/api/config?local=true").jsonObj()["title"]!!.jsonPrimitive.content)

        // Promote Team B to alliance admin -> now bAdmin can edit alliance config
        assertEquals(204, aAdmin.post("/api/alliances/$allianceId/members/$teamB/promote").status)
        assertEquals(204, bAdmin.put("/api/alliances/$allianceId/config/game", sharedCfgPayload).status)
        assertEquals(403, superAdmin.put("/api/alliances/$allianceId/config/game", sharedCfgPayload).status)

        // 3) Shared Scouting Data, Analytics, Pick Lists, Mobile API
        val aListAlliance = aAnalytics.get("/api/scouting?eventKey=$eventKey").jsonArr()
        val bListAlliance = bAnalytics.get("/api/scouting?eventKey=$eventKey").jsonArr()
        assertEquals(3, aListAlliance.size, "Team A should see A's 2 + B's 1 match entries")
        assertEquals(3, bListAlliance.size, "Team B should see A's 2 + B's 1 match entries")

        assertEquals(2, bAnalytics.get("/api/pit-scouting?eventKey=$eventKey").jsonArr().size)
        assertEquals(2, bAnalytics.get("/api/qual-scouting?eventKey=$eventKey").jsonArr().size)

        // Analytics includes partner data
        val bAnalyticsRes = bAnalytics.get("/api/analytics")
        assertEquals(200, bAnalyticsRes.status)
        assertTrue(bAnalyticsRes.jsonObj().containsKey("widgets"))
        val bCompare = bAnalytics.get("/api/analytics/compare?teams=254,118")
        assertEquals(200, bCompare.status)
        assertTrue(bCompare.body.contains("254") && bCompare.body.contains("12"), "Partner analytics compare must include Team A's scouted data for team 254: ${bCompare.body}")

        // Mobile API in Alliance mode
        val bMobTeams = bScout.mGet("/api/mobile/teams/current").jsonObj()["teams"]!!.jsonArray
        assertTrue(bMobTeams.isNotEmpty(), "Mobile /teams/current should resolve via alliance eventKey")

        // Ownership boundaries: Team B SCOUT cannot edit/delete Team A's entry
        assertEquals(403, bScout.delete("/api/scouting/$aMatchId").status)
        // Team A SCOUT who did NOT submit bMatchId cannot delete it
        assertEquals(403, aScout.delete("/api/scouting/$bMatchId").status)

        // Program isolation: FTC Team A is unaffected by FRC alliance
        val aFtcSettings = aFtcAdmin.get("/api/settings").jsonObj()["settings"]!!.jsonObject
        assertEquals("2026ftc1", aFtcSettings["eventKey"]!!.jsonPrimitive.content)
        assertEquals(0, aFtcAdmin.get("/api/alliances").jsonArr().size)

        // 4) Alliance Data Import (ADMIN only)
        assertEquals(403, bScout.get("/api/alliances/import-sources").status)
        assertEquals(200, bAdmin.get("/api/alliances/import-sources").status)
        val importRes = bAdmin.post("/api/alliances/$allianceId/import", """{"sourceTeamNumber":$teamA,"eventKey":"$eventKey","includeMatchScouting":true,"includePitScouting":true,"includeQualitativeScouting":true}""")
        assertEquals(200, importRes.status, "Import alliance data: ${importRes.body}")

        // 5) Toggle Inactive & Toggle Disabled -> reverts to Solo mode
        assertEquals(204, bAdmin.post("/api/alliances/$allianceId/toggle-active", """{"active":false}""").status)
        assertEquals("2026other", bScout.get("/api/settings").jsonObj()["settings"]!!.jsonObject["eventKey"]!!.jsonPrimitive.content)
        assertEquals("TeamB Match", bScout.get("/api/config").jsonObj()["title"]!!.jsonPrimitive.content)

        // Re-activate, then test disable
        assertEquals(204, bAdmin.post("/api/alliances/$allianceId/toggle-active", """{"active":true}""").status)
        assertEquals(eventKey, bScout.get("/api/settings").jsonObj()["settings"]!!.jsonObject["eventKey"]!!.jsonPrimitive.content)

        assertEquals(204, bAdmin.post("/api/alliances/$allianceId/toggle-disable", """{"disabled":true}""").status)
        assertEquals("2026other", bScout.get("/api/settings").jsonObj()["settings"]!!.jsonObject["eventKey"]!!.jsonPrimitive.content)

        // Re-enable for settings/flag tests in Alliance mode
        assertEquals(204, bAdmin.post("/api/alliances/$allianceId/toggle-disable", """{"disabled":false}""").status)
        assertEquals(204, bAdmin.post("/api/alliances/$allianceId/toggle-active", """{"active":true}""").status)

        // =========================================================================
        // 3. SETTINGS & FEATURE FLAGS VARIATIONS (ALLIANCE + SOLO)
        // =========================================================================
        // a) chatEnabled = false vs true
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","chatEnabled":false}""").status)
        check("chat disabled -> SCOUT", 403, aScout.get("/api/chat/messages"))
        check("chat disabled -> ANALYTICS", 403, aAnalytics.get("/api/chat/messages"))
        check("chat disabled -> ADMIN", 403, aAdmin.get("/api/chat/messages"))
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","chatEnabled":true}""").status)
        assertEquals(200, aScout.get("/api/chat/messages").status)

        // b) scoutsSeeOwnAccuracy = false vs true
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","scoutsSeeOwnAccuracy":false}""").status)
        val statsNoAcc = aScout.get("/api/user/my-stats").jsonObj()
        assertFalse(statsNoAcc["accuracy"]?.let { it !is kotlinx.serialization.json.JsonNull } ?: false, "Accuracy should be hidden when scoutsSeeOwnAccuracy=false")
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","scoutsSeeOwnAccuracy":true}""").status)

        // c) showScoutDeviceStatus = false vs true
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","showScoutDeviceStatus":false}""").status)
        val devOff = aScout.post("/api/user/device-status", """{"batteryPct":12,"charging":false,"freeStorageMb":200}""")
        assertEquals(200, devOff.status)
        assertEquals(0, aAdmin.get("/api/assignments/device-status").jsonArr().size)
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","showScoutDeviceStatus":true}""").status)
        assertEquals(200, aScout.post("/api/user/device-status", """{"batteryPct":12,"charging":false,"freeStorageMb":200}""").status)
        assertEquals(1, aAdmin.get("/api/assignments/device-status").jsonArr().size)

        // d) dataPublic = true & dataPublicIncludeNotes = false vs true (must NOT leak partner Team B entries)
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","dataPublic":true,"dataPublicIncludeNotes":false}""").status)
        val anonHttp = HttpClient.newHttpClient()
        val pubRes = anonHttp.send(
            HttpRequest.newBuilder().uri(URI.create("http://127.0.0.1:$port/api/public/$teamA/$eventKey/scouting?eventKey=$eventKey")).GET().build(),
            HttpResponse.BodyHandlers.ofString()
        )
        assertEquals(200, pubRes.statusCode(), "Public scouting failed: ${pubRes.body()}")
        val pubEntries = JsonSupport.json.parseToJsonElement(pubRes.body()).jsonArray
        assertTrue(pubEntries.none { it.jsonObject["ownerTeamNumber"]!!.jsonPrimitive.intOrNull == teamB }, "Public data must NEVER leak alliance partner entries")
        // Notes must be redacted when dataPublicIncludeNotes = false
        val firstPubData = pubEntries.first().jsonObject["data"]!!.jsonObject
        assertFalse(firstPubData.containsKey("notes") && firstPubData["notes"]!!.jsonPrimitive.content == "secret scout note", "Notes should be redacted when dataPublicIncludeNotes=false")

        // e) registrationLocked = true & selfRegisterRoles
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","registrationLocked":true}""").status)
        val regLocked = aScout.req("POST", "/api/auth/register", """{"username":"newguy","birthDate":"2008-05-17","teamNumber":$teamA,"password":"Password123!","program":"FRC","role":"SCOUT"}""")
        assertTrue(regLocked.status in listOf(400, 403), "Locked registration should reject new user, got ${regLocked.status}")
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","registrationLocked":false,"selfRegisterRoles":["SCOUT"]}""").status)
        val regAdminDisallowed = aScout.req("POST", "/api/auth/register", """{"username":"sneakyadmin","birthDate":"2008-05-17","teamNumber":$teamA,"password":"Password123!","program":"FRC","role":"ADMIN"}""")
        assertTrue(regAdminDisallowed.status in listOf(400, 403), "Disallowed selfRegisterRole ADMIN should be rejected, got ${regAdminDisallowed.status}")

        // A browser can't sign up without agreeing to the terms in force; the app, which sends neither header, is asked later.
        val joinCode = aAdmin.post("/api/admin/admin-approval-codes", """{"role":"SCOUT"}""").jsonObj()["code"]!!.jsonPrimitive.content
        fun browserSignUp(terms: String?, born: String = "2008-05-17"): Int = HttpClient.newHttpClient().send(
            HttpRequest.newBuilder().uri(URI.create("http://127.0.0.1:$port/api/auth/register"))
                .header("Content-Type", "application/json").header("Sec-Fetch-Site", "same-origin")
                .POST(HttpRequest.BodyPublishers.ofString("""{"username":"webscout","birthDate":"$born","teamNumber":$teamA,"password":"Password123!","program":"FRC","role":"SCOUT","adminApprovalCode":"$joinCode","acceptedTermsVersion":${terms?.let { "\"$it\"" }}}""")).build(),
            HttpResponse.BodyHandlers.ofString()
        ).statusCode()
        assertEquals(400, browserSignUp(null))
        assertEquals(400, browserSignUp("2020-01-01"))
        // The birth date is checked by the server too, also for clients that skip the check before it.
        val tooYoung = java.time.LocalDate.now().minusYears(12).toString()
        assertEquals(400, browserSignUp(LegalService.CURRENT_VERSION, tooYoung))
        assertEquals(400, browserSignUp(LegalService.CURRENT_VERSION, ""))
        assertEquals("""{"passed":false}""", aScout.post("/api/auth/age-check", """{"birthDate":"$tooYoung"}""").body)
        assertEquals("""{"passed":true}""", aScout.post("/api/auth/age-check", """{"birthDate":"2008-05-17"}""").body)
        val noDate = aScout.post("/api/auth/register", """{"username":"olda","teamNumber":$teamA,"password":"Password123!","adminApprovalCode":"$joinCode"}""")
        assertEquals(400, noDate.status, noDate.body)
        assertTrue("birth date" in noDate.body, noDate.body)
        val youngApp = aScout.post("/api/mobile/auth/register", """{"username":"kid","team_number":$teamA,"password":"Password123!","birth_date":"$tooYoung"}""")
        assertTrue(youngApp.status == 400 && "AGE_REFUSED" in youngApp.body, youngApp.body)

        // An account an admin made: a browser needs the admin's word on the age, and can't save anything before the terms.
        fun ActorClient.browserPost(path: String, body: String): HttpRes = http.send(
            HttpRequest.newBuilder().uri(URI.create("http://127.0.0.1:$port$path")).header("Content-Type", "application/json")
                .header("Sec-Fetch-Site", "same-origin").POST(HttpRequest.BodyPublishers.ofString(body)).build(),
            HttpResponse.BodyHandlers.ofString()
        ).let { HttpRes(it.statusCode(), it.body()) }
        val madeAccount = """"username":"madeforme","teamNumber":$teamA,"password":"Password123!","program":"FRC""""
        val unconfirmed = aAdmin.browserPost("/api/admin/users", """{$madeAccount,"role":"SCOUT"}""")
        assertTrue(unconfirmed.status in listOf(400, 403), unconfirmed.body)
        val madeUser = aAdmin.post("/api/admin/users", """{$madeAccount,"role":"SCOUT","ageConfirmed":true}""")
        assertEquals(200, madeUser.status, madeUser.body)
        assertEquals(400, aAdmin.post("/api/admin/users", """{$madeAccount,"role":"SCOUT","ageConfirmed":false}""").status)
        val made = ActorClient("madeforme", teamA, "FRC", UserRole.SCOUT)
        assertEquals(200, made.post("/api/auth/login", "{$madeAccount}").status)
        val tooEarly = made.browserPost("/api/user/device-status", """{"batteryPct":12,"charging":false,"freeStorageMb":200}""")
        assertTrue(tooEarly.status == 403 && "TERMS_REQUIRED" in tooEarly.body, tooEarly.body)
        assertEquals(200, made.get("/api/auth/me").status)
        // A birth date under 13 locks it: signed out, and no way back in until a superadmin releases it.
        val refusedAge = made.browserPost("/api/auth/terms/accept", """{"version":"${LegalService.CURRENT_VERSION}","birthDate":"$tooYoung"}""")
        assertTrue(refusedAge.status == 400 && "AGE_REFUSED" in refusedAge.body, refusedAge.body)
        assertEquals(401, made.get("/api/auth/me").status)
        val lockedOut = made.post("/api/auth/login", "{$madeAccount}")
        assertTrue(lockedOut.status == 403 && "AGE_HELD" in lockedOut.body, lockedOut.body)
        val lockedApp = made.post("/api/mobile/auth/login", """{"username":"madeforme","team_number":$teamA,"password":"Password123!"}""")
        assertTrue(lockedApp.status == 403 && "AGE_HELD" in lockedApp.body, lockedApp.body)
        assertEquals(403, aAdmin.get("/api/admin/age-holds").status)
        val holdId = superAdmin.get("/api/admin/age-holds").jsonArr().single().jsonObject["id"]!!.jsonPrimitive.content
        assertEquals(204, superAdmin.post("/api/admin/age-holds/$holdId/release").status)
        assertEquals(200, made.post("/api/auth/login", "{$madeAccount}").status)
        assertEquals(200, made.browserPost("/api/auth/terms/accept", """{"version":"${LegalService.CURRENT_VERSION}","birthDate":"2008-05-17"}""").status)
        assertEquals(200, made.browserPost("/api/user/device-status", """{"batteryPct":12,"charging":false,"freeStorageMb":200}""").status)
        // An admin can lock it as well, and the superadmin deletes it.
        val madeId = madeUser.jsonObj()["id"]!!.jsonPrimitive.content
        assertEquals(403, aScout.post("/api/admin/users/$madeId/under-13").status)
        assertEquals(204, superAdmin.post("/api/admin/users/$madeId/under-13").status)
        assertEquals(403, aAdmin.delete("/api/admin/users/$madeId/under-13").status)
        assertEquals(204, superAdmin.delete("/api/admin/users/$madeId/under-13").status)
        assertEquals(204, aAdmin.post("/api/admin/users/$madeId/under-13").status)
        assertEquals(403, aScout.delete("/api/admin/users/$madeId/under-13").status)
        assertEquals(204, aAdmin.delete("/api/admin/users/$madeId/under-13").status)
        assertEquals(200, made.post("/api/auth/login", "{$madeAccount}").status)
        assertEquals(204, aAdmin.post("/api/admin/users/$madeId/under-13").status)
        assertEquals(401, made.get("/api/auth/me").status)
        val secondHold = superAdmin.get("/api/admin/age-holds").jsonArr().first { it.jsonObject["status"]!!.jsonPrimitive.content == "HELD" }.jsonObject["id"]!!.jsonPrimitive.content
        assertEquals(204, superAdmin.post("/api/admin/age-holds/$secondHold/delete", """{"deleteEntries":true}""").status)
        assertFalse("madeforme" in aAdmin.get("/api/admin/users?limit=50").body)
        // The refused attempts didn't use up the code.
        assertEquals(200, browserSignUp(LegalService.CURRENT_VERSION))

        // The app (no browser headers) may save without the age check until the app_age_check flag is on.
        val deviceStatus = """{"batteryPct":12,"charging":false,"freeStorageMb":200}"""
        assertEquals(400, aAdmin.post("/api/admin/users", """{"username":"noword","teamNumber":$teamA,"password":"Password123!","program":"FRC","role":"SCOUT"}""").status)
        assertEquals(200, aScout.post("/api/auth/terms/accept", """{"version":"${LegalService.CURRENT_VERSION}"}""").status)
        assertTrue("\"termsAccepted\":true" in aScout.get("/api/auth/me").body)
        assertEquals(403, aScout.browserPost("/api/user/device-status", deviceStatus).status)
        assertEquals(200, aScout.post("/api/user/device-status", deviceStatus).status)
        com.obsidianscout.config.FeatureFlags.update("app_age_check", com.obsidianscout.config.FeatureFlagUpdateRequest("on"), "test")
        try {
            val old = aScout.post("/api/user/device-status", deviceStatus)
            assertTrue(old.status == 403 && "TERMS_REQUIRED" in old.body, old.body)
            assertTrue("\"termsAccepted\":false" in aScout.get("/api/auth/me").body)
            assertEquals(400, aScout.post("/api/auth/terms/accept", """{"version":"${LegalService.CURRENT_VERSION}"}""").status)
            assertEquals(200, aScout.post("/api/auth/terms/accept", """{"version":"${LegalService.CURRENT_VERSION}","birthDate":"2008-05-17"}""").status)
            assertEquals(200, aScout.post("/api/user/device-status", deviceStatus).status)
        } finally {
            com.obsidianscout.config.FeatureFlags.update("app_age_check", com.obsidianscout.config.FeatureFlagUpdateRequest("off"), "test")
        }

        // FTC on, then off: the open session, signing in and signing up all stop; FRC carries on.
        val ftcTeam = 19999
        val ftcAccount = """"username":"ftcadmin","teamNumber":$ftcTeam,"password":"Password123!","program":"FTC""""
        assertEquals(200, superAdmin.post("/api/admin/users", """{$ftcAccount,"role":"ADMIN","ageConfirmed":true}""").status)
        val ftcUser = ActorClient("ftcadmin", 19999, "FTC", UserRole.ADMIN)
        assertEquals(200, ftcUser.post("/api/auth/login", "{$ftcAccount}").status)
        assertEquals(200, ftcUser.get("/api/auth/me").status)
        assertEquals(200, superAdmin.put("/api/admin/feature-flags/ftc_program", """{"state":"off"}""").status)
        assertEquals(401, ftcUser.get("/api/auth/me").status)
        val ftcLogin = ActorClient("ftcadmin", 19999, "FTC", UserRole.ADMIN).post("/api/auth/login", "{$ftcAccount}")
        assertTrue(ftcLogin.status == 400 && "PROGRAM_OFF" in ftcLogin.body, ftcLogin.body)
        val ftcSignUp = ActorClient("ftcadmin", 19999, "FTC", UserRole.ADMIN).post("/api/auth/register", """{"username":"new","teamNumber":18888,"password":"Password123!","program":"FTC","birthDate":"2008-05-17"}""")
        assertTrue(ftcSignUp.status == 400 && "PROGRAM_OFF" in ftcSignUp.body, ftcSignUp.body)
        assertTrue("\"ftc\":false" in ActorClient("ftcadmin", 19999, "FTC", UserRole.ADMIN).get("/api/auth/status").body)
        assertEquals(200, aAdmin.get("/api/auth/me").status)
        assertEquals(200, superAdmin.put("/api/admin/feature-flags/ftc_program", """{"state":"on"}""").status)
        assertEquals(200, ftcUser.get("/api/auth/me").status, "the same session works again")

        // The sign-up forms add a contact link when a team already has an admin; other errors carry no code.
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","registrationLocked":false,"selfRegisterRoles":["SCOUT","ADMIN"]}""").status)
        val secondAdmin = aAdmin.post("/api/auth/register", """{"username":"another","birthDate":"2008-05-17","teamNumber":$teamA,"password":"Password123!","program":"FRC","role":"ADMIN"}""")
        assertEquals(400, secondAdmin.status, secondAdmin.body)
        assertEquals("ADMIN_APPROVAL_NEEDED", secondAdmin.jsonObj()["errorCode"]!!.jsonPrimitive.content)
        assertTrue("contact us" in secondAdmin.body, secondAdmin.body)
        val appScout = aAdmin.post("/api/mobile/auth/register", """{"username":"appscout","birth_date":"2008-05-17","team_number":$teamA,"password":"Password123!"}""")
        assertEquals(400, appScout.status, appScout.body)
        assertTrue("ADMIN_APPROVAL_NEEDED" in appScout.body, appScout.body)
        assertFalse("errorCode" in aAdmin.post("/api/auth/reactivate", """{"code":"nope"}""").body)

        // Someone the age check blocked needs a superadmin's code, and can use it without an account.
        assertEquals(403, aAdmin.post("/api/admin/reactivation-codes").status)
        val ageCode = superAdmin.post("/api/admin/reactivation-codes")
        assertEquals(200, ageCode.status, ageCode.body)
        fun reactivate(): Int = HttpClient.newHttpClient().send(
            HttpRequest.newBuilder().uri(URI.create("http://127.0.0.1:$port/api/auth/reactivate")).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString("""{"code":"${ageCode.jsonObj()["code"]!!.jsonPrimitive.content}"}""")).build(),
            HttpResponse.BodyHandlers.ofString()
        ).statusCode()
        assertEquals(200, reactivate())
        assertEquals(400, reactivate())

        // An outside AI key needs the user to confirm they are 18 or older.
        val aiKey = """{"provider":"openai","model":"gpt-4o-mini","apiKey":"sk-test-1234567890"}"""
        val aiRefused = aAdmin.put("/api/local-ai/external", aiKey)
        assertEquals(400, aiRefused.status)
        assertTrue(aiRefused.body.contains("18 or older"), aiRefused.body)
        assertEquals(400, aAdmin.put("/api/agent/team-settings", aiKey).status)
        assertEquals(403, aAdmin.req("POST", "/api/local-ai/external/chat", """{"messages":[{"role":"user","content":"hi"}]}""").status)
        assertEquals(200, aAdmin.put("/api/local-ai/external/adult", """{"confirmed":true}""").status)
        assertEquals(200, aAdmin.put("/api/agent/team-settings", aiKey).status)

        // f) Analytics model settings: useStatboticsEpa, useTbaOpr, useMatch13xP, recencyBias
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","useStatboticsEpa":true,"useTbaOpr":true,"useMatch13xP":true,"recencyBias":{"enabled":true,"mode":"lastN","windowSize":4,"minMatches":2}}""").status)
        assertEquals(200, aAnalytics.get("/api/matches/predict-all?eventKey=$eventKey").status)
        assertEquals(200, aAnalytics.get("/api/matches/projected-rankings?eventKey=$eventKey&simulations=50").status)
        assertEquals(200, aAnalytics.get("/api/matches/strength-of-schedule?eventKey=$eventKey").status)

        // f2) matchPredictionsEnabled = false vs true
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","matchPredictionsEnabled":false}""").status)
        assertEquals(403, aScout.put("/api/match-predictions", """{"eventKey":"$eventKey","matchKey":"${eventKey}_qm1","predictedWinner":"red"}""").status)
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","matchPredictionsEnabled":true}""").status)
        assertEquals(200, aScout.put("/api/match-predictions", """{"eventKey":"$eventKey","matchKey":"${eventKey}_qm1","predictedWinner":"red"}""").status)
        assertEquals(200, aScout.get("/api/match-predictions?eventKey=$eventKey").status)

        // f3) SettingsService.canAccessPage dynamic enforcement
        assertEquals(403, aScout.get("/api/matches/projected-rankings?eventKey=$eventKey").status)
        assertEquals(403, aScout.get("/api/matches/strength-of-schedule?eventKey=$eventKey").status)
        // Grant projected-rankings to SCOUT and remove from ANALYTICS
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","scoutPages":["dashboard","my-assignments","scout","projected-rankings"],"analyticsPages":["dashboard","my-assignments","events","custom-analytics","data-validation"]}""").status)
        assertEquals(200, aScout.get("/api/matches/projected-rankings?eventKey=$eventKey&simulations=20").status)
        assertEquals(200, aScout.get("/api/matches/strength-of-schedule?eventKey=$eventKey").status)
        assertEquals(403, aAnalytics.get("/api/matches/projected-rankings?eventKey=$eventKey").status)
        assertEquals(403, aAnalytics.get("/api/matches/strength-of-schedule?eventKey=$eventKey").status)
        // Restore defaults
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC","scoutPages":["dashboard","my-assignments","event-info","chat","scout","pit-scout","qual-scout","qr-scanner","contact","scout-history"],"analyticsPages":["dashboard","my-assignments","event-info","events","scout","pit-scout","qual-scout","qr-scanner","all-data","match-data","qual-data","pit-data","analytics","custom-analytics","data-validation","graphs","teams","rankings","projected-rankings","qual-rankings","matches","predictor","event-predictor","alliances","alliance-selection","pick-list","match-planning","chat","backup","docs","contact","scout-history"]}""").status)

        // f4) Alliance event propagation: Owner ADMIN vs non-promoted Partner ADMIN
        // Demote Team B back to ACCEPTED first so we can test non-promoted partner behavior
        transaction {
            com.obsidianscout.db.AllianceMemberships.update({
                (com.obsidianscout.db.AllianceMemberships.allianceId eq java.util.UUID.fromString(allianceId)) and
                (com.obsidianscout.db.AllianceMemberships.teamNumber eq teamB)
            }) { it[status] = "ACCEPTED" }
        }
        AllianceService.clearEffectiveSettingsCache()
        // Non-promoted partner saves local event -> must NOT overwrite alliance event
        assertEquals(200, bAdmin.put("/api/settings", """{"year":2026,"eventCode":"b_local","eventKey":"2026b_local","program":"FRC"}""").status)
        assertEquals(eventKey, aScout.get("/api/settings").jsonObj()["settings"]!!.jsonObject["eventKey"]!!.jsonPrimitive.content)
        // Owner ADMIN saves new event -> propagates to alliance & partner
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"txcmp","eventKey":"2026txcmp","program":"FRC"}""").status)
        assertEquals("2026txcmp", bScout.get("/api/settings").jsonObj()["settings"]!!.jsonObject["eventKey"]!!.jsonPrimitive.content)
        // Restore alliance event
        assertEquals(200, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"mndu","eventKey":"$eventKey","program":"FRC"}""").status)

        // f5) Cross-program settings check: FRC ADMIN sending program="FTC" in PUT /api/settings must be rejected
        assertEquals(403, aAdmin.put("/api/settings", """{"year":2026,"eventCode":"hijack","eventKey":"2026hijack","program":"FTC"}""").status)
        assertEquals("2026ftc1", aFtcAdmin.get("/api/settings").jsonObj()["settings"]!!.jsonObject["eventKey"]!!.jsonPrimitive.content)

        // g) FeatureFlags toggles (off -> 404, on -> 200)
        val flagsToToggle = listOf(
            FeatureFlags.CUSTOM_ANALYTICS to { aAnalytics.get("/api/custom-analytics/reports") },
            FeatureFlags.SCOUTING_ALLIANCES to { aAdmin.get("/api/alliances") },
            FeatureFlags.TEAM_CHAT to { aScout.get("/api/chat/messages") },
            FeatureFlags.MY_STATS to { aScout.get("/api/user/my-stats") },
            FeatureFlags.PICK_LIST_COMMENTS to { aAnalytics.get("/api/pick-list/comments?eventKey=$eventKey") }
        )
        for ((flagKey, probe) in flagsToToggle) {
            assertEquals(200, superAdmin.put("/api/admin/feature-flags/$flagKey", """{"state":"off"}""").status)
            assertEquals(404, probe().status, "Flag $flagKey=off should return 404")
            assertEquals(200, superAdmin.put("/api/admin/feature-flags/$flagKey", """{"state":"on"}""").status)
            assertEquals(200, probe().status, "Flag $flagKey=on should return 200")
        }

        // Cleanup: remove partner & delete alliance -> back to Solo mode
        assertEquals(204, aAdmin.delete("/api/alliances/$allianceId/members/$teamB").status)
        assertEquals(204, aAdmin.delete("/api/alliances/$allianceId").status)
        assertEquals(0, aAdmin.get("/api/alliances").jsonArr().size)
        assertEquals("2026b_local", bScout.get("/api/settings").jsonObj()["settings"]!!.jsonObject["eventKey"]!!.jsonPrimitive.content)

        assertTrue(findings.isEmpty(), "Workflow verification findings:\n${findings.joinToString("\n")}")
    }
}
