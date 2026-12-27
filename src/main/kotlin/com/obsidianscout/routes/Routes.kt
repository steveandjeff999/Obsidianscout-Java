package com.obsidianscout.routes

import com.obsidianscout.config.AppConfigLoader
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.Application
import io.ktor.server.application.call
import io.ktor.server.response.respond
import io.ktor.server.response.respondBytes
import io.ktor.server.routing.get
import io.ktor.server.routing.route
import io.ktor.server.routing.routing
import io.ktor.server.routing.*
import io.ktor.server.request.path
import io.ktor.http.decodeURLPart

fun Application.configureRoutes() {
    routing {
        route("/api") {
            localAiApiRoutes()
            agentRoutes()
            assistantThreadRoutes()

            get("/version") {
                val appConfig = AppConfigLoader.load()
                call.respond(
                    VersionResponse(
                        version = appConfig.current_version,
                        executionMode = com.obsidianscout.admin.ClusterManagementService.getLocalExecutionMode(),
                        apiLevel = ApiCompat.API_LEVEL,
                        minAppApiLevel = ApiCompat.MIN_APP_API_LEVEL
                    )
                )
            }
            // Scouting photos moved out of entry JSON. The id is random (122 bits) and only appears inside entries the
            // viewer could already read, so the URL works like the base64 it replaced, including on public share links.
            get("/blobs/{id}") {
                val id = com.obsidianscout.blob.BlobService.idFromUrl("/api/blobs/" + (call.parameters["id"] ?: ""))
                    ?: return@get call.respond(HttpStatusCode.NotFound)
                val meta = com.obsidianscout.blob.BlobService.meta(id)
                if (meta == null || meta.kind !in com.obsidianscout.blob.BlobService.PUBLIC_URL_KINDS) {
                    return@get call.respond(HttpStatusCode.NotFound)
                }
                val blob = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { com.obsidianscout.blob.BlobService.get(id) }
                    ?: return@get call.respond(HttpStatusCode.NotFound)
                call.response.headers.append(HttpHeaders.CacheControl, "private, max-age=31536000, immutable")
                call.response.headers.append("X-Content-Type-Options", "nosniff")
                call.respondBytes(blob.bytes, ContentType.parse(blob.meta.contentType))
            }
            get("/health") {
                call.respond(HttpStatusCode.OK, mapOf("status" to "ok"))
            }

            adminRoutes()
            authRoutes()
            docRoutes()
            configRoutes()
            scoutingRoutes()
            analyticsRoutes()
            insightRoutes()
            eventAndMatchRoutes()
            chatRoutes()
            notificationRoutes()
            allianceRoutes()
            bannerRoutes()
            eventInfoRoutes()
            contactRoutes()
            widgetRoutes()
            calendarRoutes()
            publicDataRoutes()
            guestRoutes()
            slackRoutes()
            securityRoutes()
            selectedFeatureRoutes()

            // Any /api path no route above answers is JSON: 405 with Allow when the path exists under another method,
            // else 404. Without this, the static index.html fallback answered it with the app shell and HTTP 200.
            route("{...}") {
                val apiNode = (this as RoutingNode).parent
                handle {
                    val segments = call.request.path().removePrefix("/api").split('/').filter { it.isNotEmpty() }
                        .map { it.decodeURLPart() }
                    val allowed = apiNode?.let { allowedMethods(it, segments) }.orEmpty()
                    if (allowed.isEmpty()) {
                        call.respond(HttpStatusCode.NotFound, ErrorResponse("Not found"))
                    } else {
                        call.response.headers.append(HttpHeaders.Allow, allowed.joinToString(", ") { it.value })
                        call.respond(HttpStatusCode.MethodNotAllowed, ErrorResponse("Method not allowed"))
                    }
                }
            }
        }

        localAiModelFileRoutes()
        staticWebRoutes()
    }
}