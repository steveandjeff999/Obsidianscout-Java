package com.obsidianscout.utils

import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.HttpsConfig
import com.obsidianscout.config.ServerConfig
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.network.tls.certificates.buildKeyStore
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.application.install
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.connector
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.plugins.autohead.AutoHeadResponse
import io.ktor.server.request.receiveChannel
import io.ktor.server.request.receiveText
import io.ktor.server.request.uri
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondBytesWriter
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.routing
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.utils.io.readAvailable
import io.ktor.utils.io.writeFully
import io.ktor.utils.io.writeStringUtf8
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.io.InputStream
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.net.http.WebSocket
import java.security.KeyStore
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import kotlin.concurrent.thread
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/** The HTTPS front against a real backend on a loopback port. */
class ProxyServerTest {
    private val password = "proxy-test-password"
    private val keyStore: KeyStore = buildKeyStore {
        certificate("test") {
            password = this@ProxyServerTest.password
            domains = listOf("localhost", "127.0.0.1")
        }
    }
    private val sslContext: SSLContext = SSLContext.getInstance("TLS").apply {
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(keyStore) }
        init(null, trust.trustManagers, null)
    }
    private val browser: HttpClient = HttpClient.newBuilder()
        .version(HttpClient.Version.HTTP_1_1).sslContext(sslContext).proxy(HttpClient.Builder.NO_PROXY).build()

    /** The proxy's own ports, as the backend sees them: one per connection the proxy opened. */
    private val proxyConnections: MutableSet<Int> = ConcurrentHashMap.newKeySet()
    private val streamClosed = CompletableDeferred<Unit>()
    /** What /size was told to expect, and what it got. */
    private val lastUpload = CompletableDeferred<Pair<String?, Long>>()
    private var backend: EmbeddedServer<*, *>? = null
    private var proxy: EmbeddedServer<*, *>? = null
    private var httpsPort = 0

    private fun freePort() = ServerSocket(0).use { it.localPort }

    private fun startProxy(backendPort: Int) {
        httpsPort = freePort()
        proxy = ProxyServer.start(
            AppConfig(server = ServerConfig(
                host = "127.0.0.1", port = backendPort,
                https = HttpsConfig(enabled = true, port = httpsPort, keyAlias = "test", keystorePassword = password),
            )),
            keyStore,
        )
    }

    @Before
    fun start() {
        val port = freePort()
        backend = embeddedServer(Netty, configure = { connector { host = "127.0.0.1"; this.port = port } }) {
            install(WebSockets)
            install(AutoHeadResponse)
            intercept(ApplicationCallPipeline.Setup) { proxyConnections.add(call.request.local.remotePort) }
            routing {
                get("/plain") { call.respondText("ok") }
                get("/unchanged") { call.respond(HttpStatusCode.NotModified) }
                get("/uri") { call.respondText(call.request.uri + "\n" + call.request.queryParameters["q"]) }
                get("/headers") {
                    call.response.header(HttpHeaders.SetCookie, "a=b")
                    call.respondText(call.request.headers.entries().joinToString("\n") { (k, v) -> "${k.lowercase()}=$v" })
                }
                post("/echo") { call.respondText(call.receiveText()) }
                put("/count") {
                    val channel = call.receiveChannel()
                    val buffer = ByteArray(64 * 1024)
                    var total = 0L
                    while (true) { val n = channel.readAvailable(buffer); if (n < 0) break; total += n }
                    call.respondText(total.toString())
                }
                post("/size") {
                    val declared = call.request.headers[HttpHeaders.ContentLength]
                    var total = 0L
                    val buffer = ByteArray(1024)
                    val channel = call.receiveChannel()
                    runCatching { while (true) { val n = channel.readAvailable(buffer); if (n < 0) break; total += n } }
                    lastUpload.complete(declared to total)
                    call.respondText("declared=$declared type=${call.request.headers[HttpHeaders.ContentType]} received=$total")
                }
                post("/refuse") { call.respond(HttpStatusCode.PayloadTooLarge, "too large") }
                get("/download") {
                    call.respondBytesWriter(ContentType.Application.OctetStream) {
                        val block = ByteArray(1024 * 1024) { it.toByte() }
                        repeat(48) { writeFully(block) }
                    }
                }
                get("/events") {
                    call.respondBytesWriter(ContentType.Text.EventStream) {
                        try {
                            var n = 0
                            while (true) { writeStringUtf8("data: ${n++}\n\n"); flush(); delay(100) }
                        } finally {
                            streamClosed.complete(Unit)
                        }
                    }
                }
                get("/slow") { delay(3_000); call.respondText("finally") }
                webSocket("/api/alliances/{id}/collaborate/{kind}") {
                    for (frame in incoming) if (frame is Frame.Text) send(Frame.Text("echo " + frame.readText()))
                }
            }
        }.start(wait = false)
        startProxy(port)
    }

    @After
    fun stop() {
        proxy?.stop(0, 500)
        backend?.stop(0, 500)
        browser.shutdownNow()
    }

    private fun request(path: String): HttpRequest.Builder =
        HttpRequest.newBuilder(URI("https://localhost:$httpsPort$path"))

    private fun get(path: String): HttpResponse<String> =
        browser.send(request(path).build(), HttpResponse.BodyHandlers.ofString())

    /** For what an HTTP client library won't send: raw bytes over TLS. */
    private fun rawSocket() = sslContext.socketFactory.createSocket("localhost", httpsPort) as SSLSocket

    @Test
    fun manyRequestsShareAFewConnectionsToTheBackend() {
        val workers = 24
        val pool = Executors.newFixedThreadPool(workers)
        val statuses = ConcurrentHashMap<Int, AtomicInteger>()
        val wrongBodies = AtomicInteger()
        try {
            (0 until 4_000).map { i ->
                pool.submit {
                    val (builder, expected) = when (i % 5) {
                        0 -> request("/echo").POST(HttpRequest.BodyPublishers.ofString("body $i")) to "body $i"
                        1 -> request("/unchanged") to ""
                        2 -> request("/plain").method("HEAD", HttpRequest.BodyPublishers.noBody()) to null
                        else -> request("/plain") to "ok"
                    }
                    val response = browser.send(builder.build(), HttpResponse.BodyHandlers.ofString())
                    statuses.computeIfAbsent(response.statusCode()) { AtomicInteger() }.incrementAndGet()
                    if (expected != null && response.body() != expected) wrongBodies.incrementAndGet()
                }
            }.forEach { it.get(60, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
        assertTrue(proxyConnections.size <= workers * 2, "4000 requests opened ${proxyConnections.size} connections")
        assertEquals(setOf(200, 304), statuses.keys.toSet(), "statuses: $statuses")
        assertEquals(0, wrongBodies.get())
    }

    @Test
    fun largeUploadsAndDownloadsArriveWhole() {
        val size = 48L * 1024 * 1024
        val block = ByteArray(1024 * 1024)
        val upload = HttpRequest.BodyPublishers.ofByteArrays(Iterable { List(48) { block }.iterator() })
        assertEquals(size.toString(), browser.send(request("/count").PUT(upload).build(), HttpResponse.BodyHandlers.ofString()).body())

        var received = 0L
        browser.send(request("/download").build(), HttpResponse.BodyHandlers.ofInputStream()).body().use { input: InputStream ->
            val buffer = ByteArray(64 * 1024)
            while (true) { val n = input.read(buffer); if (n < 0) break; received += n }
        }
        assertEquals(size, received)
    }

    @Test
    fun eventStreamsArriveAsTheyAreWrittenAndEndWithTheBrowser() {
        val started = System.nanoTime()
        val response = browser.send(request("/events").build(), HttpResponse.BodyHandlers.ofInputStream())
        response.body().bufferedReader().use { reader ->
            assertEquals("data: 0", reader.readLine())
            reader.readLine()
            assertEquals("data: 1", reader.readLine())
        }
        assertTrue(System.nanoTime() - started < 5_000_000_000L)
        val closed = kotlinx.coroutines.runBlocking { withTimeoutOrNull(10_000) { streamClosed.await() } }
        assertNotEquals(null, closed, "the backend kept streaming after the browser left")
        assertEquals("ok", get("/plain").body())
    }

    @Test
    fun aSlowAnswerDoesNotHoldUpOtherRequests() {
        val slow = browser.sendAsync(request("/slow").build(), HttpResponse.BodyHandlers.ofString())
        repeat(50) { assertEquals("ok", get("/plain").body()) }
        assertTrue(!slow.isDone, "quick requests waited for the slow one")
        assertEquals("finally", slow.get(20, TimeUnit.SECONDS).body())
    }

    @Test
    fun anUploadRefusedEarlyDoesNotSpoilLaterRequests() {
        repeat(10) {
            val body = HttpRequest.BodyPublishers.ofByteArray(ByteArray(300_000))
            val status = browser.send(request("/refuse").POST(body).build(), HttpResponse.BodyHandlers.ofString()).statusCode()
            assertEquals(413, status)
            assertEquals("ok", get("/plain").body())
        }
    }

    @Test
    fun theBackendLearnsHowBigAnUploadIs() {
        fun upload(body: HttpRequest.BodyPublisher) = browser.send(
            request("/size").header("Content-Type", "application/x-backup").POST(body).build(), HttpResponse.BodyHandlers.ofString(),
        ).body()
        assertEquals("declared=200000 type=application/x-backup received=200000", upload(HttpRequest.BodyPublishers.ofByteArray(ByteArray(200_000))))
        assertEquals("declared=0 type=application/x-backup received=0", upload(HttpRequest.BodyPublishers.noBody()))
        // Sent in chunks, so the browser never said how big it is.
        assertEquals("declared=null type=application/x-backup received=5000", upload(HttpRequest.BodyPublishers.ofInputStream { ByteArray(5_000).inputStream() }))
    }

    @Test
    fun anUploadCutOffByTheBrowserCanBeToldFromAWholeOne() {
        rawSocket().use { socket ->
            socket.outputStream.write("POST /size HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100000\r\n\r\npartial".toByteArray())
            socket.outputStream.flush()
            Thread.sleep(500)
        }
        val (declared, received) = kotlinx.coroutines.runBlocking { withTimeout(10_000) { lastUpload.await() } }
        assertEquals("100000", declared)
        assertTrue(received < 100_000, "received $received")
        assertEquals("ok", get("/plain").body())
    }

    @Test
    fun forwardedHeadersAreSetByTheProxyAndConnectionHeadersStayBehind() {
        rawSocket().use { socket ->
            socket.outputStream.write((
                "GET /headers HTTP/1.1\r\nHost: scout.example\r\nConnection: close, X-Hop\r\nX-Hop: 1\r\nKeep-Alive: timeout=5\r\n" +
                    "Origin: https://scout.example\r\nReferer: https://scout.example/x\r\nCookie: s=1\r\nX-Forwarded-For: 6.6.6.6\r\n\r\n"
                ).toByteArray())
            val answer = socket.inputStream.bufferedReader().readText()
            assertTrue("a=b; Secure" in answer, answer)
            assertTrue("x-forwarded-proto=[https]" in answer, answer)
            assertTrue("x-forwarded-host=[scout.example]" in answer, answer)
            assertTrue("origin=[https://scout.example]" in answer, answer)
            assertTrue("referer=[https://scout.example/x]" in answer, answer)
            assertTrue("cookie=[s=1]" in answer, answer)
            for (dropped in listOf("6.6.6.6", "x-hop=", "keep-alive=")) assertTrue(dropped !in answer, answer)
        }
    }

    @Test
    fun addressesABrowserSendsUnescapedStillGetThrough() {
        for ((sent, meaning) in mapOf("a|b" to "a|b", "{x}^`" to "{x}^`", "a%7Cb%20c" to "a|b c", "[1]" to "[1]", "a%2Bb+c" to "a+b c")) {
            rawSocket().use { socket ->
                socket.outputStream.write("GET /uri?q=$sent HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".toByteArray())
                val answer = socket.inputStream.bufferedReader().readText()
                assertTrue(answer.startsWith("HTTP/1.1 200"), "$sent: $answer")
                assertTrue("\n$meaning" in answer, "$sent: $answer")
            }
        }
    }

    @Test
    fun allianceWebSocketsStillWork() {
        val answer = CompletableFuture<String>()
        val socket = browser.newWebSocketBuilder().buildAsync(
            URI("wss://localhost:$httpsPort/api/alliances/1/collaborate/notes"),
            object : WebSocket.Listener {
                override fun onText(webSocket: WebSocket, data: CharSequence, last: Boolean): CompletionStage<*>? {
                    answer.complete(data.toString())
                    return null
                }
            },
        ).get(10, TimeUnit.SECONDS)
        socket.sendText("hello", true)
        assertEquals("echo hello", answer.get(10, TimeUnit.SECONDS))
        socket.abort()
    }

    /** A backend that answers the first request on a connection, then takes the second and hangs up without a word. */
    @Test
    fun aPostLostOnAReusedConnectionIsNotSentTwice() {
        proxy?.stop(0, 500)
        val posts = AtomicLong()
        ServerSocket(0).use { listener ->
            thread(isDaemon = true) {
                while (true) {
                    val socket = runCatching { listener.accept() }.getOrNull() ?: break
                    thread(isDaemon = true) { runCatching { answerOnceThenHangUp(socket, posts) } }
                }
            }
            startProxy(listener.localPort)
            assertEquals("ok", get("/first").body())
            val body = HttpRequest.BodyPublishers.ofString("save")
            val status = browser.send(request("/save").POST(body).build(), HttpResponse.BodyHandlers.ofString()).statusCode()
            assertEquals(502, status)
            assertEquals(1, posts.get())
        }
    }

    private fun answerOnceThenHangUp(socket: Socket, posts: AtomicLong) = socket.use {
        val reader = it.getInputStream().bufferedReader()
        while (true) {
            val requestLine = reader.readLine() ?: return@use
            while (!reader.readLine().isNullOrEmpty()) Unit
            if (requestLine.startsWith("POST")) {
                posts.incrementAndGet()
                return@use
            }
            it.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".toByteArray())
        }
    }
}
