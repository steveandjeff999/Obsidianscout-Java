package com.obsidianscout.ai

import com.obsidianscout.auth.ClusterCryptoUtils
import com.obsidianscout.auth.ClusterSecretService
import com.obsidianscout.db.UserExternalAiConfigs
import com.obsidianscout.scouting.LegalService
import com.obsidianscout.integrations.validateExternalApiBaseUrl
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import org.slf4j.LoggerFactory
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.time.Instant
import java.util.UUID

private val log = LoggerFactory.getLogger("com.obsidianscout.ai.ExternalAiService")

enum class ExternalAiWireFormat {
    OPENAI,
    ANTHROPIC,
    GEMINI
}

enum class ExternalAiProvider(
    val id: String,
    val label: String,
    val defaultBaseUrl: String,
    val defaultModel: String,
    val wireFormat: ExternalAiWireFormat
) {
    OPENAI(
        id = "openai",
        label = "OpenAI",
        defaultBaseUrl = "https://api.openai.com/v1",
        defaultModel = "gpt-4o-mini",
        wireFormat = ExternalAiWireFormat.OPENAI
    ),
    ANTHROPIC(
        id = "anthropic",
        label = "Anthropic (Claude)",
        defaultBaseUrl = "https://api.anthropic.com",
        defaultModel = "claude-sonnet-4-20250514",
        wireFormat = ExternalAiWireFormat.ANTHROPIC
    ),
    GEMINI(
        id = "gemini",
        label = "Google Gemini",
        defaultBaseUrl = "https://generativelanguage.googleapis.com/v1beta",
        defaultModel = "gemini-4-hydrogen",
        wireFormat = ExternalAiWireFormat.GEMINI
    ),
    OPENROUTER(
        id = "openrouter",
        label = "OpenRouter",
        defaultBaseUrl = "https://openrouter.ai/api/v1",
        defaultModel = "openai/gpt-4o-mini",
        wireFormat = ExternalAiWireFormat.OPENAI
    ),
    GROQ(
        id = "groq",
        label = "Groq",
        defaultBaseUrl = "https://api.groq.com/openai/v1",
        defaultModel = "llama-3.3-70b-versatile",
        wireFormat = ExternalAiWireFormat.OPENAI
    ),
    CUSTOM(
        id = "custom",
        label = "Custom (OpenAI-compatible)",
        defaultBaseUrl = "",
        defaultModel = "",
        wireFormat = ExternalAiWireFormat.OPENAI
    );

    companion object {
        fun fromId(raw: String?): ExternalAiProvider? {
            val clean = raw?.trim()?.lowercase() ?: return null
            return entries.firstOrNull { it.id == clean }
        }
    }
}

@Serializable
data class ExternalAiConfigResponse(
    val configured: Boolean,
    val provider: String = ExternalAiProvider.GEMINI.id,
    val providerLabel: String = ExternalAiProvider.GEMINI.label,
    val baseUrl: String = ExternalAiProvider.GEMINI.defaultBaseUrl,
    val model: String = ExternalAiProvider.GEMINI.defaultModel,
    val keyHint: String = "",
    val updatedAt: String? = null,
    /** The user said they are 18 or older. No outside AI key, their own or the team's, works for them without it. */
    val adultConfirmed: Boolean = false
)

@Serializable
data class AdultConfirmationRequest(val confirmed: Boolean)

@Serializable
data class ExternalAiConfigUpdateRequest(
    val provider: String,
    val baseUrl: String? = null,
    val model: String,
    val apiKey: String? = null
)

@Serializable
data class TeamAgentSettingsResponse(
    val configured: Boolean = false,
    val provider: String = ExternalAiProvider.GEMINI.id,
    val baseUrl: String = ExternalAiProvider.GEMINI.defaultBaseUrl,
    val model: String = ExternalAiProvider.GEMINI.defaultModel,
    val keyHint: String = "",
    val automationDigestEnabled: Boolean = false,
    val adultConfirmed: Boolean = false
)

@Serializable
data class TeamAgentSettingsUpdateRequest(
    val provider: String = ExternalAiProvider.GEMINI.id,
    val baseUrl: String? = null,
    val model: String = ExternalAiProvider.GEMINI.defaultModel,
    val apiKey: String? = null,
    val clearApiKey: Boolean = false,
    val automationDigestEnabled: Boolean = false
)

@Serializable
data class ExternalAiTestRequest(
    val provider: String? = null,
    val baseUrl: String? = null,
    val model: String? = null,
    val apiKey: String? = null
)

@Serializable
data class ExternalAiTestResponse(
    val ok: Boolean,
    val model: String? = null,
    val latencyMs: Long? = null,
    val error: String? = null
)

@Serializable
data class ExternalAiMessage(
    val role: String,
    val content: String = ""
)

@Serializable
data class ExternalAiChatRequest(
    val messages: List<ExternalAiMessage>,
    val maxTokens: Int = 1024,
    val temperature: Double = 0.3,
    val jsonMode: Boolean = false
)

@Serializable
data class VoiceScoutTokenResponse(val token: String, val model: String)

internal data class ResolvedExternalAiConfig(
    val provider: ExternalAiProvider,
    val baseUrl: String,
    val model: String,
    val apiKey: String
)

object ExternalAiService {

    private const val MAX_MESSAGES = 60
    private const val MAX_TOTAL_CHARS = 256_000
    private const val MAX_MODEL_LEN = 128
    private const val MAX_BASE_URL_LEN = 512
    private const val ANTHROPIC_VERSION = "2023-06-01"
    private const val HEARTBEAT_SECONDS = 5L

    private val heartbeatExecutor: java.util.concurrent.ScheduledExecutorService by lazy {
        java.util.concurrent.Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "external-ai-heartbeat").apply { isDaemon = true }
        }
    }

    private val json = Json { ignoreUnknownKeys = true }

    private val http: HttpClient by lazy {
        HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .followRedirects(HttpClient.Redirect.NEVER)
            .connectTimeout(Duration.ofSeconds(30))
            .build()
    }

    internal fun maskApiKey(key: String): String {
        val trimmed = key.trim()
        return if (trimmed.length >= 8) {
            "${trimmed.take(3)}...${trimmed.takeLast(4)}"
        } else if (trimmed.isNotEmpty()) {
            "***"
        } else {
            ""
        }
    }

    private fun encryptKey(plain: String): String {
        if (plain.isBlank()) return ""
        return ClusterCryptoUtils.encrypt(plain, ClusterSecretService.getDataEncryptionKey())
    }

    private fun decryptKey(encrypted: String): String {
        if (encrypted.isBlank()) return ""
        return ClusterCryptoUtils.decrypt(encrypted, ClusterSecretService.getDataEncryptionKey())
    }

    internal fun validateBaseUrl(
        provider: ExternalAiProvider,
        rawBaseUrl: String?,
        resolveDns: Boolean = true
    ): String {
        val raw = rawBaseUrl?.trim().orEmpty()
        if (provider == ExternalAiProvider.CUSTOM && raw.isBlank()) {
            throw IllegalArgumentException("Base URL is required for custom OpenAI-compatible providers.")
        }
        val candidate = if (raw.isBlank()) provider.defaultBaseUrl else raw
        if (candidate.length > MAX_BASE_URL_LEN) {
            throw IllegalArgumentException("Base URL is too long (max $MAX_BASE_URL_LEN characters).")
        }
        return validateExternalApiBaseUrl(
            raw = candidate,
            defaultUrl = provider.defaultBaseUrl,
            resolveDns = resolveDns
        )
    }

    internal fun validateModel(rawModel: String?): String {
        val model = rawModel?.trim().orEmpty()
        if (model.isBlank()) {
            throw IllegalArgumentException("Model name is required.")
        }
        if (model.length > MAX_MODEL_LEN) {
            throw IllegalArgumentException("Model name is too long (max $MAX_MODEL_LEN characters).")
        }
        if (model.contains("..") || !Regex("^[A-Za-z0-9._:/-]+$").matches(model)) {
            throw IllegalArgumentException("Model name contains invalid characters.")
        }
        return model
    }

    /** Outside AI services require adults, so nobody uses a key here before saying they are 18 or older. */
    private fun requireAdult(userId: UUID) {
        check(LegalService.isConfirmedAdult(userId.toString())) { LegalService.ADULT_REQUIRED }
    }

    fun getConfig(userId: UUID): ExternalAiConfigResponse {
        val adultConfirmed = LegalService.isConfirmedAdult(userId.toString())
        val row = transaction {
            UserExternalAiConfigs.selectAll()
                .where { UserExternalAiConfigs.userId eq userId }
                .firstOrNull()
        } ?: return ExternalAiConfigResponse(configured = false, adultConfirmed = adultConfirmed)

        val provider = ExternalAiProvider.fromId(row[UserExternalAiConfigs.provider]) ?: ExternalAiProvider.OPENAI
        val hasKey = row[UserExternalAiConfigs.apiKeyEnc].isNotBlank()
        return ExternalAiConfigResponse(
            configured = hasKey,
            provider = provider.id,
            providerLabel = provider.label,
            baseUrl = row[UserExternalAiConfigs.baseUrl].ifBlank { provider.defaultBaseUrl },
            model = row[UserExternalAiConfigs.model].ifBlank { provider.defaultModel },
            keyHint = row[UserExternalAiConfigs.keyHint],
            updatedAt = row[UserExternalAiConfigs.updatedAt].toString(),
            adultConfirmed = adultConfirmed
        )
    }

    fun saveConfig(
        userId: UUID,
        req: ExternalAiConfigUpdateRequest,
        resolveDns: Boolean = true
    ): ExternalAiConfigResponse {
        require(LegalService.isConfirmedAdult(userId.toString())) { LegalService.ADULT_REQUIRED }
        val provider = ExternalAiProvider.fromId(req.provider)
            ?: throw IllegalArgumentException("Unsupported AI provider '${req.provider}'.")
        val model = validateModel(req.model)
        val baseUrl = validateBaseUrl(provider, req.baseUrl, resolveDns = resolveDns)
        val incomingKey = req.apiKey?.trim().orEmpty()

        val existing = transaction {
            UserExternalAiConfigs.selectAll()
                .where { UserExternalAiConfigs.userId eq userId }
                .firstOrNull()
        }

        val apiKeyEnc: String
        val keyHint: String
        if (incomingKey.isNotEmpty()) {
            if (incomingKey.length < 6) {
                throw IllegalArgumentException("API key appears too short.")
            }
            apiKeyEnc = encryptKey(incomingKey)
            keyHint = maskApiKey(incomingKey)
        } else if (existing != null && existing[UserExternalAiConfigs.apiKeyEnc].isNotBlank()) {
            apiKeyEnc = existing[UserExternalAiConfigs.apiKeyEnc]
            keyHint = existing[UserExternalAiConfigs.keyHint]
        } else {
            throw IllegalArgumentException("API key is required.")
        }

        val now = Instant.now()
        transaction {
            if (existing == null) {
                UserExternalAiConfigs.insert {
                    it[UserExternalAiConfigs.userId] = userId
                    it[UserExternalAiConfigs.provider] = provider.id
                    it[UserExternalAiConfigs.baseUrl] = baseUrl
                    it[UserExternalAiConfigs.model] = model
                    it[UserExternalAiConfigs.apiKeyEnc] = apiKeyEnc
                    it[UserExternalAiConfigs.keyHint] = keyHint
                    it[UserExternalAiConfigs.updatedAt] = now
                }
            } else {
                UserExternalAiConfigs.update({ UserExternalAiConfigs.userId eq userId }) {
                    it[UserExternalAiConfigs.provider] = provider.id
                    it[UserExternalAiConfigs.baseUrl] = baseUrl
                    it[UserExternalAiConfigs.model] = model
                    it[UserExternalAiConfigs.apiKeyEnc] = apiKeyEnc
                    it[UserExternalAiConfigs.keyHint] = keyHint
                    it[UserExternalAiConfigs.updatedAt] = now
                }
            }
        }
        return getConfig(userId)
    }

    fun deleteConfig(userId: UUID) {
        transaction {
            UserExternalAiConfigs.deleteWhere { UserExternalAiConfigs.userId eq userId }
        }
    }

    internal fun loadResolvedConfig(userId: UUID): ResolvedExternalAiConfig {
        requireAdult(userId)
        val row = transaction {
            UserExternalAiConfigs.selectAll()
                .where { UserExternalAiConfigs.userId eq userId }
                .firstOrNull()
        } ?: throw IllegalStateException("No External AI API key is configured for your account.")

        val provider = ExternalAiProvider.fromId(row[UserExternalAiConfigs.provider]) ?: ExternalAiProvider.OPENAI
        val enc = row[UserExternalAiConfigs.apiKeyEnc]
        if (enc.isBlank()) {
            throw IllegalStateException("No External AI API key is configured for your account.")
        }
        val apiKey = runCatching { decryptKey(enc) }.getOrElse {
            throw IllegalStateException("Stored External AI API key could not be decrypted. Please re-save it in Settings.")
        }
        if (apiKey.isBlank()) {
            throw IllegalStateException("Stored External AI API key is empty. Please re-save it in Settings.")
        }
        val baseUrl = row[UserExternalAiConfigs.baseUrl].ifBlank { provider.defaultBaseUrl }
        val model = row[UserExternalAiConfigs.model].ifBlank { provider.defaultModel }
        return ResolvedExternalAiConfig(provider, baseUrl, model, apiKey)
    }

    internal fun loadTeamFallbackConfig(teamNumber: Int, program: String): ResolvedExternalAiConfig? {
        if (teamNumber <= 0) return null
        val s = com.obsidianscout.integrations.SettingsService.getSettings(teamNumber, program)
        if (s.teamAiApiKeyEnc.isBlank()) return null
        val provider = ExternalAiProvider.fromId(s.teamAiProvider) ?: ExternalAiProvider.GEMINI
        val apiKey = runCatching { decryptKey(s.teamAiApiKeyEnc) }.getOrNull()?.takeIf { it.isNotBlank() } ?: return null
        val baseUrl = s.teamAiBaseUrl.ifBlank { provider.defaultBaseUrl }
        val model = s.teamAiModel.ifBlank { provider.defaultModel }
        return ResolvedExternalAiConfig(provider, baseUrl, model, apiKey)
    }

    internal fun loadResolvedConfigWithTeamFallback(userId: UUID, teamNumber: Int, program: String): ResolvedExternalAiConfig {
        requireAdult(userId)
        return runCatching { loadResolvedConfig(userId) }.getOrElse { userErr ->
            loadTeamFallbackConfig(teamNumber, program) ?: throw userErr
        }
    }

    const val VOICE_SCOUT_MODEL = "gemini-live-1"
    private const val GEMINI_ALPHA_BASE = "https://generativelanguage.googleapis.com/v1alpha"

    /**
     * Mints a short-lived, single-use Gemini Live token so the browser can open the realtime
     * socket without ever seeing the stored API key.
     */
    fun createVoiceScoutToken(userId: UUID, teamNumber: Int, program: String): VoiceScoutTokenResponse {
        val config = loadResolvedConfigWithTeamFallback(userId, teamNumber, program)
        if (config.provider != ExternalAiProvider.GEMINI) {
            throw IllegalArgumentException("Voice scouting requires a Google Gemini API key in the External AI API settings.")
        }
        val now = Instant.now()
        val body = buildJsonObject {
            put("uses", 1)
            put("expireTime", now.plusSeconds(30 * 60).toString())
            put("newSessionExpireTime", now.plusSeconds(60).toString())
        }.toString()
        val resp = executePost("$GEMINI_ALPHA_BASE/auth_tokens", body, geminiHeaders(config), 30)
        val text = resp.body().use { it.readBytes().toString(StandardCharsets.UTF_8) }
        if (resp.statusCode() !in 200..299) {
            throw IllegalStateException(extractUpstreamError(resp.statusCode(), text))
        }
        val name = runCatching { json.parseToJsonElement(text).jsonObject["name"]?.jsonPrimitive?.contentOrNull }.getOrNull()
        if (name.isNullOrBlank()) throw IllegalStateException("Could not create a voice session token.")
        return VoiceScoutTokenResponse(token = name, model = VOICE_SCOUT_MODEL)
    }

    fun getTeamAgentSettings(userId: String, teamNumber: Int, program: String): TeamAgentSettingsResponse {
        val s = com.obsidianscout.integrations.SettingsService.getSettings(teamNumber, program)
        val provider = ExternalAiProvider.fromId(s.teamAiProvider) ?: ExternalAiProvider.GEMINI
        return TeamAgentSettingsResponse(
            configured = s.teamAiApiKeyEnc.isNotBlank(),
            provider = provider.id,
            baseUrl = s.teamAiBaseUrl.ifBlank { provider.defaultBaseUrl },
            model = s.teamAiModel.ifBlank { provider.defaultModel },
            keyHint = s.teamAiKeyHint,
            automationDigestEnabled = s.automationDigestEnabled,
            adultConfirmed = LegalService.isConfirmedAdult(userId)
        )
    }

    fun updateTeamAgentSettings(userId: String, teamNumber: Int, program: String, req: TeamAgentSettingsUpdateRequest): TeamAgentSettingsResponse {
        val provider = ExternalAiProvider.fromId(req.provider) ?: throw IllegalArgumentException("Unsupported AI provider.")
        val baseUrl = validateBaseUrl(provider, req.baseUrl)
        val model = validateModel(req.model)
        val rawKey = req.apiKey?.trim().orEmpty()
        if (rawKey.isNotBlank() && rawKey.length < 6) {
            throw IllegalArgumentException("API key looks too short.")
        }
        require(rawKey.isBlank() || req.clearApiKey || LegalService.isConfirmedAdult(userId)) { LegalService.ADULT_REQUIRED }
        val newEnc = if (rawKey.isNotBlank()) encryptKey(rawKey) else null
        val newHint = if (rawKey.isNotBlank()) maskApiKey(rawKey) else null
        com.obsidianscout.integrations.SettingsService.updateTeamAgentSettings(teamNumber, program) { cur ->
            val (enc, hint) = when {
                req.clearApiKey -> "" to ""
                newEnc != null && newHint != null -> newEnc to newHint
                else -> cur.teamAiApiKeyEnc to cur.teamAiKeyHint
            }
            cur.copy(
                teamAiProvider = provider.id,
                teamAiBaseUrl = baseUrl,
                teamAiModel = model,
                teamAiApiKeyEnc = enc,
                teamAiKeyHint = hint,
                automationDigestEnabled = req.automationDigestEnabled
            )
        }
        return getTeamAgentSettings(userId, teamNumber, program)
    }

    fun testConfig(
        userId: UUID,
        req: ExternalAiTestRequest?,
        resolveDns: Boolean = true
    ): ExternalAiTestResponse {
        if (!LegalService.isConfirmedAdult(userId.toString())) return ExternalAiTestResponse(ok = false, error = LegalService.ADULT_REQUIRED)
        val savedRow = transaction {
            UserExternalAiConfigs.selectAll()
                .where { UserExternalAiConfigs.userId eq userId }
                .firstOrNull()
        }

        val provider = try {
            val rawProv = req?.provider?.takeIf { it.isNotBlank() } ?: savedRow?.get(UserExternalAiConfigs.provider)
            ExternalAiProvider.fromId(rawProv) ?: throw IllegalArgumentException("Unsupported AI provider.")
        } catch (e: Exception) {
            return ExternalAiTestResponse(ok = false, error = e.message ?: "Invalid provider")
        }

        val model = try {
            val rawModel = req?.model?.takeIf { it.isNotBlank() } ?: savedRow?.get(UserExternalAiConfigs.model)
            validateModel(rawModel)
        } catch (e: Exception) {
            return ExternalAiTestResponse(ok = false, error = e.message ?: "Invalid model")
        }

        val baseUrl = try {
            val rawUrl = req?.baseUrl?.takeIf { it.isNotBlank() } ?: savedRow?.get(UserExternalAiConfigs.baseUrl)
            validateBaseUrl(provider, rawUrl, resolveDns = resolveDns)
        } catch (e: Exception) {
            return ExternalAiTestResponse(ok = false, error = e.message ?: "Invalid base URL")
        }

        val apiKey = req?.apiKey?.trim()?.takeIf { it.isNotEmpty() }
            ?: savedRow?.get(UserExternalAiConfigs.apiKeyEnc)?.takeIf { it.isNotBlank() }?.let {
                runCatching { decryptKey(it) }.getOrNull()
            }.orEmpty()

        if (apiKey.isBlank()) {
            return ExternalAiTestResponse(ok = false, error = "API key is required to test the connection.")
        }

        val config = ResolvedExternalAiConfig(provider, baseUrl, model, apiKey)
        val testMessages = listOf(
            ExternalAiMessage(
                role = "user",
                content = if (provider.wireFormat == ExternalAiWireFormat.GEMINI) "ping" else "Reply with OK"
            )
        )
        val startNanos = System.nanoTime()
        return try {
            val response = sendCompletion(
                config,
                testMessages,
                maxTokens = if (provider.wireFormat == ExternalAiWireFormat.GEMINI) null else 8,
                temperature = if (provider.wireFormat == ExternalAiWireFormat.GEMINI) null else 0.0,
                stream = false,
                jsonMode = false,
                timeoutSeconds = 110
            )
            val latencyMs = (System.nanoTime() - startNanos) / 1_000_000L
            log.info("External AI test user={} provider={} model={} status={} ms={}", userId, provider.id, model, response.statusCode(), latencyMs)
            if (response.statusCode() in 200..299) {
                runCatching { response.body()?.close() }
                ExternalAiTestResponse(ok = true, model = model, latencyMs = latencyMs)
            } else {
                val errBody = response.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
                ExternalAiTestResponse(ok = false, model = model, latencyMs = latencyMs, error = extractUpstreamError(response.statusCode(), errBody))
            }
        } catch (e: Exception) {
            val latencyMs = (System.nanoTime() - startNanos) / 1_000_000L
            ExternalAiTestResponse(ok = false, model = model, latencyMs = latencyMs, error = sanitizeErrorMessage(e.message))
        }
    }

    fun streamChat(userId: UUID, req: ExternalAiChatRequest, out: OutputStream) {
        validateChatRequest(req)
        val config = loadResolvedConfig(userId)
        val maxTokens = req.maxTokens.coerceIn(1, 8192)
        val temperature = req.temperature.coerceIn(0.0, 2.0)

        val startNanos = System.nanoTime()
        // Send an SSE comment every few seconds whatever upstream is doing. Thinking models can stay silent for
        // a long time before their first token, and an idle connection gets dropped by the browser, proxies or
        // the CDN ("network error"). A failed heartbeat means the client left: close upstream to stop paying for it.
        val upstreamBody = java.util.concurrent.atomic.AtomicReference<java.io.InputStream?>(null)
        val heartbeat = heartbeatExecutor.scheduleAtFixedRate({
            try {
                writeSseComment(out, "ping")
            } catch (_: Exception) {
                runCatching { upstreamBody.get()?.close() }
                throw RuntimeException("client gone") // cancels this schedule
            }
        }, HEARTBEAT_SECONDS, HEARTBEAT_SECONDS, java.util.concurrent.TimeUnit.SECONDS)
        try {
            // Flush HTTP 200 SSE headers immediately so the browser doesn't drop the connection while waiting on upstream.
            writeSseComment(out, "connected")
            val response = sendCompletion(config, req.messages, maxTokens, temperature, stream = true, jsonMode = req.jsonMode, timeoutSeconds = 180)
            upstreamBody.set(response.body())
            val status = response.statusCode()
            if (status !in 200..299) {
                val errBody = response.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
                log.warn("External AI stream error user={} provider={} model={} status={}", userId, config.provider.id, config.model, status)
                writeSseEvent(out, buildJsonObject {
                    put("error", extractUpstreamError(status, errBody))
                }.toString())
                return
            }

            response.body().use { inputStream ->
                BufferedReader(InputStreamReader(inputStream, StandardCharsets.UTF_8)).use { reader ->
                    var line: String?
                    while (reader.readLine().also { line = it } != null) {
                        val trimmed = line!!.trim()
                        if (!trimmed.startsWith("data:")) continue
                        val payload = trimmed.removePrefix("data:").trim()
                        if (payload.isEmpty()) continue
                        if (payload == "[DONE]") {
                            writeSseEvent(out, """{"done":true}""")
            val elapsedMs = (System.nanoTime() - startNanos) / 1_000_000L
            log.info("External AI stream completed user={} provider={} model={} ms={}", userId, config.provider.id, config.model, elapsedMs)
                            return
                        }
                        when (config.provider.wireFormat) {
                            ExternalAiWireFormat.OPENAI -> {
                                val delta = parseOpenAiSseDelta(payload)
                                if (!delta.isNullOrEmpty()) {
                                    writeSseEvent(out, buildJsonObject { put("delta", delta) }.toString())
                                }
                            }
                            ExternalAiWireFormat.ANTHROPIC -> {
                                val parsed = parseAnthropicSseEvent(payload)
                                if (parsed.error != null) {
                                    writeSseEvent(out, buildJsonObject { put("error", parsed.error) }.toString())
                                    return
                                }
                                if (!parsed.delta.isNullOrEmpty()) {
                                    writeSseEvent(out, buildJsonObject { put("delta", parsed.delta) }.toString())
                                }
                                if (parsed.done) {
                                    writeSseEvent(out, """{"done":true}""")
            val elapsedMs = (System.nanoTime() - startNanos) / 1_000_000L
            log.info("External AI stream completed user={} provider={} model={} ms={}", userId, config.provider.id, config.model, elapsedMs)
                                    return
                                }
                            }
                            ExternalAiWireFormat.GEMINI -> {
                                val parsed = parseGeminiSseEvent(payload)
                                if (parsed.error != null) {
                                    writeSseEvent(out, buildJsonObject { put("error", parsed.error) }.toString())
                                    return
                                }
                                if (!parsed.delta.isNullOrEmpty()) {
                                    writeSseEvent(out, buildJsonObject { put("delta", parsed.delta) }.toString())
                                }
                            }
                        }
                    }
                }
            }
            writeSseEvent(out, """{"done":true}""")
            val elapsedMs = (System.nanoTime() - startNanos) / 1_000_000L
            log.info("External AI stream completed user={} provider={} model={} ms={}", userId, config.provider.id, config.model, elapsedMs)
        } catch (e: Exception) {
            log.warn("External AI stream failed for user={} provider={}: {}", userId, config.provider.id, sanitizeErrorMessage(e.message))
            try {
                writeSseEvent(out, buildJsonObject {
                    put("error", sanitizeErrorMessage(e.message))
                }.toString())
            } catch (_: Exception) {}
        } finally {
            heartbeat.cancel(false)
        }
    }

    private fun validateChatRequest(req: ExternalAiChatRequest) {
        if (req.messages.isEmpty()) {
            throw IllegalArgumentException("At least one message is required.")
        }
        if (req.messages.size > MAX_MESSAGES) {
            throw IllegalArgumentException("Too many messages (max $MAX_MESSAGES).")
        }
        val totalChars = req.messages.sumOf { it.content.length }
        if (totalChars > MAX_TOTAL_CHARS) {
            throw IllegalArgumentException("Prompt exceeds maximum size ($MAX_TOTAL_CHARS characters).")
        }
    }

    private fun sendCompletion(
        config: ResolvedExternalAiConfig,
        messages: List<ExternalAiMessage>,
        maxTokens: Int?,
        temperature: Double?,
        stream: Boolean,
        jsonMode: Boolean,
        timeoutSeconds: Long = 180
    ): HttpResponse<java.io.InputStream> {
        val resolvedMaxTokens = maxTokens ?: 1024
        val resolvedTemp = temperature ?: 0.3
        return when (config.provider.wireFormat) {
            ExternalAiWireFormat.OPENAI -> {
                val url = "${config.baseUrl.trimEnd('/')}/chat/completions"
                val body = buildOpenAiRequestBody(config.model, messages, resolvedMaxTokens, resolvedTemp, stream, jsonMode, useMaxCompletionTokens = false)
                val first = executePost(url, body, openAiHeaders(config), timeoutSeconds)
                if (first.statusCode() == 400) {
                    val errText = first.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
                    if (errText.contains("max_completion_tokens", ignoreCase = true)) {
                        val retryBody = buildOpenAiRequestBody(config.model, messages, resolvedMaxTokens, resolvedTemp, stream, jsonMode, useMaxCompletionTokens = true)
                        return executePost(url, retryBody, openAiHeaders(config), timeoutSeconds)
                    }
                    // Wrap already-read error text into a synthetic response stream for the caller.
                    return object : HttpResponse<java.io.InputStream> by first {
                        override fun body(): java.io.InputStream = errText.byteInputStream(StandardCharsets.UTF_8)
                    }
                }
                first
            }
            ExternalAiWireFormat.ANTHROPIC -> {
                val base = config.baseUrl.trimEnd('/')
                val url = if (base.endsWith("/v1")) "$base/messages" else "$base/v1/messages"
                val body = buildAnthropicRequestBody(config.model, messages, resolvedMaxTokens, resolvedTemp, stream)
                executePost(url, body, anthropicHeaders(config), timeoutSeconds)
            }
            ExternalAiWireFormat.GEMINI -> {
                val base = config.baseUrl.trimEnd('/').removeSuffix("/openai").trimEnd('/')
                val url = if (stream) {
                    "$base/models/${config.model}:streamGenerateContent?alt=sse"
                } else {
                    "$base/models/${config.model}:generateContent"
                }
                val thinking = geminiThinkingConfig(config.model)
                val body = buildGeminiRequestBody(messages, maxTokens, temperature, jsonMode, thinking)
                val first = executePost(url, body, geminiHeaders(config), timeoutSeconds)
                if (thinking == null || first.statusCode() != 400) return first
                // A model that doesn't take this thinking setting: retry once with the model's own default.
                val errText = first.body()?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
                if (errText.contains("thinking", ignoreCase = true)) {
                    val retryBody = buildGeminiRequestBody(messages, maxTokens, temperature, jsonMode, null)
                    return executePost(url, retryBody, geminiHeaders(config), timeoutSeconds)
                }
                object : HttpResponse<java.io.InputStream> by first {
                    override fun body(): java.io.InputStream = errText.byteInputStream(StandardCharsets.UTF_8)
                }
            }
        }
    }

    internal fun openAiHeaders(config: ResolvedExternalAiConfig): Map<String, String> {
        val headers = linkedMapOf(
            "Content-Type" to "application/json",
            "Authorization" to "Bearer ${config.apiKey}"
        )
        if (config.provider == ExternalAiProvider.OPENROUTER) {
            headers["X-Title"] = "ObsidianScout"
        }
        return headers
    }

    internal fun anthropicHeaders(config: ResolvedExternalAiConfig): Map<String, String> = mapOf(
        "Content-Type" to "application/json",
        "x-api-key" to config.apiKey,
        "anthropic-version" to ANTHROPIC_VERSION
    )

    internal fun geminiHeaders(config: ResolvedExternalAiConfig): Map<String, String> = mapOf(
        "Content-Type" to "application/json",
        "x-goog-api-key" to config.apiKey
    )

    internal fun executePost(url: String, jsonBody: String, headers: Map<String, String>, timeoutSeconds: Long = 180): HttpResponse<java.io.InputStream> {
        validateExternalApiBaseUrl(raw = url, defaultUrl = url, resolveDns = true)
        val builder = HttpRequest.newBuilder()
            .uri(URI.create(url))
            .timeout(Duration.ofSeconds(timeoutSeconds))
            .POST(HttpRequest.BodyPublishers.ofString(jsonBody, StandardCharsets.UTF_8))
        headers.forEach { (k, v) -> builder.header(k, v) }
        return http.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream())
    }

    internal fun buildOpenAiRequestBody(
        model: String,
        messages: List<ExternalAiMessage>,
        maxTokens: Int,
        temperature: Double,
        stream: Boolean,
        jsonMode: Boolean,
        useMaxCompletionTokens: Boolean = false
    ): String = buildJsonObject {
        put("model", model)
        putJsonArray("messages") {
            messages.forEach { m ->
                val normalizedRole = when (m.role.lowercase()) {
                    "system", "user", "assistant" -> m.role.lowercase()
                    else -> "user"
                }
                addJsonObject {
                    put("role", normalizedRole)
                    put("content", m.content)
                }
            }
        }
        if (useMaxCompletionTokens) {
            put("max_completion_tokens", maxTokens)
        } else {
            put("max_tokens", maxTokens)
        }
        put("temperature", temperature)
        put("stream", stream)
        if (jsonMode) {
            putJsonObject("response_format") { put("type", "json_object") }
        }
    }.toString()

    internal fun buildAnthropicRequestBody(
        model: String,
        messages: List<ExternalAiMessage>,
        maxTokens: Int,
        temperature: Double,
        stream: Boolean
    ): String {
        val systemParts = mutableListOf<String>()
        val conversation = mutableListOf<Pair<String, String>>()

        messages.forEach { m ->
            val role = m.role.lowercase()
            if (role == "system") {
                if (m.content.isNotBlank()) systemParts.add(m.content)
            } else {
                val mappedRole = if (role == "assistant") "assistant" else "user"
                if (conversation.isNotEmpty() && conversation.last().first == mappedRole) {
                    val prev = conversation.removeAt(conversation.lastIndex)
                    val merged = listOf(prev.second, m.content).filter { it.isNotBlank() }.joinToString("\n\n")
                    conversation.add(mappedRole to merged)
                } else {
                    conversation.add(mappedRole to m.content)
                }
            }
        }

        if (conversation.isEmpty() || conversation.first().first != "user") {
            conversation.add(0, "user" to "Continue.")
        }

        return buildJsonObject {
            put("model", model)
            put("max_tokens", maxTokens)
            put("temperature", temperature)
            put("stream", stream)
            val systemText = systemParts.joinToString("\n\n").trim()
            if (systemText.isNotEmpty()) {
                put("system", systemText)
            }
            putJsonArray("messages") {
                conversation.forEach { (role, content) ->
                    addJsonObject {
                        put("role", role)
                        put("content", content)
                    }
                }
            }
        }.toString()
    }

    internal fun parseOpenAiSseDelta(payload: String): String? {
        val obj = runCatching { json.parseToJsonElement(payload).jsonObject }.getOrNull() ?: return null
        val choices = obj["choices"]?.jsonArray ?: return null
        if (choices.isEmpty()) return null
        val first = choices[0].jsonObject
        val delta = first["delta"]?.jsonObject ?: return null
        return delta["content"]?.jsonPrimitive?.contentOrNull
    }

    internal data class AnthropicSseParsed(
        val delta: String? = null,
        val done: Boolean = false,
        val error: String? = null
    )

    internal fun parseAnthropicSseEvent(payload: String): AnthropicSseParsed {
        val obj = runCatching { json.parseToJsonElement(payload).jsonObject }.getOrNull()
            ?: return AnthropicSseParsed()
        val type = obj["type"]?.jsonPrimitive?.contentOrNull ?: return AnthropicSseParsed()
        return when (type) {
            "content_block_delta" -> {
                val deltaObj = obj["delta"]?.jsonObject
                val deltaType = deltaObj?.get("type")?.jsonPrimitive?.contentOrNull
                if (deltaType == "text_delta") {
                    AnthropicSseParsed(delta = deltaObj["text"]?.jsonPrimitive?.contentOrNull)
                } else {
                    AnthropicSseParsed()
                }
            }
            "message_stop" -> AnthropicSseParsed(done = true)
            "error" -> {
                val msg = obj["error"]?.jsonObject?.get("message")?.jsonPrimitive?.contentOrNull ?: "Upstream AI error"
                AnthropicSseParsed(error = sanitizeErrorMessage(msg))
            }
            else -> AnthropicSseParsed()
        }
    }

    /**
     * Keeps Gemini's thinking short. By default thinking models think at length before every reply, and the
     * assistant makes several calls per question; thinking tokens also count toward maxOutputTokens.
     * Gemini 2.5 takes a token budget (Flash can turn it off, Pro needs at least 128); later models take a
     * level. Older and Gemma models have no thinking setting.
     */
    internal fun geminiThinkingConfig(model: String): JsonObject? {
        val m = model.lowercase().removePrefix("models/")
        return when {
            m.startsWith("gemma") || m.startsWith("gemini-1") || m.startsWith("gemini-2.0") -> null
            m.startsWith("gemini-2.5") -> buildJsonObject { put("thinkingBudget", if (m.contains("pro")) 2048 else 1024) }
            else -> buildJsonObject { put("thinkingLevel", "medium") }
        }
    }

    internal fun buildGeminiRequestBody(
        messages: List<ExternalAiMessage>,
        maxTokens: Int?,
        temperature: Double?,
        jsonMode: Boolean,
        thinkingConfig: JsonObject? = null
    ): String {
        val systemParts = mutableListOf<String>()
        val conversation = mutableListOf<Pair<String, String>>()

        messages.forEach { m ->
            val role = m.role.lowercase()
            if (role == "system") {
                if (m.content.isNotBlank()) systemParts.add(m.content)
            } else {
                val mappedRole = if (role == "assistant" || role == "model") "model" else "user"
                if (conversation.isNotEmpty() && conversation.last().first == mappedRole) {
                    val prev = conversation.removeAt(conversation.lastIndex)
                    val merged = listOf(prev.second, m.content).filter { it.isNotBlank() }.joinToString("\n\n")
                    conversation.add(mappedRole to merged)
                } else {
                    conversation.add(mappedRole to m.content)
                }
            }
        }

        if (conversation.isEmpty()) {
            conversation.add("user" to "Continue.")
        }

        return buildJsonObject {
            val systemText = systemParts.joinToString("\n\n").trim()
            if (systemText.isNotEmpty()) {
                putJsonObject("systemInstruction") {
                    putJsonArray("parts") {
                        addJsonObject { put("text", systemText) }
                    }
                }
            }
            putJsonArray("contents") {
                conversation.forEach { (role, content) ->
                    addJsonObject {
                        put("role", role)
                        putJsonArray("parts") {
                            addJsonObject { put("text", content) }
                        }
                    }
                }
            }
            if (maxTokens != null || temperature != null || jsonMode || thinkingConfig != null) {
                putJsonObject("generationConfig") {
                    if (maxTokens != null) put("maxOutputTokens", maxTokens)
                    if (temperature != null) put("temperature", temperature)
                    if (jsonMode) {
                        put("responseMimeType", "application/json")
                    }
                    if (thinkingConfig != null) put("thinkingConfig", thinkingConfig)
                }
            }
        }.toString()
    }

    internal data class GeminiSseParsed(
        val delta: String? = null,
        val error: String? = null
    )

    internal fun parseGeminiSseEvent(payload: String): GeminiSseParsed {
        val obj = runCatching { json.parseToJsonElement(payload).jsonObject }.getOrNull()
            ?: return GeminiSseParsed()
        val errObj = obj["error"]?.jsonObject
        if (errObj != null) {
            val msg = errObj["message"]?.jsonPrimitive?.contentOrNull ?: "Upstream Gemini error"
            return GeminiSseParsed(error = sanitizeErrorMessage(msg))
        }
        val candidates = obj["candidates"]?.jsonArray ?: return GeminiSseParsed()
        if (candidates.isEmpty()) return GeminiSseParsed()
        val parts = candidates[0].jsonObject["content"]?.jsonObject?.get("parts")?.jsonArray
            ?: return GeminiSseParsed()
        val sb = StringBuilder()
        for (p in parts) {
            val partObj = p.jsonObject
            if (partObj["thought"]?.jsonPrimitive?.booleanOrNull == true) continue
            val txt = partObj["text"]?.jsonPrimitive?.contentOrNull
            if (!txt.isNullOrEmpty()) sb.append(txt)
        }
        return GeminiSseParsed(delta = sb.toString().takeIf { it.isNotEmpty() })
    }

    internal fun parseGeminiSseDelta(payload: String): String? = parseGeminiSseEvent(payload).delta

    internal fun extractUpstreamError(status: Int, body: String): String {
        val parsed = runCatching { json.parseToJsonElement(body).jsonObject }.getOrNull()
        val msg = parsed?.let { root ->
            (root["error"] as? JsonObject)?.get("message")?.jsonPrimitive?.contentOrNull
                ?: root["message"]?.jsonPrimitive?.contentOrNull
                ?: root["error"]?.jsonPrimitive?.contentOrNull
        }
        val clean = sanitizeErrorMessage(msg ?: body.take(240))
        return if (clean.isNotBlank()) "Provider returned HTTP $status: $clean" else "Provider returned HTTP $status."
    }

    private fun sanitizeErrorMessage(msg: String?): String {
        if (msg.isNullOrBlank()) return "External AI request failed."
        // Redact anything resembling an API key (sk-..., AIza..., AQ...., Bearer ..., x-goog-api-key)
        return msg
            .replace(Regex("Bearer\\s+\\S+", RegexOption.IGNORE_CASE), "Bearer [REDACTED]")
            .replace(Regex("x-goog-api-key\\s*[:=]\\s*\\S+", RegexOption.IGNORE_CASE), "x-goog-api-key: [REDACTED]")
            .replace(Regex("\\bsk-[A-Za-z0-9_-]{8,}"), "sk-[REDACTED]")
            .replace(Regex("\\bAIza[A-Za-z0-9_-]{8,}"), "AIza[REDACTED]")
            .replace(Regex("\\bAQ\\.[A-Za-z0-9._-]{10,}"), "AQ.[REDACTED]")
            .take(300)
    }

    // Synchronized on the stream: the heartbeat thread writes to it too.
    private fun writeSseEvent(out: OutputStream, jsonPayload: String) {
        val bytes = "data: $jsonPayload\n\n".toByteArray(StandardCharsets.UTF_8)
        synchronized(out) {
            out.write(bytes)
            out.flush()
        }
    }

    private fun writeSseComment(out: OutputStream, comment: String) {
        val bytes = ": $comment\n\n".toByteArray(StandardCharsets.UTF_8)
        synchronized(out) {
            out.write(bytes)
            out.flush()
        }
    }
}
