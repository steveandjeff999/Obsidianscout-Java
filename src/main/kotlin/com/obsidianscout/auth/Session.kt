package com.obsidianscout.auth

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.httpMethod
import io.ktor.server.request.path
import io.ktor.server.request.receive
import io.ktor.server.request.uri
import io.ktor.server.sessions.get
import io.ktor.server.sessions.set
import io.ktor.server.sessions.clear
import io.ktor.server.sessions.sessions
import kotlinx.serialization.Serializable
import io.ktor.server.sessions.SessionTransport
import io.ktor.server.sessions.CookieConfiguration
import io.ktor.server.sessions.SessionTransportTransformer
import io.ktor.server.sessions.SessionTransportTransformerMessageAuthentication
import io.ktor.server.sessions.transformRead
import io.ktor.server.sessions.transformWrite
import io.ktor.http.Cookie
import io.ktor.util.AttributeKey
import com.obsidianscout.db.DatabaseFactory
import com.obsidianscout.db.Users
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.util.UUID

import com.obsidianscout.db.UserSessions
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.or
import java.time.Instant

@Serializable
data class UserSession(
    val userId: String,
    val username: String,
    val teamNumber: Int,
    val program: String = "FRC",
    val role: UserRole,
    val email: String? = null,
    val profilePicture: String? = null,
    val notificationPreference: String = "all",
    val tourProgress: String? = null,
    val nodeAlertsEnabled: Boolean = false,
    val bugReportPreference: String = "ask",
    val localAiEnabled: Boolean = false,
    val nonScoutingToolsEnabled: Boolean = false,
    val sessionId: String? = null,
    /** Synthetic read-only session for a public data request (/api/public/...). Never stored in a cookie. */
    val publicView: Boolean = false,
    /**
     * The guest link in use (/api/guest/...). [publicView] is set too, so everything closed to visitors is closed to
     * guests; this only settles what they may save. Exists for one request and is never stored.
     */
    @kotlinx.serialization.Transient
    val guest: com.obsidianscout.guest.GuestContext? = null,
    /**
     * Set only on the per-request session [requireAdminOrPage] hands a CUSTOM user who was given an admin page:
     * that user's own pages. Such a session acts as a team admin for the one request and is never stored.
     */
    @kotlinx.serialization.Transient
    val actingCustomPages: List<String>? = null
)

/** A passed session check as Redis holds it, with the cookie lifetime a re-issued cookie must keep. */
@Serializable
data class CachedSessionCheck(
    val session: UserSession,
    val keepMeLoggedIn: Boolean,
    val authVersion: Long,
    /** HMAC over the cache key and the other fields: anyone who can write to Redis must not be able to mint a role. */
    val mac: String = ""
)

/**
 * Signs and checks [CachedSessionCheck] entries. The key is derived from the cluster secret for this one purpose, so a
 * cached entry can't be forged without the secret, moved to another session's key, or reused as any other signature.
 */
internal object SessionCheckCacheSigner {
    private fun key(): String? {
        val secret = ClusterSecretService.getSessionSecret()
        if (secret.isBlank()) return null
        return ClusterCryptoUtils.hmacSha256("obsidianscout/redis-session-check/v1", secret)
    }

    private fun signingData(cacheKey: String, check: CachedSessionCheck): String =
        cacheKey + "\n" + check.keepMeLoggedIn + "\n" + check.authVersion + "\n" +
            com.obsidianscout.config.JsonSupport.json.encodeToString(UserSession.serializer(), check.session)

    /** The entry with its MAC set, or null when there is no secret to sign with (then nothing is cached). */
    fun sign(cacheKey: String, check: CachedSessionCheck): CachedSessionCheck? {
        val k = key() ?: return null
        return check.copy(mac = ClusterCryptoUtils.hmacSha256(signingData(cacheKey, check.copy(mac = "")), k))
    }

    fun verify(cacheKey: String, check: CachedSessionCheck): Boolean {
        val k = key() ?: return false
        return ClusterCryptoUtils.verifyHmac(signingData(cacheKey, check.copy(mac = "")), check.mac, k)
    }
}

/** How long a passed session check is reused. Pages poll every 10-30 seconds, so a few seconds missed almost every time. */
private const val SESSION_CHECK_CACHE_SECONDS = 60L

/** [errorCode] is for errors the apps show in their own way. */
class ApiException(val status: HttpStatusCode, override val message: String, val errorCode: String? = null) : RuntimeException(message)

/**
 * The user columns a session check needs. Leaves out the profile picture (up to 1 MB of base64) and the password
 * hash: this runs on every authenticated request.
 */
private val lastNotSignedInLog = java.util.concurrent.atomic.AtomicLong(0L)

private val sessionUserColumns = listOf(
    Users.id, Users.username, Users.teamNumber, Users.program, Users.role, Users.email,
    Users.notificationPreference, Users.tourProgress, Users.nodeAlertsEnabled, Users.bugReportPreference,
    Users.localAiEnabled, Users.nonScoutingToolsEnabled
)

suspend fun ApplicationCall.requireSession(): UserSession {
    val session = checkSession()
    // The session itself is kept, so people are signed in again if the program is turned back on.
    if (!session.publicView && !ProgramAccess.allows(session.teamNumber, session.program, session.role)) {
        throw ApiException(HttpStatusCode.Unauthorized, ProgramAccess.MESSAGE, ProgramAccess.ERROR_CODE)
    }
    requireTermsForWrites(session)
    return session
}

/**
 * Until someone has accepted the terms, which includes the age check, a browser may not store anything for them. Reading
 * is left alone: pages load behind the terms dialog. Apps have to as well unless the app_age_check flag is off, for older ones
 * that can't ask for a birth date.
 */
private fun ApplicationCall.requireTermsForWrites(session: UserSession) {
    if (session.publicView || request.httpMethod == HttpMethod.Get || request.httpMethod == HttpMethod.Head) return
    val path = request.path()
    // Accepting, signing out, contacting us and deleting your own account have to work without it.
    if (path.startsWith("/api/auth/") || path.startsWith("/api/contact") || path == "/api/user") return
    val browser = request.headers["X-Mobile-App"] == null && (request.headers["Origin"] != null || request.headers["Sec-Fetch-Site"] != null)
    if (if (browser) com.obsidianscout.scouting.LegalService.hasAcceptedCached(session.userId) else com.obsidianscout.scouting.LegalService.appMayWrite(session)) return
    // Pages save things by themselves behind the dialog; that isn't someone probing for access.
    attributes.put(com.obsidianscout.security.SecurityMonitor.Recorded, true)
    throw ApiException(HttpStatusCode.Forbidden, "Please accept the current Terms of Service and Privacy Policy first. Reload the page to see them.", "TERMS_REQUIRED")
}

private suspend fun ApplicationCall.checkSession(): UserSession {
    // Guest links likewise, as the link's hidden account; a signed-in browser is still only a guest there.
    attributes.getOrNull(com.obsidianscout.guest.GuestContext.AttributeKey)?.let { return it.session() }
    // Public data requests run as the owner team, whoever (if anyone) is signed in.
    attributes.getOrNull(com.obsidianscout.publicdata.PublicViewContext.AttributeKey)?.let { publicView ->
        return UserSession(
            userId = com.obsidianscout.publicdata.PublicDataService.PUBLIC_USER_ID,
            username = "public",
            teamNumber = publicView.teamNumber,
            program = publicView.program,
            role = UserRole.ANALYTICS,
            publicView = true
        )
    }
    val session = sessions.get<UserSession>()
    if (session == null) {
        val cookieHeader = request.headers["Cookie"]
        val sessionCookie = request.cookies["obsidian_session"]
        // A signed-out tab keeps polling, so this would otherwise log on every poll.
        val now = System.currentTimeMillis()
        val last = lastNotSignedInLog.get()
        if (now - last >= 10_000L && lastNotSignedInLog.compareAndSet(last, now)) application.environment.log.warn("[requireSession] 401 Not signed in on ${request.httpMethod.value} ${request.uri}. Cookie header: ${if (cookieHeader != null) "present (len=${cookieHeader.length}, has_session=${cookieHeader.contains("obsidian_session")})" else "null"}, sessionCookie: ${sessionCookie != null}")
        throw ApiException(HttpStatusCode.Unauthorized, "Not signed in")
    }
    if (DatabaseFactory.isReady) {
        val userUuid = runCatching { UUID.fromString(session.userId) }.getOrNull()
        if (userUuid == null) {
            sessions.clear<UserSession>()
            throw ApiException(HttpStatusCode.Unauthorized, "Invalid user")
        }
        val sessionCacheKey = if (!session.sessionId.isNullOrBlank()) "obsidian:auth:session:${session.sessionId}" else null
        // Read before the user and session rows: any change to either after this point retires what gets cached below.
        val authVersion = if (sessionCacheKey != null) com.obsidianscout.db.DataVersion.authVersion() else null
        if (sessionCacheKey != null && authVersion != null) {
            val cached = com.obsidianscout.cache.RedisCache.readFromRedis<CachedSessionCheck>(sessionCacheKey)
            if (cached != null && cached.authVersion == authVersion &&
                cached.session.userId == session.userId && cached.session.sessionId == session.sessionId &&
                SessionCheckCacheSigner.verify(sessionCacheKey, cached)
            ) {
                attributes.put(KeepMeLoggedInSessionTransport.KEEP_ME_LOGGED_IN_KEY, cached.keepMeLoggedIn)
                runCatching { com.obsidianscout.security.SessionWatch.observe(this, cached.session) }
                return cached.session
            }
        }
        // If quorum is lost, trust the cryptographically HMAC-signed session cookie,
        // and only check that the user exists in Users without touching other range tables.
        if (com.obsidianscout.db.orchestration.CockroachOrchestrator.isQuorumLost) {
            val userRow = runCatching {
                com.obsidianscout.db.readTransaction {
                    Users.select(sessionUserColumns).where { Users.id eq userUuid }.firstOrNull()
                }
            }.getOrNull()

            val dbRole = userRow?.let { runCatching { UserRole.valueOf(it[Users.role]) }.getOrDefault(session.role) } ?: session.role
            val dbTeamNumber = userRow?.get(Users.teamNumber) ?: session.teamNumber
            val dbUsername = userRow?.get(Users.username) ?: session.username
            val dbProgram = userRow?.get(Users.program) ?: session.program
            val dbEmail = userRow?.get(Users.email) ?: session.email
            val dbNotificationPreference = userRow?.get(Users.notificationPreference) ?: session.notificationPreference
            val dbTourProgress = userRow?.get(Users.tourProgress) ?: session.tourProgress
            val dbNodeAlertsEnabled = userRow?.get(Users.nodeAlertsEnabled) ?: session.nodeAlertsEnabled
            val dbBugReportPreference = userRow?.getOrNull(Users.bugReportPreference) ?: session.bugReportPreference
            val dbLocalAiEnabled = userRow?.getOrNull(Users.localAiEnabled) ?: session.localAiEnabled
            val dbNonScoutingToolsEnabled = userRow?.getOrNull(Users.nonScoutingToolsEnabled) ?: session.nonScoutingToolsEnabled

            val needsSync = userRow != null && (
                            session.role != dbRole ||
                            session.teamNumber != dbTeamNumber ||
                            session.username != dbUsername ||
                            session.program != dbProgram ||
                            session.bugReportPreference != dbBugReportPreference ||
                            session.localAiEnabled != dbLocalAiEnabled ||
                            session.nonScoutingToolsEnabled != dbNonScoutingToolsEnabled
            )

            val effectiveSession = if (needsSync) {
                session.copy(
                    role = dbRole,
                    teamNumber = dbTeamNumber,
                    username = dbUsername,
                    program = dbProgram,
                    email = dbEmail,
                    profilePicture = null,
                    notificationPreference = dbNotificationPreference,
                    tourProgress = dbTourProgress,
                    nodeAlertsEnabled = dbNodeAlertsEnabled,
                    bugReportPreference = dbBugReportPreference,
                    localAiEnabled = dbLocalAiEnabled,
                    nonScoutingToolsEnabled = dbNonScoutingToolsEnabled
                )
                // The cookie isn't re-issued here: without the session row its lifetime is unknown, and re-sending it
                // with the 12-hour default would cut a "keep me logged in" sign-in short.
            } else {
                session
            }
            return effectiveSession
        }

        val (userRow, sessionRow) = try {
            com.obsidianscout.db.readTransaction {
                val row = Users.select(sessionUserColumns).where { Users.id eq userUuid }.firstOrNull()
                val activeSession = if (!session.sessionId.isNullOrBlank()) {
                    val sUuid = runCatching { UUID.fromString(session.sessionId) }.getOrNull()
                    if (sUuid != null) {
                        val now = Instant.now()
                        UserSessions.selectAll().where {
                            (UserSessions.id eq sUuid) and
                            (UserSessions.userId eq userUuid) and
                            (UserSessions.expiresAt.isNull() or (UserSessions.expiresAt greater now))
                        }.firstOrNull()
                    } else null
                } else {
                    // Every login creates a server-side session row; tokens without one cannot be revoked.
                    null
                }
                Pair(row, activeSession)
            }
        } catch (e: Throwable) {
            if (com.obsidianscout.db.orchestration.CockroachOrchestrator.isQuorumLossException(e)) {
                com.obsidianscout.db.orchestration.CockroachOrchestrator.markQuorumLost(e.message)
            }
            application.environment.log.error("[requireSession] Database error during session check for user ${session.userId}: ${e.message}")
            throw ApiException(HttpStatusCode.ServiceUnavailable, "Database is temporarily unavailable")
        }

        if (userRow == null) {
            application.environment.log.warn("[requireSession] 401 User ${session.userId} does not exist in DB")
            sessions.clear<UserSession>()
            throw ApiException(HttpStatusCode.Unauthorized, "Account has been deleted")
        }
        if (sessionRow == null) {
            runCatching { com.obsidianscout.security.SessionWatch.onMissingSession(this, session) }
            application.environment.log.warn("[requireSession] 401 Session ${session.sessionId} for user ${session.userId} is invalid or expired in DB")
            sessions.clear<UserSession>()
            throw ApiException(HttpStatusCode.Unauthorized, "Session has expired or been revoked")
        }

        // Any cookie re-issued during this call (here or by the route) keeps the lifetime picked at sign-in.
        val keepMeLoggedIn = AuthService.isLongLivedSession(sessionRow[UserSessions.createdAt], sessionRow[UserSessions.expiresAt])
        attributes.put(KeepMeLoggedInSessionTransport.KEEP_ME_LOGGED_IN_KEY, keepMeLoggedIn)

        val dbRole = runCatching { UserRole.valueOf(userRow[Users.role]) }.getOrDefault(session.role)
        val dbTeamNumber = userRow[Users.teamNumber]
        val dbUsername = userRow[Users.username]
        val dbProgram = userRow[Users.program]
        val dbEmail = userRow[Users.email]
        val dbNotificationPreference = userRow[Users.notificationPreference]
        val dbTourProgress = userRow[Users.tourProgress]
        val dbNodeAlertsEnabled = userRow[Users.nodeAlertsEnabled]
        val dbBugReportPreference = userRow.getOrNull(Users.bugReportPreference) ?: "ask"
        val dbLocalAiEnabled = userRow.getOrNull(Users.localAiEnabled) ?: false
        val dbNonScoutingToolsEnabled = userRow.getOrNull(Users.nonScoutingToolsEnabled) ?: false

        val needsSync = session.role != dbRole ||
                        session.teamNumber != dbTeamNumber ||
                        session.username != dbUsername ||
                        session.program != dbProgram ||
                        session.bugReportPreference != dbBugReportPreference ||
                        session.localAiEnabled != dbLocalAiEnabled ||
                        session.nonScoutingToolsEnabled != dbNonScoutingToolsEnabled

        val effectiveSession = if (needsSync) {
            session.copy(
                role = dbRole,
                teamNumber = dbTeamNumber,
                username = dbUsername,
                program = dbProgram,
                email = dbEmail,
                profilePicture = null,
                notificationPreference = dbNotificationPreference,
                tourProgress = dbTourProgress,
                nodeAlertsEnabled = dbNodeAlertsEnabled,
                bugReportPreference = dbBugReportPreference,
                localAiEnabled = dbLocalAiEnabled,
                nonScoutingToolsEnabled = dbNonScoutingToolsEnabled
            ).also { updated ->
                runCatching { sessions.set(updated) }
            }
        } else {
            session
        }

        // The server just pushed the session's expiry forward; move the browser cookie's expiry with it, or the
        // cookie still lapses at its original time and signs an active user out mid-session.
        if (!effectiveSession.sessionId.isNullOrBlank() && AuthService.touchSession(effectiveSession.sessionId)) {
            runCatching { sessions.set(effectiveSession) }
        }
        if (sessionCacheKey != null && authVersion != null) {
            // Every change to the user or the session (role, team, preferences, logout, revoke, delete) evicts this
            // key, and any write to users or deleted session moves [authVersion], so it can outlive a poll interval.
            // It never outlives the session itself.
            val secondsLeft = sessionRow[UserSessions.expiresAt]?.let { java.time.Duration.between(Instant.now(), it).seconds }
            val ttl = minOf(SESSION_CHECK_CACHE_SECONDS, secondsLeft ?: SESSION_CHECK_CACHE_SECONDS)
            if (ttl > 0) {
                SessionCheckCacheSigner.sign(sessionCacheKey, CachedSessionCheck(effectiveSession, keepMeLoggedIn, authVersion))?.let {
                    com.obsidianscout.cache.RedisCache.writeToRedis(sessionCacheKey, ttl, it)
                }
            }
        }
        runCatching { com.obsidianscout.security.SessionWatch.observe(this, effectiveSession) }
        return effectiveSession
    }
    return session
}

/**
 * Requires ADMIN or SUPERADMIN role.
 */
suspend fun ApplicationCall.requireAdmin(): UserSession {
    val session = requireSession()
    if (session.publicView || !session.role.isAtLeast(UserRole.ADMIN)) {
        throw ApiException(HttpStatusCode.Forbidden, "Admin access required")
    }
    return session
}

/**
 * Requires ADMIN or SUPERADMIN, or a CUSTOM user who was given [page]. The CUSTOM user gets a session that acts
 * as an admin of their own team for this request only (see [UserSession.actingCustomPages]); never store it.
 */
suspend fun ApplicationCall.requireAdminOrPage(page: String): UserSession {
    val session = requireSession()
    if (!session.publicView && session.role.isAtLeast(UserRole.ADMIN)) return session
    if (!session.publicView && session.role == UserRole.CUSTOM) {
        val pages = com.obsidianscout.integrations.SettingsService.customPagesFor(session.teamNumber, session.program, session.userId)
        if (page in pages) return session.copy(role = UserRole.ADMIN, actingCustomPages = pages)
    }
    throw ApiException(HttpStatusCode.Forbidden, "Admin access required")
}

/**
 * Requires ADMIN / SUPERADMIN role OR valid HMAC signed inter-node cluster request.
 */
suspend fun ApplicationCall.requireAdminOrClusterAuth(): Boolean {
    if (hasValidClusterSignature()) return true
    requireAdmin()
    return true
}

private const val CLUSTER_SIGNATURE_WINDOW_MS = 300_000L
private val seenClusterSignatures = java.util.concurrent.ConcurrentHashMap<String, Long>()

/**
 * Verifies the X-Cluster-Timestamp / X-Cluster-Signature HMAC headers. Each signature is
 * accepted at most once within the timestamp window so captured requests cannot be replayed.
 * Request payload SHA-256 is verified to prevent in-flight tampering across cluster nodes.
 */
suspend fun ApplicationCall.hasValidClusterSignature(): Boolean {
    val timestampStr = request.headers["X-Cluster-Timestamp"]
    val signature = request.headers["X-Cluster-Signature"]
    if (timestampStr.isNullOrBlank() || signature.isNullOrBlank()) return false

    val timestamp = timestampStr.toLongOrNull() ?: return false
    val now = System.currentTimeMillis()
    if (Math.abs(now - timestamp) > CLUSTER_SIGNATURE_WINDOW_MS) return false

    val isBodyless = request.httpMethod in listOf(HttpMethod.Get, HttpMethod.Head) ||
            request.headers["Upgrade"]?.equals("websocket", ignoreCase = true) == true

    val bodyBytes = if (isBodyless) {
        ByteArray(0)
    } else {
        runCatching { receive<ByteArray>() }.getOrDefault(ByteArray(0))
    }

    val bodySha256 = ClusterCryptoUtils.sha256Hex(bodyBytes)
    val secret = ClusterSecretService.getSessionSecret()

    val dataToSign = ClusterCryptoUtils.buildSigningData(
        timestamp = timestampStr,
        method = request.httpMethod.value,
        pathAndQuery = request.uri,
        bodySha256 = bodySha256
    )
    // Only the body-hash format is accepted, so a captured signature can't be reused with a changed body.
    if (!ClusterCryptoUtils.verifyHmac(dataToSign, signature, secret)) {
        reportInvalidClusterSignature("Signature does not match")
        return false
    }

    if (seenClusterSignatures.size > 10_000) {
        seenClusterSignatures.entries.removeIf { now - it.value > CLUSTER_SIGNATURE_WINDOW_MS * 2 }
    }
    // The same call checking its own signature twice isn't a replay.
    if (attributes.getOrNull(ClusterSignatureAccepted) == signature) return true
    val fresh = seenClusterSignatures.putIfAbsent(signature, now) == null
    if (fresh) attributes.put(ClusterSignatureAccepted, signature) else reportInvalidClusterSignature("Replayed signature")
    return fresh
}

private val ClusterSignatureAccepted = AttributeKey<String>("ClusterSignatureAccepted")

/** A signed inter-node call that failed verification: from anyone but our own nodes, that's an attack. */
private fun ApplicationCall.reportInvalidClusterSignature(why: String) {
    // A cluster node with a stale secret (mid-rotation) isn't an attacker.
    if (isTrustedProxyAddress(request.local.remoteAddress) && request.headers["X-Forwarded-For"] == null) return
    runCatching {
        com.obsidianscout.security.SecurityEvents.emit(this, com.obsidianscout.security.SecurityEventType.CLUSTER_SIG_INVALID, details = why)
    }
}

/**
 * Requires SUPERADMIN role.
 */
suspend fun ApplicationCall.requireSuperAdmin(): UserSession {
    val session = requireSession()
    if (session.publicView || session.role != UserRole.SUPERADMIN) {
        throw ApiException(HttpStatusCode.Forbidden, "Superadmin access required")
    }
    if (request.httpMethod != HttpMethod.Get && request.httpMethod != HttpMethod.Head) {
        com.obsidianscout.security.SecurityEvents.emit(
            com.obsidianscout.security.SecurityEvent(
                type = com.obsidianscout.security.SecurityEventType.ADMIN_ACTION,
                ip = clientIp(),
                userId = session.userId,
                username = session.username,
                teamNumber = session.teamNumber,
                method = request.httpMethod.value,
                path = request.path(),
                role = session.role.name,
                details = "${request.httpMethod.value} ${request.path()}"
            )
        )
    }
    return session
}

/**
 * Requires SUPERADMIN role OR valid HMAC signed inter-node cluster request.
 */
suspend fun ApplicationCall.requireSuperAdminOrClusterAuth(): Boolean {
    if (hasValidClusterSignature()) return true
    requireSuperAdmin()
    return true
}

/**
 * Requires ANALYTICS, ADMIN, or SUPERADMIN role, or a CUSTOM user who was given [page] (the page the route serves).
 * Without a [page], CUSTOM users are refused.
 */
suspend fun ApplicationCall.requireAnalyticsOrAbove(page: String? = null): UserSession {
    val session = requireSession()
    val customWithPage = session.role == UserRole.CUSTOM && page != null &&
        page in com.obsidianscout.integrations.SettingsService.customPagesFor(session.teamNumber, session.program, session.userId)
    if (!session.role.isAtLeast(UserRole.ANALYTICS) && !customWithPage) {
        throw ApiException(HttpStatusCode.Forbidden, "Analytics access required")
    }
    return session
}

class KeepMeLoggedInSessionTransport(
    private val delegate: io.ktor.server.sessions.SessionTransportCookie
) : SessionTransport {

    companion object {
        val KEEP_ME_LOGGED_IN_KEY = AttributeKey<Boolean>("KeepMeLoggedIn")
    }

    override fun receive(call: ApplicationCall): String? {
        return delegate.receive(call)
    }

    override fun send(call: ApplicationCall, value: String) {
        val transformed = delegate.transformers.transformWrite(value)
        val keepMeLoggedIn = call.attributes.getOrNull(KEEP_ME_LOGGED_IN_KEY) ?: false
        
        val maxAgeSeconds = if (keepMeLoggedIn) {
            60 * 60 * 24 * 30L // 30 days
        } else {
            delegate.configuration.maxAgeInSeconds
        }

        val isHttps = delegate.configuration.secure ||
                call.request.local.scheme.equals("https", ignoreCase = true) ||
                call.request.headers["X-Forwarded-Proto"]?.equals("https", ignoreCase = true) == true

        call.response.cookies.append(
            Cookie(
                name = delegate.name,
                value = transformed,
                encoding = delegate.configuration.encoding,
                maxAge = maxAgeSeconds?.toInt(),
                path = delegate.configuration.path,
                domain = delegate.configuration.domain,
                secure = isHttps,
                httpOnly = delegate.configuration.httpOnly,
                extensions = delegate.configuration.extensions
            )
        )
    }

    override fun clear(call: ApplicationCall) {
        val isHttps = delegate.configuration.secure ||
                call.request.local.scheme.equals("https", ignoreCase = true) ||
                call.request.headers["X-Forwarded-Proto"]?.equals("https", ignoreCase = true) == true

        call.response.cookies.append(
            Cookie(
                name = delegate.name,
                value = "",
                encoding = delegate.configuration.encoding,
                maxAge = 0,
                path = delegate.configuration.path,
                domain = delegate.configuration.domain,
                secure = isHttps,
                httpOnly = delegate.configuration.httpOnly,
                extensions = delegate.configuration.extensions
            )
        )
    }
}

class ClusterSessionTransformer(
    private val secretSupplier: () -> String
) : SessionTransportTransformer {
    override fun transformRead(transportValue: String): String? {
        val secret = secretSupplier()
        val transformer = SessionTransportTransformerMessageAuthentication(secret.toByteArray())
        return transformer.transformRead(transportValue)
    }

    override fun transformWrite(transportValue: String): String {
        val secret = secretSupplier()
        val transformer = SessionTransportTransformerMessageAuthentication(secret.toByteArray())
        return transformer.transformWrite(transportValue)
    }
}

