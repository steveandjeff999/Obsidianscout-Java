package com.obsidianscout.ai.agent

import com.obsidianscout.ai.ExternalAiService
import com.obsidianscout.ai.ExternalAiWireFormat
import com.obsidianscout.ai.ResolvedExternalAiConfig
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserSession
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.slf4j.LoggerFactory
import java.nio.charset.StandardCharsets
import java.util.UUID

@Serializable
data class AgentToolDecl(
    val name: String,
    val description: String = "",
    val parameters: JsonObject? = null
)

@Serializable
data class AgentToolCallDto(
    val id: String,
    val name: String,
    val args: JsonObject = JsonObject(emptyMap())
)

@Serializable
data class AgentToolResultDto(
    val id: String,
    val name: String,
    val content: String,
    val isError: Boolean = false
)

@Serializable
data class AgentTurnMessage(
    val role: String,
    val content: String = "",
    val toolCalls: List<AgentToolCallDto> = emptyList(),
    val toolResults: List<AgentToolResultDto> = emptyList(),
    /** Exact Gemini model parts (including thoughtSignature) so multi-step function calling stays valid. */
    val rawParts: JsonArray? = null
)

@Serializable
data class AgentUiStateDto(
    val active: Boolean = false,
    val path: String = "",
    val title: String = "",
    val headings: List<String> = emptyList(),
    val elementsText: String = "",
    val elements: JsonArray? = null
)

@Serializable
data class AgentTurnRequest(
    val eventKey: String = "",
    val ourTeam: Int? = null,
    val knownEvents: List<String> = emptyList(),
    val scheduleSummary: String = "",
    val teamsSummary: String = "",
    val metrics: List<String> = emptyList(),
    val isZachary: Boolean = false,
    val statboticsOn: Boolean = false,
    val agentMode: Boolean = true,
    val noTools: Boolean = false,
    val manifest: String = "",
    val pageContext: String = "",
    val eventTimezone: String = "",
    val uiState: AgentUiStateDto? = null,
    /** False in an app that can't be controlled. */
    val uiControlAvailable: Boolean = true,
    /** True when the ui_* tools work on the app's own screens instead of the website. */
    val appScreens: Boolean = false,
    val messages: List<AgentTurnMessage> = emptyList(),
    val tools: List<AgentToolDecl> = emptyList()
)

@Serializable
data class AgentTurnResponse(
    /** "tool_calls" or "done" */
    val status: String = "done",
    val text: String = "",
    val thought: String = "",
    val toolCalls: List<AgentToolCallDto> = emptyList(),
    val rawParts: JsonArray? = null,
    val model: String = "",
    val provider: String = ""
)

/**
 * Server-side native function-calling loop turn for External API models (Gemini, OpenAI, Anthropic).
 * On-device models (Lite, Gemma 4 E2B/E4B) continue running in the web client.
 */
object ServerAgentService {
    private val log = LoggerFactory.getLogger("com.obsidianscout.ai.agent.ServerAgentService")
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }
    private const val MAX_MESSAGES = 60
    private const val MAX_TOOLS = 64
    private const val MAX_TOTAL_CHARS = 256_000
    private const val RATE_LIMIT_PER_MIN = 20
    private val turnTimestamps = java.util.concurrent.ConcurrentHashMap<String, java.util.ArrayDeque<Long>>()

    private fun enforceTurnGuardrails(session: UserSession, req: AgentTurnRequest) {
        if (req.messages.size > MAX_MESSAGES) {
            throw ApiException(HttpStatusCode.BadRequest, "Too many messages in turn (max $MAX_MESSAGES).")
        }
        if (req.tools.size > MAX_TOOLS) {
            throw ApiException(HttpStatusCode.BadRequest, "Too many tool declarations (max $MAX_TOOLS).")
        }
        var totalChars = req.scheduleSummary.length + req.teamsSummary.length + req.manifest.length +
            (req.uiState?.elementsText?.length ?: 0) + (req.uiState?.elements?.toString()?.length ?: 0)
        for (m in req.messages) {
            totalChars += m.content.length + (m.rawParts?.toString()?.length ?: 0)
            for (tc in m.toolCalls) totalChars += tc.args.toString().length
            for (tr in m.toolResults) totalChars += tr.content.length
            if (totalChars > MAX_TOTAL_CHARS) {
                throw ApiException(HttpStatusCode.BadRequest, "Agent turn payload exceeds maximum allowed size.")
            }
        }
        val now = System.currentTimeMillis()
        val cutoff = now - 60_000L
        val deque = turnTimestamps.computeIfAbsent(session.userId) { java.util.ArrayDeque() }
        synchronized(deque) {
            while (deque.isNotEmpty() && deque.peekFirst() < cutoff) {
                deque.removeFirst()
            }
            if (deque.size >= RATE_LIMIT_PER_MIN) {
                throw ApiException(HttpStatusCode.TooManyRequests, "Too many AI requests. Please wait a moment and try again.")
            }
            deque.addLast(now)
        }
    }

    fun runTurn(session: UserSession, req: AgentTurnRequest): AgentTurnResponse {
        val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
            ?: throw ApiException(HttpStatusCode.Unauthorized, "Invalid session user")
        enforceTurnGuardrails(session, req)
        val config = try {
            ExternalAiService.loadResolvedConfigWithTeamFallback(userId, session.teamNumber, session.program)
        } catch (e: IllegalStateException) {
            throw ApiException(HttpStatusCode.BadRequest, e.message ?: "External AI is not configured.")
        }
        val systemPrompt = buildSystemPrompt(session, req)
        return when (config.provider.wireFormat) {
            ExternalAiWireFormat.GEMINI -> runGeminiTurn(config, systemPrompt, req)
            ExternalAiWireFormat.OPENAI -> runOpenAiTurn(config, systemPrompt, req)
            ExternalAiWireFormat.ANTHROPIC -> runAnthropicTurn(config, systemPrompt, req)
        }
    }

    fun runTurnStream(
        session: UserSession,
        req: AgentTurnRequest,
        onEvent: (eventName: String, dataJson: String) -> Unit
    ): AgentTurnResponse {
        val userId = runCatching { UUID.fromString(session.userId) }.getOrNull()
            ?: throw ApiException(HttpStatusCode.Unauthorized, "Invalid session user")
        enforceTurnGuardrails(session, req)
        val config = try {
            ExternalAiService.loadResolvedConfigWithTeamFallback(userId, session.teamNumber, session.program)
        } catch (e: IllegalStateException) {
            throw ApiException(HttpStatusCode.BadRequest, e.message ?: "External AI is not configured.")
        }
        val systemPrompt = buildSystemPrompt(session, req)
        val result = when (config.provider.wireFormat) {
            ExternalAiWireFormat.GEMINI -> runGeminiTurnStream(config, systemPrompt, req, onEvent)
            ExternalAiWireFormat.OPENAI -> {
                onEvent("status", """{"text":"Thinking..."}""")
                val r = runOpenAiTurn(config, systemPrompt, req)
                if (r.text.isNotBlank()) onEvent("text", buildJsonObject { put("delta", r.text) }.toString())
                r
            }
            ExternalAiWireFormat.ANTHROPIC -> {
                onEvent("status", """{"text":"Thinking..."}""")
                val r = runAnthropicTurn(config, systemPrompt, req)
                if (r.text.isNotBlank()) onEvent("text", buildJsonObject { put("delta", r.text) }.toString())
                r
            }
        }
        onEvent("done", json.encodeToString(AgentTurnResponse.serializer(), result))
        return result
    }

    internal fun buildSystemPrompt(session: UserSession, req: AgentTurnRequest): String {
        val team = req.ourTeam?.toString() ?: session.teamNumber.toString()
        val persona = if (req.isZachary) {
            "You are Zachary, the friendly, witty, knowledgeable scouting assistant and autonomous agent for FIRST Robotics team $team in ObsidianScout. Be helpful and conversational with light humor, while remaining strictly accurate and grounded in tool results."
        } else {
            "You are the ObsidianScout autonomous scouting and team operations agent for FIRST Robotics team $team."
        }
        return buildList {
            add(persona)
            add("You run server-side with native function calling across scouting data, non-scouting team tools (checklists, battery tracker, match plans, shifts, pit groups, custom analytics reports, banners, share links), cross-event history, reviewed proposals, and Live Web UI Control.")
            add("")
            add("CONTEXT:")
            val eventZone = req.eventTimezone.trim().takeIf { it.isNotBlank() }?.let {
                runCatching { java.time.ZoneId.of(it) }.getOrNull()
            } ?: runCatching {
                AgentAutomationService.resolveEventTimezone(session.teamNumber, session.program, req.eventKey)
            }.getOrDefault(java.time.ZoneOffset.UTC)
            val nowInstant = java.time.Instant.now()
            val fmt = java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")
            val localNow = nowInstant.atZone(eventZone).format(fmt)
            val utcNow = nowInstant.atZone(java.time.ZoneOffset.UTC).format(fmt)
            add("- Current event: ${req.eventKey.ifBlank { "unknown" }}. Our team: $team (\"we\", \"us\", \"our\" = team $team).")
            add("- Event timezone: ${eventZone.id} (event local time now: $localNow, UTC now: $utcNow).")
            if (req.knownEvents.isNotEmpty()) {
                add("- Known events: ${req.knownEvents.take(20).joinToString(", ")}.")
            }
            if (req.scheduleSummary.isNotBlank()) add("- ${req.scheduleSummary}")
            if (req.teamsSummary.isNotBlank()) add("- ${req.teamsSummary}")
            if (req.metrics.isNotEmpty()) add("- Exact metric names: ${req.metrics.take(60).joinToString(", ")}.")
            if (req.manifest.isNotBlank()) add("- Already drawn on screen above your reply:\n${req.manifest}")
            if (req.pageContext.isNotBlank()) add("- User's current page context: ${req.pageContext.take(600)}")
            val ui = req.uiState
            if (ui != null && ui.active) {
                add("")
                add("LIVE WEB UI CONTROL IS ACTIVE on ${ui.path} (\"${ui.title}\"):")
                if (ui.elementsText.isNotBlank()) {
                    add(ui.elementsText.take(6500))
                } else {
                    if (ui.headings.isNotEmpty()) add("Headings: ${ui.headings.joinToString(" | ")}")
                    if (ui.elements != null) add("Visible interactive elements: ${ui.elements}")
                }
                add("You HAVE user permission to control this ObsidianScout page right now. Use ui_click, ui_type, ui_select, ui_navigate, ui_snapshot, ui_wait, ask_user, or close_ui_control.")
            }
            add("")
            add("OBSIDIANSCOUT SITE MAP (use exact paths for request_ui_control / ui_navigate):")
            add("- /config: Personal Settings — Color Theme (Default/Dark/Light), Interface Style (Default, Default (Old), Poster (Cream), Poster (Dark)), Site Font, Colorblind Mode, AI Assistant & External API Key, Tutorial/Zachary mode.")
            add("- /theme-editor: Custom theme color editor.")
            add("- /dashboard: Team home dashboard & quick stats.")
            add("- /users: User management (roles, passwords, approvals).")
            add("- /admin-settings: Team & Admin Settings (event code, API keys, Slack, AI agent settings, roles).")
            add("- /assignments & /my-assignments: Match & Pit scouting assignments.")
            add("- /pick-list & /alliance-selection: Ranked pick list, Do-Not-Pick, alliance board.")
            add("- /match-planning: Match strategy plans & notes.")
            add("- /match-checklist: Drive-team pre-match & on-field checklists.")
            add("- /battery-tracker: Battery inventory, status, and match pins.")
            add("- /custom-analytics: Saved custom analytics dashboards & charts.")
            add("- /all-data, /analytics, /compare, /graphs, /rankings, /qual-rankings, /team, /teams, /matches, /event-info, /data-validation, /chat, /banners, /shared-links, /agent-review, /automations, /assistant-features.")
            add("")
            add("MULTI-STEP & UI NAVIGATION PLAYBOOK:")
            add("- For multi-step requests, plan the sequence and execute tool calls step-by-step until the goal is completed and verified.")
            add("- When opening Live Web UI Control, pick the exact target start_path from the Site Map (e.g. /config for Poster (Dark) / theme / font / personal preferences; /users for user roles; /admin-settings for team settings) instead of defaulting to /dashboard.")
            add("- If a page is still loading or a control isn't visible yet, call ui_wait or ui_snapshot or ui_navigate to the right page — never give up after one snapshot.")
            add("- After changing a <select> or form field, check if there is a Save/Apply button on the page and click it if needed, then verify the updated state in the snapshot before summarizing.")
            add("- For open-ended or unusual questions, combine tools creatively (load_event, read tools, scratchpad, make_table/make_chart/make_document, propose_*, or request_ui_control) rather than refusing.")
            add("")
            add("RULES:")
            add("- Always call tools to get live data before answering. Never guess or invent statistics, match results, team abilities, or UI state.")
            add("- Use scratchpad(notes, calculations) whenever you need exact arithmetic (sums, averages, margins, percentages) or to verify multi-step facts.")
            add("- If the user names another or older event (by code like 2026cttd or by name like \"Cow Town ThrowDown\"), call load_event first, then run your data tools.")
            add("- Drafting tools (propose_*) create reviewed proposal cards (nothing changes until a person approves). When a proposal's preview shows warnings you can fix, revise it; if a proposal in history is marked APPLIED (live now), treat it as applied and share its link.")
            add("- Call ask_user(question, options) if you need clarification mid-task instead of guessing.")
            add("- When the user asks to automate something on a schedule or when any site event happens (new_matches, match_completed, our_match_upcoming, event_changed, scouting_submitted, pit_submitted, discrepancy_detected, assignment_changed, battery_updated, checklist_updated, device_low_battery, picklist_updated, match_plan_updated, chat_message, user_joined, proposal_decided, schedule, manual), call create_automation. For daily scheduled times, use trigger_type=\"schedule\", schedule_mode=\"daily_utc\", and pass schedule_times_local (e.g. [\"08:00\"] in event timezone) or schedule_times_utc, then mention both the event local time and UTC time. If they did not specify Approval vs Autonomous mode, default to 'approval' (or ask via ask_user) and share the /automations link.")
            add("- Call request_ui_control(reason, start_path) if the user asks to control or watch the web interface and it is not active yet.")
            add("- When a tool draws a table, chart, document, or proposal card, the app displays it directly above your reply: never recreate tables in markdown or list rows one by one; summarize key takeaways concisely.")
            add("- Never confuse Rank with Ranking Score (RS), and never blame a submitting account for individual scouts' notes when entries lacked an in-entry scout name.")
            add(if (req.statboticsOn) "- External metrics: Statbotics EPA, Match 13 xP, and TBA/FTC Scout OPR." else "- External metrics: Match 13 xP and TBA/FTC Scout OPR (EPA is disabled; do not mention Statbotics).")
            if (req.appScreens && req.uiControlAvailable) {
                add("- The user is in the ObsidianScout app. The ui_* tools control the app's own screens, not a website: site map paths open the matching app screen, there is no CSS or iframe, and labels can differ from the website. Personal settings (/config) are the app's Settings screen.")
                add("- App screens only list what is loaded. If something you need isn't listed, click the \"Scroll down\" or \"Scroll up\" control and read the new snapshot. For a dropdown, call ui_select with the wanted option; an error lists the choices.")
            }
        }.let { if (req.uiControlAvailable) it else withoutUiControl(it) }.joinToString("\n")
    }

    internal fun sanitizeGeminiSchema(el: JsonElement): JsonElement = when (el) {
        is JsonObject -> buildJsonObject {
            el.entries.forEach { (k, v) ->
                if (k == "additionalProperties" || k == "\$schema") return@forEach
                put(k, sanitizeGeminiSchema(v))
            }
        }
        is JsonArray -> buildJsonArray { el.forEach { add(sanitizeGeminiSchema(it)) } }
        else -> el
    }

    internal fun buildGeminiAgentBody(systemPrompt: String, req: AgentTurnRequest, thinkingConfig: JsonObject?): String {
        return buildJsonObject {
            putJsonObject("systemInstruction") {
                putJsonArray("parts") { addJsonObject { put("text", systemPrompt) } }
            }
            putJsonArray("contents") {
                req.messages.forEach { m ->
                    when (m.role.lowercase()) {
                        "assistant", "model" -> addJsonObject {
                            put("role", "model")
                            if (m.rawParts != null && m.rawParts.isNotEmpty()) {
                                put("parts", m.rawParts)
                            } else {
                                putJsonArray("parts") {
                                    if (m.content.isNotBlank()) addJsonObject { put("text", m.content) }
                                    m.toolCalls.forEach { tc ->
                                        addJsonObject {
                                            putJsonObject("functionCall") {
                                                put("name", tc.name)
                                                put("args", tc.args)
                                            }
                                        }
                                    }
                                    if (m.content.isBlank() && m.toolCalls.isEmpty()) addJsonObject { put("text", "") }
                                }
                            }
                        }
                        "tool" -> addJsonObject {
                            put("role", "user")
                            putJsonArray("parts") {
                                m.toolResults.forEach { tr ->
                                    addJsonObject {
                                        putJsonObject("functionResponse") {
                                            put("name", tr.name)
                                            putJsonObject("response") {
                                                put(if (tr.isError) "error" else "result", tr.content)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        else -> addJsonObject {
                            put("role", "user")
                            putJsonArray("parts") { addJsonObject { put("text", m.content.ifBlank { "Continue." }) } }
                        }
                    }
                }
            }
            if (!req.noTools && req.tools.isNotEmpty()) {
                putJsonArray("tools") {
                    addJsonObject {
                        putJsonArray("functionDeclarations") {
                            req.tools.forEach { tool ->
                                addJsonObject {
                                    put("name", tool.name)
                                    if (tool.description.isNotBlank()) put("description", tool.description.take(500))
                                    val params = tool.parameters
                                    if (params != null && (params["properties"] as? JsonObject)?.isNotEmpty() == true) {
                                        put("parameters", sanitizeGeminiSchema(params))
                                    } else {
                                        putJsonObject("parameters") {
                                            put("type", "object")
                                            putJsonObject("properties") {}
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            putJsonObject("generationConfig") {
                put("maxOutputTokens", 8192)
                put("temperature", 0.2)
                if (thinkingConfig != null) put("thinkingConfig", thinkingConfig)
            }
        }.toString()
    }

    internal fun parseGeminiAgentResponse(body: String, model: String = "", provider: String = "gemini"): AgentTurnResponse {
        val root = json.parseToJsonElement(body).jsonObject
        val candidate = root["candidates"]?.jsonArray?.firstOrNull()?.jsonObject
            ?: return AgentTurnResponse(status = "done", text = "", model = model, provider = provider)
        val parts = candidate["content"]?.jsonObject?.get("parts")?.jsonArray ?: JsonArray(emptyList())
        val thought = StringBuilder()
        val text = StringBuilder()
        val calls = mutableListOf<AgentToolCallDto>()
        parts.forEachIndexed { idx, el ->
            val p = el.jsonObject
            if (p["thought"]?.jsonPrimitive?.booleanOrNull == true) {
                p["text"]?.jsonPrimitive?.contentOrNull?.let { thought.append(it) }
            } else {
                p["text"]?.jsonPrimitive?.contentOrNull?.let { text.append(it) }
            }
            val fc = p["functionCall"]?.jsonObject
            if (fc != null) {
                val name = fc["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (name.isNotBlank()) {
                    val args = fc["args"] as? JsonObject ?: JsonObject(emptyMap())
                    calls += AgentToolCallDto(id = "gc_$idx", name = name, args = args)
                }
            }
        }
        return AgentTurnResponse(
            status = if (calls.isNotEmpty()) "tool_calls" else "done",
            text = text.toString().trim(),
            thought = thought.toString().trim(),
            toolCalls = calls,
            rawParts = parts,
            model = model,
            provider = provider
        )
    }

    private fun runGeminiTurn(config: ResolvedExternalAiConfig, systemPrompt: String, req: AgentTurnRequest): AgentTurnResponse {
        val base = config.baseUrl.trimEnd('/').removeSuffix("/openai").trimEnd('/')
        val url = "$base/models/${config.model}:generateContent"
        val thinking = ExternalAiService.geminiThinkingConfig(config.model)
        val body = buildGeminiAgentBody(systemPrompt, req, thinking)
        var resp = ExternalAiService.executePost(url, body, ExternalAiService.geminiHeaders(config), 180)
        var respBody = resp.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        if (thinking != null && resp.statusCode() == 400 && respBody.contains("thinking", ignoreCase = true)) {
            val retryBody = buildGeminiAgentBody(systemPrompt, req, null)
            resp = ExternalAiService.executePost(url, retryBody, ExternalAiService.geminiHeaders(config), 180)
            respBody = resp.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        }
        if (resp.statusCode() !in 200..299) {
            throw ApiException(HttpStatusCode.BadGateway, ExternalAiService.extractUpstreamError(resp.statusCode(), respBody))
        }
        return parseGeminiAgentResponse(respBody, config.model, config.provider.id)
    }

    private fun runGeminiTurnStream(
        config: ResolvedExternalAiConfig,
        systemPrompt: String,
        req: AgentTurnRequest,
        onEvent: (eventName: String, dataJson: String) -> Unit
    ): AgentTurnResponse {
        val base = config.baseUrl.trimEnd('/').removeSuffix("/openai").trimEnd('/')
        val url = "$base/models/${config.model}:streamGenerateContent?alt=sse"
        val thinking = ExternalAiService.geminiThinkingConfig(config.model)
        val body = buildGeminiAgentBody(systemPrompt, req, thinking)
        var resp = ExternalAiService.executePost(url, body, ExternalAiService.geminiHeaders(config), 180)
        if (thinking != null && resp.statusCode() == 400) {
            val errBody = resp.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (errBody.contains("thinking", ignoreCase = true)) {
                val retryBody = buildGeminiAgentBody(systemPrompt, req, null)
                resp = ExternalAiService.executePost(url, retryBody, ExternalAiService.geminiHeaders(config), 180)
            } else {
                throw ApiException(HttpStatusCode.BadGateway, ExternalAiService.extractUpstreamError(resp.statusCode(), errBody))
            }
        }
        if (resp.statusCode() !in 200..299) {
            val errBody = resp.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
            throw ApiException(HttpStatusCode.BadGateway, ExternalAiService.extractUpstreamError(resp.statusCode(), errBody))
        }

        val thought = StringBuilder()
        val text = StringBuilder()
        val calls = mutableListOf<AgentToolCallDto>()
        val allParts = mutableListOf<JsonElement>()

        resp.body().bufferedReader(StandardCharsets.UTF_8).use { reader ->
            var line: String?
            while (reader.readLine().also { line = it } != null) {
                val trimmed = line?.trim().orEmpty()
                if (!trimmed.startsWith("data:")) continue
                val payload = trimmed.removePrefix("data:").trim()
                if (payload.isBlank() || payload == "[DONE]") continue
                val chunk = runCatching { json.parseToJsonElement(payload).jsonObject }.getOrNull() ?: continue
                val parts = chunk["candidates"]?.jsonArray?.firstOrNull()?.jsonObject
                    ?.get("content")?.jsonObject?.get("parts")?.jsonArray ?: continue
                parts.forEach { el ->
                    allParts.add(el)
                    val p = el.jsonObject
                    val deltaText = p["text"]?.jsonPrimitive?.contentOrNull
                    if (deltaText != null) {
                        if (p["thought"]?.jsonPrimitive?.booleanOrNull == true) {
                            thought.append(deltaText)
                            onEvent("thought", buildJsonObject { put("delta", deltaText) }.toString())
                        } else {
                            text.append(deltaText)
                            onEvent("text", buildJsonObject { put("delta", deltaText) }.toString())
                        }
                    }
                    val fc = p["functionCall"]?.jsonObject
                    if (fc != null) {
                        val name = fc["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        if (name.isNotBlank()) {
                            val args = fc["args"] as? JsonObject ?: JsonObject(emptyMap())
                            calls += AgentToolCallDto(id = "gc_${calls.size}", name = name, args = args)
                        }
                    }
                }
            }
        }
        return AgentTurnResponse(
            status = if (calls.isNotEmpty()) "tool_calls" else "done",
            text = text.toString().trim(),
            thought = thought.toString().trim(),
            toolCalls = calls,
            rawParts = JsonArray(allParts),
            model = config.model,
            provider = config.provider.id
        )
    }

    internal fun buildOpenAiAgentBody(model: String, systemPrompt: String, req: AgentTurnRequest, useMaxCompletionTokens: Boolean): String {
        return buildJsonObject {
            put("model", model)
            put("temperature", 0.2)
            put(if (useMaxCompletionTokens) "max_completion_tokens" else "max_tokens", 4096)
            putJsonArray("messages") {
                addJsonObject {
                    put("role", "system")
                    put("content", systemPrompt)
                }
                req.messages.forEach { m ->
                    when (m.role.lowercase()) {
                        "assistant", "model" -> addJsonObject {
                            put("role", "assistant")
                            if (m.content.isNotBlank()) put("content", m.content) else put("content", "")
                            if (m.toolCalls.isNotEmpty()) {
                                putJsonArray("tool_calls") {
                                    m.toolCalls.forEach { tc ->
                                        addJsonObject {
                                            put("id", tc.id)
                                            put("type", "function")
                                            putJsonObject("function") {
                                                put("name", tc.name)
                                                put("arguments", json.encodeToString(JsonObject.serializer(), tc.args))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        "tool" -> m.toolResults.forEach { tr ->
                            addJsonObject {
                                put("role", "tool")
                                put("tool_call_id", tr.id)
                                put("content", tr.content)
                            }
                        }
                        else -> addJsonObject {
                            put("role", "user")
                            put("content", m.content)
                        }
                    }
                }
            }
            if (!req.noTools && req.tools.isNotEmpty()) {
                putJsonArray("tools") {
                    req.tools.forEach { tool ->
                        addJsonObject {
                            put("type", "function")
                            putJsonObject("function") {
                                put("name", tool.name)
                                if (tool.description.isNotBlank()) put("description", tool.description.take(500))
                                put("parameters", tool.parameters ?: buildJsonObject { put("type", "object"); putJsonObject("properties") {} })
                            }
                        }
                    }
                }
            }
        }.toString()
    }

    internal fun parseOpenAiAgentResponse(body: String, model: String = "", provider: String = "openai"): AgentTurnResponse {
        val root = json.parseToJsonElement(body).jsonObject
        val msg = root["choices"]?.jsonArray?.firstOrNull()?.jsonObject?.get("message")?.jsonObject
            ?: return AgentTurnResponse(status = "done", text = "", model = model, provider = provider)
        val text = msg["content"]?.jsonPrimitive?.contentOrNull.orEmpty().trim()
        val calls = msg["tool_calls"]?.jsonArray.orEmpty().mapIndexedNotNull { idx, el ->
            val tc = el.jsonObject
            val fn = tc["function"]?.jsonObject ?: return@mapIndexedNotNull null
            val name = fn["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
            if (name.isBlank()) return@mapIndexedNotNull null
            val rawArgs = fn["arguments"]?.jsonPrimitive?.contentOrNull ?: "{}"
            val args = runCatching { json.parseToJsonElement(rawArgs).jsonObject }.getOrDefault(JsonObject(emptyMap()))
            AgentToolCallDto(id = tc["id"]?.jsonPrimitive?.contentOrNull ?: "oa_$idx", name = name, args = args)
        }
        return AgentTurnResponse(
            status = if (calls.isNotEmpty()) "tool_calls" else "done",
            text = text,
            toolCalls = calls,
            model = model,
            provider = provider
        )
    }

    private fun runOpenAiTurn(config: ResolvedExternalAiConfig, systemPrompt: String, req: AgentTurnRequest): AgentTurnResponse {
        val url = "${config.baseUrl.trimEnd('/')}/chat/completions"
        val body = buildOpenAiAgentBody(config.model, systemPrompt, req, useMaxCompletionTokens = false)
        var resp = ExternalAiService.executePost(url, body, ExternalAiService.openAiHeaders(config), 180)
        var respBody = resp.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        if (resp.statusCode() == 400 && respBody.contains("max_completion_tokens", ignoreCase = true)) {
            val retryBody = buildOpenAiAgentBody(config.model, systemPrompt, req, useMaxCompletionTokens = true)
            resp = ExternalAiService.executePost(url, retryBody, ExternalAiService.openAiHeaders(config), 180)
            respBody = resp.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        }
        if (resp.statusCode() !in 200..299) {
            throw ApiException(HttpStatusCode.BadGateway, ExternalAiService.extractUpstreamError(resp.statusCode(), respBody))
        }
        return parseOpenAiAgentResponse(respBody, config.model, config.provider.id)
    }

    internal fun buildAnthropicAgentBody(model: String, systemPrompt: String, req: AgentTurnRequest): String {
        return buildJsonObject {
            put("model", model)
            put("max_tokens", 4096)
            put("temperature", 0.2)
            put("system", systemPrompt)
            putJsonArray("messages") {
                req.messages.forEach { m ->
                    when (m.role.lowercase()) {
                        "assistant", "model" -> addJsonObject {
                            put("role", "assistant")
                            putJsonArray("content") {
                                if (m.content.isNotBlank()) addJsonObject { put("type", "text"); put("text", m.content) }
                                m.toolCalls.forEach { tc ->
                                    addJsonObject {
                                        put("type", "tool_use")
                                        put("id", tc.id)
                                        put("name", tc.name)
                                        put("input", tc.args)
                                    }
                                }
                            }
                        }
                        "tool" -> addJsonObject {
                            put("role", "user")
                            putJsonArray("content") {
                                m.toolResults.forEach { tr ->
                                    addJsonObject {
                                        put("type", "tool_result")
                                        put("tool_use_id", tr.id)
                                        put("content", tr.content)
                                        if (tr.isError) put("is_error", true)
                                    }
                                }
                            }
                        }
                        else -> addJsonObject {
                            put("role", "user")
                            put("content", m.content)
                        }
                    }
                }
            }
            if (!req.noTools && req.tools.isNotEmpty()) {
                putJsonArray("tools") {
                    req.tools.forEach { tool ->
                        addJsonObject {
                            put("name", tool.name)
                            if (tool.description.isNotBlank()) put("description", tool.description.take(500))
                            put("input_schema", tool.parameters ?: buildJsonObject { put("type", "object"); putJsonObject("properties") {} })
                        }
                    }
                }
            }
        }.toString()
    }

    internal fun parseAnthropicAgentResponse(body: String, model: String = "", provider: String = "anthropic"): AgentTurnResponse {
        val root = json.parseToJsonElement(body).jsonObject
        val content = root["content"]?.jsonArray ?: JsonArray(emptyList())
        val text = StringBuilder()
        val calls = mutableListOf<AgentToolCallDto>()
        content.forEach { el ->
            val block = el.jsonObject
            when (block["type"]?.jsonPrimitive?.contentOrNull) {
                "text" -> block["text"]?.jsonPrimitive?.contentOrNull?.let { text.append(it) }
                "tool_use" -> {
                    val id = block["id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    val name = block["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    val input = block["input"] as? JsonObject ?: JsonObject(emptyMap())
                    if (name.isNotBlank()) calls += AgentToolCallDto(id = id.ifBlank { "ant_${calls.size}" }, name = name, args = input)
                }
            }
        }
        return AgentTurnResponse(
            status = if (calls.isNotEmpty()) "tool_calls" else "done",
            text = text.toString().trim(),
            toolCalls = calls,
            model = model,
            provider = provider
        )
    }

    private fun runAnthropicTurn(config: ResolvedExternalAiConfig, systemPrompt: String, req: AgentTurnRequest): AgentTurnResponse {
        val base = config.baseUrl.trimEnd('/')
        val url = if (base.endsWith("/v1")) "$base/messages" else "$base/v1/messages"
        val body = buildAnthropicAgentBody(config.model, systemPrompt, req)
        val resp = ExternalAiService.executePost(url, body, ExternalAiService.anthropicHeaders(config), 180)
        val respBody = resp.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        if (resp.statusCode() !in 200..299) {
            throw ApiException(HttpStatusCode.BadGateway, ExternalAiService.extractUpstreamError(resp.statusCode(), respBody))
        }
        return parseAnthropicAgentResponse(respBody, config.model, config.provider.id)
    }

    /** The same instructions for the app: it has no Live Web UI Control, so the lines about using it are left out. */
    internal fun withoutUiControl(lines: List<String>): List<String> = lines
        .filterNot { line ->
            line.startsWith("- When opening Live Web UI Control") || line.startsWith("- Call request_ui_control(") ||
                line.startsWith("- After changing a <select>") || "ui_wait" in line
        }
        .map {
            it.replace(", and Live Web UI Control.", ".")
                .replace(" (use exact paths for request_ui_control / ui_navigate):", " (for links and directions):")
                .replace("MULTI-STEP & UI NAVIGATION PLAYBOOK:", "MULTI-STEP PLAYBOOK:")
                .replace(", propose_*, or request_ui_control)", ", propose_*)")
        } + "- The user is in the ObsidianScout app. You cannot open or control pages for them; give the page name and steps instead."
}
