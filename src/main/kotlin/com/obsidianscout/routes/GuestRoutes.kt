package com.obsidianscout.routes

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.clientIp
import com.obsidianscout.auth.requireAdminOrPage
import com.obsidianscout.auth.requireSession
import com.obsidianscout.config.AppConfigLoader
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.guest.CreateGuestLinkRequest
import com.obsidianscout.guest.GuestContext
import com.obsidianscout.guest.GuestForm
import com.obsidianscout.guest.GuestLimits
import com.obsidianscout.guest.GuestLinkService
import com.obsidianscout.guest.GuestPages
import com.obsidianscout.guest.GuestResponseCleaner
import com.obsidianscout.guest.OpenGuestLinkRequest
import com.obsidianscout.guest.UpdateGuestLinkRequest
import com.obsidianscout.publicdata.PublicViewContext
import com.obsidianscout.scouting.AllianceService
import com.obsidianscout.scouting.OutboxBatch
import com.obsidianscout.scouting.OutboxBatchItem
import com.obsidianscout.scouting.OutboxBatchRequest
import com.obsidianscout.security.SecurityMonitor
import io.ktor.http.ContentType
import io.ktor.http.Cookie
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.OutgoingContent
import io.ktor.http.content.TextContent
import io.ktor.http.withCharset
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.request.contentLength
import io.ktor.server.request.httpMethod
import io.ktor.server.request.path
import io.ktor.server.request.receive
import io.ktor.server.response.ApplicationSendPipeline
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.method
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.route
import io.ktor.util.pipeline.PipelinePhase
import kotlinx.coroutines.asContextElement
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.buildJsonObject

private const val GUEST_COOKIE = "obsidian_guest"
private const val GUEST_PREFIX = "/api/guest"
private const val MAX_ENTRY_CHARS = 64 * 1024
private const val MAX_BODY_BYTES = OutboxBatch.MAX_ITEMS * MAX_ENTRY_CHARS.toLong() + 64 * 1024

private val GUEST_UPLOADS = setOf("scouting", "pit-scouting", "qual-scouting", "qual-scouting/batch", "sync/outbox")
private val GuestCleanPhase = PipelinePhase("GuestClean")

/** All a guest learns about an upload: a match with an entry already there would otherwise show someone else's answers. */
@Serializable
data class GuestSavedDto(val status: String = "saved", val clientId: String? = null)

fun Route.guestRoutes() {
    guestLinkAdminRoutes()
    route("/guest") {
        installGuestGate()
        post("/open") {
            val request = call.receive<OpenGuestLinkRequest>()
            val opened = GuestLinkService.open(request.token, request.pin, call.clientIp())
            val session = opened.session
            // A wrong PIN is an ordinary mistake; GuestLimits counts it, not the site's attack scoring.
            if (session != null && call.request.headers["X-Mobile-App"] == null) {
                call.setGuestCookie(session, maxAge = 12 * 60 * 60)
                call.respond(opened.copy(session = null))
            } else {
                call.respond(opened)
            }
        }
        post("/close") {
            call.setGuestCookie("", maxAge = 0)
            call.respond(mapOf("status" to "closed"))
        }
        get("/info") { call.respond(GuestLinkService.info(call.guest())) }

        post("/scouting") { call.saveOne("match", GuestForm.MATCH) }
        post("/pit-scouting") { call.saveOne("pit", GuestForm.PIT) }
        post("/qual-scouting") { call.saveOne("qual", GuestForm.QUAL) }
        post("/qual-scouting/batch") {
            val body = call.receive<JsonObject>()
            call.saveItems(listOf(OutboxBatchItem((body["clientId"] as? JsonPrimitive)?.contentOrNull ?: "", "qual_batch", body)))
        }
        post("/sync/outbox") {
            val request = call.receive<OutboxBatchRequest>()
            if (request.items.size > OutboxBatch.MAX_ITEMS) throw ApiException(HttpStatusCode.PayloadTooLarge, "At most ${OutboxBatch.MAX_ITEMS} items per batch")
            val guest = call.guest()
            val session = call.requireSession()
            call.respond(OutboxBatch.process(session, request, admit = { item -> guest.upload(item) }))
        }

        // The normal read routes, run as the link's team. Only their GET handlers: the ones above do all the saving.
        method(HttpMethod.Get) {
            configRoutes()
            scoutingRoutes()
            analyticsRoutes()
            eventAndMatchRoutes()
        }
    }
}

/** Creating and managing a team's links. For its admins, and CUSTOM users who were given the Users page. */
private fun Route.guestLinkAdminRoutes() {
    route("/guest-links") {
        suspend fun ApplicationCall.manager() = requireAdminOrPage("users").also { GuestLinkService.requireEnabled(it) }
        fun ApplicationCall.id() = parameters["id"].orEmpty()
        get { call.respond(GuestLinkService.list(call.manager())) }
        post {
            val session = call.manager()
            call.respond(GuestLinkService.create(session, call.receive<CreateGuestLinkRequest>()))
        }
        get("/fields") { call.respond(GuestLinkService.preview(call.manager())) }
        put("/{id}") {
            val session = call.manager()
            call.respond(GuestLinkService.update(session, call.id(), call.receive<UpdateGuestLinkRequest>()))
        }
        post("/{id}/revoke") { call.respond(GuestLinkService.revoke(call.manager(), call.id())) }
        delete("/{id}/entries") { call.respond(GuestLinkService.deleteEntries(call.manager(), call.id())) }
    }
}

private fun ApplicationCall.guest(): GuestContext = attributes[GuestContext.AttributeKey]

private fun ApplicationCall.setGuestCookie(value: String, maxAge: Int) {
    response.cookies.append(
        Cookie(
            name = GUEST_COOKIE, value = value, maxAge = maxAge, path = GUEST_PREFIX,
            secure = AppConfigLoader.load().server.cookieSecure, httpOnly = true, extensions = mapOf("SameSite" to "Strict")
        )
    )
}

/** Refuses the item, or returns what to call once it is saved. */
private fun GuestContext.upload(item: OutboxBatchItem): () -> Unit {
    val form = when (item.kind) {
        "match" -> GuestForm.MATCH
        "pit" -> GuestForm.PIT
        "qual", "qual_batch" -> GuestForm.QUAL
        else -> throw ApiException(HttpStatusCode.BadRequest, "Guests can't send this")
    }
    val entries = ((item.payload["entries"] ?: item.payload["data"]) as? JsonArray)?.size ?: 1
    if (entries > 6) throw ApiException(HttpStatusCode.BadRequest, "Too many robots in one entry")
    if (item.payload.toString().length > MAX_ENTRY_CHARS) throw ApiException(HttpStatusCode.PayloadTooLarge, "This entry is too large")
    repeat(entries) { GuestLinkService.requireUpload(this, form) }
    return { repeat(entries) { GuestLinkService.countUpload(this) } }
}

private suspend fun ApplicationCall.saveOne(kind: String, form: String) {
    val body = receive<ScoutingEntryRequest>()
    val payload = JsonSupport.json.encodeToJsonElement(ScoutingEntryRequest.serializer(), body) as JsonObject
    check(form in GuestForm.ALL)
    saveItems(listOf(OutboxBatchItem(body.clientId.orEmpty(), kind, payload)))
}

private suspend fun ApplicationCall.saveItems(items: List<OutboxBatchItem>) {
    val guest = guest()
    val session = requireSession()
    val result = OutboxBatch.process(session, OutboxBatchRequest(items), admit = { item -> guest.upload(item) }).results.single()
    if (result.status != HttpStatusCode.OK.value) {
        throw ApiException(HttpStatusCode.fromValue(result.status), if (result.status >= 500) "Couldn't save the entry. Try again." else result.error ?: "Couldn't save the entry.", result.errorCode)
    }
    respond(GuestSavedDto(clientId = result.id.ifEmpty { null }))
}

private fun Route.installGuestGate() {
    val node = this as RoutingNode

    node.intercept(ApplicationCallPipeline.Plugins) {
        val path = call.request.path().removePrefix(GUEST_PREFIX).trim('/')
        val method = call.request.httpMethod
        // A guest's 4xx answers are stale links and mistyped PINs, not someone probing the site.
        call.attributes.put(SecurityMonitor.Recorded, true)
        call.response.headers.append(HttpHeaders.CacheControl, "no-store")
        if ((call.request.contentLength() ?: 0L) > MAX_BODY_BYTES) throw ApiException(HttpStatusCode.PayloadTooLarge, "Too large")
        if (method == HttpMethod.Post && (path == "open" || path == "close")) return@intercept
        if (!GuestLimits.mayRequest(call.clientIp())) throw ApiException(HttpStatusCode.TooManyRequests, "Too many requests. Try again in a minute.")

        // Only a guest session counts here: a member's cookie doesn't open guest routes.
        val header = call.request.headers[HttpHeaders.Authorization]?.takeIf { it.startsWith("Guest ") }?.removePrefix("Guest ")?.trim()
        val guest = GuestLinkService.authenticate(header ?: call.request.cookies[GUEST_COOKIE])
        // A browser has one guest cookie. A tab still open on another link must not save through this one.
        call.request.headers["X-Guest-Link"]?.let { if (it != guest.linkId) throw GuestLinkService.sessionEnded() }
        val allowed = when (method) {
            HttpMethod.Get -> path == "info" || path in GuestPages.pathsFor(guest.pages)
            HttpMethod.Post -> path in GUEST_UPLOADS
            else -> false
        }
        if (!allowed) throw ApiException(HttpStatusCode.NotFound, "Not available to guests")

        val view = guest.publicView()
        withContext(PublicViewContext.local.asContextElement(view)) {
            // Any other event could make the server fetch it with the team's API keys.
            // Both are checked: some handlers read the event from the match key and ignore the other one.
            val askedEvent = call.request.queryParameters["eventKey"]?.trim()?.lowercase().orEmpty()
            val askedMatch = call.request.queryParameters["matchKey"]?.trim()?.lowercase().orEmpty()
            if (method == HttpMethod.Get && (askedEvent.isNotEmpty() || askedMatch.isNotEmpty())) {
                val current = AllianceService.getEffectiveSettings(guest.teamNumber, guest.program).resolvedEventKey().lowercase()
                if ((askedEvent.isNotEmpty() && askedEvent != current) || (askedMatch.isNotEmpty() && !askedMatch.startsWith(current + "_"))) {
                    throw ApiException(HttpStatusCode.NotFound, "Guests only see the team's current event")
                }
            }
            call.attributes.put(GuestContext.AttributeKey, guest)
            call.attributes.put(PublicViewContext.AttributeKey, view)
            proceed()
        }
    }

    node.sendPipeline.insertPhaseAfter(ApplicationSendPipeline.Transform, GuestCleanPhase)
    node.sendPipeline.intercept(GuestCleanPhase) { message ->
        val guest = call.attributes.getOrNull(GuestContext.AttributeKey) ?: return@intercept
        val path = call.request.path().removePrefix(GUEST_PREFIX).trim('/')
        if (call.request.httpMethod != HttpMethod.Get || path == "info") return@intercept
        val text = when (message) {
            is TextContent -> message.text
            is OutgoingContent.ByteArrayContent -> message.bytes().toString(Charsets.UTF_8)
            is OutgoingContent.NoContent -> return@intercept
            // Nothing a guest may read is streamed, so don't let through what can't be checked.
            else -> "{}"
        }
        val body = runCatching { JsonSupport.json.parseToJsonElement(text) }.getOrNull()
        val clean = when {
            body == null -> buildJsonObject { put("error", "Not available to guests") }
            (message as OutgoingContent).status?.let { it.value >= 400 } == true -> body
            else -> GuestResponseCleaner.clean(path, body, guest)
        }
        proceedWith(TextContent(clean.toString(), ContentType.Application.Json.withCharset(Charsets.UTF_8), (message as OutgoingContent).status))
    }
}
