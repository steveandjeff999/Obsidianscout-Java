package com.obsidianscout.utils

import com.obsidianscout.config.AppConfig
import io.ktor.client.*
import io.ktor.client.engine.cio.CIO
import io.ktor.client.engine.java.Java
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.websocket.WebSockets as ClientWebSockets
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.client.call.body
import io.ktor.http.*
import io.ktor.server.application.*
import io.ktor.server.engine.*
import io.ktor.server.netty.*
import io.ktor.server.request.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import io.ktor.server.websocket.*
import io.ktor.server.websocket.WebSockets as ServerWebSockets
import io.ktor.util.pipeline.PipelineContext
import io.ktor.http.content.OutgoingContent
import io.ktor.utils.io.ByteWriteChannel
import io.ktor.utils.io.copyTo
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import java.security.KeyStore
import io.ktor.server.engine.sslConnector
import io.ktor.utils.io.ByteReadChannel

private val consoleLog = org.slf4j.LoggerFactory.getLogger("com.obsidianscout.utils.ProxyServer")


object ProxyServer {
    /**
     * Forwards ordinary requests over a pool of kept-alive connections. The CIO engine opens and closes a connection
     * for every request, which under load left thousands of loopback ports in TIME_WAIT until none were free and
     * requests failed with 502. (Its pipelining mode reuses them, but only for GET and HEAD, and queues requests
     * behind slow ones.) The JDK client only ever repeats a GET or HEAD, and only when a reused connection turned out
     * to be closed before any of the answer arrived; anything that could change data is sent once.
     */
    private val client = HttpClient(Java) {
        install(HttpTimeout) {
            // The backend applies its own timeouts; this only stops a request that is truly stuck from holding a
            // connection forever. It has to be long: backup exports and imports take a while to answer.
            requestTimeoutMillis = 15 * 60_000L
        }
        engine {
            protocolVersion = java.net.http.HttpClient.Version.HTTP_1_1
            config {
                connectTimeout(java.time.Duration.ofSeconds(5))
                // The backend is this same server: never go through a proxy set for outside traffic.
                proxy(java.net.http.HttpClient.Builder.NO_PROXY)
            }
        }
    }

    /** WebSockets hold their connection for as long as they are open, so there is nothing to reuse. */
    private val webSocketClient = HttpClient(CIO) {
        install(ClientWebSockets)
    }

    /** Headers about the browser's connection to this proxy, which say nothing about the one to the backend. */
    private val connectionHeaders = setOf("connection", "keep-alive", "proxy-connection", "te", "trailer", "upgrade")

    /**
     * Escapes what browsers may leave unescaped in an address (such as `|`) but the HTTP client refuses to send.
     * Existing escapes are kept, so the backend decodes the same address as before.
     */
    internal fun escapeAddress(address: String): String {
        val queryStart = address.indexOf('?').let { if (it < 0) address.length else it }
        return buildString(address.length) {
            address.forEachIndexed { i, c ->
                val allowed = when {
                    c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' -> true
                    c == '%' -> i + 2 < address.length && address[i + 1].isHexDigit() && address[i + 2].isHexDigit()
                    c == '[' || c == ']' -> i > queryStart
                    else -> c in "-._~:/?#@!$&'()*+,;="
                }
                // Netty hands over one character per byte that was sent.
                if (allowed) append(c) else append('%').append("%02X".format(c.code and 0xFF))
            }
        }
    }

    private fun Char.isHexDigit() = this in '0'..'9' || this in 'a'..'f' || this in 'A'..'F'

    fun start(appConfig: AppConfig, keyStore: KeyStore): EmbeddedServer<*, *> {
        val targetPort = appConfig.server.port
        val proxyPort = appConfig.server.https.port
        val host = appConfig.server.host
        val targetHost = if (host.isBlank() || host == "0.0.0.0" || host == "::" || host == "[::]") "127.0.0.1" else host

        val server = embeddedServer(Netty, configure = {
            sslConnector(
                keyStore = keyStore,
                keyAlias = appConfig.server.https.keyAlias,
                keyStorePassword = { appConfig.server.https.keystorePassword.toCharArray() },
                privateKeyPassword = { appConfig.server.https.keystorePassword.toCharArray() }
            ) {
                this.host = host
                this.port = proxyPort
            }
        }, module = {
                install(ServerWebSockets)
                routing {
                    // WebSocket proxying - target the specific alliance collaboration path to prevent routing conflicts
                    webSocket("/api/alliances/{id}/collaborate/{kind}") outerWS@ {
                        val path = call.request.uri
                        val incomingHeaders = call.request.headers
                        
                        try {
                            webSocketClient.webSocket(
                                method = HttpMethod.Get,
                                host = targetHost,
                                port = targetPort,
                                path = path,
                                request = {
                                    val peerIp = call.request.local.remoteAddress
                                    val fromTrustedCfPeer = com.obsidianscout.security.CloudflareNetwork.contains(peerIp) ||
                                        com.obsidianscout.auth.isTrustedProxyAddress(peerIp)
                                    val strippedForwarding = buildSet {
                                        add("x-forwarded-for")
                                        add("x-forwarded-proto")
                                        add("x-forwarded-host")
                                        add("x-real-ip")
                                        add("true-client-ip")
                                        if (!fromTrustedCfPeer) {
                                            add("cf-connecting-ip")
                                        }
                                    }
                                    incomingHeaders.forEach { key, values ->
                                        if (!key.equals(HttpHeaders.Host, ignoreCase = true) &&
                                            !key.equals(HttpHeaders.Upgrade, ignoreCase = true) &&
                                            !key.equals(HttpHeaders.Connection, ignoreCase = true) &&
                                            !key.equals("Sec-WebSocket-Key", ignoreCase = true) &&
                                            !key.equals("Sec-WebSocket-Version", ignoreCase = true) &&
                                            !key.equals("Sec-WebSocket-Extensions", ignoreCase = true) &&
                                            key.lowercase() !in strippedForwarding
                                        ) {
                                            values.forEach { headers.append(key, it) }
                                        }
                                    }
                                    headers.append("X-Forwarded-Proto", "https")
                                    headers.append("X-Forwarded-For", call.request.local.remoteAddress)
                                    headers.append("X-Forwarded-Host", call.request.headers[HttpHeaders.Host] ?: "")
                                }
                            ) {
                                val clientSession = this
                                val serverSession = this@outerWS
                                
                                val serverToClient = launch {
                                    try {
                                        for (frame in serverSession.incoming) {
                                            clientSession.outgoing.send(frame)
                                        }
                                    } catch (e: Exception) {
                                        // connection closed
                                    }
                                }
                                
                                val clientToServer = launch {
                                    try {
                                        for (frame in clientSession.incoming) {
                                            serverSession.outgoing.send(frame)
                                        }
                                    } catch (e: Exception) {
                                        // connection closed
                                    }
                                }
                                
                                joinAll(serverToClient, clientToServer)
                            }
                        } catch (e: Exception) {
                            // Handle websocket proxy failure
                        }
                    }

                    // HTTP proxying using route("/{...}") as requested, with streaming via prepareRequest
                    route("/{...}") {
                        handle {
                            val call = call
                            val request = call.request
                            val path = request.uri
                            
                            try {
                                client.prepareRequest {
                                    method = request.local.method
                                    url("http://$targetHost:$targetPort${escapeAddress(path)}")
                                    
                                    // Copy headers from client, stripping client-spoofable forwarding headers
                                    val peerIp = request.local.remoteAddress
                                    val fromTrustedCfPeer = com.obsidianscout.security.CloudflareNetwork.contains(peerIp) ||
                                        com.obsidianscout.auth.isTrustedProxyAddress(peerIp)
                                    val strippedForwarding = buildSet {
                                        add("x-forwarded-for")
                                        add("x-forwarded-proto")
                                        add("x-forwarded-host")
                                        add("x-real-ip")
                                        add("true-client-ip")
                                        if (!fromTrustedCfPeer) {
                                            add("cf-connecting-ip")
                                        }
                                    }
                                    val namedByConnection = request.headers.getAll(HttpHeaders.Connection).orEmpty()
                                        .flatMap { it.split(',') }.map { it.trim().lowercase() }
                                    val staysBehind = strippedForwarding + connectionHeaders + namedByConnection
                                    request.headers.forEach { key, values ->
                                        if (!key.equals(HttpHeaders.Host, ignoreCase = true) &&
                                            !key.equals(HttpHeaders.ContentLength, ignoreCase = true) &&
                                            !key.equals(HttpHeaders.TransferEncoding, ignoreCase = true) &&
                                            !key.equals(HttpHeaders.Cookie, ignoreCase = true) &&
                                            key.lowercase() !in staysBehind
                                        ) {
                                            values.forEach { headers.append(key, it) }
                                        }
                                    }

                                    // Ensure Cookie header is forwarded cleanly as a single RFC-compliant header
                                    val clientCookies = request.headers.getAll(HttpHeaders.Cookie)
                                    if (!clientCookies.isNullOrEmpty()) {
                                        headers.append(HttpHeaders.Cookie, clientCookies.joinToString("; "))
                                    }
                                    
                                    // Append proxy headers
                                    headers.append("X-Forwarded-Proto", "https")
                                    headers.append("X-Forwarded-For", request.local.remoteAddress)
                                    headers.append("X-Forwarded-Host", request.headers[HttpHeaders.Host] ?: "")
                                    
                                    // Stream request body for non-GET/HEAD methods
                                    if (request.local.method != HttpMethod.Get && request.local.method != HttpMethod.Head) {
                                        // The size has to be passed on: backup uploads are refused without it, and a
                                        // chunked copy of an upload the browser cut off would look complete.
                                        val upload = request.receiveChannel()
                                        val declaredSize = request.headers[HttpHeaders.ContentLength]?.toLongOrNull()
                                        setBody(object : OutgoingContent.ReadChannelContent() {
                                            override val contentLength: Long? = declaredSize
                                            override fun readFrom(): ByteReadChannel = upload
                                        })
                                    }
                                }.execute { response ->
                                    // Send back the response while streaming
                                    call.respond(object : OutgoingContent.WriteChannelContent() {
                                        override val status: HttpStatusCode = response.status
                                        override val headers: Headers = Headers.build {
                                            response.headers.forEach { key, values ->
                                                if (!key.equals(HttpHeaders.TransferEncoding, ignoreCase = true) &&
                                                    !key.equals(HttpHeaders.ContentLength, ignoreCase = true)
                                                ) {
                                                    if (key.equals(HttpHeaders.SetCookie, ignoreCase = true)) {
                                                        values.forEach { cookieVal ->
                                                            val secureCookie = if (!cookieVal.contains("Secure", ignoreCase = true)) {
                                                                "$cookieVal; Secure"
                                                            } else {
                                                                cookieVal
                                                            }
                                                            append(key, secureCookie)
                                                        }
                                                    } else {
                                                        values.forEach { append(key, it) }
                                                    }
                                                }
                                            }
                                        }
                                        override suspend fun writeTo(channel: ByteWriteChannel) {
                                            response.body<ByteReadChannel>().copyTo(channel)
                                        }
                                    })
                                }
                            } catch (e: Exception) {
                                call.respond(HttpStatusCode.BadGateway, "Reverse Proxy Error: ${e.message}")
                            }
                        }
                    }
                }
            }
        )

        server.start(wait = false)
        consoleLog.info("[ProxyServer] Embedded HTTPS reverse proxy started on port $proxyPort (routing to HTTP backend on $targetPort)")
        return server
    }
}
