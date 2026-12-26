package com.obsidianscout.routes

import com.obsidianscout.ai.AdultConfirmationRequest
import com.obsidianscout.ai.ExternalAiChatRequest
import com.obsidianscout.ai.ExternalAiConfigUpdateRequest
import com.obsidianscout.ai.ExternalAiService
import com.obsidianscout.ai.ExternalAiTestRequest
import com.obsidianscout.ai.LocalAiModelPass
import com.obsidianscout.ai.LocalAiModelService
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.requireSession
import com.obsidianscout.auth.requireSuperAdmin
import com.obsidianscout.config.FeatureFlags
import io.ktor.http.ContentType
import io.ktor.http.Cookie
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.http.content.LocalFileContent
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondOutputStream
import io.ktor.server.routing.Route
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.route
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import java.util.UUID

@Serializable
data class LocalAiTierRequest(val tier: String)

@Serializable
data class LocalAiModelPassBody(val pass: String)

/** `/api/local-ai/...` and `/api/admin/local-ai/...` — mounted inside the `/api` route. */
fun Route.localAiApiRoutes() {
    route("/local-ai") {
        // Installed tiers + runtime URLs for the browser. Any signed-in user; the per-user
        // `localAiEnabled` preference only controls whether the UI uses it.
        get("/manifest") {
            val session = call.requireSession()
            requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
            call.respond(LocalAiModelService.clientManifest())
        }

        // For the app's hidden assistant page, which has no session: see LocalAiModelPass.
        post("/model-pass") {
            val session = call.requireSession()
            requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
            call.respond(LocalAiModelPassBody(LocalAiModelPass.issue()))
        }

        route("/external") {
            get {
                val session = call.requireSession()
                requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
                val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
                    ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid user ID")
                call.respond(ExternalAiService.getConfig(userId))
            }

            put {
                val session = call.requireSession()
                requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
                val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
                    ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid user ID")
                val request = call.receive<ExternalAiConfigUpdateRequest>()
                val saved = try {
                    ExternalAiService.saveConfig(userId, request)
                } catch (e: IllegalArgumentException) {
                    throw ApiException(HttpStatusCode.BadRequest, e.message ?: "Invalid configuration")
                }
                call.respond(saved)
            }

            delete {
                val session = call.requireSession()
                requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
                val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
                    ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid user ID")
                ExternalAiService.deleteConfig(userId)
                call.respond(ExternalAiService.getConfig(userId))
            }

            put("/adult") {
                val session = call.requireSession()
                requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
                val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
                    ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid user ID")
                if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Sign in first")
                com.obsidianscout.scouting.LegalService.setConfirmedAdult(session.userId, call.receive<AdultConfirmationRequest>().confirmed)
                call.respond(ExternalAiService.getConfig(userId))
            }

            post("/test") {
                val session = call.requireSession()
                requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
                val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
                    ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid user ID")
                val request = runCatching { call.receive<ExternalAiTestRequest>() }.getOrNull()
                val result = withContext(Dispatchers.IO) {
                    ExternalAiService.testConfig(userId, request)
                }
                call.respond(result)
            }

            post("/voice-token") {
                val session = call.requireSession()
                requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
                val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
                    ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid user ID")
                val result = try {
                    withContext(Dispatchers.IO) {
                        ExternalAiService.createVoiceScoutToken(userId, session.teamNumber, session.program)
                    }
                } catch (e: IllegalArgumentException) {
                    throw ApiException(HttpStatusCode.BadRequest, e.message ?: "Voice scouting unavailable")
                } catch (e: IllegalStateException) {
                    throw ApiException(HttpStatusCode.BadRequest, e.message ?: "Voice scouting unavailable")
                }
                call.respond(result)
            }

            post("/chat") {
                val session = call.requireSession()
                requireFeature(FeatureFlags.LOCAL_AI, session.teamNumber, session.program)
                val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
                    ?: throw ApiException(HttpStatusCode.BadRequest, "Invalid user ID")
                val request = try {
                    call.receive<ExternalAiChatRequest>()
                } catch (e: Exception) {
                    throw ApiException(HttpStatusCode.BadRequest, e.message ?: "Invalid chat request")
                }
                if (request.messages.isEmpty()) {
                    throw ApiException(HttpStatusCode.BadRequest, "At least one message is required")
                }
                // Before the stream starts, so the reason reaches the user as a normal error.
                if (!com.obsidianscout.scouting.LegalService.isConfirmedAdult(session.userId)) {
                    throw ApiException(HttpStatusCode.Forbidden, com.obsidianscout.scouting.LegalService.ADULT_REQUIRED)
                }
                call.response.header(HttpHeaders.CacheControl, "no-cache")
                call.response.header("X-Accel-Buffering", "no")
                call.respondOutputStream(ContentType.Text.EventStream) {
                    withContext(Dispatchers.IO) {
                        ExternalAiService.streamChat(userId, request, this@respondOutputStream)
                    }
                }
            }
        }
    }

    route("/admin/local-ai") {
        get("/status") {
            call.requireSuperAdmin()
            call.respond(LocalAiModelService.adminStatus())
        }
        post("/install") {
            call.requireSuperAdmin()
            val request = call.receive<LocalAiTierRequest>()
            if (LocalAiModelService.tier(request.tier) == null) {
                throw ApiException(HttpStatusCode.BadRequest, "Unknown model tier")
            }
            val started = LocalAiModelService.startInstall(request.tier)
            call.respond(mapOf("started" to started))
        }
        post("/cancel") {
            call.requireSuperAdmin()
            val request = call.receive<LocalAiTierRequest>()
            call.respond(mapOf("cancelled" to LocalAiModelService.cancelInstall(request.tier)))
        }
        delete("/{tier}") {
            call.requireSuperAdmin()
            val tier = call.parameters["tier"] ?: throw ApiException(HttpStatusCode.BadRequest, "Missing tier")
            if (LocalAiModelService.tier(tier) == null) {
                throw ApiException(HttpStatusCode.BadRequest, "Unknown model tier")
            }
            LocalAiModelService.deleteTier(tier)
            call.respond(LocalAiModelService.adminStatus())
        }
    }
}

/** `/models/...`: model weights and inference runtimes, served from disk (never bundled in the app). */
fun Route.localAiModelFileRoutes() {
    route("/models") {
        // Trades a pass for a cookie the browser only sends to /models/.
        post("/pass") {
            val pass = runCatching { call.receive<LocalAiModelPassBody>() }.getOrNull()?.pass
            if (!LocalAiModelPass.isValid(pass)) throw ApiException(HttpStatusCode.Forbidden, "This model pass is not valid.")
            call.response.cookies.append(
                Cookie(
                    name = LocalAiModelPass.COOKIE,
                    value = pass!!,
                    maxAge = LocalAiModelPass.LIFETIME_SECONDS,
                    path = "/models/",
                    httpOnly = true,
                    secure = call.request.local.scheme.equals("https", ignoreCase = true) ||
                        call.request.headers["X-Forwarded-Proto"]?.equals("https", ignoreCase = true) == true,
                    extensions = mapOf("SameSite" to "Strict")
                )
            )
            call.respond(HttpStatusCode.NoContent)
        }

        get("{segments...}") {
            // Signed-in users only, so the multi-GB files can't be hotlinked.
            if (!LocalAiModelPass.isValid(call.request.cookies[LocalAiModelPass.COOKIE])) call.requireSession()
            val segments = call.parameters.getAll("segments") ?: emptyList()
            val file = LocalAiModelService.resolveServedFile(segments)
                ?: throw ApiException(HttpStatusCode.NotFound, "Not found")
            call.respond(LocalFileContent(file, ContentType.parse(LocalAiModelService.contentTypeFor(file))))
        }
    }
}
