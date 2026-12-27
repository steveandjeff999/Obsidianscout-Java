package com.obsidianscout.admin

import com.obsidianscout.ai.ExternalAiService
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.blob.BlobService
import com.obsidianscout.config.AppConfigLoader
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.GamepadProfileDTO
import com.obsidianscout.config.GamepadProfileService
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.db.AppSettings
import com.obsidianscout.db.PitScoutingEntries
import com.obsidianscout.db.QualitativeScoutingEntries
import com.obsidianscout.db.ScoutingEntries
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import com.obsidianscout.integrations.ApiKeys
import com.obsidianscout.integrations.ApiSettings
import com.obsidianscout.integrations.AssignmentShift
import com.obsidianscout.integrations.PitScoutGroup
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.integrations.SharedApiKeyService
import com.obsidianscout.integrations.SyncScheduler
import com.obsidianscout.integrations.validateExternalApiBaseUrl
import com.obsidianscout.routes.ApiCompat
import com.obsidianscout.scouting.AllianceService
import com.obsidianscout.scouting.ImageMetadataStripper
import com.obsidianscout.scouting.UserPreferenceService
import com.obsidianscout.slack.SlackIntegrationService
import com.obsidianscout.slack.SlackPreference
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.select
import org.jetbrains.exposed.v1.jdbc.selectAll
import java.net.URI
import java.time.Instant
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

@Serializable
data class DebugImportRequest(
    val file: JsonObject,
    val teamNumber: Int = 0,
    val username: String = "",
    val password: String = ""
)

@Serializable
data class DebugFormSummary(val kind: String, val title: String, val fields: Int, val source: String)

/** What a debug file holds, and what loading it here would not reproduce. */
@Serializable
data class DebugImportPreview(
    val source: String,
    val createdAt: String,
    val teamNumber: Int?,
    val program: String,
    val username: String,
    val role: String,
    val eventKey: String,
    val fileServerVersion: String,
    val thisServerVersion: String,
    val forms: List<DebugFormSummary>,
    val images: Int,
    val gamepadProfiles: Int,
    val keySources: Map<String, String>,
    /** Feature flags that were on for them and are off here for a new team. */
    val flagsOnlyThere: List<String>,
    /** Feature flags that were off for them and are on here. */
    val flagsOnlyHere: List<String>,
    val inAlliance: Boolean,
    val problems: List<String>,
    val warnings: List<String>,
    val suggestedTeamNumber: Int
)

@Serializable
data class DebugImportResult(
    val teamNumber: Int,
    val program: String,
    val username: String,
    val role: String,
    val warnings: List<String>
)

/**
 * The debug file: one user's team and user settings, so a problem can be reproduced on a test team
 * (docs/dev/DEBUG_CONFIG_EXPORT_PLAN.md). The server fills in `server`, `team` and `user`; the site and the app each
 * add their own `device` and `client` parts.
 *
 * Everything is copied from lists of allowed fields. Nothing here may ever write a key, token, password or email.
 */
object DebugConfigService {
    const val FORMAT = "obsidianscout-debug"
    const val FORMAT_VERSION = 1
    const val MAX_IMPORT_BYTES = 40L * 1024 * 1024
    internal const val MAX_IMAGE_BYTES = 10L * 1024 * 1024
    private const val IMPORT_MARK = "debug_import"
    private const val FIRST_DEBUG_TEAM = 990001

    /** [ApiSettings] fields copied for everyone; anyone on the team can already read these. */
    internal val TEAM_FIELDS = setOf(
        "year", "eventCode", "alternateEventCode", "eventKey", "timezone", "useStatboticsEpa", "useTbaOpr",
        "useMatch13xP", "recencyBias", "chatEnabled", "matchPredictionsEnabled", "dataPublic", "dataPublicIncludeNotes",
        "scoutPages", "analyticsPages", "adminPages", "theme", "themes", "activeThemeName", "setupWizardCompleted",
        "registrationLocked", "selfRegisterRoles", "program", "statboticsBaseUrl", "match13BaseUrl",
        "assignmentReminderMinutes", "enableAssignmentPushReminders", "enableAssignmentEmailReminders",
        "pageDefaultsVersion", "scoutsSeeOwnAccuracy", "showScoutDeviceStatus", "defensePlayedField", "defendedField"
    )

    /** Copied only for people who can open those settings themselves. */
    internal val ADMIN_FIELDS = setOf("teamAiProvider", "teamAiBaseUrl", "teamAiModel", "automationDigestEnabled")
    internal val ASSIGNMENT_FIELDS = setOf("pitScoutGroups", "assignmentShifts")

    /** Never copied. The test fails when a new [ApiSettings] field is in none of these lists. */
    internal val LEFT_OUT_FIELDS = setOf(
        "apiKeys", "teamAiApiKeyEnc", "teamAiKeyHint", // secrets
        "customUserPages" // other members' access; the user's own pages are in `user`
    )
    private val URL_FIELDS = setOf("statboticsBaseUrl", "match13BaseUrl", "teamAiBaseUrl")

    /** A scouting form can carry its own API credentials, in either spelling. */
    private val FORM_SECRETS = setOf(
        "tba_key", "first_username", "first_key", "match13_key", "tbaKey", "firstUsername", "firstKey", "match13Key", "apiKeys"
    )

    private val json = JsonSupport.json
    private val blobUrl = Regex("/api/blobs/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})")
    private val shortWord = Regex("^[a-z_-]{1,16}$")

    internal enum class FormKind(val id: String) { MATCH("match"), PIT("pit"), QUALITATIVE("qualitative") }

    // ---- Rate limit ----

    private const val MAX_PER_MINUTE = 10
    private val recent = ConcurrentHashMap<String, List<Long>>()

    fun checkRateLimit(userId: String, now: Long = System.currentTimeMillis()) {
        if (recent.size > 5_000) recent.entries.removeIf { e -> e.value.none { now - it < 60_000 } }
        var allowed = false
        recent.compute(userId) { _, old ->
            val kept = old.orEmpty().filter { now - it < 60_000 }
            allowed = kept.size < MAX_PER_MINUTE
            if (allowed) kept + now else kept
        }
        if (!allowed) throw ApiException(HttpStatusCode.TooManyRequests, "Too many debug files. Wait a minute and try again.")
    }

    // ---- Export ----

    fun build(session: UserSession): JsonObject {
        val user = AuthService.getUserProfile(session.userId) ?: throw ApiException(HttpStatusCode.NotFound, "User not found")
        val problems = mutableListOf<String>()
        val team = user.teamNumber
        val program = user.program
        val own = SettingsService.getSettingsRaw(team, program)
        val effective = AllianceService.getEffectiveSettings(team, program)
        val allianceId = AllianceService.getActiveAllianceId(team, program)
        val isAdmin = user.role.isAtLeast(UserRole.ADMIN)
        val seesAssignments = isAdmin || SettingsService.canAccessPage(team, program, user.role, "assignments", user.id)

        val forms = FormKind.entries.associateWith { kind ->
            runCatching { formParts(kind, team, program) }.getOrElse {
                problems += "Could not read the ${kind.id} form"
                null
            }
        }
        val images = collectImages(forms.values.filterNotNull().joinToString("\n"), problems)

        return buildJsonObject {
            put("format", FORMAT)
            put("formatVersion", FORMAT_VERSION)
            put("createdAt", Instant.now().toString())
            put("server", buildJsonObject {
                put("from", "server")
                put("version", AppConfigLoader.load().current_version)
                put("apiLevel", ApiCompat.API_LEVEL)
                put("minAppApiLevel", ApiCompat.MIN_APP_API_LEVEL)
                put("features", strings(FeatureFlags.enabledFor(team, program)))
            })
            put("team", buildJsonObject {
                put("from", "server")
                put("number", team)
                put("program", program)
                put("settings", teamSettings(own, user.id, isAdmin, seesAssignments))
                put("effective", buildJsonObject {
                    put("year", effective.year)
                    put("eventCode", effective.eventCode)
                    put("alternateEventCode", effective.alternateEventCode)
                    put("eventKey", effective.eventKey)
                })
                put("inAlliance", allianceId != null)
                put("keySources", keySources(own.apiKeys, effective.apiKeys, program))
                if (isAdmin) put("teamAiKeySet", own.teamAiApiKeyEnc.isNotBlank())
                put("configs", buildJsonObject { forms.forEach { (kind, form) -> if (form != null) put(kind.id, form) } })
                put("images", images)
                put("gamepadProfiles", json.encodeToJsonElement(GamepadProfileService.listProfiles(team, program)))
            })
            put("user", buildJsonObject {
                put("from", "server")
                put("username", user.username)
                put("role", user.role.name)
                if (user.role == UserRole.CUSTOM) put("customPages", strings(SettingsService.customPagesFor(team, program, user.id)))
                put("hasEmail", !user.email.isNullOrBlank())
                put("hasProfilePicture", !user.profilePicture.isNullOrBlank())
                put("preferences", buildJsonObject {
                    put("notificationPreference", user.notificationPreference)
                    put("bugReportPreference", user.bugReportPreference)
                    put("nodeAlertsEnabled", user.nodeAlertsEnabled)
                    put("localAiEnabled", user.localAiEnabled)
                    put("nonScoutingToolsEnabled", user.nonScoutingToolsEnabled)
                    put("tourProgress", user.tourProgress)
                    put("pinnedPages", strings(UserPreferenceService.pinnedPages(user.id)))
                    put("slackPreference", SlackIntegrationService.preferenceOf(user.id))
                })
                val ai = ExternalAiService.getConfig(UUID.fromString(user.id))
                put("externalAi", buildJsonObject {
                    put("keySet", ai.configured)
                    if (ai.configured) {
                        put("provider", ai.provider)
                        put("model", ai.model)
                        put("baseUrl", cleanUrl(ai.baseUrl))
                    }
                })
            })
            put("problems", strings(problems))
        }
    }

    internal fun teamSettings(settings: ApiSettings, userId: String, isAdmin: Boolean, seesAssignments: Boolean): JsonObject {
        val allowed = TEAM_FIELDS + (if (isAdmin) ADMIN_FIELDS else emptySet()) + (if (seesAssignments) ASSIGNMENT_FIELDS else emptySet())
        val members = HashMap<String, String>()
        fun member(id: String): String = when {
            id.isBlank() -> ""
            id == userId -> "you"
            else -> members.getOrPut(id) { "member-${members.size + 1}" }
        }
        val safe = settings.copy(
            pitScoutGroups = settings.pitScoutGroups.map { g -> g.copy(memberIds = g.memberIds.map(::member)) },
            assignmentShifts = settings.assignmentShifts.map { s ->
                s.copy(
                    matchScouterIds = s.matchScouterIds.map(::member),
                    qualScouterIds = s.qualScouterIds.map(::member),
                    createdByUserId = s.createdByUserId?.let(::member)
                )
            }
        )
        val all = json.encodeToJsonElement(ApiSettings.serializer(), safe) as JsonObject
        return JsonObject(all.filterKeys { it in allowed }.mapValues { (key, value) ->
            if (key in URL_FIELDS) JsonPrimitive(cleanUrl((value as? JsonPrimitive)?.contentOrNull)) else value
        })
    }

    /** A URL without sign-in details, query or fragment, where people sometimes put keys. */
    internal fun cleanUrl(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        return runCatching {
            val u = URI(raw.trim())
            URI(u.scheme, null, u.host ?: return "", u.port, u.path, null, null).toString()
        }.getOrDefault("")
    }

    private fun keySources(own: ApiKeys, effective: ApiKeys, program: String): JsonObject {
        val shared = SharedApiKeyService.sourcesUsingShared(program, effective).map { it.id }.toSet()
        fun source(id: String, ownSet: Boolean, inUse: Boolean) = when {
            ownSet -> "team"
            !inUse -> "none"
            id in shared -> "shared"
            else -> "alliance"
        }
        return buildJsonObject {
            put("tba", source("tba", own.tbaKey.isNotBlank(), effective.tbaKey.isNotBlank()))
            put("first", source(
                "first", own.firstUsername.isNotBlank() && own.firstKey.isNotBlank(),
                effective.firstUsername.isNotBlank() && effective.firstKey.isNotBlank()
            ))
            put("match13", source("match13", own.match13Key.isNotBlank(), effective.match13Key.isNotBlank()))
        }
    }

    private fun formJson(kind: FormKind, team: Int, program: String, local: Boolean): String = when (kind) {
        FormKind.MATCH -> ConfigService.getConfigJson(team, program, local)
        FormKind.PIT -> ConfigService.getPitConfigJson(team, program, local)
        FormKind.QUALITATIVE -> ConfigService.getQualitativeConfigJson(team, program, local)
    }

    private fun formParts(kind: FormKind, team: Int, program: String): JsonObject {
        val source = ConfigService.configSource(kind.id, team, program)
        return buildJsonObject {
            put("source", source)
            put("effective", cleanForm(json.parseToJsonElement(formJson(kind, team, program, local = false))))
            if (source == "alliance") put("own", cleanForm(json.parseToJsonElement(formJson(kind, team, program, local = true))))
        }
    }

    /** [form] without the API credentials an old form can carry. */
    internal fun cleanForm(form: JsonElement): JsonElement =
        (form as? JsonObject)?.let { JsonObject(it.filterKeys { k -> k !in FORM_SECRETS }) } ?: form

    /** The images the forms place on their canvas, as `url -> data URL`: the links only work on this server. */
    private fun collectImages(forms: String, problems: MutableList<String>): JsonObject {
        val ids = blobUrl.findAll(forms).map { it.groupValues[1] }.distinct().toList()
        val found = LinkedHashMap<String, JsonElement>()
        var total = 0L
        var skipped = 0
        for (id in ids) {
            val uuid = UUID.fromString(id)
            val blob = runCatching {
                BlobService.meta(uuid)?.takeIf { it.kind == BlobService.KIND_FORM_IMAGE }?.let { BlobService.get(uuid) }
            }.getOrNull()
            if (blob == null || total + blob.bytes.size > MAX_IMAGE_BYTES) {
                skipped++
                continue
            }
            total += blob.bytes.size
            found["/api/blobs/$id"] = JsonPrimitive("data:${blob.meta.contentType};base64,${Base64.getEncoder().encodeToString(blob.bytes)}")
        }
        if (skipped > 0) problems += "$skipped form image(s) left out: missing, or over the size limit"
        return JsonObject(found)
    }

    private fun strings(values: Collection<String>): JsonArray = buildJsonArray { values.forEach { add(JsonPrimitive(it)) } }

    // ---- Import ----

    private class Parsed(
        val file: JsonObject,
        val program: String,
        val role: UserRole,
        val customPages: List<String>,
        val settings: ApiSettings?,
        val forms: Map<FormKind, String>,
        val summaries: List<DebugFormSummary>,
        val images: Map<String, ByteArray>,
        val profiles: List<GamepadProfileDTO>,
        val warnings: List<String>
    )

    private fun bad(message: String): Nothing = throw ApiException(HttpStatusCode.BadRequest, message)
    private fun JsonObject.obj(key: String): JsonObject = this[key] as? JsonObject ?: JsonObject(emptyMap())
    private fun JsonObject.prim(key: String): JsonPrimitive? = (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }
    private fun JsonObject.str(key: String): String = prim(key)?.contentOrNull.orEmpty()
    private fun JsonObject.strs(key: String): List<String> =
        (this[key] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()

    /** Checks the whole file before anything is written. The file is untrusted: anyone can edit one. */
    private fun parse(file: JsonObject): Parsed {
        if (file.str("format") != FORMAT) bad("This isn't an Obsidianscout debug file")
        val version = file.prim("formatVersion")?.intOrNull ?: 0
        if (version !in 1..FORMAT_VERSION) bad("This debug file was made by a newer version. Update this server first.")
        val warnings = mutableListOf<String>()
        val team = file.obj("team")
        val user = file.obj("user")
        val program = if (team.str("program").equals("FTC", ignoreCase = true)) "FTC" else "FRC"

        val fileRole = runCatching { UserRole.valueOf(user.str("role").uppercase()) }.getOrNull()
        val role = when (fileRole) {
            null -> UserRole.SCOUT.also { warnings += "The file has no valid role, so the test user is a scout" }
            UserRole.SUPERADMIN -> UserRole.ADMIN.also { warnings += "The user was a superadmin; the test user is a team admin" }
            else -> fileRole
        }

        val settings = if (team.obj("settings").isEmpty()) {
            warnings += "The file has no team settings"
            null
        } else parseSettings(team, program, warnings)

        val images = LinkedHashMap<String, ByteArray>()
        for ((url, value) in team.obj("images")) {
            if (blobUrl.matchEntire(url) == null) continue
            val data = (value as? JsonPrimitive)?.contentOrNull?.substringAfter(";base64,", "").orEmpty()
            val bytes = runCatching { Base64.getDecoder().decode(data) }.getOrNull()
            if (bytes == null || ImageMetadataStripper.detect(bytes) == null) {
                warnings += "A form image couldn't be read and was skipped"
                continue
            }
            images[url] = bytes
        }
        if (images.values.sumOf { it.size.toLong() } > MAX_IMAGE_BYTES) bad("The images in this file are too large")

        val forms = LinkedHashMap<FormKind, String>()
        val summaries = mutableListOf<DebugFormSummary>()
        for (kind in FormKind.entries) {
            val part = team.obj("configs").obj(kind.id)
            val form = part["effective"] as? JsonObject
            if (form == null) {
                warnings += "The file has no ${kind.id} form, so this server's default is used"
                continue
            }
            val text = json.encodeToString(JsonElement.serializer(), cleanForm(form))
            val parsed = try {
                val normalized = ConfigService.normalizeConfigJson(text)
                json.decodeFromString(ScoutingConfig.serializer(), normalized).also { ConfigService.validateConfigStructure(it) }
            } catch (e: IllegalArgumentException) {
                bad("The ${kind.id} form isn't valid: ${e.message?.lineSequence()?.firstOrNull().orEmpty().take(200)}")
            }
            forms[kind] = text
            summaries += DebugFormSummary(kind.id, parsed.title, parsed.fields.size, part.str("source").ifBlank { "unknown" })
        }

        val profiles = (team["gamepadProfiles"] as? JsonArray).orEmpty().take(100).mapNotNull { element ->
            runCatching { json.decodeFromJsonElement<GamepadProfileDTO>(element) }.getOrNull()
                ?.takeIf { it.id.length in 1..128 && it.name.length <= 128 && it.controllerType.length <= 32 && (it.selectedGamepadId?.length ?: 0) <= 128 }
                .also { if (it == null) warnings += "A controller profile couldn't be read and was skipped" }
        }
        return Parsed(file, program, role, user.strs("customPages"), settings, forms, summaries, images, profiles, warnings)
    }

    private fun parseSettings(team: JsonObject, program: String, warnings: MutableList<String>): ApiSettings {
        val inEffect = team.obj("effective").filterKeys { it in setOf("year", "eventCode", "alternateEventCode", "eventKey") }
        val allowed = JsonObject((team.obj("settings") + inEffect).filterKeys { it in TEAM_FIELDS + ADMIN_FIELDS + ASSIGNMENT_FIELDS }.filterValues { it !is JsonNull })
        val raw = try {
            json.decodeFromJsonElement(ApiSettings.serializer(), allowed)
        } catch (e: IllegalArgumentException) {
            bad("The team settings in this file aren't valid: ${e.message?.lineSequence()?.firstOrNull().orEmpty().take(200)}")
        }
        fun checkedUrl(url: String, default: String, suffix: String, name: String): String = try {
            validateExternalApiBaseUrl(url, default, stripSuffix = suffix, resolveDns = false)
        } catch (_: IllegalArgumentException) {
            warnings += "The $name address isn't allowed here, so the normal one is used"
            default
        }
        return raw.copy(
            program = program,
            statboticsBaseUrl = checkedUrl(raw.statboticsBaseUrl, "https://api.statbotics.io", "/v3", "Statbotics"),
            match13BaseUrl = checkedUrl(raw.match13BaseUrl, "https://actions.match13.com", "/v1", "Match 13"),
            teamAiBaseUrl = "", // never send this server's requests to an address from a file
            // A test team must not publish data, take sign-ups or send reminders.
            dataPublic = false,
            dataPublicIncludeNotes = false,
            registrationLocked = true,
            enableAssignmentPushReminders = false,
            enableAssignmentEmailReminders = false,
            automationDigestEnabled = false
        )
    }

    fun preview(file: JsonObject): DebugImportPreview {
        val p = parse(file)
        val team = file.obj("team")
        val user = file.obj("user")
        val server = file.obj("server")
        val suggested = suggestTeam(p.program)
        val here = FeatureFlags.enabledFor(suggested, p.program).toSet()
        val knowsFlags = server["features"] is JsonArray
        val there = server.strs("features").toSet()
        return DebugImportPreview(
            source = file.str("source"),
            createdAt = file.str("createdAt"),
            teamNumber = team.prim("number")?.intOrNull,
            program = p.program,
            username = user.str("username"),
            role = user.str("role"),
            eventKey = p.settings?.eventKey?.ifBlank { p.settings.resolvedEventKey() }.orEmpty(),
            fileServerVersion = server.str("version"),
            thisServerVersion = AppConfigLoader.load().current_version,
            forms = p.summaries,
            images = p.images.size,
            gamepadProfiles = p.profiles.size,
            keySources = team.obj("keySources").mapValues { (_, v) -> (v as? JsonPrimitive)?.contentOrNull.orEmpty() },
            flagsOnlyThere = if (knowsFlags) (there - here).sorted() else emptyList(),
            flagsOnlyHere = if (knowsFlags) (here - there).sorted() else emptyList(),
            inAlliance = team.prim("inAlliance")?.booleanOrNull == true,
            problems = file.strs("problems"),
            warnings = p.warnings,
            suggestedTeamNumber = suggested
        )
    }

    private fun usersOf(team: Int, program: String): List<String> = readTransaction {
        Users.select(Users.id).where { (Users.teamNumber eq team) and com.obsidianscout.guest.GuestAccounts.peopleOnly() and (Users.program eq program) }.map { it[Users.id].value.toString() }
    }

    private fun isDebugTeam(team: Int, program: String): Boolean =
        usersOf(team, program).let { ids -> ids.isNotEmpty() && ids.all { UserPreferenceService.get(it, IMPORT_MARK) != null } }

    /** True when nothing on this server belongs to the team yet. */
    private fun isUnused(team: Int, program: String): Boolean = usersOf(team, program).isEmpty() && readTransaction {
        AppSettings.selectAll().where { (AppSettings.teamNumber eq team) and (AppSettings.program eq program) }.empty() &&
            ScoutingEntries.selectAll().where { (ScoutingEntries.ownerTeamNumber eq team) and (ScoutingEntries.program eq program) }.empty() &&
            PitScoutingEntries.selectAll().where { (PitScoutingEntries.ownerTeamNumber eq team) and (PitScoutingEntries.program eq program) }.empty() &&
            QualitativeScoutingEntries.selectAll()
                .where { (QualitativeScoutingEntries.ownerTeamNumber eq team) and (QualitativeScoutingEntries.program eq program) }.empty()
    }

    private fun suggestTeam(program: String): Int =
        (FIRST_DEBUG_TEAM..FIRST_DEBUG_TEAM + 200).firstOrNull { isUnused(it, program) } ?: FIRST_DEBUG_TEAM

    private fun requireTestTeam(team: Int, program: String) {
        if (team <= 0) bad("Choose a team number above 0")
        if (AllianceService.getActiveAllianceId(team, program) != null) {
            throw ApiException(HttpStatusCode.Conflict, "Team $team is in an active alliance. Choose an unused team number.")
        }
        if (!isUnused(team, program) && !isDebugTeam(team, program)) {
            throw ApiException(HttpStatusCode.Conflict, "Team $team is already in use. Choose an unused team number.")
        }
    }

    /** Sets up test team [DebugImportRequest.teamNumber] like the file's team, with one user like the file's user. */
    suspend fun import(session: UserSession, request: DebugImportRequest): DebugImportResult {
        if (session.role != UserRole.SUPERADMIN) throw ApiException(HttpStatusCode.Forbidden, "Superadmin access required")
        val p = parse(request.file)
        val team = request.teamNumber
        val username = request.username.trim()
        AuthService.validateUsername(username)
        AuthService.validatePassword(request.password)
        requireTestTeam(team, p.program)
        val warnings = p.warnings.toMutableList()

        val existing = readTransaction {
            Users.select(Users.id).where { (Users.teamNumber eq team) and (Users.program eq p.program) and (Users.username eq username) }
                .firstOrNull()?.get(Users.id)?.value?.toString()
        }
        val pages = p.customPages.takeIf { p.role == UserRole.CUSTOM }
        val userId = existing ?: AuthService.createUser(session, username, team, request.password, p.program, p.role, customPages = pages).id
        // Marked first, so an import that stops halfway can be run again on the same team.
        UserPreferenceService.set(userId, IMPORT_MARK, "true")

        val prefs = p.file.obj("user").obj("preferences")
        fun shortPref(key: String) = prefs.str(key).takeIf { shortWord.matches(it) }
        AuthService.updateUser(
            callerSession = session,
            targetUserId = userId,
            newUsername = null,
            newPassword = if (existing != null) request.password else null,
            newRole = if (existing != null) p.role else null,
            newNotificationPreference = shortPref("notificationPreference"),
            newBugReportPreference = shortPref("bugReportPreference"),
            newTourProgress = prefs.str("tourProgress").takeIf { it.isNotBlank() && it.length <= 20_000 },
            newLocalAiEnabled = prefs.prim("localAiEnabled")?.booleanOrNull,
            newNonScoutingToolsEnabled = prefs.prim("nonScoutingToolsEnabled")?.booleanOrNull,
            newCustomPages = if (existing != null) pages else null
        )
        val pins = UserPreferenceService.cleanPages(prefs.strs("pinnedPages"))
        UserPreferenceService.set(userId, UserPreferenceService.PINNED_PAGES, json.encodeToString(ListSerializer(String.serializer()), pins))
        prefs.str("slackPreference").takeIf { it in SlackPreference.values }?.let { SlackIntegrationService.setPreference(userId, it) }

        p.settings?.let { s ->
            fun member(id: String) = if (id == "you") userId else ""
            val mapped = s.copy(
                pitScoutGroups = s.pitScoutGroups.map { g -> PitScoutGroup(g.id, g.name, g.memberIds.map(::member).filter { it.isNotBlank() }) },
                assignmentShifts = s.assignmentShifts.map { shift: AssignmentShift ->
                    shift.copy(
                        matchScouterIds = shift.matchScouterIds.map(::member),
                        qualScouterIds = shift.qualScouterIds.map(::member),
                        createdByUserId = null, lastAppliedAt = null, appliedCount = 0
                    )
                }
            )
            SettingsService.updateSettings(team, mapped)
            SettingsService.updateTeamAgentSettings(team, p.program) { it.copy(teamAiProvider = s.teamAiProvider, teamAiModel = s.teamAiModel) }
        }

        // Image links point at the sender's server: store the images here, or put them in the form itself.
        val imageUrls = p.images.mapValues { (_, bytes) ->
            val format = ImageMetadataStripper.detect(bytes)!!
            val clean = ImageMetadataStripper.strip(bytes, format) ?: bytes
            if (BlobService.isEnabled) BlobService.url(BlobService.put(clean, format.mime, BlobService.KIND_FORM_IMAGE, team, p.program))
            else "data:${format.mime};base64,${Base64.getEncoder().encodeToString(clean)}"
        }
        for ((kind, form) in p.forms) {
            val text = blobUrl.replace(form) { m -> imageUrls[m.value] ?: m.value }
            when (kind) {
                FormKind.MATCH -> ConfigService.updateConfig(team, p.program, text)
                FormKind.PIT -> ConfigService.updatePitConfig(team, p.program, text)
                FormKind.QUALITATIVE -> ConfigService.updateQualitativeConfig(team, p.program, text)
            }
        }

        if (existing != null) GamepadProfileService.listProfiles(team, p.program).forEach { GamepadProfileService.deleteProfile(it.id, team, p.program) }
        p.profiles.forEach { GamepadProfileService.saveProfile(team, p.program, it, session.username) }

        if (p.file.obj("user").obj("externalAi").prim("keySet")?.booleanOrNull == true) {
            warnings += "They use their own AI key; add one to the test user to match"
        }
        if (!com.obsidianscout.db.orchestration.CockroachOrchestrator.isQuorumLost) {
            SyncScheduler.enqueueEventDataSync(team, AllianceService.getEffectiveSettings(team, p.program))
        }
        return DebugImportResult(team, p.program, username, p.role.name, warnings)
    }
}
