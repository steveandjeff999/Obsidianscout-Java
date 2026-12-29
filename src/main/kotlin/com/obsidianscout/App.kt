package com.obsidianscout

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.AuthService
import com.obsidianscout.auth.UserSession
import com.obsidianscout.auth.hasValidClusterSignature
import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.AppConfigLoader
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.DatabaseFactory
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.integrations.SyncScheduler
import com.obsidianscout.utils.GistUpdateService
import com.obsidianscout.routes.ErrorResponse
import com.obsidianscout.routes.configureRoutes
import com.obsidianscout.routes.configureMobileRoutes
import com.obsidianscout.routes.MobileApiException
import com.obsidianscout.routes.MobileErrorResponse
import com.obsidianscout.routes.respondStaticHtml
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.isSuccess
import io.ktor.http.HttpHeaders
import io.ktor.http.content.OutgoingContent
import io.ktor.server.response.ApplicationSendPipeline
import io.ktor.network.tls.certificates.buildKeyStore
import io.ktor.network.tls.certificates.saveToFile
import java.security.Security
import org.bouncycastle.jce.provider.BouncyCastleProvider
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationStopped
import io.ktor.server.application.call
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.install
import io.ktor.server.engine.connector
import io.ktor.server.engine.embeddedServer
import io.ktor.server.engine.sslConnector
import io.ktor.server.netty.Netty
import io.ktor.server.plugins.calllogging.CallLogging
import io.ktor.server.plugins.compression.*
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.doublereceive.DoubleReceive
import io.ktor.server.plugins.partialcontent.PartialContent
import io.ktor.server.plugins.autohead.AutoHeadResponse
import io.ktor.server.plugins.defaultheaders.DefaultHeaders
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.plugins.cachingheaders.CachingHeaders
import io.ktor.http.content.CachingOptions
import io.ktor.http.CacheControl
import io.ktor.server.request.path
import io.ktor.server.request.contentType
import io.ktor.server.response.respond
import io.ktor.server.sessions.Sessions
import io.ktor.server.sessions.cookie
import io.ktor.server.sessions.SessionTransportTransformerMessageAuthentication
import io.ktor.server.sessions.SessionProvider
import com.obsidianscout.auth.KeepMeLoggedInSessionTransport
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.websocket.*
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import java.io.File
import java.security.KeyStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.serialization.Serializable
import com.obsidianscout.db.orchestration.CockroachOrchestrator
import io.ktor.http.ContentType
import kotlin.time.Duration.Companion.seconds

// Raw System.err/println is kept only for the OOM guard, uncaught-exception and shutdown hooks,
// where logging may not be usable.
private val consoleLog = org.slf4j.LoggerFactory.getLogger("com.obsidianscout.App")

/** Security headers for pages and assets; API JSON responses leave them out (see the send pipeline in [module]). */
private val documentHeaders = listOf(
    "X-Frame-Options" to "SAMEORIGIN",
    "X-XSS-Protection" to "1; mode=block",
    // Rendered pages set their own policy with their inline scripts' hashes (see respondStaticHtml); this covers the rest.
    "Content-Security-Policy" to com.obsidianscout.security.ContentSecurityPolicy.DEFAULT,
    "Referrer-Policy" to "strict-origin-when-cross-origin",
    "Permissions-Policy" to "geolocation=(), microphone=(self), camera=(self)",
)


private var cockroachOrchestrator: CockroachOrchestrator? = null

@Serializable
data class DbInitResponse(val status: String, val message: String)


fun main(args: Array<String>) {
    if (args.isNotEmpty()) {
        val firstArg = args[0].lowercase()
        if (firstArg == "--update" || firstArg == "-update" || firstArg == "update" || firstArg == "-u") {
            com.obsidianscout.utils.runUpdateHelper()
            return
        }
        if (firstArg == "--install-ai-models" || firstArg == "install-ai-models") {
            // e.g. --install-ai-models lite,gemma4e2b,gemma4e4b  (downloads into data/models, then exits)
            val requested = args.getOrNull(1)?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() }
                ?: com.obsidianscout.ai.LocalAiModelService.tiers.map { it.id }
            for (tierId in requested) {
                println("[LocalAI] Installing $tierId into ${com.obsidianscout.ai.LocalAiModelService.modelRoot.absolutePath} ...")
                com.obsidianscout.ai.LocalAiModelService.installBlocking(tierId)
                println("[LocalAI] $tierId installed.")
            }
            return
        }
        if (firstArg == "--reset-superadmin" || firstArg == "-reset-superadmin" || firstArg == "reset-superadmin") {
            com.obsidianscout.utils.runResetSuperAdmin(args.drop(1).toTypedArray())
            return
        }
        if (firstArg == "--rollback" || firstArg == "-r" || firstArg == "rollback" ||
            firstArg == "--check-and-rollback" || firstArg == "--mark-pending" ||
            firstArg == "--create-backup" || firstArg == "--boot-success"
        ) {
            com.obsidianscout.utils.UpdateRecoveryManager.handleCli(args)
            return
        }
    }

    // First, so everything printed from here on (a failed startup included) is kept in logs/.
    com.obsidianscout.utils.ConsoleLogFile.install()
    com.obsidianscout.utils.AsyncConsoleLogging.install()

    Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
        var isOom = false
        var curr: Throwable? = throwable
        while (curr != null) {
            if (curr is OutOfMemoryError) {
                isOom = true
                break
            }
            curr = curr.cause
        }
        if (isOom) {
            System.err.println("[OOM-Guard] CRITICAL: OutOfMemoryError caught in thread '${thread.name}'. Triggering automatic process exit with heap escalation...")
            Runtime.getRuntime().halt(137)
        } else {
            System.err.println("[UncaughtException] Thread '${thread.name}' threw exception: ${throwable.message}")
            throwable.printStackTrace()
            try {
                val isBoot = !com.obsidianscout.utils.UpdateRecoveryManager.isBootCompleted.get()
                val isUpdatePending = com.obsidianscout.utils.UpdateRecoveryManager.isUpdatePending()
                val errType = if (isBoot && isUpdatePending) "UPDATE_STARTUP_FAILURE" else if (isBoot) "STARTUP_FAILURE" else "SERVER_CRASH"
                val sw = java.io.StringWriter()
                throwable.printStackTrace(java.io.PrintWriter(sw))
                com.obsidianscout.utils.UpdateRecoveryManager.recordCrashReport(
                    com.obsidianscout.utils.PendingCrashReportDto(
                        errorType = errType,
                        errorMessage = "Uncaught exception in thread '${thread.name}': ${throwable.message ?: throwable.javaClass.simpleName}",
                        errorStack = sw.toString(),
                        failedVersion = if (isUpdatePending) com.obsidianscout.utils.UpdateRecoveryManager.getPendingVersion() else null
                    )
                )
            } catch (_: Exception) {}
        }
    }

    Runtime.getRuntime().addShutdownHook(Thread {
        try {
            println("[ObsidianScout] JVM shutdown signal received. Running cleanup and database flush...")
            com.obsidianscout.admin.MdnsService.stop()
            com.obsidianscout.cache.RedisClusterCoordinator.stop()
            DatabaseFactory.close()
            cockroachOrchestrator?.stop()
        } catch (_: Exception) {}
    })

    Security.addProvider(BouncyCastleProvider())
    val appConfig = AppConfigLoader.load()
    com.obsidianscout.utils.ConsoleLogFile.note("VERSION ${appConfig.current_version}")

    if (appConfig.server.https.enabled) {
        if (appConfig.server.port == appConfig.server.https.port) {
            throw IllegalStateException("server.port and server.https.port cannot be the same (${appConfig.server.port}).")
        }
        val keyStore = loadOrCreateKeyStore(appConfig)
        com.obsidianscout.utils.ProxyServer.start(appConfig, keyStore)
    } else if (appConfig.server.cookieSecure) {
        consoleLog.warn("[ObsidianScout] server.cookieSecure=true while server.https.enabled=false; browsers on plain HTTP will discard session cookies unless an external TLS reverse proxy is terminating HTTPS.")
    }

    if (appConfig.server.host == "127.0.0.1" || appConfig.server.host == "localhost") {
        consoleLog.info("[ObsidianScout] Binding HTTP to ${appConfig.server.host} only (loopback). Set server.host to 0.0.0.0 if cluster peers or LAN clients must reach this node directly.")
    }

    com.obsidianscout.admin.MdnsService.start(appConfig)

    embeddedServer(
        Netty,
        configure = {
            connector {
                host = appConfig.server.host
                port = appConfig.server.port
            }
            connectionGroupSize = 4
            workerGroupSize = 32
            callGroupSize = 64
            requestReadTimeoutSeconds = 180
            responseWriteTimeoutSeconds = 180
        },
        module = { module(appConfig) }
    ).start(wait = true)
}

fun Application.module(appConfig: AppConfig) {

    com.obsidianscout.auth.ClusterSecretService.initFromConfig(appConfig)

    // Handlers do blocking work (JDBC transactions, bcrypt, file I/O, blocking HTTP clients).
    // Run every call on the IO dispatcher so that work can't stall Netty's call threads and
    // hold up unrelated requests. Registered first so all later interceptors run on it too.
    intercept(io.ktor.server.application.ApplicationCallPipeline.Setup) {
        kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            proceed()
        }
    }

    install(DoubleReceive) {
        // Upload bodies (backups, snapshots, photos) are streamed once by their handler; caching them would hold
        // the whole file in memory. Cluster-signed calls hash the body before the handler reads it, and the peer
        // router reads it before falling back to local handling, so both always keep the cache.
        excludeFromCache { call, _ ->
            val type = call.request.contentType()
            val isUpload = type.match(ContentType.MultiPart.Any) || type.match(ContentType.Application.OctetStream) ||
                    type.match(ContentType.Image.Any) || type.match(ContentType.Video.Any)
            isUpload &&
                call.request.headers["X-Cluster-Signature"] == null &&
                !com.obsidianscout.admin.PeerLoadRouter.cachedSettings.enabled
        }
    }
    install(PartialContent)
    install(AutoHeadResponse)
    install(com.obsidianscout.utils.ServerTimingPlugin)
    install(DefaultHeaders) {
        header("X-Content-Type-Options", "nosniff")
        header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    }
    // Headers that only mean something for a document a browser renders. API JSON (and its bodyless 304s) goes
    // without them: on HTTP/1.1 headers aren't compressed, and these ~800 bytes would be most of a small poll reply.
    sendPipeline.intercept(ApplicationSendPipeline.After) { message ->
        val contentType = (message as? OutgoingContent)?.contentType
        val apiData = call.request.path().startsWith("/api/") &&
            (contentType == null || contentType.match(ContentType.Application.Json))
        if (!apiData) {
            documentHeaders.forEach { (name, value) ->
                if (!call.response.headers.contains(name)) call.response.headers.append(name, value)
            }
        }
    }
    install(WebSockets) {
        pingPeriod = 15.seconds
        // A congested event network can stall for longer than one ping period; dropping the socket then costs a full
        // reconnect (TCP + TLS) on exactly the link that can least afford it.
        timeout = 45.seconds
        maxFrameSize = 1 * 1024 * 1024L // 1 MB
        masking = false
    }
    install(Compression) {
        // Local AI model weights are already-quantized binaries: gzipping them wastes CPU and breaks Range requests.
        // The OCR language file (#65) is already gzipped.
        condition {
            !request.path().startsWith("/models/") &&
                !request.path().startsWith("/vendor/tesseract/lang/") &&
                request.path() != "/api/local-ai/external/chat"
        }
        gzip {
            priority = 1.0
            minimumSize(256)
        }
        deflate {
            priority = 0.9
            minimumSize(256)
        }
        identity()
    }
    // Pages ask for JS/CSS as ?v=<app version>, which changes every release, so browsers and the CDN may keep those
    // files. Not under `gradlew run` (resources served from a plain directory), where files change without a version bump.
    val versionedAssetsCacheable = com.obsidianscout.routes.StaticAssets.immutablePerVersion
    val isVersionedAsset = { call: io.ktor.server.application.ApplicationCall ->
        val path = call.request.path()
        val isLocale = path.startsWith("/i18n/") && path.endsWith(".json")
        versionedAssetsCacheable && (path.endsWith(".js") || path.endsWith(".css") || isLocale) && call.request.queryParameters["v"] != null
    }

    // Cache-Control comes from exactly one place per response: here for responses whose caching depends on their
    // status, the interceptor below for everything else (it skips these paths).
    install(CachingHeaders) {
        options { call, content ->
            val isModel = call.request.path().startsWith("/models/")
            if (!isModel && !isVersionedAsset(call)) return@options null
            // Local AI weights/runtime URLs embed a pinned revision, and versioned assets change URL every release.
            // Errors (401/404) must not be cached, or a browser keeps failing after the file appears.
            // (Model files are wrapped by PartialContent, so decide by status rather than content type.)
            val status = content.status ?: call.response.status()
            // A missing .js/.css falls through to the index.html default with a 200: never let that be kept.
            val type = content.contentType
            val isScriptOrStyle = type != null && (type.match(ContentType.Text.CSS) || type.contentSubtype.contains("javascript"))
            val visibility = if (isModel) CacheControl.Visibility.Private else CacheControl.Visibility.Public
            val isLocale = type != null && type.match(ContentType.Application.Json)
            // A 304 has no body or type; its headers replace the stored ones, so it must stay cacheable too.
            val isUnchanged = status == HttpStatusCode.NotModified
            if (isUnchanged || (status == null || status.isSuccess()) && (isModel || isScriptOrStyle || isLocale)) {
                CachingOptions(CacheControl.MaxAge(maxAgeSeconds = 31_536_000, visibility = visibility))
            } else {
                CachingOptions(CacheControl.NoStore(visibility = CacheControl.Visibility.Private))
            }
        }
    }
    install(CallLogging) {
        // With server.logging off, log only API writes and failed API calls: the polled GETs are most of the traffic.
        filter { call ->
            if (appConfig.server.logging) return@filter true
            if (!call.request.path().startsWith("/api")) return@filter false
            val status = call.response.status()?.value ?: 0
            call.request.local.method.value != "GET" || status >= 400
        }
    }

    // Intrusion detection: looks at every finished request (scans, 404 floods, attack strings, denials, scraping).
    intercept(io.ktor.server.application.ApplicationCallPipeline.Monitoring) {
        var failure: Throwable? = null
        try {
            proceed()
        } catch (cause: Throwable) {
            failure = cause
            throw cause
        } finally {
            runCatching {
                com.obsidianscout.security.SecurityMonitor.onRequestFinished(call, finalStatus(call.response.status()?.value, failure))
            }
        }
    }

    // Feeds the superadmin load profiler
    intercept(io.ktor.server.application.ApplicationCallPipeline.Monitoring) {
        val profiler = com.obsidianscout.admin.LoadProfiler
        val path = call.request.path()
        if (!profiler.tracks(path) || call.request.headers.contains(HttpHeaders.Upgrade)) return@intercept
        val startedAt = System.nanoTime()
        var failure: Throwable? = null
        try {
            proceed()
        } catch (cause: Throwable) {
            failure = cause
            throw cause
        } finally {
            if (!call.attributes.contains(profiler.ForwardedToPeer)) {
                val status = finalStatus(call.response.status()?.value, failure)
                val micros = (System.nanoTime() - startedAt) / 1000
                profiler.record(
                    method = call.request.local.method.value,
                    path = path,
                    status = status,
                    micros = micros,
                    bodyBytes = call.attributes.getOrNull(profiler.BodyBytes) ?: 0L,
                    live = call.request.headers.contains(profiler.LIVE_REFRESH_HEADER)
                )
                com.obsidianscout.admin.ServerAnalyticsService.recordRequest(call, micros, status)
            }
        }
    }

    // Response interceptor for ETags and 304 Not Modified on GET /api/ endpoints
    sendPipeline.intercept(ApplicationSendPipeline.Render) { message ->
        val call = context
        val path = call.request.path()
        val method = call.request.local.method.value.uppercase()
        if (method == "GET" && path.startsWith("/api/") && message is OutgoingContent.ByteArrayContent) {
            val bytes = message.bytes()
            call.attributes.put(com.obsidianscout.admin.LoadProfiler.BodyBytes, bytes.size.toLong())
            val crc = java.util.zip.CRC32()
            crc.update(bytes)
            val etag = "\"${java.lang.Long.toHexString(crc.value)}\""
            call.response.headers.append(HttpHeaders.ETag, etag)

            // A CDN that recompresses the response weakens the tag (W/"..."), which still counts as a match.
            val ifNoneMatch = call.request.headers[HttpHeaders.IfNoneMatch]
            if (com.obsidianscout.routes.StaticAssets.matches(ifNoneMatch, etag)) {
                call.respond(HttpStatusCode.NotModified)
                finish()
            }
        }
    }

    // Blocked IPs are refused before anything else runs (the unblock request endpoints and the blocked page excepted).
    intercept(io.ktor.server.application.ApplicationCallPipeline.Plugins) {
        if (com.obsidianscout.security.BlockGate.check(call)) {
            finish()
            return@intercept
        }
    }

    // Cross-site WebSocket hijacking guard. Upgrades are GETs, so the CSRF check below never sees them, and the browser
    // attaches the session cookie to any page's socket. Browsers always send Origin on a WebSocket handshake; native
    // clients (the mobile app, cluster peers) send none and are let through to the socket's own auth.
    intercept(io.ktor.server.application.ApplicationCallPipeline.Plugins) {
        if (call.request.headers["Upgrade"]?.equals("websocket", ignoreCase = true) != true) return@intercept
        val origin = call.request.headers["Origin"] ?: return@intercept
        val hosts = buildList {
            call.request.headers["Host"]?.let { add(it) }
            // Our own proxies (cloudflared, the built-in HTTPS proxy, cluster peers) may report the public host here.
            if (com.obsidianscout.auth.isTrustedProxyAddress(call.request.local.remoteAddress)) {
                call.request.headers["X-Forwarded-Host"]?.split(",")?.firstOrNull()?.trim()?.let { add(it) }
            }
        }
        if (hosts.none { sameHost(origin, it) }) {
            com.obsidianscout.security.SecurityEvents.emit(
                call, com.obsidianscout.security.SecurityEventType.CSRF_FAILURE,
                details = "Cross-origin WebSocket rejected on ${call.request.path()} (origin $origin)"
            )
            call.attributes.put(com.obsidianscout.security.SecurityMonitor.Recorded, true)
            call.respond(HttpStatusCode.Forbidden, ErrorResponse("Cross-origin WebSocket rejected"))
            finish()
        }
    }

    // Pipeline Interceptor for Security Headers, Anti-CSRF Token, and Cache Controls
    intercept(io.ktor.server.application.ApplicationCallPipeline.Plugins) {
        val path = call.request.path()
        val method = call.request.local.method.value.uppercase()
        val isSw = path == "/sw.js" || path.endsWith("/sw.js")
        val isAsset = (path.contains("/vendor/") || path.contains("/css/") || path.contains("/js/") ||
                path.contains("/assets/") || path.endsWith(".js") || path.endsWith(".css") ||
                path.endsWith(".png") || path.endsWith(".webp") || path.endsWith(".svg") ||
                path.endsWith(".jpg") || path.endsWith(".jpeg") || path.endsWith(".gif") ||
                path.endsWith(".ico") || path.endsWith(".woff2") || path.endsWith(".woff") ||
                path.startsWith("/models/")) && !isSw

        if (isSw) {
            call.response.headers.append("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0, private")
            call.response.headers.append("Pragma", "no-cache")
            call.response.headers.append("Expires", "0")
            call.response.headers.append("CDN-Cache-Control", "no-store")
            call.response.headers.append("Cloudflare-CDN-Cache-Control", "no-store")
        } else if (path.startsWith("/models/") || isVersionedAsset(call)) {
            // Set by CachingHeaders once the status is known.
        } else if (path.startsWith("/api/blobs/")) {
            // Blob URLs never change content; the route sets its own long-lived header.
        } else if (isAvatarPath(path) && call.request.queryParameters["v"] != null) {
            // The avatar route sets its own long-lived header on success.
        } else if (!isAsset) {
            if (path.startsWith("/api/public/")) {
                // Public data must disappear the moment a team turns sharing off, so nothing may keep a copy.
                call.response.headers.append("Cache-Control", "no-store, private")
            } else if (method == "GET" && path.startsWith("/api/")) {
                call.response.headers.append("Cache-Control", "private, no-cache, must-revalidate")
            } else if (path.startsWith("/api/")) {
                // Pragma/Expires only matter to HTTP/1.0 caches; API clients all honour Cache-Control.
                call.response.headers.append("Cache-Control", "no-store, no-cache, must-revalidate, private")
            } else if (method == "GET" && (path.endsWith(".json") || path.endsWith(".webmanifest"))) {
                call.response.headers.append("Cache-Control", "public, no-cache")
            } else {
                // Pages: revalidated on every load (they carry an ETag, so an unchanged page costs a 304).
                call.response.headers.append("Cache-Control", "private, no-cache, must-revalidate")
            }
        } else if (path.contains("/vendor/") || path.endsWith(".png") || path.endsWith(".webp") ||
                path.endsWith(".svg") || path.endsWith(".jpg") || path.endsWith(".jpeg") ||
                path.endsWith(".gif") || path.endsWith(".ico") || path.endsWith(".woff2") ||
                path.endsWith(".woff")) {
            call.response.headers.append("Cache-Control", "public, max-age=2592000")
        } else {
            call.response.headers.append("Cache-Control", "public, no-cache")
            if (path.endsWith(".js") || path.endsWith(".css")) {
                call.response.headers.append("CDN-Cache-Control", "no-cache")
                call.response.headers.append("Cloudflare-CDN-Cache-Control", "no-cache")
            }
        }

        // The app never sends this cookie back (its requests carry X-Mobile-App and skip the CSRF check), so it would
        // otherwise get a fresh Set-Cookie on every response.
        if (!isAsset && !path.startsWith("/api/blobs/") && !isAvatarPath(path) &&
                call.request.cookies["XSRF-TOKEN"] == null && call.request.headers["X-Mobile-App"] == null) {
            val isHttps = appConfig.server.cookieSecure ||
                    call.request.headers["X-Forwarded-Proto"]?.equals("https", ignoreCase = true) == true ||
                    call.request.local.scheme.equals("https", ignoreCase = true)
            val csrfToken = java.util.UUID.randomUUID().toString()
            call.response.cookies.append(
                io.ktor.http.Cookie(
                    name = "XSRF-TOKEN",
                    value = csrfToken,
                    path = "/",
                    httpOnly = false,
                    extensions = mapOf("SameSite" to "Lax"),
                    secure = isHttps
                )
            )
        }

        if (method in listOf("POST", "PUT", "DELETE", "PATCH")) {
            val isClusterNodeAuth = call.request.headers["X-Cluster-Signature"] != null &&
                call.hasValidClusterSignature()
            val hasSessionCookie = call.request.cookies.rawCookies.isNotEmpty()
            val isExcludedPath = (!hasSessionCookie && (path.startsWith("/api/mobile") || path.startsWith("/api/cluster") || path.startsWith("/api/security/"))) ||
                    path.startsWith("/api/mobile/auth") ||
                    (path.startsWith("/api/admin/cluster") && isClusterNodeAuth) ||
                    path in listOf(
                        "/api/auth/login",
                        "/api/auth/register",
                        "/api/auth/reactivate",
                        "/api/auth/age-check",
                        "/api/auth/forgot-password",
                        "/api/auth/reset-password",
                        "/api/auth/first-time-setup",
                        "/api/auth/verify-reset-token",
                        "/api/security/unblock-request",
                        "/api/security/pow-challenge",
                        "/api/cluster/status"
                    ) ||
                    path.startsWith("/api/auth/passkey/authenticate") ||
                    path.startsWith("/api/auth/slack") ||
                    isClusterNodeAuth ||
                    call.request.headers["X-Mobile-App"] != null
            if (!isExcludedPath) {
                val origin = call.request.headers["Origin"]
                val csrfHeader = call.request.headers["X-CSRF-Token"] ?: call.request.headers["X-XSRF-TOKEN"]
                val requestedWith = call.request.headers["X-Requested-With"]
                val cookieToken = call.request.cookies["XSRF-TOKEN"]

                var valid = false
                if (!csrfHeader.isNullOrBlank() && cookieToken != null && csrfHeader == cookieToken) {
                    valid = true
                } else if (requestedWith.equals("XMLHttpRequest", ignoreCase = true)) {
                    valid = true
                }

                if (!valid) {
                    com.obsidianscout.security.SecurityEvents.emit(
                        call, com.obsidianscout.security.SecurityEventType.CSRF_FAILURE,
                        details = "CSRF check failed on $method $path (origin ${origin ?: "none"})"
                    )
                    call.attributes.put(com.obsidianscout.security.SecurityMonitor.Recorded, true)
                    call.respond(
                        HttpStatusCode.Forbidden,
                        ErrorResponse("CSRF validation failed")
                    )
                    finish()
                    return@intercept
                }
            }
        }
    }
    
    // Static files carry an ETag, so a browser or service worker checking an unchanged file gets a 304, not the file.
    // Placed after the interceptor above, which sets Cache-Control on the 304 as well.
    intercept(io.ktor.server.application.ApplicationCallPipeline.Plugins) {
        val path = call.request.path()
        if (call.request.local.method != HttpMethod.Get || path.startsWith("/api/") || path.startsWith("/models/") ||
            '.' !in path.substringAfterLast('/')) return@intercept
        val etag = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            com.obsidianscout.routes.StaticAssets.etag(path)
        } ?: return@intercept
        call.response.headers.append(HttpHeaders.ETag, etag)
        if (com.obsidianscout.routes.StaticAssets.matches(call.request.headers[HttpHeaders.IfNoneMatch], etag)) {
            call.respond(HttpStatusCode.NotModified)
            finish()
        }
    }

    // Transparent cluster peer load-balancing / request offloading interceptor
    intercept(io.ktor.server.application.ApplicationCallPipeline.Plugins) {
        // Loop guard — never re-forward a peer-forwarded request
        if (call.request.headers.contains("X-Forwarded-By-Peer")) return@intercept

        // WebSocket upgrade guard — WebSocket connections stay local
        if (call.request.headers["Upgrade"]?.equals("websocket", ignoreCase = true) == true) return@intercept

        val settings = com.obsidianscout.admin.PeerLoadRouter.cachedSettings
        if (!settings.enabled) return@intercept

        val path = call.request.path()
        val isExcluded = settings.excludedPathPrefixes.any { path.startsWith(it) } ||
                path == "/health" ||
                path == "/api/health" ||
                path == "/version" ||
                path == "/api/version" ||
                path.startsWith("/api/auth/") ||
                path.startsWith("/api/security/") ||
                path.startsWith("/api/session") ||
                path.startsWith("/api/cluster/") ||
                path.startsWith("/api/admin/cluster/") ||
                path.startsWith("/cluster-management") ||
                // Local AI weights live on each node's disk and are multi-GB; always serve locally.
                path.startsWith("/models/") ||
                path.startsWith("/api/local-ai") ||
                path.startsWith("/api/admin/local-ai")
        if (isExcluded) return@intercept

        val best = com.obsidianscout.admin.PeerLoadRouter.selectBestNode()
        val localIp = com.obsidianscout.admin.ClusterManagementService.getLocalTailscaleIp()

        if (best.ip != localIp) {
            val forwarded = com.obsidianscout.admin.PeerLoadRouter.forwardRequest(best, call)
            if (forwarded) {
                call.attributes.put(com.obsidianscout.admin.LoadProfiler.ForwardedToPeer, true)
                finish()
                return@intercept
            }
        }
        com.obsidianscout.admin.PeerLoadRouter.recordLocalServed()
    }

    // Intercept requests to serve 503 if database is not ready
    intercept(io.ktor.server.application.ApplicationCallPipeline.Plugins) {
        val path = call.request.path()
        // Exclude cluster status endpoints, health pings, version info, and static/vendor assets from the blocking interceptor
        val isExcluded = path == "/health" ||
                path == "/api/health" ||
                path == "/version" ||
                path == "/api/version" ||
                path.startsWith("/api/cluster/") ||
                path.startsWith("/api/admin/cluster/") ||
                path.startsWith("/api/banners") ||
                path.contains("/vendor/") ||
                path.contains("/css/") ||
                path.contains("/js/") ||
                path.contains("/assets/") ||
                path.endsWith(".js") ||
                path.endsWith(".css") ||
                path.endsWith(".png") ||
                path.endsWith(".ico") ||
                path.endsWith(".woff2") ||
                path.endsWith(".json")

        if (!isExcluded && !DatabaseFactory.isReady) {
            if (path.startsWith("/api")) {
                call.respond(
                    HttpStatusCode.ServiceUnavailable,
                    DbInitResponse(
                        status = "initializing",
                        message = "Database cluster is currently booting up. Please retry in a few moments."
                    )
                )
            } else {
                call.respondStaticHtml("503.html", HttpStatusCode.ServiceUnavailable)
            }
            finish() // terminate processing of this call
        }
    }
    if (appConfig.server.logging) {
        intercept(io.ktor.server.application.ApplicationCallPipeline.Setup) {
            val path = call.request.path()
            val method = call.request.local.method.value
            val id = java.util.UUID.randomUUID().toString().take(8)
            consoleLog.info("[Request Start] [$id] $method $path")
            try {
                proceed()
            } finally {
                val status = call.response.status()
                consoleLog.info("[Request End] [$id] $method $path -> ${status?.value ?: "Aborted/Connection Reset"}")
            }
        }
    }
    install(ContentNegotiation) {
        json(JsonSupport.wireJson, ContentType.Application.Json)
        json(JsonSupport.wireJson, ContentType.Any)
        json(JsonSupport.wireJson, ContentType.Text.Plain)
        json(JsonSupport.wireJson, ContentType.Text.Html)
        json(JsonSupport.wireJson, ContentType.Application.Any)
        json(JsonSupport.wireJson, ContentType.Text.Any)
    }
    val cookieConfig = io.ktor.server.sessions.CookieConfiguration().apply {
        httpOnly = true
        path = "/"
        maxAgeInSeconds = 60 * 60 * 12
        extensions["SameSite"] = "Lax"
        secure = appConfig.server.cookieSecure
    }
    val clusterTransformer = com.obsidianscout.auth.ClusterSessionTransformer { com.obsidianscout.auth.ClusterSecretService.getSessionSecret() }
    val baseTransport = io.ktor.server.sessions.SessionTransportCookie(
        name = "obsidian_session",
        configuration = cookieConfig,
        transformers = listOf(clusterTransformer)
    )
    val wrappedTransport = KeepMeLoggedInSessionTransport(baseTransport)
    val sessionSerializer = io.ktor.server.sessions.serialization.KotlinxSessionSerializer(
        UserSession.serializer(),
        JsonSupport.json
    )
    val tracker = io.ktor.server.sessions.SessionTrackerByValue(
        UserSession::class,
        sessionSerializer
    )
    val sessionProvider = SessionProvider(
        name = "obsidian_session",
        type = UserSession::class,
        transport = wrappedTransport,
        tracker = tracker
    )

    install(Sessions) {
        register(sessionProvider)
    }
    install(StatusPages) {
        status(HttpStatusCode.NotFound) { call, _ ->
            if (call.request.path().startsWith("/api")) {
                call.respond(HttpStatusCode.NotFound, ErrorResponse("Not found"))
            } else {
                call.respondStaticHtml("404.html", HttpStatusCode.NotFound)
            }
        }
        status(HttpStatusCode.InternalServerError) { call, _ ->
            if (call.request.path().startsWith("/api")) {
                call.respond(HttpStatusCode.InternalServerError, ErrorResponse("Internal server error"))
            } else {
                call.respondStaticHtml("500.html", HttpStatusCode.InternalServerError)
            }
        }
        exception<MobileApiException> { call, cause ->
            call.respond(cause.status, MobileErrorResponse(success = false, error = cause.message, errorCode = cause.errorCode))
        }
        exception<com.obsidianscout.security.SecurityDeniedException> { call, cause ->
            call.respond(cause.status, cause.body)
        }
        exception<ApiException> { call, cause ->
            call.application.environment.log.warn("[ApiException] ${cause.status} on ${call.request.local.method.value} ${call.request.path()}: ${cause.message}")
            call.respond(cause.status, ErrorResponse(cause.message, cause.errorCode))
        }
        // A bad body or parameter is the client's mistake: 400, not a 500 that alerts admins.
        exception<io.ktor.server.plugins.BadRequestException> { call, cause ->
            @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
            val missing = generateSequence<Throwable>(cause) { it.cause }
                .filterIsInstance<kotlinx.serialization.MissingFieldException>()
                .firstOrNull()?.missingFields.orEmpty()
            val message = when {
                missing.isNotEmpty() -> "Invalid request body: missing ${missing.joinToString(", ")}"
                // Query/path parameter problems: Ktor's message names the parameter ("Request parameter x is missing").
                cause is io.ktor.server.plugins.MissingRequestParameterException ||
                    cause is io.ktor.server.plugins.ParameterConversionException -> cause.message ?: "Invalid request parameter"
                else -> "Invalid request body"
            }
            call.application.environment.log.warn("[BadRequest] 400 on ${call.request.local.method.value} ${call.request.path()}: $message")
            call.respond(HttpStatusCode.BadRequest, ErrorResponse(message))
        }
        exception<Throwable> { call, cause ->
            if (cause is io.ktor.util.cio.ChannelWriteException ||
                cause is java.nio.channels.ClosedChannelException ||
                cause is kotlinx.coroutines.CancellationException ||
                cause.isIgnorableException()
            ) {
                return@exception
            }

            val isQuorumLoss = CockroachOrchestrator.isQuorumLossException(cause) ||
                    (CockroachOrchestrator.isQuorumLost && cause.toString().lowercase().let { 
                        it.contains("sql") || it.contains("exposed") || it.contains("transaction") || it.contains("connection")
                    })

            if (isQuorumLoss) {
                CockroachOrchestrator.markQuorumLost(cause.message ?: "CockroachDB cluster quorum lost.")
                call.application.environment.log.warn("Database quorum loss encountered on request ${call.request.path()}: ${cause.message}")
                try {
                    if (call.request.path().startsWith("/api")) {
                        call.respond(
                            HttpStatusCode.ServiceUnavailable,
                            DbInitResponse(
                                status = "quorum_lost",
                                message = "Database quorum lost: CockroachDB cluster majority is offline. Operations requiring database access are temporarily suspended."
                            )
                        )
                    } else {
                        call.respondStaticHtml("503.html", HttpStatusCode.ServiceUnavailable)
                    }
                } catch (_: Throwable) {}
                return@exception
            }

            if (DatabaseFactory.isDatabaseFullException(cause)) {
                DatabaseFactory.markDatabaseFull(cause.message)
                call.application.environment.log.error("Database/disk full encountered on request ${call.request.path()}: ${cause.message}", cause)
                try {
                    com.obsidianscout.admin.ServerErrorAlertService.dispatchServerErrorAlert(call, cause)
                } catch (_: Throwable) {}
                try {
                    if (call.request.path().startsWith("/api")) {
                        call.respond(
                            HttpStatusCode.InsufficientStorage,
                            ErrorResponse("Server database is full. Please free up storage space and try again.")
                        )
                    } else {
                        call.respondStaticHtml("500.html", HttpStatusCode.InsufficientStorage)
                    }
                } catch (_: Throwable) {}
                return@exception
            }

            call.application.environment.log.error("Unhandled error", cause)
            try {
                com.obsidianscout.admin.ServerErrorAlertService.dispatchServerErrorAlert(call, cause)
            } catch (_: Throwable) {}
            try {
                if (call.request.path().startsWith("/api")) {
                    call.respond(HttpStatusCode.InternalServerError, ErrorResponse("Server error"))
                } else {
                    call.respondStaticHtml("500.html", HttpStatusCode.InternalServerError)
                }
            } catch (_: Throwable) {
                // Ignore subsequent writes if channel is closed
            }
        }
    }

    configureRoutes()
    configureMobileRoutes(appConfig)

    // Start Gist update checking immediately so that faulty updates can be resolved even if the database fails to initialize
    GistUpdateService.start(appConfig)

    // Mark update boot successful as soon as web engine & routes start
    com.obsidianscout.utils.UpdateRecoveryManager.markBootSuccessful()

    // Local AI models: delete retired models, then install only the tiers listed in local_ai.auto_install_tiers.
    com.obsidianscout.ai.LocalAiModelService.autoInstallTiers = appConfig.local_ai.auto_install_tiers
    com.obsidianscout.ai.LocalAiModelService.minFreeDiskMb = appConfig.local_ai.min_free_disk_mb
    com.obsidianscout.ai.LocalAiModelService.startupMaintenance(waitUntilReady = { DatabaseFactory.isReady })

    // Run database orchestration and initialization in a background coroutine
    launch(Dispatchers.IO) {
        var initialized = false
        var attempts = 0
        var dbConfig: com.obsidianscout.config.DatabaseConfig? = null
        while (isActive && !initialized) {
            try {
                attempts++
                if (attempts > 1) {
                    consoleLog.warn("[Database] Retrying database orchestration and pool startup in 10 seconds (attempt #$attempts)...")
                    delay(10000)
                }

                val effectiveDb = appConfig.database
                val isCockroachType = effectiveDb.type.equals("cockroach", ignoreCase = true)
                val isAutonomousCockroach = isCockroachType && effectiveDb.cockroach.cluster.google_sheet_url.isNotBlank()
                if (isAutonomousCockroach) {
                    val orchestrator = cockroachOrchestrator ?: run {
                        val newOrch = CockroachOrchestrator(appConfig)
                        cockroachOrchestrator = newOrch
                        newOrch
                    }
                    if (dbConfig == null || !orchestrator.isProcessAlive()) {
                        dbConfig = orchestrator.orchestrate()
                    }
                } else if (isCockroachType) {
                    val runningManaged = dbConfig != null && cockroachOrchestrator?.isProcessAlive() == true
                    if (!runningManaged) {
                        val targetHost = effectiveDb.cockroach.host.trim().ifBlank { "localhost" }
                        val targetPort = effectiveDb.cockroach.port.coerceIn(1, 65534)
                        val plan = CockroachOrchestrator.planLocalStart(
                            db = effectiveDb,
                            attempt = attempts,
                            reachable = CockroachOrchestrator.isTcpReachable(targetHost, targetPort),
                            configPath = File("config/app-config.json").absolutePath
                        )
                        plan.message?.let { consoleLog.warn(it) }
                        dbConfig = if (plan.startLocal) {
                            consoleLog.info("[Cockroach] Nothing is listening at $targetHost:$targetPort and auto_start is on: starting a local single-node CockroachDB...")
                            val orchestrator = cockroachOrchestrator ?: CockroachOrchestrator(appConfig).also { cockroachOrchestrator = it }
                            orchestrator.orchestrateLocalSingleNode(targetPort, effectiveDb.cockroach.database)
                        } else {
                            effectiveDb
                        }
                    }
                } else {
                    dbConfig = effectiveDb
                }

                val resolvedDbConfig = dbConfig!!
                val isCockroach = resolvedDbConfig.type.equals("cockroach", ignoreCase = true)
                DatabaseFactory.orchestrator = cockroachOrchestrator
                DatabaseFactory.init(
                    config = resolvedDbConfig,
                    runMigration = true,
                    isCockroach = isCockroach
                )
                // Before anything else writes: every committed write from here on moves the cache version.
                com.obsidianscout.db.DataVersion.install()
                ConfigService.ensureDefaultConfig()
                ConfigService.syncFromDatabaseToLocalDisk()
                ConfigService.startBackgroundClusterSync(30)
                SettingsService.ensureDefaultSettings()
                try {
                    // Events/teams first: merging a manual event re-keys its matches, which the match repair then checks.
                    com.obsidianscout.integrations.EventTeamCanonical.repairAll()
                } catch (e: Exception) {
                    environment.log.warn("Manual event/team merge repair skipped: ${e.message}")
                }
                try {
                    com.obsidianscout.integrations.MatchCanonical.repairOrphanedMatchKeys()
                } catch (e: Exception) {
                    environment.log.warn("Orphaned match key repair skipped: ${e.message}")
                }
                AuthService.ensureSeedSuperAdmin(appConfig.seed)
                com.obsidianscout.admin.ServerErrorAlertService.processPendingCrashReports()

                com.obsidianscout.auth.ClusterSecretService.syncSecrets(appConfig)
                com.obsidianscout.auth.ClusterSecretService.startBackgroundSync(appConfig)

                SyncScheduler.start()
                com.obsidianscout.integrations.EventCatalogService.start()
                com.obsidianscout.scouting.DeduplicationScheduler.start()
                com.obsidianscout.scouting.ScoutingReminderScheduler.start()
                com.obsidianscout.ai.agent.AgentAutomationScheduler.start()
                com.obsidianscout.widgets.WidgetPushService.start()
                com.obsidianscout.auth.SessionCleanupScheduler.start()
                com.obsidianscout.db.DataRetentionService.start()
                com.obsidianscout.auth.LoginRateLimiter.startCleanupJob()
                com.obsidianscout.security.SecurityService.start()
                com.obsidianscout.auth.BugReportRateLimiter.startCleanupJob()
                com.obsidianscout.admin.CloudflaredService.initOnStartup()
                com.obsidianscout.admin.NodeMonitoringService.start()
                com.obsidianscout.admin.PeerLoadRouter.start(appConfig)
                com.obsidianscout.db.QuorumFallbackStore.init(appConfig)
                com.obsidianscout.db.QuorumFallbackStore.start()
                com.obsidianscout.db.AutoBackupScheduler.start(appConfig)
                com.obsidianscout.slack.SlackNotificationRelay.start()
                com.obsidianscout.db.LiveInvalidationRelay.start()
                com.obsidianscout.slack.SlackSocketSupervisor.start()
                com.obsidianscout.cache.RedisClusterCoordinator.init(appConfig)
                // Downloads/starts SeaweedFS and moves base64 photos and files out of the database in the background.
                com.obsidianscout.blob.BlobService.start(appConfig, isCluster = isAutonomousCockroach)
                // Clears abandoned backup uploads (parts are stored in the database until imported).
                com.obsidianscout.db.BackupUploadService.startCleanup()
                consoleLog.info("[Database] Background database initialization completed successfully.")
                
                // Mark update boot successful once startup completes
                com.obsidianscout.utils.UpdateRecoveryManager.markBootSuccessful()

                // Replication monitoring is only for multi-node autonomous clusters; a database started for auto_start is
                // only watched for crashes.
                if (isAutonomousCockroach) {
                    cockroachOrchestrator?.startReplicationMonitor()
                } else if (cockroachOrchestrator?.isProcessAlive() == true) {
                    cockroachOrchestrator?.startSingleNodeMonitor()
                }
                initialized = true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                environment.log.error("Database orchestration failed (attempt #$attempts)", e)
                try {
                    DatabaseFactory.close()
                } catch (closeEx: Exception) {
                    // Ignore
                }
            }
        }
    }

    monitor.subscribe(ApplicationStopped) {
        com.obsidianscout.auth.SessionCleanupScheduler.stop()
        com.obsidianscout.db.DataRetentionService.stop()
        com.obsidianscout.cache.RedisClusterCoordinator.stop()
        com.obsidianscout.slack.SlackSocketSupervisor.stop()
        com.obsidianscout.slack.SlackNotificationRelay.stop()
        com.obsidianscout.db.LiveInvalidationRelay.stop()
        com.obsidianscout.db.AutoBackupScheduler.stop()
        com.obsidianscout.blob.BlobService.stop()
        com.obsidianscout.db.QuorumFallbackStore.stop()
        com.obsidianscout.admin.PeerLoadRouter.stop()
        com.obsidianscout.admin.NodeMonitoringService.stop()
        com.obsidianscout.auth.ClusterSecretService.stopBackgroundSync()
        SyncScheduler.stop()
        com.obsidianscout.integrations.EventCatalogService.stop()
        GistUpdateService.stop()
        com.obsidianscout.scouting.DeduplicationScheduler.stop()
        com.obsidianscout.scouting.ScoutingReminderScheduler.stop()
        com.obsidianscout.ai.agent.AgentAutomationScheduler.stop()
        com.obsidianscout.widgets.WidgetPushService.stop()
        com.obsidianscout.admin.CloudflaredService.stopTunnel()
        com.obsidianscout.ai.LocalAiModelService.cancelAll()
        try {
            DatabaseFactory.close()
        } catch (closeEx: Exception) {
            // Ignore
        }
        cockroachOrchestrator?.stop()
    }
}

private fun loadOrCreateKeyStore(appConfig: AppConfig): KeyStore {
    val httpsConfig = appConfig.server.https
    val keystoreFile = File(httpsConfig.keystorePath)
    val mdnsHost = appConfig.server.mdns.hostname.trim().removeSuffix(".local").ifBlank { "obsidianscout" }
    val mdnsName = if (appConfig.server.mdns.enabled) "$mdnsHost.local" else null
    if (keystoreFile.exists() && mdnsName != null && isAutoGeneratedCertMissingSan(keystoreFile, httpsConfig, mdnsName)) {
        // Older self-signed certs predate the .local name; regenerate so https://<name>.local validates.
        val backup = File(keystoreFile.parentFile, keystoreFile.name + ".pre-mdns.bak")
        runCatching { keystoreFile.copyTo(backup, overwrite = true) }
        keystoreFile.delete()
        consoleLog.info("[ObsidianScout] Regenerating self-signed HTTPS certificate to include $mdnsName (old one saved as ${backup.name}).")
    }
    if (!keystoreFile.exists()) {
        keystoreFile.parentFile?.mkdirs()
        val autoSans = runCatching {
            java.net.NetworkInterface.getNetworkInterfaces()?.toList()
                ?.flatMap { it.inetAddresses.toList() }
                ?.filter { !it.isLoopbackAddress && it is java.net.Inet4Address }
                ?.map { it.hostAddress } ?: emptyList()
        }.getOrDefault(emptyList())
        val dynamicDomains = (listOf("localhost", "127.0.0.1") + listOfNotNull(mdnsName) + autoSans + httpsConfig.additionalSans).distinct()

        val keyStore = buildKeyStore {
            certificate(httpsConfig.keyAlias) {
                password = httpsConfig.keystorePassword
                domains = dynamicDomains
            }
        }
        keyStore.saveToFile(keystoreFile, httpsConfig.keystorePassword)
    }
    val keyStore = KeyStore.getInstance("JKS")
    keystoreFile.inputStream().use { input ->
        keyStore.load(input, httpsConfig.keystorePassword.toCharArray())
    }
    return keyStore
}

/**
 * True when the keystore holds the self-signed cert this server generated (Ktor's default
 * JetBrains issuer) and that cert lacks [dnsName]. User-supplied certificates are never touched.
 */
private fun isAutoGeneratedCertMissingSan(keystoreFile: File, httpsConfig: com.obsidianscout.config.HttpsConfig, dnsName: String): Boolean {
    return runCatching {
        val ks = KeyStore.getInstance("JKS")
        keystoreFile.inputStream().use { ks.load(it, httpsConfig.keystorePassword.toCharArray()) }
        val cert = ks.getCertificate(httpsConfig.keyAlias) as? java.security.cert.X509Certificate ?: return false
        val selfSigned = cert.subjectX500Principal == cert.issuerX500Principal
        val ktorGenerated = cert.issuerX500Principal.name.contains("O=JetBrains")
        if (!selfSigned || !ktorGenerated) return false
        val sans = cert.subjectAlternativeNames?.mapNotNull { it.getOrNull(1)?.toString() } ?: emptyList()
        sans.none { it.equals(dnsName, ignoreCase = true) }
    }.getOrDefault(false)
}

/**
 * The status a request ended with, as seen by the monitoring interceptor. That runs inside StatusPages, so a request
 * refused by an exception has no status yet (the [failure] says what it will be), and one that no route took gets its
 * 404 only afterwards.
 */
internal fun finalStatus(responded: Int?, failure: Throwable?): Int = responded ?: when (failure) {
    null -> HttpStatusCode.NotFound.value
    is ApiException -> failure.status.value
    is MobileApiException -> failure.status.value
    is com.obsidianscout.security.SecurityDeniedException -> failure.status.value
    else -> HttpStatusCode.InternalServerError.value
}

/** `/api/users/{id}/avatar`: profile pictures, referenced by versioned URL. */
internal fun isAvatarPath(path: String): Boolean = path.startsWith("/api/users/") && path.endsWith("/avatar")

/** True when [url] (an Origin or Referer value) points at exactly [hostHeader] (host[:port]). */
private fun sameHost(url: String?, hostHeader: String): Boolean {
    if (url.isNullOrBlank()) return false
    val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return false
    val urlHost = uri.host ?: return false
    val authority = if (uri.port != -1) "$urlHost:${uri.port}" else urlHost
    return authority.equals(hostHeader, ignoreCase = true)
}

private fun Throwable.isIgnorableException(): Boolean {
    var current: Throwable? = this
    while (current != null) {
        if (current is SSLHandshakeException || current is SSLException) {
            return true
        }
        // "Cannot write to channel": the browser dropped the request (navigated away) while we were responding.
        if (current is io.ktor.utils.io.ClosedByteChannelException) {
            return true
        }
        if (current is java.io.IOException) {
            val msg = current.message?.lowercase() ?: ""
            if (msg.contains("connection reset") ||
                msg.contains("broken pipe") ||
                msg.contains("aborted") ||
                msg.contains("connection aborted")
            ) {
                return true
            }
        }
        current = current.cause
    }
    return false
}

private fun Throwable.isSslException(): Boolean {
    var current: Throwable? = this
    while (current != null) {
        if (current is SSLHandshakeException || current is SSLException) {
            return true
        }
        current = current.cause
    }
    return false
}
