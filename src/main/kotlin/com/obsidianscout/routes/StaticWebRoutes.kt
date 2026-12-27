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

/** A page with the shared sidebar and asset versions already applied. */
/** [csp] allows exactly this page's own inline scripts, by hash. */
private class RenderedPage(val html: String, val etag: String, val sourceStamp: String, val csp: String)

/** fileName -> rendered page. Rebuilt only when the app version or a source file's modification time changes. */
private val renderedPages = java.util.concurrent.ConcurrentHashMap<String, RenderedPage>()

private val SIDEBAR_REGEX = Regex("""<aside class="sidebar">.*?</aside>""", setOf(RegexOption.DOT_MATCHES_ALL))

/**
 * What a page is built from: the app version plus the modification times of the page and base.html when they come
 * from the static/ folder (classpath resources can't change while the server runs).
 */
private fun pageSourceStamp(fileName: String, version: String, ftc: Boolean): String {
    val fsFile = File("static/$fileName")
    val fsBase = File("static/base.html")
    return "$version|${fsFile.lastModified()}|${fsBase.lastModified()}|$ftc"
}

private val FTC_WORDING_REGEX = Regex("<!--ftc:(.*?)-->", RegexOption.DOT_MATCHES_ALL)

/** The home page keeps its FTC wording in `<!--ftc:...-->` comments, so it only shows when this server offers FTC. */
internal fun applyFtcWording(html: String, ftc: Boolean): String =
    FTC_WORDING_REGEX.replace(html) { if (ftc) it.groupValues[1] else "" }

/** [views]: names of all pages, when this one should be served for smooth navigation (see [PageViews]). */
private fun renderPage(fileName: String, version: String, stamp: String, views: Collection<String>?, ftc: Boolean): RenderedPage? {
    // Try filesystem first (native binary bundle with static/ folder next to binary)
    val fsFile = File("static/$fileName")
    val fsBase = File("static/base.html")
    val source = (if (fsFile.exists()) fsFile.readText()
        else Thread.currentThread().contextClassLoader.getResource("static/$fileName")?.readText()) ?: return null
    val html = applyFtcWording(source, ftc)
    val sidebar = if (fsBase.exists()) fsBase.readText().trim()
        else Thread.currentThread().contextClassLoader.getResource("static/base.html")?.readText()?.trim()
    val withSidebar = if (sidebar.isNullOrBlank()) html else html.replace(SIDEBAR_REGEX, sidebar)
    val asView = if (views == null) null else PageViews.convert(fileName.removeSuffix(".html"), withSidebar, StaticAssets::text)?.html
    val withHints = when {
        !StaticAssets.immutablePerVersion -> asView ?: withSidebar
        asView != null -> StaticAssets.injectModuleHints(asView, version, PageViews.modulesOf(views.orEmpty(), version))
        else -> StaticAssets.injectModuleHints(withSidebar, version)
    }
    val versioned = injectAssetVersioning(injectEarlyTheme(withHints), version)
    val crc = java.util.zip.CRC32().apply { update(versioned.toByteArray()) }
    return RenderedPage(versioned, "\"p-${java.lang.Long.toHexString(crc.value)}\"", stamp,
        com.obsidianscout.security.ContentSecurityPolicy.forPage(versioned))
}

/** path -> (modification time, policy) for HTML files served unrendered by the static handler. */
private val rawHtmlCsps = java.util.concurrent.ConcurrentHashMap<String, Pair<Long, String>>()

private fun rawHtmlCsp(key: String, lastModified: Long, read: () -> String): String {
    rawHtmlCsps[key]?.takeIf { it.first == lastModified }?.let { return it.second }
    val csp = com.obsidianscout.security.ContentSecurityPolicy.forPage(read())
    rawHtmlCsps[key] = lastModified to csp
    return csp
}

private val HEAD_OPEN_REGEX =Regex("""<head(\s[^>]*)?>""", RegexOption.IGNORE_CASE)

/**
 * Paints the root with the active theme before anything else loads and prevents initial-load transitions from flashing
 * un-themed colors. Runs first thing in <head> with <meta name="color-scheme"> and an inline script that sets
 * `theme-dark`, `theme-default`, and `theme-loading` on <html>, maps `color-scheme` to the saved theme (`default`
 * when unset, matching initTheme), and clears inline overrides once CSS & DOM load.
 */
private const val EARLY_THEME_HEAD = """<meta name="color-scheme" content="dark"><script>(function(){try{var d=document.documentElement,s=d.style;d.classList.add("theme-loading");try{var fp=localStorage.getItem("obsidian-font-preset");if(fp&&fp!=="default"){var fm={"ibm-plex-sans-devanagari":"'IBM Plex Sans Devanagari', -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, Arial, sans-serif","ibm-plex-sans":"'IBM Plex Sans', -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, Arial, sans-serif","roboto":"'Roboto', -apple-system, BlinkMacSystemFont, \"Segoe UI\", Arial, sans-serif","system":"-apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, \"Helvetica Neue\", Arial, sans-serif","newsreader":"'Newsreader', Georgia, \"Times New Roman\", serif","ibm-plex-mono":"'IBM Plex Mono', ui-monospace, \"Cascadia Mono\", Consolas, monospace"};var fs=fm[fp];if(fp==="custom"){var cf=(localStorage.getItem("obsidian-custom-font")||"").replace(/['";{}\\]/g,"").trim();if(cf){var cs=cf.replace(/\s+(?:Regular|Normal|Book|Roman|Medium|Semi\s*Bold|Demi\s*Bold|Extra\s*Bold|Ultra\s*Bold|Bold|Black|Heavy|Extra\s*Light|Ultra\s*Light|Light|Thin|Italic|Oblique)+$/i,"").trim();var fl=(cs&&cs.toLowerCase()!==cf.toLowerCase())?('"'+cf+'", "'+cs+'"'):('"'+cf+'"');fs=fl+', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';}}if(fs){s.setProperty("--font-sans",fs);s.setProperty("--font-serif",fs);}}}catch(e){}var mode="default";try{var saved=localStorage.getItem("obsidian-theme");if(saved==="dark"||saved==="light"||saved==="default")mode=saved;}catch(e){}var meta=document.querySelector('meta[name="color-scheme"]');var custom=null;try{custom=JSON.parse(localStorage.getItem("obsidian-custom-theme-config")||"null");}catch(e){}var hexRe=/^#[0-9a-fA-F]{3,8}${'$'}/;var isDefP=!custom||((!custom.name||custom.name==="Default")&&custom.btnRadius!=="");var defDarkBgs={"#222327":1};var defLightBgs={"#f6f1e8":1,"#f5f4f0":1};if(mode==="light"){d.classList.remove("theme-dark","theme-default");if(meta)meta.content="light";s.colorScheme="light";if(custom&&hexRe.test(custom.lightBg)&&(!isDefP||!defLightBgs[custom.lightBg.toLowerCase()])){s.backgroundColor=custom.lightBg;s.setProperty("--bg",custom.lightBg);}}else{d.classList.add("theme-dark");if(mode==="default"){d.classList.add("theme-default");}else{d.classList.remove("theme-default");}if(meta)meta.content="dark";var bg=(mode==="default")?"#222327":"#0e0e11",hasCustom=false;if(custom&&hexRe.test(custom.darkBg)&&(!isDefP||!defDarkBgs[custom.darkBg.toLowerCase()])){bg=custom.darkBg;hasCustom=true;}s.backgroundColor=bg;s.colorScheme="dark";if(hasCustom)s.setProperty("--bg",bg);}var clearLoading=function(){var done=function(){d.classList.remove("theme-loading");};if(typeof requestAnimationFrame==="function"){requestAnimationFrame(function(){requestAnimationFrame(done);});}else{done();}};if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",clearLoading,{once:true});}else{clearLoading();}window.addEventListener("load",function(){s.backgroundColor="";s.colorScheme="";});}catch(e){}})();</script>"""

internal fun injectEarlyTheme(html: String): String {
    val head = HEAD_OPEN_REGEX.find(html) ?: return html
    return html.substring(0, head.range.last + 1) + EARLY_THEME_HEAD + html.substring(head.range.last + 1)
}

internal suspend fun ApplicationCall.respondStaticHtml(
    fileName: String,
    status: HttpStatusCode = HttpStatusCode.OK,
    views: Collection<String>? = null
) {
    val version = AppConfigLoader.load().current_version
    val page = measureSuspend("load-html", "Load HTML (cached)") {
        kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            // Only the home page has FTC wording; the others don't need to look the flag up.
            val ftc = fileName == "index.html" &&
                com.obsidianscout.config.FeatureFlags.isOnForSome(com.obsidianscout.config.FeatureFlags.FTC_PROGRAM)
            val stamp = pageSourceStamp(fileName, version, ftc)
            val key = if (views == null) fileName else "$fileName|view"
            renderedPages[key]?.takeIf { it.sourceStamp == stamp }
                ?: renderPage(fileName, version, stamp, views, ftc)?.also { renderedPages[key] = it }
        }
    }
    if (page == null) {
        respond(HttpStatusCode.NotFound)
        return
    }
    response.headers.append("CDN-Cache-Control", "no-cache")
    response.headers.append("Cloudflare-CDN-Cache-Control", "no-cache")
    response.headers.append("Content-Security-Policy", page.csp)
    if (status == HttpStatusCode.OK) {
        response.headers.append(HttpHeaders.ETag, page.etag)
        // A CDN that compresses the page weakens the ETag (W/"..."), so compare without that prefix.
        val ifNoneMatch = request.headers[HttpHeaders.IfNoneMatch]
        if (ifNoneMatch != null && ifNoneMatch.split(',').any { it.trim().removePrefix("W/") == page.etag }) {
            respond(HttpStatusCode.NotModified)
            return
        }
    }
    respondText(page.html, ContentType.Text.Html, status)
}

private val ASSET_URL_REGEX = Regex(
    """<(script|link)\b([^>]*?)\b(src|href)=["'](/[^"'\s>]+?\.(?:js|css))(\?[^"'\s>]*)?["']""",
    RegexOption.IGNORE_CASE
)

internal fun injectAssetVersioning(html: String, version: String): String {
    if (version.isBlank()) return html
    return ASSET_URL_REGEX.replace(html) { match ->
        val tag = match.groupValues[1]
        val beforeAttr = match.groupValues[2]
        val attrName = match.groupValues[3]
        val path = match.groupValues[4]
        val existingQuery = match.groupValues[5]

        if (path.startsWith("//")) {
            return@replace match.value
        }

        if (existingQuery.contains("v=") || existingQuery.contains("_sw_ver=")) {
            return@replace match.value
        }

        val separator = if (existingQuery.isEmpty()) "?" else "&"
        val newQuery = "$existingQuery${separator}v=$version"
        "<$tag$beforeAttr$attrName=\"$path$newQuery\""
    }
}

/** Pages that can run in public mode at /public/{team}/{page}. */
internal val PUBLIC_DATA_PAGES = setOf(
    "graphs", "analytics", "compare", "custom-analytics", "rankings", "projected-rankings",
    "predictor", "event-predictor", "team", "match-data", "pit-data", "qual-data", "all-data"
) + com.obsidianscout.publicdata.PUBLIC_NOTES_PAGES

/** Pages every guest link opens: the forms, and the entries still on the device. */
private val GUEST_FORM_PAGES = setOf("scout", "pit-scout", "qual-scout", "cache-manager")

/** Pages anyone can open without signing in, with their sitemap priority. Everything else needs a login. */
private val SITEMAP_PAGES = listOf(
    "/" to "1.0",
    "/docs" to "0.7",
    "/tutorials" to "0.7",
    "/public-data" to "0.7",
    "/contact" to "0.5",
    "/terms" to "0.3",
    "/privacy" to "0.3",
    "/login" to "0.3"
)

/** Pages of a team's public data listed in the sitemap, one set per event. */
private val SITEMAP_PUBLIC_DATA_PAGES = listOf("analytics", "rankings", "team")

private fun xmlEscape(s: String) = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    .replace("\"", "&quot;").replace("'", "&apos;")

internal fun buildSitemapXml(baseUrl: String, directory: com.obsidianscout.publicdata.PublicDirectoryResponse): String =
    buildString {
        append("""<?xml version="1.0" encoding="UTF-8"?>""").append('\n')
        append("""<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">""").append('\n')
        fun url(loc: String, priority: String, changefreq: String) {
            append("  <url><loc>").append(xmlEscape(baseUrl + loc)).append("</loc>")
            append("<changefreq>").append(changefreq).append("</changefreq>")
            append("<priority>").append(priority).append("</priority></url>\n")
        }
        SITEMAP_PAGES.forEach { (path, priority) -> url(path, priority, "weekly") }
        directory.teams.forEach { team ->
            team.events.filter { it.analyticsAvailable }.forEach { event ->
                SITEMAP_PUBLIC_DATA_PAGES.forEach { page ->
                    val query = buildList {
                        add("event=" + java.net.URLEncoder.encode(event.eventKey, Charsets.UTF_8))
                        if (team.program != "FRC") add("program=" + java.net.URLEncoder.encode(team.program, Charsets.UTF_8))
                    }.joinToString("&")
                    url("/public/${team.teamNumber}/$page?$query", "0.4", "daily")
                }
            }
        }
        append("</urlset>\n")
    }

fun Route.staticWebRoutes() {
        get("/sitemap.xml") {
            val baseUrl = AppConfigLoader.load().getEffectiveSiteUrl()
            val directory = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                runCatching { com.obsidianscout.publicdata.PublicDataService.directory() }
                    .getOrDefault(com.obsidianscout.publicdata.PublicDirectoryResponse(emptyList()))
            }
            call.response.headers.append(HttpHeaders.CacheControl, "public, max-age=3600")
            call.respondText(buildSitemapXml(baseUrl, directory), ContentType.Application.Xml)
        }

        get("/robots.txt") {
            val baseUrl = AppConfigLoader.load().getEffectiveSiteUrl()
            val body = buildString {
                append("User-agent: *\n")
                append("Disallow: /api/\n")
                append("Disallow: /shared/\n")
                append("Disallow: /guest\n")
                append("\n")
                append("Sitemap: $baseUrl/sitemap.xml\n")
            }
            call.response.headers.append(HttpHeaders.CacheControl, "public, max-age=3600")
            call.respondText(body, ContentType.Text.Plain)
        }

        get("/shared/{token}") {
            call.respondStaticHtml("shared.html")
        }

        // Read-only analytics pages over a team's public data. The HTML holds no data, so no login is needed;
        // the page's API calls go through /api/public/..., which checks the team still shares its data.
        get("/public/{team}/{page}") {
            val page = call.parameters["page"].orEmpty()
            val team = call.parameters["team"]?.toIntOrNull()
            val program = call.request.queryParameters["program"]?.trim()?.uppercase()?.takeIf { it == "FTC" } ?: "FRC"
            val notesPageBlocked = page in com.obsidianscout.publicdata.PUBLIC_NOTES_PAGES && team != null &&
                com.obsidianscout.publicdata.PublicDataService.publicSettings(team, program)?.dataPublicIncludeNotes != true
            if (team == null || page !in PUBLIC_DATA_PAGES || notesPageBlocked) {
                call.respond(HttpStatusCode.NotFound)
            } else {
                call.respondStaticHtml("$page.html")
            }
        }

        // Guest links: the same pages, run for someone without an account. The pages hold no data; their API calls go
        // through /api/guest/..., which checks the link. The link itself comes after a #, so it is never sent here.
        get("/guest") { call.respondStaticHtml("guest.html") }
        get("/guest/{page}") {
            val page = call.parameters["page"].orEmpty()
            if (page in GUEST_FORM_PAGES || page in com.obsidianscout.guest.GuestPages.ALL) call.respondStaticHtml("$page.html")
            // The 404 page comes from StatusPages; sending it here too would compress it twice and break it.
            else call.respond(HttpStatusCode.NotFound)
        }

        val pages = mapOf(
            "index" to "index.html",
            "reset-password" to "reset-password.html",
            "dashboard" to "dashboard.html",
            "scout" to "scout.html",
            "pit-scout" to "pit-scout.html",
            "qual-scout" to "qual-scout.html",
            "assistant" to "assistant.html",
            "agent-review" to "agent-review.html",
            "automations" to "automations.html",
            "assistant-features" to "assistant-features.html",
            // The app's hidden tool runner. It has no data and makes no signed-in requests itself.
            "assistant-engine" to "assistant-engine.html",
            "prescout-scout" to "prescout-scout.html",
            "prescout-pit" to "prescout-pit.html",
            "prescout-qual" to "prescout-qual.html",
            "prescout" to "prescout.html",
            "match-data" to "match-data.html",
            "qual-data" to "qual-data.html",
            "pit-data" to "pit-data.html",
            "all-data" to "all-data.html",
            "analytics" to "analytics.html",
            "compare" to "compare.html",
            "custom-analytics" to "custom-analytics.html",
            "data-validation" to "data-validation.html",
            "graphs" to "graphs.html",
            "events" to "events.html",
            "teams" to "teams.html",
            "rankings" to "rankings.html",
            "projected-rankings" to "projected-rankings.html",
            "qual-rankings" to "qual-rankings.html",
            "team" to "team.html",
            "matches" to "matches.html",
            "predictor" to "predictor.html",
            "event-predictor" to "event-predictor.html",
            "alliances" to "alliances.html",
            "alliance-edit" to "alliance-edit.html",
            "alliance-selection" to "alliance-selection.html",
            "pick-list" to "pick-list.html",
            "playoff-bracket" to "playoff-bracket.html",
            "match-briefing" to "match-briefing.html",
            "match-planning" to "match-planning.html",
            "match-checklist" to "match-checklist.html",
            "battery-tracker" to "battery-tracker.html",
            "match-predictions" to "match-predictions.html",
            "prediction-leaderboard" to "prediction-leaderboard.html",
            "my-stats" to "my-stats.html",
            "assignments" to "assignments.html",
            "my-assignments" to "my-assignments.html",
            "users" to "users.html",
            "scouter-report" to "scouter-report.html",
            "config" to "config.html",
            "controller-settings" to "controller-settings.html",
            "admin-settings" to "admin-settings.html",
            "cluster-management" to "cluster-management.html",
            "feature-flags" to "feature-flags.html",
            "storage-manager" to "storage-manager.html",
            "error-reports" to "error-reports.html",
            "load-profiler" to "load-profiler.html",
            "server-insights" to "server-insights.html",
            "fcm-settings" to "fcm-settings.html",
            "default-configs" to "default-configs.html",
            "backup" to "backup.html",
            "qr-scanner" to "qr-scanner.html",
            "cache-manager" to "cache-manager.html",
            "redis-status" to "redis-status.html",
            "blob-storage" to "blob-storage.html",
            "banners" to "banners.html",
            "event-info" to "event-info.html",
            "chat" to "chat.html",
            "docs" to "docs.html",
            "contact" to "contact.html",
            "terms" to "terms.html",
            "privacy" to "privacy.html",
            "migration" to "migration.html",
            "config-migration" to "config-migration.html",
            "schema-history" to "schema-history.html",
            "theme-editor" to "theme-editor.html",
            "login" to "login.html",
            "shared-links" to "shared-links.html",
            "public-data" to "public-data.html",
            "tutorials" to "tutorials.html",
            "404" to "404.html",
            "500" to "500.html",
            "503" to "503.html",
            "blocked" to "blocked.html"
        )

        get("/sw.js") {
            // Cache-Control, Pragma, Expires and the CDN no-store headers come from the interceptor in App.kt.
            call.response.headers.append("Service-Worker-Allowed", "/")
            val swBytes = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                val fsFile = File("static/sw.js")
                if (fsFile.exists()) fsFile.readBytes()
                else Thread.currentThread().contextClassLoader.getResourceAsStream("static/sw.js")?.readBytes()
            }
            if (swBytes != null) {
                val swText = swBytes.toString(Charsets.UTF_8)
                val appConfig = AppConfigLoader.load()
                val sanitizedVer = appConfig.current_version.replace(".", "-")
                val dynamicCacheConst = "const CACHE_NAME = 'obsidianscout-shell-v$sanitizedVer';"
                val patchedSw = swText.replace(
                    Regex("""const CACHE_NAME = ['\"][^'\"]+['\"];"""),
                    dynamicCacheConst
                ).let {
                    if (StaticAssets.immutablePerVersion) it
                    else it.replace("const FILES_CHANGE_IN_PLACE = false;", "const FILES_CHANGE_IN_PLACE = true;")
                }
                call.respondText(patchedSw, ContentType.parse("application/javascript; charset=UTF-8"))
            } else {
                call.respond(HttpStatusCode.NotFound)
            }
        }

        get("/") {
            call.respondStaticHtml("index.html")
        }

        pages.forEach { (path, fileName) ->
            get("/$path") {
                val smooth = call.request.cookies[PageViews.COOKIE] == "1"
                call.respondStaticHtml(fileName, views = if (smooth) pages.keys else null)
            }
            get("/$fileName") {
                val target = if (path == "index") "/" else "/$path"
                val query = call.request.queryParameters
                val queryStr = if (query.isEmpty()) "" else "?" + query.entries().flatMap { (k, v) -> v.map { "$k=$it" } }.joinToString("&")
                call.respondRedirect(target + queryStr, permanent = true)
            }
        }

        // Old addresses for the landing page.
        listOf("/about", "/about.html", "/demo", "/demo.html").forEach { old ->
            get(old) { call.respondRedirect("/", permanent = true) }
        }

        // A page's own scripts, for smooth navigation.
        get("/views/{file}") {
            val script = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                PageViews.script(call.parameters["file"].orEmpty())
            }
            if (script == null) {
                call.respond(HttpStatusCode.NotFound)
                return@get
            }
            val crc = java.util.zip.CRC32().apply { update(script.toByteArray()) }
            val etag = "W/\"v-${java.lang.Long.toHexString(crc.value)}\""
            call.response.headers.append(HttpHeaders.ETag, etag)
            if (StaticAssets.matches(call.request.headers[HttpHeaders.IfNoneMatch], etag)) call.respond(HttpStatusCode.NotModified)
            else call.respondText(script, ContentType.Text.JavaScript.withParameter("charset", "UTF-8"))
        }

        // Prefer filesystem static/ folder (native binary deployment) for correct MIME types.
        // Fall back to classpath resources for fat-JAR deployment.
        // HTML served raw from here (the index.html fallback for unknown paths) gets a policy allowing its own inline
        // scripts by hash; the default policy from App.kt has none, so those scripts would be refused.
        if (StaticAssets.immutablePerVersion) {
            get(StaticAssets.STYLESHEET) {
                val css = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { StaticAssets.bundledStylesheet() }
                if (css == null) call.respond(HttpStatusCode.NotFound)
                else call.respondBytes(css, ContentType.Text.CSS.withParameter("charset", "UTF-8"))
            }
        }

        val staticDir = File("static")
        if (staticDir.exists() && staticDir.isDirectory) {
            staticFiles("/", staticDir) {
                default("index.html")
                modify { file, call ->
                    if (file.name.endsWith(".html", ignoreCase = true)) {
                        call.response.headers.append("Content-Security-Policy", rawHtmlCsp(file.path, file.lastModified()) { file.readText() })
                    }
                }
            }
        } else {
            staticResources("/", "static") {
                default("index.html")
                modify { url, call ->
                    if (url.path.endsWith(".html", ignoreCase = true)) {
                        call.response.headers.append("Content-Security-Policy", rawHtmlCsp(url.toString(), 0L) { url.readText() })
                    }
                }
            }
        }
    }