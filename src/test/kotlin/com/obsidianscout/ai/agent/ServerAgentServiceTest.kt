package com.obsidianscout.ai.agent

import com.obsidianscout.ai.ExternalAiService
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ServerAgentServiceTest {

    private val session = UserSession(
        userId = "00000000-0000-0000-0000-000000000001",
        username = "Seth Herod",
        teamNumber = 5454,
        role = UserRole.ADMIN,
        program = "FRC"
    )

    @Test
    fun geminiNativeFunctionCallingPreservesRawPartsAndEncodesFunctionResponse() {
        val rawParts = buildJsonArray {
            add(buildJsonObject {
                put("thought", true)
                put("text", "Checking users page.")
                put("thoughtSignature", "sig_xyz")
            })
            add(buildJsonObject {
                putJsonObject("functionCall") {
                    put("name", "ui_click")
                    putJsonObject("args") { put("target", "e1") }
                }
            })
        }
        val req = AgentTurnRequest(
            eventKey = "2026cttd",
            ourTeam = 5454,
            knownEvents = listOf("2026cttd (Cow Town ThrowDown)", "2026hop (Hopper Division)"),
            uiState = AgentUiStateDto(active = true, path = "/users", title = "Users"),
            messages = listOf(
                AgentTurnMessage(role = "user", content = "Change 5568 to analytics"),
                AgentTurnMessage(role = "assistant", rawParts = rawParts),
                AgentTurnMessage(
                    role = "tool",
                    toolResults = listOf(AgentToolResultDto(id = "gc_1", name = "ui_click", content = "SUCCESS"))
                )
            ),
            tools = listOf(
                AgentToolDecl(
                    name = "ui_click",
                    description = "Click element",
                    parameters = buildJsonObject {
                        put("type", "object")
                        put("additionalProperties", false)
                        putJsonObject("properties") {
                            putJsonObject("target") { put("type", "string") }
                        }
                    }
                )
            )
        )

        val sys = ServerAgentService.buildSystemPrompt(session, req)
        assertTrue(sys.contains("2026cttd (Cow Town ThrowDown)"))
        assertTrue(sys.contains("LIVE WEB UI CONTROL IS ACTIVE on /users"))

        val body = ServerAgentService.buildGeminiAgentBody(sys, req, ExternalAiService.geminiThinkingConfig("gemini-4-hydrogen"))
        val root = Json.parseToJsonElement(body).jsonObject
        val decl = root["tools"]!!.jsonArray[0].jsonObject["functionDeclarations"]!!.jsonArray[0].jsonObject
        assertEquals("ui_click", decl["name"]!!.jsonPrimitive.content)
        assertFalse(decl["parameters"]!!.jsonObject.containsKey("additionalProperties"))
        assertEquals("medium", root["generationConfig"]!!.jsonObject["thinkingConfig"]!!.jsonObject["thinkingLevel"]!!.jsonPrimitive.content)

        val contents = root["contents"]!!.jsonArray
        assertEquals("sig_xyz", contents[1].jsonObject["parts"]!!.jsonArray[0].jsonObject["thoughtSignature"]!!.jsonPrimitive.content)
        val fnResp = contents[2].jsonObject["parts"]!!.jsonArray[0].jsonObject["functionResponse"]!!.jsonObject
        assertEquals("ui_click", fnResp["name"]!!.jsonPrimitive.content)
        assertEquals("SUCCESS", fnResp["response"]!!.jsonObject["result"]!!.jsonPrimitive.content)
    }

    @Test
    fun parseGeminiOpenAiAndAnthropicAgentResponses() {
        val geminiPayload = """
            {
              "candidates": [{
                "content": {
                  "parts": [
                    { "thought": true, "text": "Need to click Edit.", "thoughtSignature": "sig1" },
                    { "functionCall": { "name": "ui_click", "args": { "target": "e1" } } }
                  ]
                }
              }]
            }
        """.trimIndent()
        val gRes = ServerAgentService.parseGeminiAgentResponse(geminiPayload, "gemini-4-hydrogen", "gemini")
        assertEquals("tool_calls", gRes.status)
        assertEquals("Need to click Edit.", gRes.thought)
        assertEquals("ui_click", gRes.toolCalls[0].name)
        assertEquals("e1", gRes.toolCalls[0].args["target"]!!.jsonPrimitive.content)
        assertEquals(2, gRes.rawParts!!.size)

        val openAiPayload = """
            {
              "choices": [{
                "message": {
                  "content": "",
                  "tool_calls": [{
                    "id": "call_1",
                    "type": "function",
                    "function": { "name": "scratchpad", "arguments": "{\"notes\":\"check\"}" }
                  }]
                }
              }]
            }
        """.trimIndent()
        val oRes = ServerAgentService.parseOpenAiAgentResponse(openAiPayload, "gpt-4o", "openai")
        assertEquals("tool_calls", oRes.status)
        assertEquals("call_1", oRes.toolCalls[0].id)
        assertEquals("scratchpad", oRes.toolCalls[0].name)

        val anthropicPayload = """
            {
              "content": [
                { "type": "text", "text": "All set." }
              ]
            }
        """.trimIndent()
        val aRes = ServerAgentService.parseAnthropicAgentResponse(anthropicPayload, "claude-sonnet", "anthropic")
        assertEquals("done", aRes.status)
        assertEquals("All set.", aRes.text)
    }

    @Test
    fun systemPromptIncludesSiteMapPlaybookAndElementsText() {
        val req = AgentTurnRequest(
            eventKey = "2026hop",
            ourTeam = 5454,
            uiState = AgentUiStateDto(
                active = true,
                path = "/config",
                title = "ObsidianScout | Settings",
                elementsText = "Page: /config — ObsidianScout | Settings\nVisible controls:\n  e1 [select] \"Interface Style\" = \"standard\" | options: Standard (standard), Poster (Dark) (poster-jazz)"
            )
        )
        val sys = ServerAgentService.buildSystemPrompt(session, req)
        assertTrue(sys.contains("OBSIDIANSCOUT SITE MAP"))
        assertTrue(sys.contains("/config: Personal Settings"))
        assertTrue(sys.contains("Poster (Dark)"))
        assertTrue(sys.contains("/users: User management"))
        assertTrue(sys.contains("/admin-settings: Team & Admin Settings"))
        assertTrue(sys.contains("MULTI-STEP & UI NAVIGATION PLAYBOOK"))
        assertTrue(sys.contains("e1 [select] \"Interface Style\""))
    }

    @Test
    fun appPromptLeavesOutWebsiteControl() {
        val site = ServerAgentService.buildSystemPrompt(session, AgentTurnRequest(eventKey = "2026cttd"))
        val app = ServerAgentService.buildSystemPrompt(session, AgentTurnRequest(eventKey = "2026cttd", uiControlAvailable = false))
        assertTrue("request_ui_control" in site)
        for (word in listOf("request_ui_control", "Live Web UI", "ui_navigate", "ui_wait", "ui_snapshot")) assertFalse(word in app, word)
        assertTrue("ask_user" in app)
        assertTrue("/match-planning" in app)

        val screens = ServerAgentService.buildSystemPrompt(session, AgentTurnRequest(eventKey = "2026cttd", appScreens = true))
        assertTrue("request_ui_control" in screens)
        assertTrue("control the app's own screens" in screens)
        assertFalse("control the app's own screens" in site)
    }
}
