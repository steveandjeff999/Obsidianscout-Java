@file:OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)

package com.obsidianscout.routes

import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

@Serializable
data class ErrorResponse(
    val error: String,
    /** Left out of the response when there is none. */
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER) val errorCode: String? = null
)

@Serializable
data class LoginRequest(
    val username: String,
    val teamNumber: Int,
    val program: String = "FRC",
    val password: String,
    val keepMeLoggedIn: Boolean = false
)

@Serializable
data class RegisterRequest(
    val username: String,
    val teamNumber: Int,
    val program: String = "FRC",
    val password: String,
    val role: UserRole = UserRole.SCOUT,
    val email: String? = null,
    val keepMeLoggedIn: Boolean = false,
    /** The version of the terms and privacy policy the user agreed to ([com.obsidianscout.scouting.LegalService]). */
    val acceptedTermsVersion: String? = null,
    /** Needed to sign up, with any role, to a team that already has an admin. */
    val adminApprovalCode: String? = null,
    /** yyyy-MM-dd. Checked and dropped, never stored ([com.obsidianscout.auth.BirthDateCheck]). */
    val birthDate: String? = null
)

@Serializable
data class AcceptTermsRequest(
    val version: String,
    /** yyyy-MM-dd. Checked and dropped, never stored ([com.obsidianscout.auth.BirthDateCheck]). */
    val birthDate: String? = null
)

@Serializable
data class TermsStatusResponse(val version: String, val accepted: Boolean)

@Serializable
data class LoginResponse(
    val user: UserSession
)

@Serializable
data class PasskeyAuthBeginRequest(
    val username: String? = null,
    val teamNumber: Int? = null,
    val program: String = "FRC"
)

@Serializable
data class PasskeyRegisterFinishRequest(
    val credentialId: String,
    val clientDataJSON: String,
    val attestationObject: String,
    val friendlyName: String? = null
)

@Serializable
data class PasskeyAuthFinishRequest(
    val credentialId: String,
    val clientDataJSON: String,
    val authenticatorData: String,
    val signature: String,
    val userHandle: String? = null,
    val keepMeLoggedIn: Boolean = false
)

@Serializable
data class MeResponse(
    val user: UserSession,
    /** Feature flags that are on for the user's team ([com.obsidianscout.config.FeatureFlags]). */
    val features: List<String> = emptyList(),
    /** False while the user still has to accept the current terms and privacy policy. */
    val termsAccepted: Boolean
)

@Serializable
data class DashboardBootstrapResponse(
    val user: UserSession,
    val features: List<String> = emptyList(),
    val termsAccepted: Boolean,
    val settings: ApiSettingsPayload,
    val summary: SummaryResponse,
    val banners: List<BannerDto> = emptyList(),
    val pinnedPages: List<String> = emptyList(),
    val syncStatus: SyncStatusResponse
)

/**
 * The app <-> server compatibility contract. [API_LEVEL] goes up by one whenever the mobile API changes in a way an
 * older app can't handle (a removed or renamed field or route, a changed request shape); additions that old apps
 * simply ignore don't need a bump. [MIN_APP_API_LEVEL] is the oldest app API level this server still works with.
 * The app shows a non-blocking warning when either side is out of the other's range.
 */
object ApiCompat {
    /**
     * 2: superadmin shared API keys (`GET`/`PUT /api/admin/shared-api-keys`). The app only shows its editor from
     * this level on.
     * 3: Match 13 Expected Points fields renamed from `exp` / `useMatch13Exp` / `totalExp` / `expDiff` /
     * `match13TeamExp` to `xP` / `useMatch13xP` / `totalxP` / `xPDiff` / `match13TeamxP`.
     * 4: `timer` scouting field type (number of seconds, with a `mode`), the optional canvas `layout` on the match
     * config, and match `videos`. Apps below app level 2 show a timer as a text box and drop `layout` and the
     * timer `mode` when they save a config, so they get the update warning.
     * 5: `statbotics` feature flag in `/api/auth/me` `features` (and `statbotics` on `/api/auth/status`). Apps from
     * app level 3 show EPA and Statbotics settings only while it is listed; with the flag off the server sends no EPA.
     * 6: debug file (`GET /api/user/debug-config`, `POST /api/admin/debug-config/preview` and `/import`).
     * 7: `/assistant-engine`, the page the app's own Assistant runs its data tools in. The app opens the Assistant in
     * the browser on older servers.
     */
    const val API_LEVEL = 7
    /** 2: app knows the `timer` field type and keeps the config's canvas `layout` when it saves. */
    const val MIN_APP_API_LEVEL = 2
}

@Serializable
data class VersionResponse(
    val version: String,
    val executionMode: String,
    val apiLevel: Int,
    val minAppApiLevel: Int
)

@Serializable
data class LoginStatusResponse(
    val loggedIn: Boolean,
    /** Whether Statbotics (EPA) is on: for the signed-in team, else whether it is on for everyone. */
    val statbotics: Boolean = false,
    /** Whether FTC teams can sign up here; false greys out the sign-in and sign-up forms when FTC is picked ([com.obsidianscout.auth.ProgramAccess]). */
    val ftc: Boolean = true
)

@Serializable
data class AuthProviderInfo(
    val type: String,
    val enabled: Boolean
)

@Serializable
data class AuthProvidersResponse(
    val providers: List<AuthProviderInfo>
)

@Serializable
data class ConfigUpdateRequest(
    val configJson: String
)

@Serializable
data class ApplyDefaultConfigRequest(
    val presetName: String,
    val configType: String = "match"
)

@Serializable
data class ResetConfigRequest(
    val configType: String = "match"
)

@Serializable
data class CreateUserRequest(
    val username: String,
    val teamNumber: Int,
    val password: String,
    val program: String = "FRC",
    val role: UserRole = UserRole.SCOUT,
    val email: String? = null,
    /** Pages for a CUSTOM user; ignored for other roles. */
    val customPages: List<String>? = null,
    /** The admin confirms the person is 13 or older. Anything but true is refused. */
    val ageConfirmed: Boolean? = null
)

@Serializable
data class TourProgress(
    val completed: List<String> = emptyList(),
    val active: String? = null,
    val stepIndex: Int = 0
)

@Serializable
data class UpdateUserRequest(
    val username: String? = null,
    val password: String? = null,
    val role: UserRole? = null,
    val email: String? = null,
    val profilePicture: String? = null,
    val clearProfilePicture: Boolean = false,
    val notificationPreference: String? = null,
    val nodeAlertsEnabled: Boolean? = null,
    val bugReportPreference: String? = null,
    val localAiEnabled: Boolean? = null,
    val nonScoutingToolsEnabled: Boolean? = null,
    /** Pages for a CUSTOM user (admins only); null leaves them as they are. */
    val customPages: List<String>? = null
)

@Serializable
data class ClientBugReportRequest(
    val errorMessage: String,
    val errorStack: String? = null,
    val errorUrl: String? = null,
    val lineNumber: Int? = null,
    val columnNumber: Int? = null,
    val teamNumber: Int? = null,
    val program: String? = null,
    val userRole: String? = null,
    val username: String? = null,
    val clientType: String = "web",
    val userAgent: String? = null
)

@Serializable
data class ErrorAlertSettings(
    val emailServerErrors: Boolean = false,
    val additionalEmails: List<String> = emptyList()
)

@Serializable
data class ErrorAlertsResponse(
    val success: Boolean,
    val emailServerErrors: Boolean,
    val enabled: Boolean = emailServerErrors,
    val settings: ErrorAlertSettings? = null,
    val additionalEmails: List<String> = emptyList(),
    val enrolledSuperadmins: List<String> = emptyList(),
    val message: String? = null
)

@Serializable
data class UpdateErrorAlertsRequest(
    val emailServerErrors: Boolean? = null,
    val enabled: Boolean? = null,
    val additionalEmails: List<String> = emptyList()
) {
    val isEnabled: Boolean get() = emailServerErrors ?: enabled ?: false
}

@Serializable
data class ReportedErrorItem(
    val id: String,
    val errorType: String,
    val errorMessage: String,
    val errorStack: String? = null,
    val requestDetails: String? = null,
    val clientIp: String? = null,
    val teamNumber: Int? = null,
    val program: String? = null,
    val userRole: String? = null,
    val username: String? = null,
    val status: String = "OPEN",
    val createdAt: String,
    val resolvedAt: String? = null,
    val resolvedBy: String? = null
)

@Serializable
data class ReportedErrorGroupItem(
    val groupKey: String,
    val errorType: String,
    val errorMessage: String,
    val location: String,
    val count: Int,
    val openCount: Int,
    val resolvedCount: Int,
    val status: String,
    val latestCreatedAt: String,
    val firstCreatedAt: String,
    val affectedTeams: List<Int> = emptyList(),
    val affectedUsers: List<String> = emptyList(),
    val sampleError: ReportedErrorItem,
    val occurrences: List<ReportedErrorItem> = emptyList()
)

@Serializable
data class ReportedErrorsListResponse(
    val success: Boolean = true,
    val errors: List<ReportedErrorItem>,
    val groups: List<ReportedErrorGroupItem> = emptyList(),
    val totalCount: Long,
    val openCount: Long,
    val resolvedCount: Long,
    val serverCount: Long,
    val clientCount: Long
)

@Serializable
data class ReportedErrorStatsResponse(
    val success: Boolean = true,
    val totalCount: Long,
    val openCount: Long,
    val resolvedCount: Long,
    val serverCount: Long,
    val clientCount: Long
)

@Serializable
data class UpdateReportedErrorStatusRequest(
    val status: String // "OPEN" | "RESOLVED"
)

@Serializable
data class UpdateReportedErrorStatusResponse(
    val success: Boolean = true,
    val status: String
)

@Serializable
data class DeleteReportedErrorResponse(
    val success: Boolean = true
)

@Serializable
data class UpdateErrorGroupStatusRequest(
    val errorIds: List<String>,
    val status: String
)

@Serializable
data class UpdateErrorGroupStatusResponse(
    val success: Boolean = true,
    val updatedCount: Int,
    val status: String
)

@Serializable
data class DeleteErrorGroupRequest(
    val errorIds: List<String>
)

@Serializable
data class DeleteErrorGroupResponse(
    val success: Boolean = true,
    val deletedCount: Int
)

@Serializable
data class ClearReportedErrorsRequest(
    val statusFilter: String? = null // "ALL" | "RESOLVED" | "OPEN"
)

@Serializable
data class ClearReportedErrorsResponse(
    val success: Boolean = true,
    val clearedCount: Int
)

@Serializable
data class NodeAlertsEnrollmentRequest(
    val enrolled: Boolean
)

@Serializable
data class NodeAlertsEnrollmentResponse(
    val success: Boolean,
    val enrolled: Boolean,
    val message: String
)

/** Settles a discrepancy: keeps [keepId], saved with [data] when merging, and deletes [deleteIds]. */
@Serializable
data class ResolveConflictRequest(
    val keepId: String,
    val data: JsonObject? = null,
    val deleteIds: List<String> = emptyList()
)

@Serializable
data class ScoutingEntryRequest(
    val data: JsonObject,
    /** The device's own id for this entry, the same on every retry of one upload (see RecentSubmissions). */
    val clientId: String? = null
)

@Serializable
data class ApiKeysPayload(
    val tbaKey: String = "",
    val firstUsername: String = "",
    val firstKey: String = "",
    val match13Key: String = ""
)

/** One program's shared API keys (secrets masked) and which of them are rate-limited right now. */
@Serializable
data class SharedApiKeysProgramPayload(
    val keys: ApiKeysPayload = ApiKeysPayload(),
    val rateLimited: List<String> = emptyList()
)

@Serializable
data class SharedApiKeysResponse(
    val frc: SharedApiKeysProgramPayload = SharedApiKeysProgramPayload(),
    val ftc: SharedApiKeysProgramPayload = SharedApiKeysProgramPayload()
)

/** A program left out (null) keeps its shared keys. A masked secret ("********") keeps the stored one. */
@Serializable
data class SharedApiKeysUpdateRequest(
    val frc: ApiKeysPayload? = null,
    val ftc: ApiKeysPayload? = null
)

@Serializable
data class ApiSettingsPayload(
    val year: Int = java.time.Year.now().value,
    val eventCode: String = "",
    /** Omitted (null) on save keeps the team's current value, so clients that don't know the field can't clear it. */
    val alternateEventCode: String? = null,
    val eventKey: String = "",
    val timezone: String = "UTC",
    val useStatboticsEpa: Boolean = false,
    val useTbaOpr: Boolean = false,
    @kotlinx.serialization.json.JsonNames("useMatch13Exp")
    val useMatch13xP: Boolean = false,
    /** Omitted (null) on save keeps the team's current value. */
    val recencyBias: com.obsidianscout.integrations.RecencyBiasSettings? = null,
    val chatEnabled: Boolean = true,
    /** Omitted (null) on save keeps the team's current value. */
    val matchPredictionsEnabled: Boolean? = null,
    /** Omitted (null) on save keeps the team's current value. */
    val dataPublic: Boolean? = null,
    /** Omitted (null) on save keeps the team's current value. */
    val dataPublicIncludeNotes: Boolean? = null,
    val apiKeys: ApiKeysPayload = ApiKeysPayload(),
    /** Sources ("tba", "first", "match13") a superadmin set up a shared key for. Ignored on save. */
    val sharedKeySources: List<String> = emptyList(),
    val scoutPages: List<String> = emptyList(),
    val analyticsPages: List<String> = emptyList(),
    val adminPages: List<String> = emptyList(),
    /** Sent only to a CUSTOM user: the pages picked for them. Ignored on save. */
    val customPages: List<String>? = null,
    val theme: com.obsidianscout.integrations.ThemeSettings = com.obsidianscout.integrations.ThemeSettings(),
    val themes: List<com.obsidianscout.integrations.ThemeSettings> = emptyList(),
    val activeThemeName: String = "",
    val setupWizardCompleted: Boolean = false,
    val registrationLocked: Boolean = false,
    /** Roles allowed on the create-account page. Omitted (null) on save keeps the team's current value. */
    val selfRegisterRoles: List<String>? = null,
    val assignmentReminderMinutes: Int? = null,
    val enableAssignmentPushReminders: Boolean? = null,
    val enableAssignmentEmailReminders: Boolean? = null,
    val program: String = "FRC",
    val statboticsBaseUrl: String = "https://api.statbotics.io",
    val match13BaseUrl: String = "https://actions.match13.com",
    /** Omitted (null) on save keeps the team's current value. */
    val scoutsSeeOwnAccuracy: Boolean? = null,
    /** Omitted (null) on save keeps the team's current value. */
    val showScoutDeviceStatus: Boolean? = null,
    /** Omitted (null) on save keeps the team's current value. */
    val defensePlayedField: String? = null,
    /** Omitted (null) on save keeps the team's current value. */
    val defendedField: String? = null
)

@Serializable
data class SettingsResponse(
    val settings: ApiSettingsPayload
)

@Serializable
data class SyncResponse(
    val synced: Int,
    val source: String,
    val eventKey: String = "",
    val queued: Boolean = false,
    val message: String? = null
)

@Serializable
data class SyncStatusResponse(
    val intervalMinutes: Double = 7.5,
    val lastSyncAt: String? = null,
    val lastSyncSummary: String? = null,
    val lastSyncError: String? = null,
    val lastSyncTeams: Int? = null,
    val lastSyncMatches: Int? = null,
    val lastSyncTeamCount: Int? = null,
    val lastSyncFailedTeams: Int? = null,
    val syncInProgress: Boolean = false,
    val currentSyncLabel: String? = null
)

@Serializable
data class EventRecord(
    val eventKey: String,
    val name: String,
    val year: Int,
    val eventCode: String? = null,
    val startDate: String? = null,
    val endDate: String? = null,
    val timezone: String? = null
)

/**
 * Used by PUT /api/events to update an event, optionally renaming its key.
 * [oldKey] is the current event key; [event] carries the new data (including the potentially new eventKey).
 */
@Serializable
data class EventRenameRequest(
    val oldKey: String,
    val event: EventRecord
)

@Serializable
data class TeamRecord(
    val eventKey: String,
    val teamKey: String,
    val teamNumber: Int,
    val name: String? = null,
    val nickname: String? = null,
    val city: String? = null,
    val state: String? = null,
    val country: String? = null,
    val opr: Double? = null,
    val epa: Double? = null,
    @kotlinx.serialization.json.JsonNames("exp")
    val xP: Double? = null,
    val averagePoints: Double? = null
)

@Serializable
data class MatchRecord(
    val matchKey: String,
    val eventKey: String,
    val compLevel: String,
    val setNumber: Int? = null,
    val matchNumber: Int? = null,
    val scheduledTime: Long? = null,
    val actualTime: Long? = null,
    val predictedTime: Long? = null,
    val scheduleOffsetSeconds: Long? = null,
    val redTeams: List<String> = emptyList(),
    val blueTeams: List<String> = emptyList(),
    /** Human-readable label, e.g. "QM 4" (same match from TBA and FIRST). */
    val label: String = "",
    /** IANA timezone name for the event venue (e.g. "America/New_York").
     *  All scheduledTime/actualTime values are UTC epoch seconds — this field
     *  is purely for display purposes so the browser can show a venue-time tooltip. */
    val eventTimezone: String? = null,
    val redScore: Int? = null,
    val blueScore: Int? = null,
    /** Match videos published by The Blue Alliance; empty when none are available. */
    val videos: List<MatchVideo> = emptyList(),
    /** A practice match with no result of its own that counts as played because qualifications are underway. */
    val assumedPlayed: Boolean = false
)

@Serializable
data class MatchVideo(
    /** Video host, currently always "youtube". */
    val type: String,
    val url: String
)

@Serializable
data class StatsHistoryResponse(
    val oprs: Map<String, Double> = emptyMap(),
    val epaHistory: List<kotlinx.serialization.json.JsonElement> = emptyList(),
    val match13History: List<kotlinx.serialization.json.JsonElement> = emptyList()
)

@Serializable
data class SummaryResponse(
    val entries: Int,
    val events: Int,
    val teams: Int,
    val matches: Int,
    val pitEntries: Int = 0,
    val qualEntries: Int = 0,
    val scoutingTeamNumber: Int? = null,
    val availableTeams: List<Int> = emptyList()
)

@Serializable
data class Match13PredictionDetail(
    val redScore: Double? = null,
    val blueScore: Double? = null,
    val winProb: Double? = null,
    val redRp1: Double? = null,
    val redRp2: Double? = null,
    val redRp3: Double? = null,
    val blueRp1: Double? = null,
    val blueRp2: Double? = null,
    val blueRp3: Double? = null,
    val redVar: Double? = null,
    val blueVar: Double? = null
)

@Serializable
data class Match13TeamxPDetail(
    val xpPost: Double? = null,
    val xpPre: Double? = null,
    val xAutoPost: Double? = null,
    val xAutoPre: Double? = null,
    val xTelePost: Double? = null,
    val xTelePre: Double? = null,
    val xEndPost: Double? = null,
    val xEndPre: Double? = null
)

@Serializable
data class MatchTeamPrediction(
    val teamNumber: Int,
    val teamKey: String? = null,
    val nickname: String?,
    val averageScoutedScore: Double?,
    val scoutedMatchesCount: Int,
    val epa: Double?,
    val opr: Double?,
    @kotlinx.serialization.json.JsonNames("exp")
    val xP: Double? = null,
    @kotlinx.serialization.json.JsonNames("match13TeamExp")
    val match13TeamxP: Match13TeamxPDetail? = null,
    val hasDiscrepancy: Boolean = false,
    /** True when [averageScoutedScore] gives recent matches more weight. */
    val recencyWeighted: Boolean = false
)

@Serializable
data class AlliancePrediction(
    val teams: List<MatchTeamPrediction>,
    val totalScoutedScore: Double,
    val totalEpa: Double,
    val totalOpr: Double,
    @kotlinx.serialization.json.JsonNames("totalExp")
    val totalxP: Double = 0.0
)

@Serializable
data class MatchPredictionResponse(
    val matchKey: String,
    val label: String,
    val redAlliance: AlliancePrediction,
    val blueAlliance: AlliancePrediction,
    val useStatboticsEpa: Boolean,
    val useTbaOpr: Boolean,
    @kotlinx.serialization.json.JsonNames("useMatch13Exp")
    val useMatch13xP: Boolean = false,
    val match13Pred: Match13PredictionDetail? = null,
    val recencyWeighted: Boolean = false,
    /** Why the prediction came out the way it did: built from the numbers above by PredictionExplainer. */
    val explanation: PredictionExplanation? = null
)

/** One data source's call: alliance totals, who it favors (red, blue or tie) and the margin as a share of the total. */
@Serializable
data class PredictionSourceVerdict(
    /** scouted, epa, xP or opr. */
    val source: String,
    val red: Double,
    val blue: Double,
    val favored: String,
    val marginPct: Double
)

/** How much one robot adds to its alliance's total in one source, and how that compares with the opposing robots. */
@Serializable
data class PredictionTeamDriver(
    val teamNumber: Int,
    val teamKey: String? = null,
    val alliance: String,
    val value: Double,
    /** This robot's share of its alliance's total, 0..1. */
    val shareOfAlliance: Double,
    /** value minus the opposing alliance's per-robot average. */
    val vsOpponentAverage: Double
)

/**
 * A reason to trust the prediction less. kind is one of: no_scouted_data, few_scouted_matches, discrepancy,
 * sources_disagree, scouting_vs_external (scouting gives a robot a much bigger or smaller share of its alliance
 * than EPA/xP/OPR does), close_margin, missing_source_data.
 */
@Serializable
data class PredictionCaution(
    val kind: String,
    val teamNumber: Int? = null,
    val teamKey: String? = null,
    val source: String? = null,
    val value: Double? = null
)

@Serializable
data class PredictionExplanation(
    /** red, blue, split (sources disagree), tie or none (no data). */
    val consensus: String,
    /** high, medium or low. */
    val confidence: String,
    /** The source the summary leans on: scouted when both alliances have scouting, otherwise the first external one. */
    val primarySource: String? = null,
    val sources: List<PredictionSourceVerdict> = emptyList(),
    /** Every robot's contribution per source, biggest first. */
    val drivers: Map<String, List<PredictionTeamDriver>> = emptyMap(),
    val cautions: List<PredictionCaution> = emptyList()
)

// ─────────────────────────────────────
// Alliance models
// ─────────────────────────────────────

@Serializable
data class CreateAllianceRequest(
    val name: String,
    val eventKey: String? = null,
    val notes: String? = null,
    val year: Int? = null,
    val eventCode: String? = null
)

@Serializable
data class UpdateAllianceRequest(
    val name: String,
    val eventKey: String? = null,
    val notes: String? = null,
    val year: Int? = null,
    val eventCode: String? = null
)

@Serializable
data class InviteTeamRequest(
    val partnerTeamNumber: Int
)

@Serializable
data class RespondInviteRequest(
    val accept: Boolean
)

@Serializable
data class InviteCountResponse(
    val count: Int
)

@Serializable
data class AllianceImportDataRequest(
    val sourceTeamNumber: Int,
    val eventKey: String? = null,
    val includeMatchScouting: Boolean = true,
    val includePitScouting: Boolean = true,
    val includeQualitativeScouting: Boolean = true
)

@Serializable
data class AllianceImportDataResponse(
    val importedMatchScouting: Int,
    val importedPitScouting: Int,
    val importedQualitativeScouting: Int,
    val sourceTeamNumber: Int,
    val eventKey: String?,
    val skippedDuplicates: Int = 0
)

@Serializable
data class AllianceImportSourceRecord(
    val teamNumber: Int,
    val eventKey: String?,
    val matchScoutingCount: Int,
    val pitScoutingCount: Int,
    val qualitativeScoutingCount: Int
)

@Serializable
data class ToggleAllianceDisableRequest(
    val disabled: Boolean
)

@Serializable
data class ToggleAllianceActiveRequest(
    val active: Boolean
)

@Serializable
data class ForgotPasswordRequest(
    val username: String? = null,
    val teamNumber: Int? = null,
    val email: String? = null,
    val isApp: Boolean = false,
    val program: String? = null
)

@Serializable
data class AccountInfo(
    val userId: String,
    val username: String,
    val teamNumber: Int
)

@Serializable
data class VerifyResetTokenResponse(
    val valid: Boolean,
    val accounts: List<AccountInfo> = emptyList()
)

@Serializable
data class ResetPasswordRequest(
    val token: String,
    val userId: String? = null,
    val newUsername: String? = null,
    val newPassword: String
)

@Serializable
data class SmtpTestConnectionRequest(
    val host: String,
    val port: Int,
    val username: String,
    val passwordPlain: String,
    val fromAddress: String,
    val encryption: String,
    val testEmail: String
)

@Serializable
data class BannerDto(
    val id: String,
    val teamNumber: Int,
    val program: String = "FRC",
    val message: String,
    val bannerType: String,
    val isDismissible: Boolean,
    val isExpandable: Boolean,
    val expandableMessage: String,
    val showOnLogin: Boolean = false,
    val isActive: Boolean,
    val createdAt: String,
    val updatedAt: String
)

@Serializable
data class BannerCreateRequest(
    val teamNumber: Int? = 0,
    val program: String? = "FRC",
    val message: String,
    val bannerType: String? = "info",
    val isDismissible: Boolean? = true,
    val isExpandable: Boolean? = false,
    val expandableMessage: String? = "",
    val showOnLogin: Boolean? = false,
    val isActive: Boolean? = true
)

@Serializable
data class BannerUpdateRequest(
    val teamNumber: Int? = null,
    val program: String? = null,
    val message: String? = null,
    val bannerType: String? = null,
    val isDismissible: Boolean? = null,
    val isExpandable: Boolean? = null,
    val expandableMessage: String? = null,
    val showOnLogin: Boolean? = null,
    val isActive: Boolean? = null
)

@Serializable
data class EventInfoFileDto(
    val id: String,
    val fileName: String,
    val contentType: String,
    val sizeBytes: Long,
    val isImage: Boolean,
    val url: String
)

@Serializable
data class EventInfoPostDto(
    val id: String,
    val eventKey: String,
    val title: String,
    val body: String,
    val pinned: Boolean,
    val authorUsername: String,
    val createdAt: String,
    val updatedAt: String,
    val files: List<EventInfoFileDto> = emptyList()
)

@Serializable
data class EventInfoListResponse(
    val eventKey: String,
    val canEdit: Boolean,
    val maxFileBytes: Long,
    val posts: List<EventInfoPostDto>
)

@Serializable
data class EventInfoPostRequest(
    val title: String? = null,
    val body: String? = null,
    val pinned: Boolean? = null,
    /** true posts to every event; false ties the post to the team's current event. */
    val allEvents: Boolean? = null
)

@Serializable
data class ChatMessageDto(
    val id: String,
    val teamNumber: Int,
    val groupName: String,
    val userId: String,
    val username: String,
    val content: String,
    val createdAt: String,
    val reactions: Map<String, List<String>>, // maps reaction emoji to list of usernames who reacted
    val profilePicture: String? = null,
    val isEdited: Boolean = false,
    /** Only ever true for admins; nobody else gets hidden messages. */
    val isHidden: Boolean = false,
    val updatedAt: String? = null,
    val program: String = "FRC"
)

@Serializable
data class HideChatMessageRequest(val hidden: Boolean)

@Serializable
data class SendMessageRequest(
    val groupName: String,
    val content: String
)

@Serializable
data class EditChatMessageRequest(
    val content: String
)

@Serializable
data class CreateGroupRequest(
    val groupName: String,
    val allowedRoles: List<String> = emptyList(),
    val allowedUserIds: List<String> = emptyList()
)

@Serializable
data class ChatGroupDetailsDto(
    val groupName: String,
    val isDefault: Boolean = false,
    val allowedRoles: List<String> = emptyList(),
    val allowedUserIds: List<String> = emptyList(),
    val createdByUserId: String? = null,
    val createdAt: String? = null
)

@Serializable
data class UpdateGroupPermissionsRequest(
    val allowedRoles: List<String> = emptyList(),
    val allowedUserIds: List<String> = emptyList()
)

@Serializable
data class ChatTeamMemberDto(
    val userId: String,
    val username: String,
    val role: String,
    val profilePicture: String? = null
)

@Serializable
data class ReactMessageRequest(
    val emoji: String
)

@Serializable
data class GroupUnreadStatus(
    val groupName: String,
    val unreadCount: Int,
    val mentionCount: Int
)

@Serializable
data class UnreadStatusDto(
    val unreadCount: Int,
    val mentionCount: Int,
    val groups: List<GroupUnreadStatus> = emptyList()
)

@Serializable
data class ReadChatGroupRequest(
    val groupName: String
)

@Serializable
data class PushSubscriptionDto(
    val endpoint: String,
    val keys: PushKeysDto
)

@Serializable
data class PushKeysDto(
    val p256dh: String,
    val auth: String
)

@Serializable
data class ContactRequest(
    val type: String,
    val name: String,
    val replyToEmail: String? = null,
    val teamNumber: Int? = null,
    val message: String
)

@Serializable
data class MigrationRequest(
    val sourceType: String,
    val sqliteInstancePath: String? = null,
    val pgConfig: com.obsidianscout.db.PostgresMigrationConfig? = null
)

@Serializable
data class ResetDatabaseRequest(
    val password: String
)

@Serializable
data class WipeTeamDataRequest(
    val password: String
)

@Serializable
data class FcmPublicConfigDto(
    val enabled: Boolean,
    val projectId: String,
    val apiKey: String,
    val appId: String,
    val messagingSenderId: String,
    val vapidKey: String,
    val appleAppId: String = "",
    val appleApiKey: String = ""
)

@Serializable
data class FcmAdminConfigDto(
    val enabled: Boolean,
    val projectId: String,
    val apiKey: String,
    val appId: String,
    val messagingSenderId: String,
    val vapidKey: String,
    val appleAppId: String = "",
    val appleApiKey: String = "",
    val hasServiceAccountJson: Boolean,
    val isInitialized: Boolean
)

@Serializable
data class SaveFcmConfigRequest(
    val enabled: Boolean,
    val projectId: String,
    val apiKey: String = "",
    val appId: String = "",
    val messagingSenderId: String = "",
    val serviceAccountJson: String = "",
    val vapidKey: String = "",
    val appleAppId: String = "",
    val appleApiKey: String = ""
)

@Serializable
data class RegisterFcmTokenRequest(
    val deviceToken: String,
    val platform: String = "android"
)

@Serializable
data class UnregisterFcmTokenRequest(
    val deviceToken: String
)

@Serializable
data class TestApiRequest(
    val api: String = "",
    val tbaKey: String? = null,
    val firstUsername: String? = null,
    val firstKey: String? = null,
    val statboticsBaseUrl: String? = null,
    val match13BaseUrl: String? = null,
    val match13Key: String? = null
)

@Serializable
data class TestApiResponse(
    val success: Boolean,
    val message: String
)

@Serializable
data class EventCatalogResponse(
    val program: String,
    val year: Int,
    /** False when the server has no way to list events (FRC with no TBA or FIRST key anywhere). */
    val available: Boolean,
    /** ISO time of the fetch the list came from; null when unavailable. */
    val fetchedAt: String? = null,
    val events: List<com.obsidianscout.integrations.EventCatalogEntry> = emptyList()
)

@Serializable
data class ConfigUpdateResponse(
    val config: com.obsidianscout.config.ScoutingConfig,
    val hasFieldChanges: Boolean = false,
    val changedFields: List<String> = emptyList(),
    val entryCount: Int = 0,
    val configKind: String = "game"
)

@Serializable
data class FieldMappingDTO(
    val oldKey: String,
    val newKey: String? = null,
    val action: String = "map", // "map", "keep", "delete"
    val targetType: String? = null,
    val valueMap: Map<String, String>? = null
)

@Serializable
data class ConfigMigrationRequest(
    val configKind: String, // "game", "pit", "qual"
    val mappings: List<FieldMappingDTO> = emptyList(),
    val defaultValues: Map<String, kotlinx.serialization.json.JsonElement> = emptyMap()
)

@Serializable
data class ConfigMigrationSample(
    val id: String,
    val before: JsonObject,
    val after: JsonObject
)

@Serializable
data class ConfigMigrationPreviewResponse(
    val sampleEntries: List<ConfigMigrationSample>,
    val totalAffectedCount: Int
)

@Serializable
data class ConfigMigrationResult(
    val success: Boolean,
    val count: Int,
    val message: String
)

@Serializable
data class ConfigSchemaStatusResponse(
    val configKind: String,
    val entryCount: Int,
    val configVersion: Int,
    val configFields: List<com.obsidianscout.config.ScoutingField>,
    val dataKeys: List<String>,
    val unmatchedDataKeys: List<String>,
    val newConfigKeys: List<String>
)

@Serializable
data class ConfigRevisionDTO(
    val id: String,
    val teamNumber: Int,
    val program: String,
    val configKind: String,
    val version: Int,
    val title: String,
    val changeSummary: String,
    val savedByUsername: String,
    val createdAt: String,
    val fieldCount: Int
)

@Serializable
data class ConfigRevisionDetailDTO(
    val id: String,
    val teamNumber: Int,
    val program: String,
    val configKind: String,
    val version: Int,
    val title: String,
    val configJson: String,
    val changeSummary: String,
    val savedByUsername: String,
    val createdAt: String
)

@Serializable
data class TeamMatchEntryBreakdown(
    val teamNumber: Int,
    val teamKey: String,
    val scoutedScore: Double,
    val entryId: String,
    val scouterName: String? = null,
    val hasDiscrepancy: Boolean = false
)

@Serializable
data class AllianceValidationRecord(
    val allianceColor: String,
    val teams: List<Int>,
    val scoutedTeams: List<Int>,
    val missingTeams: List<Int>,
    val isFullyScouted: Boolean,
    val actualScore: Double?,
    val scoutedScoreSum: Double,
    val scoreDiff: Double?,
    val isAnomaly: Boolean,
    val warning: String? = null,
    val teamBreakdowns: List<TeamMatchEntryBreakdown> = emptyList()
)

@Serializable
data class MatchValidationRecord(
    val matchKey: String,
    val eventKey: String,
    val compLevel: String,
    val setNumber: Int?,
    val matchNumber: Int?,
    val label: String,
    val scheduledTime: Long?,
    val actualTime: Long?,
    val redAlliance: AllianceValidationRecord,
    val blueAlliance: AllianceValidationRecord,
    val isFullyScouted: Boolean,
    val hasAnomaly: Boolean,
    val matchWarning: String? = null,
    /** Match videos published by The Blue Alliance; empty when none are available. */
    val videos: List<MatchVideo> = emptyList()
)

@Serializable
data class TeamValidationRecord(
    val teamNumber: Int,
    val teamKey: String,
    val nickname: String?,
    val scoutedMatchCount: Int,
    val averageScoutedScore: Double?,
    val epa: Double?,
    val opr: Double?,
    @kotlinx.serialization.json.JsonNames("exp")
    val xP: Double? = null,
    val epaDiff: Double?,
    val oprDiff: Double?,
    @kotlinx.serialization.json.JsonNames("expDiff")
    val xPDiff: Double? = null,
    val isAnomaly: Boolean,
    val anomalyReason: String? = null,
    val hasDiscrepancy: Boolean = false
)

@Serializable
data class ValidationSummaryResponse(
    val eventKey: String,
    val totalMatches: Int,
    val fullyScoutedMatches: Int,
    val incompleteMatches: Int,
    val unscoutedMatches: Int,
    val matchesWithAnomalies: Int,
    val teamsAnalyzed: Int,
    val teamsWithAnomalies: Int,
    val useStatboticsEpa: Boolean,
    val useTbaOpr: Boolean,
    @kotlinx.serialization.json.JsonNames("useMatch13Exp")
    val useMatch13xP: Boolean = false,
    val threshold: Double,
    val matches: List<MatchValidationRecord>,
    val teams: List<TeamValidationRecord>
)

@Serializable
data class UserSessionsResponse(
    val sessions: List<com.obsidianscout.auth.UserSessionInfo>
)

@Serializable
data class RevokeSessionResponse(
    val success: Boolean = true,
    val message: String,
    val revokedCount: Int? = null
)

@Serializable
data class ClearEventCacheRequest(
    val eventKey: String
)

@Serializable
data class ClearOldEventCachesRequest(
    val olderThanYear: Int
)

@Serializable
data class DeleteEventScoutingDataRequest(
    val eventKey: String,
    val teamNumber: Int? = null,
    val program: String = "FRC",
    val confirmText: String = ""
)

@Serializable
data class DeleteTeamDataRequest(
    val teamNumber: Int,
    val program: String = "FRC",
    val confirmText: String = ""
)

@Serializable
data class PruneConfigRevisionsRequest(
    val keepLatestPerKind: Int = 10
)

@Serializable
data class PruneChatMessagesRequest(
    val olderThanDays: Int = 90
)

@Serializable
data class PruneErrorReportsRequest(
    val deleteOnlyResolved: Boolean = false
)

@Serializable
data class ToggleQuorumFallbackRequest(
    val targetIp: String = "local",
    val enabled: Boolean = false
)

@Serializable
data class UpdateQuorumFallbackConfigRequest(
    val targetIp: String = "local",
    val enabled: Boolean? = null,
    val sqliteFile: String? = null,
    val syncIntervalSeconds: Long? = null,
    val scoutingRetentionDays: Int? = null,
    val mirrorAllData: Boolean? = null,
    val mirrorUsers: Boolean? = null,
    val mirrorScouting: Boolean? = null,
    val mirrorApiData: Boolean? = null,
    val mirrorConfigs: Boolean? = null,
    val mirrorAlliances: Boolean? = null,
    val mirrorChat: Boolean? = null,
    val mirrorNotificationsSecrets: Boolean? = null,
    val mirrorCustomAnalytics: Boolean? = null
)

@Serializable
data class TargetNodeActionRequest(
    val targetIp: String = "local"
)

@Serializable
data class TeamSecretResponse(
    val success: Boolean = true,
    val teamSecret: String,
    val teamNumber: Int
)

@Serializable
data class UpdateAutoBackupConfigRequest(
    val enabled: Boolean? = null,
    val retentionDays: Int? = null,
    val targetIp: String? = null
)

/** A change to the redis section of app-config.json. Null fields keep the node's current value. */
@Serializable
data class RedisConfigUpdateRequest(
    val enabled: Boolean? = null,
    val requirePassword: Boolean? = null,
    val host: String? = null,
    val port: Int? = null,
    /** A new password. Null or blank keeps the stored one; use [clearPassword] to remove it. */
    val password: String? = null,
    val clearPassword: Boolean = false,
    val maxMemoryPercent: Double? = null,
    val minMemoryMb: Long? = null,
    val maxMemoryMb: Long? = null
)

/** One node's saved Redis settings and live state. The password itself is never sent, only whether one is set. */
@Serializable
data class RedisNodeConfigDto(
    val nodeIp: String,
    val isLocal: Boolean,
    val reachable: Boolean = true,
    val error: String? = null,
    val enabled: Boolean = false,
    val requirePassword: Boolean = true,
    val host: String = "",
    val port: Int = 6379,
    val passwordSet: Boolean = false,
    val maxMemoryPercent: Double = 0.40,
    val minMemoryMb: Long = 64L,
    val maxMemoryMb: Long = 8192L,
    val isReady: Boolean = false,
    val isHost: Boolean = false,
    val canHostRedis: Boolean = false,
    val installProgress: String? = null
)

@Serializable
data class RedisInstallRequest(
    val sudoPassword: String? = null,
    val targetIp: String = "all"
)

@Serializable
data class ToggleAutoBackupRequest(
    val targetIp: String = "local",
    val enabled: Boolean = true
)











