package com.obsidianscout.routes

import io.ktor.utils.io.jvm.javaio.toInputStream
import com.obsidianscout.admin.DebugConfigService
import com.obsidianscout.admin.DebugImportRequest
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.requireAdmin
import com.obsidianscout.auth.requireAdminOrPage
import com.obsidianscout.auth.requireAnalyticsOrAbove
import com.obsidianscout.auth.requireSession
import com.obsidianscout.auth.requireSuperAdmin
import com.obsidianscout.config.FeatureFlagUpdateRequest
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.scouting.MyStatsService
import com.obsidianscout.scouting.DeviceStatusReport
import com.obsidianscout.scouting.DeviceStatusService
import com.obsidianscout.scouting.PhotoHistoryService
import com.obsidianscout.scouting.PickListCommentRequest
import com.obsidianscout.scouting.PickListCommentService
import com.obsidianscout.scouting.UserPreferenceService
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.call
import io.ktor.server.request.receive
import io.ktor.server.request.receiveMultipart
import io.ktor.server.request.receiveText
import io.ktor.server.response.respond
import io.ktor.server.response.respondBytes
import io.ktor.server.response.respondText
import io.ktor.server.response.respondFile
import io.ktor.server.response.header
import io.ktor.server.plugins.origin
import io.ktor.server.request.path
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.server.routing.Route
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.route
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.selectAll

/**
 * Routes for the features in SELECTED_FEATURES_PLAN.md that don't belong to an existing route file:
 * feature flags (#84), pinned pages (#17) and My stats (#14). Later features add their own route functions below.
 */
internal fun quorumGuardSelected() {
    if (com.obsidianscout.db.orchestration.CockroachOrchestrator.isQuorumLost) {
        throw ApiException(HttpStatusCode.ServiceUnavailable, "Database is in read-only offline mode due to cluster quorum loss.")
    }
}

/** 404 while a feature flag is off for the caller's team, so a half-built feature stays invisible. */
internal fun requireFeature(key: String, teamNumber: Int, program: String) {
    if (!FeatureFlags.isOn(key, teamNumber, program)) throw ApiException(HttpStatusCode.NotFound, "Not found")
}

@Serializable
data class PinnedPagesDto(val pages: List<String> = emptyList())

fun Route.selectedFeatureRoutes() {
    // ---- #84 Feature flags (superadmin) ----
    route("/admin/feature-flags") {
        get {
            call.requireSuperAdmin()
            call.respond(FeatureFlags.list())
        }
        get("/overview") {
            call.requireSuperAdmin()
            call.respond(withContext(Dispatchers.IO) { FeatureFlags.overview() })
        }
        put("/{key}") {
            val session = call.requireSuperAdmin()
            quorumGuardSelected()
            val key = call.parameters["key"] ?: throw ApiException(HttpStatusCode.BadRequest, "Missing flag")
            val body = call.receive<FeatureFlagUpdateRequest>()
            val updated = try {
                FeatureFlags.update(key, body, session.username)
            } catch (e: IllegalArgumentException) {
                throw ApiException(HttpStatusCode.BadRequest, e.message ?: "Invalid flag")
            }
            call.respond(updated)
        }
    }

    // ---- #17 Pinned pages ----
    route("/user/preferences/pinned-pages") {
        get {
            val session = call.requireSession()
            if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
            call.respond(PinnedPagesDto(UserPreferenceService.pinnedPages(session.userId)))
        }
        put {
            val session = call.requireSession()
            if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
            quorumGuardSelected()
            val body = call.receive<PinnedPagesDto>()
            call.respond(PinnedPagesDto(UserPreferenceService.setPinnedPages(session, body.pages)))
        }
    }

    // ---- #14 My stats ----
    get("/user/my-stats") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
        requireFeature(FeatureFlags.MY_STATS, session.teamNumber, session.program)
        val params = call.request.queryParameters
        val eventKey = params["eventKey"]?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        val year = params["year"]?.trim()?.takeIf { it.isNotEmpty() }?.let {
            it.toIntOrNull()?.takeIf { y -> y in 1992..2100 } ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid year")
        }
        val stats = withContext(Dispatchers.IO) {
            MyStatsService.build(session.userId, session.teamNumber, session.program, eventKey, year)
        }
        call.respond(stats)
    }

    // ---- #69 Robot photo history ----
    get("/teams/{number}/photos") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
        requireFeature(FeatureFlags.ROBOT_PHOTO_HISTORY, session.teamNumber, session.program)
        val number = call.parameters["number"]?.toIntOrNull()?.takeIf { it > 0 }
            ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid team number")
        call.respond(withContext(Dispatchers.IO) { PhotoHistoryService.photosFor(session, number) })
    }
    get("/teams/photos/latest") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
        requireFeature(FeatureFlags.ROBOT_PHOTO_HISTORY, session.teamNumber, session.program)
        val teams = call.request.queryParameters["teams"].orEmpty().split(',')
            .mapNotNull { it.trim().toIntOrNull()?.takeIf { n -> n > 0 } }.distinct().take(120)
        call.respond(withContext(Dispatchers.IO) { PhotoHistoryService.latestFor(session, teams) })
    }

    // ---- #52 Pick-list comments ----
    route("/pick-list/comments") {
        get {
            val session = call.requireSession()
            if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
            requireFeature(FeatureFlags.PICK_LIST_COMMENTS, session.teamNumber, session.program)
            val params = call.request.queryParameters
            val eventKey = params["eventKey"]?.trim().orEmpty()
            val allEvents = params["allEvents"]?.toBoolean() ?: false
            if (eventKey.isEmpty() && !allEvents) throw ApiException(HttpStatusCode.BadRequest, "Missing eventKey")
            val team = params["teamNumber"]?.toIntOrNull()
            call.respond(withContext(Dispatchers.IO) { PickListCommentService.list(session, eventKey, team, allEvents) })
        }
        post {
            val session = call.requireAnalyticsOrAbove()
            requireFeature(FeatureFlags.PICK_LIST_COMMENTS, session.teamNumber, session.program)
            quorumGuardSelected()
            val body = call.receive<PickListCommentRequest>()
            val created = withContext(Dispatchers.IO) { PickListCommentService.create(session, body) }
            pickListCommentsChanged(session)
            call.respond(created)
        }
        put("/{id}") {
            val session = call.requireAnalyticsOrAbove()
            requireFeature(FeatureFlags.PICK_LIST_COMMENTS, session.teamNumber, session.program)
            quorumGuardSelected()
            val id = call.parameters["id"] ?: throw ApiException(HttpStatusCode.BadRequest, "Missing id")
            val body = call.receive<PickListCommentRequest>()
            val updated = withContext(Dispatchers.IO) { PickListCommentService.update(session, id, body) }
            pickListCommentsChanged(session)
            call.respond(updated)
        }
        delete("/{id}") {
            val session = call.requireAnalyticsOrAbove()
            requireFeature(FeatureFlags.PICK_LIST_COMMENTS, session.teamNumber, session.program)
            quorumGuardSelected()
            val id = call.parameters["id"] ?: throw ApiException(HttpStatusCode.BadRequest, "Missing id")
            withContext(Dispatchers.IO) { PickListCommentService.delete(session, id) }
            pickListCommentsChanged(session)
            call.respond(HttpStatusCode.NoContent)
        }
    }

    // ---- #76 Low-battery and low-storage warnings ----
    post("/user/device-status") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
        requireFeature(FeatureFlags.DEVICE_STATUS, session.teamNumber, session.program)
        val body = call.receive<DeviceStatusReport>()
        call.respond(withContext(Dispatchers.IO) { DeviceStatusService.report(session, body) })
    }
    get("/assignments/device-status") {
        val session = call.requireAdminOrPage("assignments")
        requireFeature(FeatureFlags.DEVICE_STATUS, session.teamNumber, session.program)
        call.respond(withContext(Dispatchers.IO) { DeviceStatusService.forTeam(session.teamNumber, session.program) })
    }

    // ---- #87 Export my data (lazy: a background job, then a notification) ----
    // Older apps downloaded straight from here.
    get("/user/export") {
        call.requireSession()
        throw ApiException(HttpStatusCode.Gone, "Exports now run in the background and notify you when they are ready. Update the app.")
    }
    post("/user/export") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
        requireFeature(FeatureFlags.USER_DATA_EXPORT, session.teamNumber, session.program)
        call.respond(withContext(Dispatchers.IO) {
            com.obsidianscout.admin.UserExportJobs.start(session.userId, session.userId, session.username, session.userId, "/config#export")
        })
    }
    get("/user/export/status") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
        call.respond(withContext(Dispatchers.IO) { com.obsidianscout.admin.UserExportJobs.status(session.userId, session.userId, session.userId) })
    }
    get("/user/export/{jobId}/download") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
        val jobId = call.parameters["jobId"] ?: throw ApiException(HttpStatusCode.BadRequest, "Missing export")
        val dl = withContext(Dispatchers.IO) { com.obsidianscout.admin.UserExportJobs.download(jobId, session.userId) }
        call.response.header(HttpHeaders.ContentDisposition, "attachment; filename=\"${dl.fileName}\"")
        call.response.header(HttpHeaders.CacheControl, "no-store")
        if (dl.bytes != null) call.respondBytes(dl.bytes, ContentType.Application.Zip)
        else call.respondFile(dl.file!!)
    }
    // ---- Debug file: the caller's team and user settings, to reproduce a problem on a test team ----
    get("/user/debug-config") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
        DebugConfigService.checkRateLimit(session.userId)
        val file = withContext(Dispatchers.IO) { DebugConfigService.build(session) }
        call.response.header(HttpHeaders.CacheControl, "no-store")
        call.respondText(JsonSupport.wireJson.encodeToString(JsonObject.serializer(), file), ContentType.Application.Json)
    }
    route("/admin/debug-config") {
        post("/preview") {
            call.requireSuperAdmin()
            val request = call.receiveDebugImport()
            call.respond(withContext(Dispatchers.IO) { DebugConfigService.preview(request.file) })
        }
        post("/import") {
            val session = call.requireSuperAdmin()
            quorumGuardSelected()
            val request = call.receiveDebugImport()
            call.respond(withContext(Dispatchers.IO) { DebugConfigService.import(session, request) })
        }
    }

    // ---- Playoff bracket and match briefing: private to the team, by page permission ----
    fun eventFor(session: com.obsidianscout.auth.UserSession, call: ApplicationCall, page: String, title: String): String {
        if (session.publicView || !com.obsidianscout.integrations.SettingsService.canAccessPage(session.teamNumber, session.program, session.role, page, session.userId)) {
            throw ApiException(HttpStatusCode.Forbidden, "Your role doesn't have access to $title")
        }
        return call.request.queryParameters["eventKey"]?.takeIf { it.isNotBlank() }
            ?: throw ApiException(HttpStatusCode.BadRequest, "Missing eventKey parameter")
    }
    get("/playoff-bracket") {
        val session = call.requireSession()
        val eventKey = eventFor(session, call, "playoff-bracket", "Playoff Bracket")
        call.respond(withContext(Dispatchers.IO) { com.obsidianscout.analytics.PlayoffBracketService.build(session, eventKey) })
    }
    get("/matches/briefing") {
        val session = call.requireSession()
        val eventKey = eventFor(session, call, "match-briefing", "Match Briefing")
        val matchKey = call.request.queryParameters["matchKey"]
        call.respond(withContext(Dispatchers.IO) { com.obsidianscout.analytics.MatchBriefingService.build(session, eventKey, matchKey) })
    }

    // ---- #21 Strength of schedule ----
    get("/matches/strength-of-schedule") {
        val session = call.requireSession()
        if (!session.publicView) {
            requireFeature(FeatureFlags.STRENGTH_OF_SCHEDULE, session.teamNumber, session.program)
        }
        if (!session.publicView && !com.obsidianscout.integrations.SettingsService.canAccessPage(session.teamNumber, session.program, session.role, "projected-rankings", session.userId)) {
            throw ApiException(HttpStatusCode.Forbidden, "Your role doesn't have access to Projected Rankings")
        }
        val eventKey = call.request.queryParameters["eventKey"]?.takeIf { it.isNotBlank() }
            ?: throw ApiException(HttpStatusCode.BadRequest, "Missing eventKey parameter")
        val source = call.request.queryParameters["source"]?.takeIf { it.isNotBlank() && it != "blend" }
        if (source != null && source.lowercase() !in setOf("scouted", "epa", "xp", "opr")) {
            throw ApiException(HttpStatusCode.BadRequest, "source must be blend, scouted, epa, xp or opr")
        }
        val teamNumber = call.request.queryParameters["teamNumber"]?.toIntOrNull()
        call.respond(withContext(Dispatchers.IO) {
            com.obsidianscout.analytics.StrengthOfScheduleService.forEvent(session, eventKey, source, teamNumber)
        })
    }
    // ---- #50 Compare events ----
    get("/events/compare") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available in public view")
        requireFeature(com.obsidianscout.config.FeatureFlags.EVENT_COMPARE, session.teamNumber, session.program)
        val keys = call.request.queryParameters["keys"] ?: throw ApiException(HttpStatusCode.BadRequest, "Missing keys parameter")
        call.respond(com.obsidianscout.analytics.EventCompareService.compare(session, keys))
    }
    // ---- #28 Planned double-scouting ----
    post("/assignments/double-scout") {
        val session = call.requireAdminOrPage("assignments")
        quorumGuardSelected()
        val req = call.receive<com.obsidianscout.scouting.DoubleScoutPlanRequest>()
        val res = withContext(Dispatchers.IO) { com.obsidianscout.scouting.DoubleScoutService.plan(session, req) }
        call.respond(res)
        if (res.created > 0) com.obsidianscout.widgets.WidgetPushService.notifyTeam(session.teamNumber, session.program, "assignments")
    }
    get("/data-validation/disagreements") {
        val session = call.requireAnalyticsOrAbove()
        val eventKey = call.request.queryParameters["eventKey"]?.takeIf { it.isNotBlank() }
            ?: throw ApiException(HttpStatusCode.BadRequest, "Missing eventKey parameter")
        call.respond(withContext(Dispatchers.IO) { com.obsidianscout.scouting.DoubleScoutService.disagreements(session, eventKey) })
    }
    post("/data-validation/resolutions") {
        val session = call.requireAnalyticsOrAbove()
        quorumGuardSelected()
        val req = call.receive<com.obsidianscout.scouting.ResolveDisagreementRequest>()
        withContext(Dispatchers.IO) { com.obsidianscout.scouting.DoubleScoutService.resolve(session, req) }
        com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("scouting"))
        call.respond(mapOf("ok" to true))
    }
    // ---- #65 Schedule import (admins, like Add Match Manually). Nothing is saved until commit. ----
    route("/matches/import") {
        post("/parse") {
            val session = call.requireAdmin()
            requireFeature(com.obsidianscout.config.FeatureFlags.SCHEDULE_IMPORT, session.teamNumber, session.program)
            val eventKey = call.request.queryParameters["eventKey"] ?: ""
            val multipart = call.receiveMultipart(formFieldLimit = com.obsidianscout.integrations.ScheduleImportService.MAX_BYTES.toLong() + 4096)
            var bytes: ByteArray? = null
            var name = ""
            while (true) {
                val part = multipart.readPart() ?: break
                if (part is io.ktor.http.content.PartData.FileItem) {
                    bytes = part.provider().toInputStream().use { com.obsidianscout.db.BackupService.readLimited(it, com.obsidianscout.integrations.ScheduleImportService.MAX_BYTES.toLong()) }
                    name = part.originalFileName ?: ""
                }
                part.release()
            }
            val file = bytes ?: throw ApiException(HttpStatusCode.BadRequest, "No file uploaded")
            call.respond(withContext(Dispatchers.IO) { com.obsidianscout.integrations.ScheduleImportService.parseFile(session, eventKey, file, name) })
        }
        post("/parse-text") {
            val session = call.requireAdmin()
            requireFeature(com.obsidianscout.config.FeatureFlags.SCHEDULE_IMPORT, session.teamNumber, session.program)
            val req = call.receive<com.obsidianscout.integrations.ImportParseTextRequest>()
            call.respond(withContext(Dispatchers.IO) { com.obsidianscout.integrations.ScheduleImportService.parseText(session, req) })
        }
        post("/check") {
            val session = call.requireAdmin()
            requireFeature(com.obsidianscout.config.FeatureFlags.SCHEDULE_IMPORT, session.teamNumber, session.program)
            val req = call.receive<com.obsidianscout.integrations.ImportCheckRequest>()
            call.respond(withContext(Dispatchers.IO) { com.obsidianscout.integrations.ScheduleImportService.recheck(session, req) })
        }
        post("/commit") {
            val session = call.requireAdmin()
            requireFeature(com.obsidianscout.config.FeatureFlags.SCHEDULE_IMPORT, session.teamNumber, session.program)
            quorumGuardSelected()
            val req = call.receive<com.obsidianscout.integrations.ImportCommitRequest>()
            val res = withContext(Dispatchers.IO) { com.obsidianscout.integrations.ScheduleImportService.commit(session, req) }
            com.obsidianscout.cache.RedisCache.bumpEventVersion(req.eventKey.lowercase().trim())
            com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("schedule", "rankings"))
            call.respond(res)
        }
    }
    // ---- #98 Season rollover wizard (admins) ----
    route("/admin/season-rollover") {
        get {
            val session = call.requireAdmin()
            requireFeature(com.obsidianscout.config.FeatureFlags.SEASON_ROLLOVER, session.teamNumber, session.program)
            call.respond(withContext(Dispatchers.IO) { com.obsidianscout.admin.SeasonRolloverService.summary(session) })
        }
        post {
            val session = call.requireAdmin()
            requireFeature(com.obsidianscout.config.FeatureFlags.SEASON_ROLLOVER, session.teamNumber, session.program)
            quorumGuardSelected()
            val req = call.receive<com.obsidianscout.admin.RolloverRequest>()
            val res = withContext(Dispatchers.IO) { com.obsidianscout.admin.SeasonRolloverService.run(session, req) }
            com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("schedule", "scouting"))
            call.respond(res)
        }
        // Undo stays reachable with the flag off, so a rollover can still be reversed after the wizard is hidden.
        post("/undo") {
            val session = call.requireAdmin()
            quorumGuardSelected()
            val res = withContext(Dispatchers.IO) { com.obsidianscout.admin.SeasonRolloverService.undo(session) }
            com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("schedule", "scouting"))
            call.respond(res)
        }
    }
    // ---- #42 Defense target suggestions ----
    get("/matches/defense-plan") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available in public view")
        requireFeature(com.obsidianscout.config.FeatureFlags.DEFENSE_PLAN, session.teamNumber, session.program)
        val matchKey = call.request.queryParameters["matchKey"]?.takeIf { it.isNotBlank() }
            ?: throw ApiException(HttpStatusCode.BadRequest, "Missing matchKey parameter")
        val alliance = call.request.queryParameters["alliance"]
        call.respond(withContext(Dispatchers.IO) { com.obsidianscout.analytics.DefenseService.plan(session, matchKey, alliance) })
    }
    post("/admin/users/{id}/export") {
        val session = call.requireAdmin()
        requireFeature(FeatureFlags.USER_DATA_EXPORT, session.teamNumber, session.program)
        val target = adminExportTarget(call.parameters["id"], session)
        val targetId = target[com.obsidianscout.db.Users.id].value.toString()
        val username = target[com.obsidianscout.db.Users.username]
        val status = withContext(Dispatchers.IO) {
            com.obsidianscout.admin.UserExportJobs.start(session.userId, targetId, username, "admin:$targetId", "/users")
        }
        com.obsidianscout.security.SecurityEvents.emit(
            com.obsidianscout.security.SecurityEvent(
                type = com.obsidianscout.security.SecurityEventType.ADMIN_ACTION,
                ip = call.request.origin.remoteHost,
                userId = session.userId,
                username = session.username,
                teamNumber = session.teamNumber,
                method = "POST",
                path = call.request.path(),
                role = session.role.name,
                details = "Exported the data of user $username (#87)"
            )
        )
        call.respond(status)
    }
    get("/admin/users/{id}/export/status") {
        val session = call.requireAdmin()
        val target = adminExportTarget(call.parameters["id"], session)
        val targetId = target[com.obsidianscout.db.Users.id].value.toString()
        call.respond(withContext(Dispatchers.IO) { com.obsidianscout.admin.UserExportJobs.status(session.userId, targetId, "admin:$targetId") })
    }
}

/** Reads a debug file upload, refusing one over the size limit before it is held in memory. */
private suspend fun ApplicationCall.receiveDebugImport(): DebugImportRequest {
    val declared = request.headers[HttpHeaders.ContentLength]?.toLongOrNull()
        ?: throw ApiException(HttpStatusCode.LengthRequired, "Content-Length is required")
    if (declared > DebugConfigService.MAX_IMPORT_BYTES) throw ApiException(HttpStatusCode.PayloadTooLarge, "This debug file is too large")
    return try {
        JsonSupport.json.decodeFromString(DebugImportRequest.serializer(), receiveText())
    } catch (e: IllegalArgumentException) {
        throw ApiException(HttpStatusCode.BadRequest, "This isn't a valid debug file")
    }
}

/** The member an admin may export: team admins only their own team's members; superadmins anyone. */
private suspend fun adminExportTarget(targetId: String?, session: com.obsidianscout.auth.UserSession): org.jetbrains.exposed.v1.core.ResultRow {
    if (targetId == null) throw ApiException(HttpStatusCode.BadRequest, "Missing user")
    val target = withContext(Dispatchers.IO) {
        com.obsidianscout.db.readTransaction {
            runCatching { java.util.UUID.fromString(targetId) }.getOrNull()?.let { uuid ->
                com.obsidianscout.db.Users.selectAll().where { com.obsidianscout.db.Users.id eq uuid }.firstOrNull()
            }
        }
    } ?: throw ApiException(HttpStatusCode.NotFound, "User not found")
    val sameTeam = target[com.obsidianscout.db.Users.teamNumber] == session.teamNumber &&
        target[com.obsidianscout.db.Users.program] == session.program
    if (!sameTeam && session.role != com.obsidianscout.auth.UserRole.SUPERADMIN) {
        throw ApiException(HttpStatusCode.Forbidden, "That user is on another team")
    }
    return target
}

/** Pick list, Alliance Selection and Team pages reload comments live (same topic as the pick lists). */
private fun pickListCommentsChanged(session: com.obsidianscout.auth.UserSession) {
    com.obsidianscout.db.NotificationWebSocketManager.invalidateTeamData(session.teamNumber, session.program, listOf("alliance-selection"))
}
