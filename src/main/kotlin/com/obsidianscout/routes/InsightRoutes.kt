package com.obsidianscout.routes

import com.obsidianscout.admin.EventReadinessService
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.requireAdminOrPage
import com.obsidianscout.auth.requireSession
import com.obsidianscout.integrations.TeamSeasonService
import io.ktor.http.HttpStatusCode
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.server.routing.get

/**
 * Season-long team stats (team page) and the admins' pre-event checklist. Mounted only for signed-in users,
 * not under /api/public: season stats spend the owner team's API quota and the checklist is admin-only.
 */
fun Route.insightRoutes() {
    get("/team-season") {
        val session = call.requireSession()
        if (session.publicView) throw ApiException(HttpStatusCode.NotFound, "Not available")
        val teamNumber = call.request.queryParameters["teamNumber"]?.trim()?.toIntOrNull()
            ?.takeIf { it in 1..999_999 }
            ?: throw ApiException(HttpStatusCode.BadRequest, "Missing or invalid teamNumber")
        val year = call.request.queryParameters["year"]?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
            raw.toIntOrNull()?.takeIf { it in 1992..(java.time.Year.now().value + 1) }
                ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid year")
        }
        call.respond(TeamSeasonService.getSeason(session, teamNumber, year))
    }

    get("/event-readiness") {
        val session = call.requireAdminOrPage("admin-settings")
        call.respond(EventReadinessService.check(session))
    }
}
