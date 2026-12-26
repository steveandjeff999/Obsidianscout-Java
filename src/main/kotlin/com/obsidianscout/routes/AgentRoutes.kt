package com.obsidianscout.routes

import com.obsidianscout.ai.ExternalAiService
import com.obsidianscout.ai.TeamAgentSettingsUpdateRequest
import com.obsidianscout.ai.agent.AgentAutomationService
import com.obsidianscout.ai.agent.AgentProposalService
import com.obsidianscout.ai.agent.AgentTurnRequest
import com.obsidianscout.ai.agent.AssistantThreadService
import com.obsidianscout.ai.agent.CreateAutomationRequest
import com.obsidianscout.ai.agent.ServerAgentService
import com.obsidianscout.ai.agent.CreateProposalRequest
import com.obsidianscout.ai.agent.CreateThreadRequest
import com.obsidianscout.ai.agent.ReviewProposalRequest
import com.obsidianscout.ai.agent.ToggleAutomationRequest
import com.obsidianscout.ai.agent.UpdateAutomationRequest
import com.obsidianscout.ai.agent.UpdateProposalRequest
import com.obsidianscout.ai.agent.UpdateThreadRequest
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import com.obsidianscout.auth.requireAdmin
import com.obsidianscout.auth.requireSession
import com.obsidianscout.config.FeatureFlags
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondTextWriter
import io.ktor.server.routing.Route
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.route
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * `/api/agent/...`: assistant proposals (AGENT_ASSISTANT_PLAN). Every check about *what* may change lives in
 * [AgentProposalService], which mirrors the normal routes' guards for the requesting user.
 */
fun Route.agentRoutes() {
    route("/agent") {
        suspend fun ApplicationCall.agentSession(): UserSession {
            val session = requireSession()
            if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available in public view")
            requireFeature(FeatureFlags.AGENT_PROPOSALS, session.teamNumber, session.program)
            return session
        }
        fun ApplicationCall.id(): String = parameters["id"] ?: throw ApiException(HttpStatusCode.BadRequest, "Missing proposal id")

        get("/kinds") {
            val session = call.agentSession()
            call.respond(AgentProposalService.kinds(session))
        }
        get("/members") {
            val session = call.agentSession()
            call.respond(withContext(Dispatchers.IO) { AgentProposalService.members(session) })
        }
        get("/pending-count") {
            val session = call.agentSession()
            call.respond(mapOf("count" to withContext(Dispatchers.IO) { AgentProposalService.pendingCount(session) }))
        }
        post("/turn") {
            val session = call.requireSession()
            if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available in public view")
            val req = call.receive<AgentTurnRequest>()
            call.respond(withContext(Dispatchers.IO) { ServerAgentService.runTurn(session, req) })
        }
        post("/turn/stream") {
            val session = call.requireSession()
            if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available in public view")
            val req = call.receive<AgentTurnRequest>()
            call.response.header(HttpHeaders.CacheControl, "no-cache")
            call.respondTextWriter(contentType = ContentType.Text.EventStream) {
                withContext(Dispatchers.IO) {
                    try {
                        ServerAgentService.runTurnStream(session, req) { eventName, dataJson ->
                            write("event: $eventName\n")
                            write("data: $dataJson\n\n")
                            flush()
                        }
                    } catch (e: Exception) {
                        val errJson = buildJsonObject { put("error", e.message ?: "Stream error") }.toString()
                        write("event: error\n")
                        write("data: $errJson\n\n")
                        flush()
                    }
                }
            }
        }
        get("/team-settings") {
            val session = call.requireAdmin()
            call.respond(withContext(Dispatchers.IO) { ExternalAiService.getTeamAgentSettings(session.userId, session.teamNumber, session.program) })
        }
        put("/team-settings") {
            val session = call.requireAdmin()
            val req = call.receive<TeamAgentSettingsUpdateRequest>()
            val saved = try {
                withContext(Dispatchers.IO) { ExternalAiService.updateTeamAgentSettings(session.userId, session.teamNumber, session.program, req) }
            } catch (e: IllegalArgumentException) {
                throw ApiException(HttpStatusCode.BadRequest, e.message ?: "Invalid configuration")
            }
            call.respond(saved)
        }
        route("/proposals") {
            get {
                val session = call.agentSession()
                val status = call.request.queryParameters["status"]
                val mine = call.request.queryParameters["mine"] == "true"
                val limit = call.request.queryParameters["limit"]?.toIntOrNull() ?: 100
                call.respond(withContext(Dispatchers.IO) { AgentProposalService.list(session, status, mine, limit) })
            }
            post {
                val session = call.agentSession()
                val req = try {
                    call.receive<CreateProposalRequest>()
                } catch (e: Exception) {
                    throw ApiException(HttpStatusCode.BadRequest, "Invalid proposal: ${e.message?.take(200)}")
                }
                call.respond(withContext(Dispatchers.IO) { AgentProposalService.create(session, req) })
            }
            get("/{id}") {
                val session = call.agentSession()
                call.respond(withContext(Dispatchers.IO) { AgentProposalService.get(session, call.id()) })
            }
            put("/{id}") {
                val session = call.agentSession()
                val req = call.receive<UpdateProposalRequest>()
                call.respond(withContext(Dispatchers.IO) { AgentProposalService.update(session, call.id(), req) })
            }
            post("/{id}/submit") {
                val session = call.agentSession()
                call.respond(withContext(Dispatchers.IO) { AgentProposalService.submit(session, call.id()) })
            }
            post("/{id}/approve") {
                quorumGuardSelected()
                val session = call.agentSession()
                val req = runCatching { call.receive<ReviewProposalRequest>() }.getOrDefault(ReviewProposalRequest())
                call.respond(withContext(Dispatchers.IO) { AgentProposalService.approve(session, call.id(), req) })
            }
            post("/{id}/reject") {
                val session = call.agentSession()
                val req = runCatching { call.receive<ReviewProposalRequest>() }.getOrDefault(ReviewProposalRequest())
                call.respond(withContext(Dispatchers.IO) { AgentProposalService.reject(session, call.id(), req) })
            }
            post("/{id}/withdraw") {
                val session = call.agentSession()
                call.respond(withContext(Dispatchers.IO) { AgentProposalService.withdraw(session, call.id()) })
            }
        }
        route("/automations") {
            get("/triggers") {
                call.agentSession()
                call.respond(AgentAutomationService.triggerCatalog())
            }
            get {
                val session = call.agentSession()
                call.respond(withContext(Dispatchers.IO) { AgentAutomationService.list(session) })
            }
            post {
                val session = call.agentSession()
                val req = call.receive<CreateAutomationRequest>()
                call.respond(withContext(Dispatchers.IO) { AgentAutomationService.create(session, req) })
            }
            put("/{id}") {
                val session = call.agentSession()
                val req = call.receive<UpdateAutomationRequest>()
                call.respond(withContext(Dispatchers.IO) { AgentAutomationService.update(session, call.id(), req) })
            }
            delete("/{id}") {
                val session = call.agentSession()
                withContext(Dispatchers.IO) { AgentAutomationService.delete(session, call.id()) }
                call.respond(mapOf("deleted" to true))
            }
            post("/{id}/toggle") {
                val session = call.agentSession()
                val req = call.receive<ToggleAutomationRequest>()
                call.respond(withContext(Dispatchers.IO) { AgentAutomationService.toggle(session, call.id(), req.enabled) })
            }
            post("/{id}/run") {
                val session = call.agentSession()
                call.respond(withContext(Dispatchers.IO) { AgentAutomationService.runNow(session, call.id()) })
            }
            post("/{id}/dry-run") {
                val session = call.agentSession()
                call.respond(withContext(Dispatchers.IO) { AgentAutomationService.dryRunNow(session, call.id()) })
            }
            get("/{id}/runs") {
                val session = call.agentSession()
                val limit = call.request.queryParameters["limit"]?.toIntOrNull() ?: 25
                call.respond(withContext(Dispatchers.IO) { AgentAutomationService.runs(session, call.id(), limit) })
            }
        }
    }
}

/**
 * `/api/assistant/threads`: server-backed chat threads for every signed-in assistant user (cross-device sync).
 */
fun Route.assistantThreadRoutes() {
    route("/assistant/threads") {
        suspend fun ApplicationCall.threadSession(): UserSession {
            val session = requireSession()
            if (session.publicView) throw ApiException(HttpStatusCode.Forbidden, "Not available in public view")
            return session
        }
        fun ApplicationCall.id(): String = parameters["id"] ?: throw ApiException(HttpStatusCode.BadRequest, "Missing thread id")

        get {
            val session = call.threadSession()
            val eventKey = call.request.queryParameters["eventKey"]
            call.respond(withContext(Dispatchers.IO) { AssistantThreadService.list(session, eventKey) })
        }
        post {
            val session = call.threadSession()
            val req = call.receive<CreateThreadRequest>()
            call.respond(withContext(Dispatchers.IO) { AssistantThreadService.create(session, req) })
        }
        get("/{id}") {
            val session = call.threadSession()
            call.respond(withContext(Dispatchers.IO) { AssistantThreadService.get(session, call.id()) })
        }
        put("/{id}") {
            val session = call.threadSession()
            val req = call.receive<UpdateThreadRequest>()
            call.respond(withContext(Dispatchers.IO) { AssistantThreadService.update(session, call.id(), req) })
        }
        delete("/{id}") {
            val session = call.threadSession()
            withContext(Dispatchers.IO) { AssistantThreadService.delete(session, call.id()) }
            call.respond(mapOf("deleted" to true))
        }
    }
}
