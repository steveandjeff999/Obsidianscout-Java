package com.obsidianscout.routes

import com.obsidianscout.auth.clientIp
import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.scouting.AllianceService
import com.obsidianscout.analytics.AnalyticsService
import com.obsidianscout.analytics.PredictorService
import com.obsidianscout.analytics.ValidationService
import com.obsidianscout.config.ConfigMigrationService
import com.obsidianscout.config.GamepadProfileService
import com.obsidianscout.config.GamepadProfileDTO
import com.obsidianscout.config.GamepadProfileListResponse
import com.obsidianscout.config.GamepadProfileResponse
import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.UserSession
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.requireAdmin
import com.obsidianscout.auth.requireAnalyticsOrAbove
import com.obsidianscout.auth.requireSession
import com.obsidianscout.auth.requireSuperAdmin
import com.obsidianscout.auth.requireSuperAdminOrClusterAuth
import com.obsidianscout.auth.EmailService
import com.obsidianscout.auth.TeamSecretService
import com.obsidianscout.db.PasswordResetTokens
import com.obsidianscout.db.PushSubscriptions
import com.obsidianscout.db.PushNotificationService
import com.obsidianscout.db.FcmService
import com.obsidianscout.config.AppConfigLoader
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.update
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.core.SqlExpressionBuilder
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.lowerCase
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.integrations.ApiSettings
import com.obsidianscout.integrations.IntegrationService
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.integrations.SyncScheduler
import com.obsidianscout.integrations.SmtpSettings
import com.obsidianscout.integrations.CloudflaredSettings
import com.obsidianscout.admin.CloudflaredService
import com.obsidianscout.scouting.PitScoutingService
import com.obsidianscout.scouting.QualitativeScoutingService
import com.obsidianscout.scouting.QualitativeScoutingEntryRecord
import com.obsidianscout.scouting.ScoutingService
import com.obsidianscout.scouting.ScoutingAssignmentService
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.HttpHeaders
import io.ktor.server.application.ApplicationCallPipeline
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.Application
import io.ktor.server.application.call
import io.ktor.server.request.receive
import io.ktor.server.request.receiveText
import io.ktor.server.response.respond
import io.ktor.server.response.respondRedirect
import io.ktor.server.response.respondText
import io.ktor.server.response.respondBytes
import io.ktor.server.response.respondFile
import io.ktor.server.request.receiveMultipart
import io.ktor.http.content.PartData
import io.ktor.http.content.streamProvider
import io.ktor.server.routing.Route
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.patch
import io.ktor.server.routing.delete
import io.ktor.server.routing.route
import io.ktor.server.routing.routing
import io.ktor.server.http.content.staticResources
import io.ktor.server.http.content.staticFiles
import java.io.File
import io.ktor.server.sessions.clear
import io.ktor.server.sessions.sessions
import io.ktor.server.sessions.set
import io.ktor.server.sessions.get
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.CloseReason
import io.ktor.websocket.close
import com.obsidianscout.utils.*
import com.obsidianscout.db.AllianceMemberships
import com.obsidianscout.db.ScoutingAlliances
import com.obsidianscout.db.ChatService
import com.obsidianscout.db.ChatMessages

internal const val FORGOT_PASSWORD_GENERIC_MESSAGE =
    "If an account matches those details and has an email address, a password reset link has been sent to it."

/**
 * Every forgot-password request counts against the shared login limiter (per IP and per
 * account identifier), which caps email sends and account probing.
 */
internal fun checkForgotPasswordRateLimit(ip: String, identifier: String) {
    val key = "reset:${identifier.trim().lowercase()}"
    if (!com.obsidianscout.auth.LoginRateLimiter.checkAllowed(ip, key)) {
        throw com.obsidianscout.auth.ApiException(HttpStatusCode.TooManyRequests, "Too many requests. Please wait 60 seconds.")
    }
    com.obsidianscout.auth.LoginRateLimiter.recordFailedAttempt(ip, key, isLogin = false)
}

/**
 * Runs a sign-up under the shared login limiter: refused ones count, which caps guessing approval codes and looking for
 * usernames. A sign-up that works doesn't reset the count, or guesses could be hidden between throwaway accounts.
 */
internal suspend fun <T> withRegistrationRateLimit(ip: String, username: String, register: suspend () -> T): T {
    if (!com.obsidianscout.auth.LoginRateLimiter.checkAllowed(ip, username)) {
        throw com.obsidianscout.auth.ApiException(
            HttpStatusCode.TooManyRequests,
            "Too many failed attempts. Please wait 60 seconds.",
            "RATE_LIMITED"
        )
    }
    return try {
        register()
    } catch (e: com.obsidianscout.auth.ApiException) {
        com.obsidianscout.auth.LoginRateLimiter.recordFailedAttempt(ip, username, isLogin = false)
        throw e
    }
}

/** Whether [session] doesn't need to be asked to accept the terms here: a browser always needs the age check with it. */
internal fun ApplicationCall.termsAccepted(session: UserSession): Boolean = session.publicView ||
    if (isFromBrowser() && request.headers["X-Mobile-App"] == null) com.obsidianscout.scouting.LegalService.hasAccepted(session.userId)
    else com.obsidianscout.scouting.LegalService.hasAcceptedInApp(session)

/** Browsers always run the current pages; apps send neither header, and older ones stay in use for a while. */
internal fun ApplicationCall.isFromBrowser(): Boolean = request.headers["Origin"] != null || request.headers["Sec-Fetch-Site"] != null

fun Route.authRoutes() {
            route("/auth") {
                post("/login") {
                    val request = call.receive<LoginRequest>()
                    val ipAddress = call.clientIp()

                    if (!com.obsidianscout.auth.LoginRateLimiter.checkAllowed(ipAddress, request.username)) {
                        throw com.obsidianscout.auth.ApiException(
                            HttpStatusCode.TooManyRequests,
                            "Too many failed attempts. Please wait 60 seconds."
                        )
                    }
                    com.obsidianscout.security.LoginGuard.check(call, request.username, request.teamNumber, request.program)

                    val user = AuthService.login(
                        username = request.username,
                        teamNumber = request.teamNumber,
                        password = request.password,
                        program = request.program
                    )
                    if (user == null) {
                        com.obsidianscout.security.LoginGuard.onFailure(call, request.username, request.teamNumber, request.program)
                        throw com.obsidianscout.auth.ApiException(
                            HttpStatusCode.Unauthorized,
                            "Invalid credentials"
                        )
                    }
                    com.obsidianscout.auth.LoginRateLimiter.clear(ipAddress, request.username)
                    com.obsidianscout.security.LoginGuard.onSuccess(call, user.id, user.username, user.teamNumber, user.program)

                    val userUuid = UUID.fromString(user.id)
                    val userAgent = call.request.headers["User-Agent"] ?: ""
                    val deviceId = call.request.headers["X-Device-Id"]
                    val deviceName = call.request.headers["X-Device-Name"]
                    val sessionExpiresAt = if (request.keepMeLoggedIn) {
                        Instant.now().plus(30, ChronoUnit.DAYS)
                    } else {
                        Instant.now().plus(12, ChronoUnit.HOURS)
                    }
                    val sessionUuid = AuthService.createSession(
                        userId = userUuid,
                        clientType = "web",
                        userAgent = userAgent,
                        ipAddress = ipAddress,
                        customDeviceName = deviceName,
                        expiresAt = sessionExpiresAt,
                        deviceId = deviceId
                    )

                    val session = UserSession(
                        userId = user.id,
                        username = user.username,
                        teamNumber = user.teamNumber,
                        program = user.program,
                        role = user.role,
                        email = user.email,
                        profilePicture = null,
                        notificationPreference = user.notificationPreference,
                        tourProgress = user.tourProgress,
                        nodeAlertsEnabled = user.nodeAlertsEnabled,
                        bugReportPreference = user.bugReportPreference,
                        localAiEnabled = user.localAiEnabled,
                        nonScoutingToolsEnabled = user.nonScoutingToolsEnabled,
                        sessionId = sessionUuid.toString()
                    )
                    call.attributes.put(com.obsidianscout.auth.KeepMeLoggedInSessionTransport.KEEP_ME_LOGGED_IN_KEY, request.keepMeLoggedIn)
                    call.sessions.set(session)

                    val responseSession = UserSession(
                        userId = user.id,
                        username = user.username,
                        teamNumber = user.teamNumber,
                        program = user.program,
                        role = user.role,
                        email = user.email,
                        profilePicture = AuthService.avatarReference(user),
                        notificationPreference = user.notificationPreference,
                        tourProgress = user.tourProgress,
                        nodeAlertsEnabled = user.nodeAlertsEnabled,
                        bugReportPreference = user.bugReportPreference,
                        localAiEnabled = user.localAiEnabled,
                        nonScoutingToolsEnabled = user.nonScoutingToolsEnabled,
                        sessionId = sessionUuid.toString()
                    )
                    call.respond(LoginResponse(responseSession))
                }
                // Signed out or not: someone blocked by the age check may have no account yet.
                post("/reactivate") {
                    val ipAddress = call.clientIp()
                    if (!com.obsidianscout.auth.LoginRateLimiter.checkAllowed(ipAddress, "")) {
                        throw com.obsidianscout.auth.ApiException(
                            HttpStatusCode.TooManyRequests,
                            "Too many failed attempts. Please wait 60 seconds."
                        )
                    }
                    try {
                        com.obsidianscout.auth.AgeReactivationService.redeem(call.receive<com.obsidianscout.auth.AgeReactivationRequest>().code)
                    } catch (e: com.obsidianscout.auth.ApiException) {
                        com.obsidianscout.auth.LoginRateLimiter.recordFailedAttempt(ipAddress, "", isLogin = false)
                        throw e
                    }
                    call.respond(mapOf("reactivated" to true))
                }
                // Asked before anything else on the sign-up form is sent. The birth date is not kept.
                post("/age-check") {
                    val request = call.receive<com.obsidianscout.auth.AgeCheckRequest>()
                    call.respond(com.obsidianscout.auth.AgeCheckResponse(com.obsidianscout.auth.BirthDateCheck.isOldEnough(request.birthDate)))
                }
                post("/register") {
                    val request = call.receive<RegisterRequest>()
                    val ipAddress = call.clientIp()

                    // Browsers always run the current sign-up form. Apps don't send the terms version: they accept right after.
                    if (call.isFromBrowser() && request.acceptedTermsVersion != com.obsidianscout.scouting.LegalService.CURRENT_VERSION) {
                        throw com.obsidianscout.auth.ApiException(
                            HttpStatusCode.BadRequest,
                            "Please agree to the current Terms of Service and Privacy Policy. Reload the page and try again."
                        )
                    }

                    // Needed from everyone, or leaving it out would skip the check.
                    com.obsidianscout.auth.BirthDateCheck.requireOldEnough(request.birthDate)

                    val user = withRegistrationRateLimit(ipAddress, request.username) {
                        AuthService.register(
                            username = request.username,
                            teamNumber = request.teamNumber,
                            password = request.password,
                            program = request.program,
                            role = request.role,
                            email = request.email,
                            adminApprovalCode = request.adminApprovalCode
                        )
                    }
                    // Anyone who signs up without this (an older app) is asked on their first page.
                    request.acceptedTermsVersion?.let { com.obsidianscout.scouting.LegalService.accept(user.id, it, ageChecked = true) }

                    val userUuid = UUID.fromString(user.id)
                    val userAgent = call.request.headers["User-Agent"] ?: ""
                    val deviceId = call.request.headers["X-Device-Id"]
                    val deviceName = call.request.headers["X-Device-Name"]
                    val sessionExpiresAt = if (request.keepMeLoggedIn) {
                        Instant.now().plus(30, ChronoUnit.DAYS)
                    } else {
                        Instant.now().plus(12, ChronoUnit.HOURS)
                    }
                    val sessionUuid = AuthService.createSession(
                        userId = userUuid,
                        clientType = "web",
                        userAgent = userAgent,
                        ipAddress = ipAddress,
                        customDeviceName = deviceName,
                        expiresAt = sessionExpiresAt,
                        deviceId = deviceId
                    )

                    val session = UserSession(
                        userId = user.id,
                        username = user.username,
                        teamNumber = user.teamNumber,
                        program = user.program,
                        role = user.role,
                        email = user.email,
                        profilePicture = null,
                        notificationPreference = user.notificationPreference,
                        tourProgress = user.tourProgress,
                        nodeAlertsEnabled = user.nodeAlertsEnabled,
                        bugReportPreference = user.bugReportPreference,
                        localAiEnabled = user.localAiEnabled,
                        nonScoutingToolsEnabled = user.nonScoutingToolsEnabled,
                        sessionId = sessionUuid.toString()
                    )
                    call.attributes.put(com.obsidianscout.auth.KeepMeLoggedInSessionTransport.KEEP_ME_LOGGED_IN_KEY, request.keepMeLoggedIn)
                    call.sessions.set(session)

                    val responseSession = UserSession(
                        userId = user.id,
                        username = user.username,
                        teamNumber = user.teamNumber,
                        program = user.program,
                        role = user.role,
                        email = user.email,
                        profilePicture = AuthService.avatarReference(user),
                        notificationPreference = user.notificationPreference,
                        tourProgress = user.tourProgress,
                        nodeAlertsEnabled = user.nodeAlertsEnabled,
                        bugReportPreference = user.bugReportPreference,
                        localAiEnabled = user.localAiEnabled,
                        nonScoutingToolsEnabled = user.nonScoutingToolsEnabled,
                        sessionId = sessionUuid.toString()
                    )
                    call.respond(LoginResponse(responseSession))
                }
                post("/logout") {
                    val session = call.sessions.get<UserSession>()
                    if (session != null && !session.sessionId.isNullOrBlank()) {
                        val userUuid = runCatching { UUID.fromString(session.userId) }.getOrNull()
                        val sessionUuid = runCatching { UUID.fromString(session.sessionId) }.getOrNull()
                        if (userUuid != null && sessionUuid != null) {
                            AuthService.revokeSession(userUuid, sessionUuid)
                        }
                        com.obsidianscout.cache.RedisCache.evictAndBroadcast("obsidian:auth:session:${session.sessionId}")
                    }
                    call.sessions.clear<UserSession>()
                    call.respond(HttpStatusCode.NoContent)
                }
                get("/me") {
                    val session = call.requireSession()
                    val user = call.measure("user-db", "Get User DB Query") {
                        AuthService.getUserProfile(session.userId)
                    }
                        ?: throw com.obsidianscout.auth.ApiException(HttpStatusCode.Unauthorized, "User not found")
                    val responseSession = UserSession(
                        userId = user.id,
                        username = user.username,
                        teamNumber = user.teamNumber,
                        program = user.program,
                        role = user.role,
                        email = user.email,
                        profilePicture = user.profilePicture,
                        notificationPreference = user.notificationPreference,
                        tourProgress = user.tourProgress,
                        nodeAlertsEnabled = user.nodeAlertsEnabled,
                        bugReportPreference = user.bugReportPreference,
                        localAiEnabled = user.localAiEnabled,
                        nonScoutingToolsEnabled = user.nonScoutingToolsEnabled,
                        sessionId = session.sessionId
                    )
                    // If session attributes changed in DB (e.g. role, username, program, teamNumber, bugReportPreference), update cookie session WITHOUT bloated profilePicture
                    val cookieNeedsUpdate = session.role != user.role ||
                            session.username != user.username ||
                            session.teamNumber != user.teamNumber ||
                            session.program != user.program ||
                            session.bugReportPreference != user.bugReportPreference ||
                            session.localAiEnabled != user.localAiEnabled ||
                            session.nonScoutingToolsEnabled != user.nonScoutingToolsEnabled ||
                            session.profilePicture != null
                    if (cookieNeedsUpdate) {
                        call.sessions.set(responseSession.copy(profilePicture = null))
                    }
                    call.respond(
                        MeResponse(
                            responseSession,
                            com.obsidianscout.config.FeatureFlags.enabledFor(user.teamNumber, user.program),
                            termsAccepted = call.termsAccepted(responseSession)
                        )
                    )
                }
                get("/terms") {
                    val session = call.requireSession()
                    call.respond(
                        TermsStatusResponse(
                            com.obsidianscout.scouting.LegalService.CURRENT_VERSION,
                            call.termsAccepted(session)
                        )
                    )
                }
                post("/terms/accept") {
                    val session = call.requireSession()
                    val request = call.receive<AcceptTermsRequest>()
                    // Apps from before this check can't send a birth date. While app_age_check is off they may go without, but
                    // it is recorded that nobody checked, and a browser asks the person again.
                    val needsAge = call.isFromBrowser() || request.birthDate != null || com.obsidianscout.scouting.LegalService.appAgeCheckOn(session)
                    if (needsAge && !com.obsidianscout.auth.BirthDateCheck.isOldEnough(request.birthDate)) {
                        // Now we know who it is about, so the account can't just carry on.
                        if (com.obsidianscout.auth.AgeHoldService.holdSelf(session)) call.sessions.clear<UserSession>()
                        throw com.obsidianscout.auth.ApiException(
                            HttpStatusCode.BadRequest,
                            "You can't use this account because it would violate our Terms of Service.",
                            com.obsidianscout.auth.BirthDateCheck.REFUSED_CODE
                        )
                    }
                    if (session.publicView || !com.obsidianscout.scouting.LegalService.accept(session.userId, request.version, ageChecked = needsAge)) {
                        throw com.obsidianscout.auth.ApiException(HttpStatusCode.Conflict, "The terms have changed. Reload the page and try again.")
                    }
                    call.respond(TermsStatusResponse(com.obsidianscout.scouting.LegalService.CURRENT_VERSION, true))
                }
                get("/status") {
                    val session = if (call.sessions.get<UserSession>() != null) {
                        runCatching { call.requireSession() }.getOrNull()
                    } else {
                        null
                    }
                    val statbotics = if (session != null) com.obsidianscout.config.FeatureFlags.statboticsOn(session.teamNumber, session.program)
                        else com.obsidianscout.config.FeatureFlags.isOnForEveryone(com.obsidianscout.config.FeatureFlags.STATBOTICS)
                    call.respond(
                        LoginStatusResponse(
                            session != null,
                            statbotics,
                            com.obsidianscout.config.FeatureFlags.isOnForSome(com.obsidianscout.config.FeatureFlags.FTC_PROGRAM)
                        )
                    )
                }
                get("/providers") {
                    val providers = listOf(
                        AuthProviderInfo("local", true),
                        AuthProviderInfo("passkey", true),
                        AuthProviderInfo("oauth", false)
                    )
                    call.respond(AuthProvidersResponse(providers))
                }

                route("/passkey") {
                    post("/register/begin") {
                        val session = call.requireSession()
                        val origin = call.request.headers["Origin"]
                        val host = call.request.headers["Host"]
                        val optionsJson = com.obsidianscout.auth.PasskeyService.beginRegistrationJson(session, clientOrigin = origin, hostHeader = host)
                        call.respondText(optionsJson, io.ktor.http.ContentType.Application.Json)
                    }

                    post("/register/finish") {
                        val session = call.requireSession()
                        val request = call.receive<PasskeyRegisterFinishRequest>()
                        val origin = call.request.headers["Origin"]
                        val host = call.request.headers["Host"]
                        val userAgent = call.request.headers["User-Agent"]
                        val cred = com.obsidianscout.auth.PasskeyService.finishRegistration(
                            userSession = session,
                            credentialId = request.credentialId,
                            clientDataJSONBase64 = request.clientDataJSON,
                            attestationObjectBase64 = request.attestationObject,
                            friendlyName = request.friendlyName,
                            clientOrigin = origin,
                            hostHeader = host,
                            userAgent = userAgent
                        )
                        call.respond(cred)
                    }

                    post("/authenticate/begin") {
                        val request = try {
                            call.receive<PasskeyAuthBeginRequest>()
                        } catch (_: Exception) {
                            PasskeyAuthBeginRequest()
                        }
                        val ipAddress = call.clientIp()
                        // Blank username = IP-only limit; a shared literal key would let failures anywhere lock out everyone.
                        val rateKey = request.username?.trim().orEmpty()
                        if (!com.obsidianscout.auth.LoginRateLimiter.checkAllowed(ipAddress, rateKey)) {
                            call.response.headers.append("Retry-After", "60")
                            throw com.obsidianscout.auth.ApiException(HttpStatusCode.TooManyRequests, "Too many authentication attempts. Please wait 60 seconds.")
                        }
                        val origin = call.request.headers["Origin"]
                        val host = call.request.headers["Host"]
                        val optionsJson = com.obsidianscout.auth.PasskeyService.beginAuthenticationJson(
                            username = request.username,
                            teamNumber = request.teamNumber,
                            program = request.program,
                            clientOrigin = origin,
                            hostHeader = host
                        )
                        call.respondText(optionsJson, io.ktor.http.ContentType.Application.Json)
                    }

                    post("/authenticate/finish") {
                        val ipAddress = call.clientIp()
                        if (!com.obsidianscout.auth.LoginRateLimiter.checkAllowed(ipAddress, "")) {
                            call.response.headers.append("Retry-After", "60")
                            throw com.obsidianscout.auth.ApiException(HttpStatusCode.TooManyRequests, "Too many authentication attempts. Please wait 60 seconds.")
                        }
                        val request = call.receive<PasskeyAuthFinishRequest>()
                        val origin = call.request.headers["Origin"]
                        val host = call.request.headers["Host"]
                        val user = try {
                            com.obsidianscout.auth.PasskeyService.finishAuthentication(
                                credentialId = request.credentialId,
                                clientDataJSONBase64 = request.clientDataJSON,
                                authenticatorDataBase64 = request.authenticatorData,
                                signatureBase64 = request.signature,
                                userHandleBase64 = request.userHandle,
                                clientOrigin = origin,
                                hostHeader = host
                            )
                        } catch (e: Exception) {
                            com.obsidianscout.auth.LoginRateLimiter.recordFailedAttempt(ipAddress, "")
                            throw e
                        }

                        com.obsidianscout.auth.LoginRateLimiter.clear(ipAddress, "")
                        com.obsidianscout.auth.ProgramAccess.require(user.teamNumber, user.program, user.role)
                        val userUuid = UUID.fromString(user.id)
                        com.obsidianscout.security.LoginGuard.onPasskeySuccess(call, user.id, user.username, user.teamNumber, user.program)
                        val userAgent = call.request.headers["User-Agent"] ?: ""
                        val deviceId = call.request.headers["X-Device-Id"]
                        val deviceName = call.request.headers["X-Device-Name"]
                        val sessionExpiresAt = if (request.keepMeLoggedIn) {
                            Instant.now().plus(30, ChronoUnit.DAYS)
                        } else {
                            Instant.now().plus(12, ChronoUnit.HOURS)
                        }
                        val sessionUuid = AuthService.createSession(
                            userId = userUuid,
                            clientType = "web",
                            userAgent = userAgent,
                            ipAddress = ipAddress,
                            customDeviceName = deviceName,
                            expiresAt = sessionExpiresAt,
                            deviceId = deviceId
                        )

                        val session = UserSession(
                            userId = user.id,
                            username = user.username,
                            teamNumber = user.teamNumber,
                            program = user.program,
                            role = user.role,
                            email = user.email,
                            profilePicture = null,
                            notificationPreference = user.notificationPreference,
                            tourProgress = user.tourProgress,
                            nodeAlertsEnabled = user.nodeAlertsEnabled,
                            bugReportPreference = user.bugReportPreference,
                            localAiEnabled = user.localAiEnabled,
                            nonScoutingToolsEnabled = user.nonScoutingToolsEnabled,
                            sessionId = sessionUuid.toString()
                        )
                        call.attributes.put(com.obsidianscout.auth.KeepMeLoggedInSessionTransport.KEEP_ME_LOGGED_IN_KEY, request.keepMeLoggedIn)
                        call.sessions.set(session)

                        val responseSession = UserSession(
                            userId = user.id,
                            username = user.username,
                            teamNumber = user.teamNumber,
                            program = user.program,
                            role = user.role,
                            email = user.email,
                            profilePicture = AuthService.avatarReference(user),
                            notificationPreference = user.notificationPreference,
                            tourProgress = user.tourProgress,
                            nodeAlertsEnabled = user.nodeAlertsEnabled,
                            bugReportPreference = user.bugReportPreference,
                            localAiEnabled = user.localAiEnabled,
                            nonScoutingToolsEnabled = user.nonScoutingToolsEnabled,
                            sessionId = sessionUuid.toString()
                        )
                        call.respond(LoginResponse(responseSession))
                    }

                    get("/credentials") {
                        val session = call.requireSession()
                        val creds = com.obsidianscout.auth.PasskeyService.listCredentials(session)
                        call.respond(creds)
                    }

                    delete("/credentials/{id}") {
                        val session = call.requireSession()
                        val credId = call.parameters["id"] ?: throw com.obsidianscout.auth.ApiException(
                            HttpStatusCode.BadRequest, "Missing credential ID"
                        )
                        val deleted = com.obsidianscout.auth.PasskeyService.deleteCredential(session, credId)
                        if (!deleted) {
                            throw com.obsidianscout.auth.ApiException(HttpStatusCode.NotFound, "Credential not found")
                        }
                        call.respond(HttpStatusCode.NoContent)
                    }
                }

                post("/forgot-password") {
                    val request = call.receive<ForgotPasswordRequest>()
                    checkForgotPasswordRateLimit(call.clientIp(), request.email ?: "${request.teamNumber}:${request.username}")
                    val smtp = SettingsService.getSmtpSettings()
                    if (smtp.host.isBlank()) {
                        throw com.obsidianscout.auth.ApiException(
                            HttpStatusCode.ServiceUnavailable,
                            "SMTP email settings are not configured. Please contact a superadmin."
                        )
                    }

                    val token = java.util.UUID.randomUUID().toString()
                    val expires = java.time.Instant.now().plus(1, java.time.temporal.ChronoUnit.HOURS)

                    val userEmail: String
                    val isEmailRecovery = !request.email.isNullOrBlank()

                    if (isEmailRecovery) {
                        val recoverEmail = request.email!!.trim().lowercase()
                        val matchedUsers = com.obsidianscout.db.readTransaction {
                            com.obsidianscout.db.Users
                                .selectAll().where { com.obsidianscout.db.Users.email.lowerCase() eq recoverEmail.lowercase() }
                                .toList()
                        }
                        if (matchedUsers.isEmpty()) {
                            call.respond(mapOf("message" to FORGOT_PASSWORD_GENERIC_MESSAGE))
                            return@post
                        }
                        userEmail = recoverEmail

                        transaction {
                            // Invalidate older tokens for this email
                            com.obsidianscout.db.PasswordResetTokens.update({ 
                                (com.obsidianscout.db.PasswordResetTokens.email.lowerCase() eq recoverEmail.lowercase()) and 
                                (com.obsidianscout.db.PasswordResetTokens.used eq false) 
                            }) {
                                it[used] = true
                            }

                            // Insert new token associated with email
                            com.obsidianscout.db.PasswordResetTokens.insert {
                                it[userId] = null
                                it[com.obsidianscout.db.PasswordResetTokens.email] = recoverEmail
                                it[com.obsidianscout.db.PasswordResetTokens.token] = token
                                it[expiresAt] = expires
                            }
                        }
                    } else {
                        // Recover by username + teamNumber
                        val username = request.username?.trim()
                        val teamNumber = request.teamNumber
                        if (username.isNullOrBlank() || teamNumber == null) {
                            throw com.obsidianscout.auth.ApiException(
                                HttpStatusCode.BadRequest,
                                "Username and team number or email is required."
                            )
                        }

                        val user = com.obsidianscout.db.readTransaction {
                            com.obsidianscout.db.Users
                                .selectAll().where { 
                                    (com.obsidianscout.db.Users.username eq username) and 
                                    (com.obsidianscout.db.Users.teamNumber eq teamNumber) and
                                    (if (!request.program.isNullOrBlank()) (com.obsidianscout.db.Users.program eq request.program.uppercase()) else org.jetbrains.exposed.v1.core.Op.TRUE)
                                }
                                .limit(1)
                                .firstOrNull()
                        }

                        // Respond identically whether or not the account exists or has an email,
                        // so this endpoint cannot be used to discover accounts.
                        val foundEmail = user?.get(com.obsidianscout.db.Users.email)
                        if (user == null || foundEmail.isNullOrBlank()) {
                            call.respond(mapOf("message" to FORGOT_PASSWORD_GENERIC_MESSAGE))
                            return@post
                        }
                        userEmail = foundEmail
                        val userIdVal = user[com.obsidianscout.db.Users.id]

                        transaction {
                            // Invalidate older tokens for this user
                            com.obsidianscout.db.PasswordResetTokens.update({ 
                                (com.obsidianscout.db.PasswordResetTokens.userId eq userIdVal) and 
                                (com.obsidianscout.db.PasswordResetTokens.used eq false) 
                            }) {
                                it[used] = true
                            }

                            // Insert new token associated with user ID
                            com.obsidianscout.db.PasswordResetTokens.insert {
                                it[userId] = userIdVal
                                it[com.obsidianscout.db.PasswordResetTokens.email] = foundEmail
                                it[com.obsidianscout.db.PasswordResetTokens.token] = token
                                it[expiresAt] = expires
                            }
                        }
                    }

                    // Links must point at the configured site, never at a request header value.
                    val baseUrl = AppConfigLoader.load().getEffectiveSiteUrl()

                    try {
                        EmailService.sendForgotPasswordEmail(
                            to = userEmail,
                            username = if (isEmailRecovery) userEmail else request.username!!,
                            teamNumber = if (isEmailRecovery) -1 else request.teamNumber!!,
                            token = token,
                            baseUrl = baseUrl,
                            isApp = request.isApp || (call.request.headers["X-Client"] == "mobile")
                        )
                    } catch (e: Exception) {
                        call.application.environment.log.error("[forgot-password] Failed to send reset email: ${e.message}")
                        throw com.obsidianscout.auth.ApiException(
                            HttpStatusCode.InternalServerError,
                            "Failed to send the reset email. Please try again later or contact an administrator."
                        )
                    }

                    call.respond(mapOf("message" to FORGOT_PASSWORD_GENERIC_MESSAGE))
                }

                get("/verify-reset-token") {
                    val token = call.request.queryParameters["token"]
                        ?: throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Missing token")
                    
                    val tokenRow = com.obsidianscout.db.readTransaction {
                        com.obsidianscout.db.PasswordResetTokens
                            .selectAll().where { 
                                (com.obsidianscout.db.PasswordResetTokens.token eq token) and 
                                (com.obsidianscout.db.PasswordResetTokens.used eq false) 
                            }
                            .limit(1)
                            .firstOrNull()
                    }

                    if (tokenRow == null) {
                        call.respond(VerifyResetTokenResponse(valid = false))
                        return@get
                    }

                    val expiresAt = tokenRow[com.obsidianscout.db.PasswordResetTokens.expiresAt]
                    if (expiresAt.isBefore(java.time.Instant.now())) {
                        call.respond(VerifyResetTokenResponse(valid = false))
                        return@get
                    }

                    val userIdVal = tokenRow[com.obsidianscout.db.PasswordResetTokens.userId]
                    val emailVal = tokenRow[com.obsidianscout.db.PasswordResetTokens.email]

                    val accounts = com.obsidianscout.db.readTransaction {
                        if (userIdVal != null) {
                            com.obsidianscout.db.Users
                                .selectAll().where { com.obsidianscout.db.Users.id eq userIdVal }
                                .map { AccountInfo(it[com.obsidianscout.db.Users.id].value.toString(), it[com.obsidianscout.db.Users.username], it[com.obsidianscout.db.Users.teamNumber]) }
                        } else if (!emailVal.isNullOrBlank()) {
                            com.obsidianscout.db.Users
                                .selectAll().where { com.obsidianscout.db.Users.email.lowerCase() eq emailVal.lowercase() }
                                .map { AccountInfo(it[com.obsidianscout.db.Users.id].value.toString(), it[com.obsidianscout.db.Users.username], it[com.obsidianscout.db.Users.teamNumber]) }
                        } else {
                            emptyList()
                        }
                    }

                    if (accounts.isEmpty()) {
                        call.respond(VerifyResetTokenResponse(valid = false))
                        return@get
                    }

                    call.respond(VerifyResetTokenResponse(valid = true, accounts = accounts))
                }

                post("/reset-password") {
                    val request = call.receive<ResetPasswordRequest>()
                    
                    val tokenRow = com.obsidianscout.db.readTransaction {
                        com.obsidianscout.db.PasswordResetTokens
                            .selectAll().where { 
                                (com.obsidianscout.db.PasswordResetTokens.token eq request.token) and 
                                (com.obsidianscout.db.PasswordResetTokens.used eq false) 
                            }
                            .limit(1)
                            .firstOrNull()
                    }

                    if (tokenRow == null) {
                        throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Invalid or expired reset token.")
                    }

                    val expiresAt = tokenRow[com.obsidianscout.db.PasswordResetTokens.expiresAt]
                    if (expiresAt.isBefore(java.time.Instant.now())) {
                        throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Invalid or expired reset token.")
                    }

                    val tokenUserId = tokenRow[com.obsidianscout.db.PasswordResetTokens.userId]
                    val tokenEmail = tokenRow[com.obsidianscout.db.PasswordResetTokens.email]

                    val finalUserId = if (tokenUserId != null) {
                        tokenUserId.value.toString()
                    } else if (!tokenEmail.isNullOrBlank()) {
                        val reqUserId = request.userId
                            ?: throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Account selection is required.")
                        val reqUuid = runCatching { UUID.fromString(reqUserId) }.getOrElse {
                            throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Invalid user ID format.")
                        }
                        // Verify that the requested userId has the matching email address
                        val isValidAccount = com.obsidianscout.db.readTransaction {
                            com.obsidianscout.db.Users
                                .selectAll().where { 
                                    (com.obsidianscout.db.Users.id eq reqUuid) and 
                                    (com.obsidianscout.db.Users.email.lowerCase() eq tokenEmail.lowercase()) 
                                }
                                .any()
                        }
                        if (!isValidAccount) {
                            throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Invalid account selected.")
                        }
                        reqUserId
                    } else {
                        throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Invalid reset token.")
                    }
                    
                    // The account as it was before the reset (the reset may rename it), to lift any security protection on it.
                    val accountBeforeReset = runCatching { com.obsidianscout.auth.AuthService.getUserById(finalUserId) }.getOrNull()

                    // Validate and hash before the transaction: hashing suspends on CryptoDispatcher.
                    if (request.newPassword.isBlank()) throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Password cannot be blank")
                    com.obsidianscout.auth.AuthService.validatePassword(request.newPassword)
                    val newPasswordHash = com.obsidianscout.auth.AuthService.hashPassword(request.newPassword)

                    transaction {
                        // Claim the token first so concurrent requests cannot both use it.
                        val claimed = com.obsidianscout.db.PasswordResetTokens.update({
                            (com.obsidianscout.db.PasswordResetTokens.id eq tokenRow[com.obsidianscout.db.PasswordResetTokens.id]) and
                            (com.obsidianscout.db.PasswordResetTokens.used eq false)
                        }) {
                            it[used] = true
                        }
                        if (claimed == 0) {
                            throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Invalid or expired reset token.")
                        }

                        com.obsidianscout.auth.AuthService.updateUserWithHash(
                            callerSession = com.obsidianscout.auth.UserSession(
                                userId = finalUserId,
                                username = "SYSTEM",
                                teamNumber = 0,
                                role = com.obsidianscout.auth.UserRole.SUPERADMIN
                            ),
                            targetUserId = finalUserId,
                            newUsername = request.newUsername?.takeIf { it.isNotBlank() },
                            newPasswordHash = newPasswordHash,
                            newRole = null
                        )
                    }
                    // A reset usually means the old password may be compromised: sign out everywhere.
                    com.obsidianscout.auth.AuthService.revokeAllSessions(UUID.fromString(finalUserId))
                    // A reset proves the account holder: lift any protection the security layer put on it.
                    runCatching {
                        val after = com.obsidianscout.auth.AuthService.getUserById(finalUserId)
                        listOfNotNull(accountBeforeReset, after).distinctBy { Triple(it.username, it.teamNumber, it.program) }.forEach {
                            com.obsidianscout.security.AccountProtection.clear(it.username, it.teamNumber, it.program, "password reset", call.clientIp())
                        }
                    }

                    call.respond(mapOf("message" to "Credentials have been reset successfully."))
                }
            }

            // Self-service profile and settings endpoint (any authenticated user)
            put("/user/profile-picture") {
                val session = call.requireSession()
                val request = call.receive<UpdateUserRequest>()
                val updated = AuthService.updateUser(
                    callerSession = session,
                    targetUserId = session.userId,
                    newUsername = request.username?.trim()?.takeIf { it.isNotBlank() },
                    newPassword = request.password?.takeIf { it.isNotBlank() },
                    newRole = null,
                    newEmail = request.email,
                    newProfilePicture = request.profilePicture,
                    clearProfilePicture = request.clearProfilePicture,
                    newNotificationPreference = request.notificationPreference,
                    newNodeAlertsEnabled = if (session.role == UserRole.SUPERADMIN) request.nodeAlertsEnabled else null,
                    newBugReportPreference = request.bugReportPreference,
                    newLocalAiEnabled = request.localAiEnabled,
                    newNonScoutingToolsEnabled = request.nonScoutingToolsEnabled
                )
                // Refresh the session so /api/auth/me returns the updated details
                val updatedSession = session.copy(
                    username = updated.username,
                    profilePicture = null,
                    email = updated.email,
                    notificationPreference = updated.notificationPreference,
                    tourProgress = updated.tourProgress,
                    nodeAlertsEnabled = updated.nodeAlertsEnabled,
                    bugReportPreference = updated.bugReportPreference,
                    localAiEnabled = updated.localAiEnabled,
                    nonScoutingToolsEnabled = updated.nonScoutingToolsEnabled
                )
                call.sessions.set(updatedSession)
                call.respond(updated.copy(profilePicture = AuthService.avatarReference(updated)))
            }

            put("/user") {
                val session = call.requireSession()
                val request = call.receive<UpdateUserRequest>()
                val updated = AuthService.updateUser(
                    callerSession = session,
                    targetUserId = session.userId,
                    newUsername = request.username?.trim()?.takeIf { it.isNotBlank() },
                    newPassword = request.password?.takeIf { it.isNotBlank() },
                    newRole = null,
                    newEmail = request.email,
                    newProfilePicture = request.profilePicture,
                    clearProfilePicture = request.clearProfilePicture,
                    newNotificationPreference = request.notificationPreference,
                    newNodeAlertsEnabled = if (session.role == UserRole.SUPERADMIN) request.nodeAlertsEnabled else null,
                    newBugReportPreference = request.bugReportPreference,
                    newLocalAiEnabled = request.localAiEnabled,
                    newNonScoutingToolsEnabled = request.nonScoutingToolsEnabled
                )
                // Refresh the session so /api/auth/me returns the updated details
                val updatedSession = session.copy(
                    username = updated.username,
                    profilePicture = null,
                    email = updated.email,
                    notificationPreference = updated.notificationPreference,
                    tourProgress = updated.tourProgress,
                    nodeAlertsEnabled = updated.nodeAlertsEnabled,
                    bugReportPreference = updated.bugReportPreference,
                    localAiEnabled = updated.localAiEnabled,
                    nonScoutingToolsEnabled = updated.nonScoutingToolsEnabled
                )
                call.sessions.set(updatedSession)
                call.respond(updated.copy(profilePicture = AuthService.avatarReference(updated)))
            }

            // Profile pictures of teammates, referenced by URL from chat messages.
            get("/users/{id}/avatar") {
                val session = call.requireSession()
                val targetUuid = runCatching { UUID.fromString(call.parameters["id"]) }.getOrNull()
                    ?: throw com.obsidianscout.auth.ApiException(HttpStatusCode.NotFound, "Not found")
                val row = com.obsidianscout.db.readTransaction {
                    com.obsidianscout.db.Users
                        .select(com.obsidianscout.db.Users.teamNumber, com.obsidianscout.db.Users.program, com.obsidianscout.db.Users.profilePicture)
                        .where { com.obsidianscout.db.Users.id eq targetUuid }
                        .firstOrNull()
                } ?: throw com.obsidianscout.auth.ApiException(HttpStatusCode.NotFound, "Not found")
                val sameTeam = row[com.obsidianscout.db.Users.teamNumber] == session.teamNumber &&
                        row[com.obsidianscout.db.Users.program] == session.program
                if (!sameTeam && session.role != UserRole.SUPERADMIN) {
                    throw com.obsidianscout.auth.ApiException(HttpStatusCode.NotFound, "Not found")
                }
                val image = row[com.obsidianscout.db.Users.profilePicture]?.let { AuthService.loadProfilePicture(it) }
                    ?: throw com.obsidianscout.auth.ApiException(HttpStatusCode.NotFound, "Not found")
                // Chat links to ?v=<picture hash>, so a new picture gets a new URL and this one never changes.
                // (Without ?v= the interceptor in App.kt has already set the usual API no-cache header.)
                if (call.request.queryParameters["v"] != null) {
                    call.response.headers.append(HttpHeaders.CacheControl, "private, max-age=31536000, immutable")
                }
                call.respondBytes(image.second, ContentType.parse(image.first))
            }

            get("/user/tour-progress") {
                val session = call.requireSession()
                val user = AuthService.getUserById(session.userId)
                    ?: throw com.obsidianscout.auth.ApiException(HttpStatusCode.Unauthorized, "User not found")
                val rawProgress = user.tourProgress ?: "{}"
                call.respondText(rawProgress, ContentType.Application.Json)
            }

            post("/user/tour-progress") {
                val session = call.requireSession()
                val request = call.receive<String>()
                val updated = AuthService.updateUser(
                    callerSession = session,
                    targetUserId = session.userId,
                    newUsername = null,
                    newPassword = null,
                    newRole = null,
                    newEmail = null,
                    newProfilePicture = null,
                    clearProfilePicture = false,
                    newNotificationPreference = null,
                    newTourProgress = request
                )
                val updatedSession = session.copy(
                    tourProgress = updated.tourProgress
                )
                call.sessions.set(updatedSession)
                call.respond(HttpStatusCode.OK, mapOf("message" to "Tour progress updated"))
            }

            delete("/user") {
                val session = call.requireSession()
                AuthService.deleteUser(session, session.userId)
                call.sessions.clear<UserSession>()
                call.respond(HttpStatusCode.NoContent)
            }

            get("/user/sessions") {
                val session = call.requireSession()
                val userUuid = UUID.fromString(session.userId)
                val sessions = AuthService.listSessions(userUuid, session.sessionId)
                call.respond(UserSessionsResponse(sessions))
            }

            delete("/user/sessions/{id}") {
                val session = call.requireSession()
                val targetIdStr = call.parameters["id"]
                    ?: throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Missing session ID")
                val targetUuid = runCatching { UUID.fromString(targetIdStr) }.getOrElse {
                    throw com.obsidianscout.auth.ApiException(HttpStatusCode.BadRequest, "Invalid session ID format")
                }
                val userUuid = UUID.fromString(session.userId)
                val deleted = AuthService.revokeSession(userUuid, targetUuid)
                if (!deleted) {
                    throw com.obsidianscout.auth.ApiException(HttpStatusCode.NotFound, "Session not found")
                }
                if (targetIdStr == session.sessionId) {
                    call.sessions.clear<UserSession>()
                }
                call.respond(RevokeSessionResponse(success = true, message = "Session revoked successfully"))
            }

            delete("/user/sessions") {
                val session = call.requireSession()
                val userUuid = UUID.fromString(session.userId)
                val duplicatesOnly = call.request.queryParameters["duplicatesOnly"]?.toBooleanStrictOrNull() ?: false
                if (duplicatesOnly) {
                    val count = AuthService.cleanDuplicateSessions(userUuid)
                    call.respond(RevokeSessionResponse(success = true, revokedCount = count, message = "Cleaned up $count duplicate or stale device session(s)"))
                    return@delete
                }
                val othersOnly = call.request.queryParameters["othersOnly"]?.toBooleanStrictOrNull() ?: false
                if (othersOnly) {
                    val count = AuthService.revokeAllOtherSessions(userUuid, session.sessionId)
                    call.respond(RevokeSessionResponse(success = true, revokedCount = count, message = "All other sessions revoked successfully"))
                } else {
                    val count = AuthService.revokeAllSessions(userUuid)
                    call.sessions.clear<UserSession>()
                    call.respond(RevokeSessionResponse(success = true, revokedCount = count, message = "All sessions revoked successfully"))
                }
            }
}