package com.obsidianscout.utils

import com.obsidianscout.config.AppConfig
import io.ktor.client.*
import io.ktor.client.engine.cio.*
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
    private val client = HttpClient(CIO) {
        install(ClientWebSockets)
        engine {
            // CIO's default gives up on any request after 15 s, which cut off backup exports, imports and anything
            // else the backend takes a while to answer. The backend applies its own timeouts; this only stops a
            // request that is truly stuck from holding a connection forever.
            requestTimeout = 15 * 60_000L
        }
    }

    fun start(appConfig: AppConfig, keyStore: KeyStore) {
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
                            client.webSocket(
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
                                    url("http://$targetHost:$targetPort$path")
                                    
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
                                    request.headers.forEach { key, values ->
                                        if (!key.equals(HttpHeaders.Host, ignoreCase = true) &&
                                            !key.equals(HttpHeaders.ContentLength, ignoreCase = true) &&
                                            !key.equals(HttpHeaders.TransferEncoding, ignoreCase = true) &&
                                            !key.equals(HttpHeaders.Cookie, ignoreCase = true) &&
                                            key.lowercase() !in strippedForwarding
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
                                        setBody(request.receiveChannel())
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
    }
}
