package com.obsidianscout.routes

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.auth.requireSession
import com.obsidianscout.calendar.AssignmentCalendar
import com.obsidianscout.calendar.CalendarFeedService
import com.obsidianscout.scouting.ScoutingAssignmentService
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.call
import io.ktor.server.plugins.origin
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.route
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import java.util.UUID

/** [shifts] is what a calendar would show now; [untimed] is how many open assignments have no time to show them at. */
@Serializable
data class CalendarStatus(val links: Int, val shifts: Int, val untimed: Int)

@Serializable
data class CalendarLink(val path: String)

private fun siteUrl(call: ApplicationCall): String {
    val origin = call.request.origin
    val scheme = call.request.headers["X-Forwarded-Proto"]?.substringBefore(',')?.trim()?.takeIf { it == "https" || it == "http" } ?: origin.scheme
    val host = call.request.headers[HttpHeaders.Host]?.takeIf { Regex("[A-Za-z0-9.:\\[\\]-]+").matches(it) } ?: origin.serverHost
    return "$scheme://$host"
}

private suspend fun respondCalendar(call: ApplicationCall, session: UserSession, disposition: String) {
    val site = siteUrl(call)
    val body = withContext(Dispatchers.IO) { AssignmentCalendar.render(ScoutingAssignmentService.getMyAssignments(session), site) }
    call.response.header(HttpHeaders.ContentDisposition, "$disposition; filename=\"scouting-shifts.ics\"")
    call.respondText(body, ContentType.parse("text/calendar; charset=utf-8"))
}

fun Route.calendarRoutes() {
    route("/calendar") {
        fun account(session: UserSession): UserSession {
            if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available")
            return session
        }
        get("/links") {
            val session = account(call.requireSession())
            call.respond(withContext(Dispatchers.IO) {
                val mine = ScoutingAssignmentService.getMyAssignments(session)
                CalendarStatus(
                    links = CalendarFeedService.count(session),
                    shifts = AssignmentCalendar.shifts(mine).size,
                    untimed = mine.count { it.status.uppercase() in setOf("PENDING", "IN_PROGRESS") && AssignmentCalendar.timeOf(it) == null }
                )
            })
        }
        post("/links") {
            val session = account(call.requireSession())
            val token = withContext(Dispatchers.IO) { CalendarFeedService.create(session) }
            call.respond(HttpStatusCode.Created, CalendarLink("/api/calendar/feed/$token.ics"))
        }
        delete("/links") {
            val session = account(call.requireSession())
            withContext(Dispatchers.IO) { CalendarFeedService.revokeForUser(UUID.fromString(session.userId)) }
            call.respond(HttpStatusCode.NoContent)
        }
        get("/download") {
            respondCalendar(call, account(call.requireSession()), "attachment")
        }
        // No sign-in: calendar apps fetch this themselves, and the token in the address is what lets them.
        get("/feed/{file}") {
            val token = call.parameters["file"].orEmpty().removeSuffix(".ics")
            val session = withContext(Dispatchers.IO) { CalendarFeedService.resolve(token) }
                ?: throw ApiException(HttpStatusCode.NotFound, "This calendar link has been turned off")
            call.response.header("X-Robots-Tag", "noindex")
            respondCalendar(call, session, "inline")
        }
    }
}
