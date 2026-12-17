package com.obsidianscout.admin

import com.sun.net.httpserver.HttpServer
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class NodeProbeStatusTest {
    private val loopback = InetAddress.getByName("127.0.0.1")
    private fun listener() = ServerSocket(0, 50, loopback)
    private fun closedPort() = listener().use { it.localPort }

    @Test
    fun aHungWebServerIsUnresponsiveEvenWhenItsDatabaseAnswers() {
        // Both accept connections and never reply, which is how a server with no free request threads looks.
        listener().use { web ->
            listener().use { db ->
                val probe = ClusterManagementService.fetchNodeStatusAndVersion("127.0.0.1", web.localPort, db.localPort)
                assertEquals(ClusterManagementService.NODE_UNRESPONSIVE, probe.status)
                assertFalse(ClusterManagementService.probeNodeFromPeer("127.0.0.1", web.localPort, db.localPort))
            }
        }
    }

    @Test
    fun nothingAnsweringIsOffline() {
        val probe = ClusterManagementService.fetchNodeStatusAndVersion("127.0.0.1", closedPort(), closedPort())
        assertEquals(ClusterManagementService.NODE_OFFLINE, probe.status)
    }

    @Test
    fun anAnsweringWebServerIsOnline() {
        val web = HttpServer.create(InetSocketAddress(loopback, 0), 0)
        web.createContext("/api/cluster/status") { ex ->
            val body = """{"serverVersion":"1.2.3","executionMode":"Native","uptimeSeconds":5}""".toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        web.start()
        try {
            val probe = ClusterManagementService.fetchNodeStatusAndVersion("127.0.0.1", web.address.port, closedPort())
            assertEquals(ClusterManagementService.NODE_ONLINE, probe.status)
            assertEquals("1.2.3", probe.version)
        } finally {
            web.stop(0)
        }
    }

    @Test
    fun hungAndOfflineNodesBothCountAsDown() {
        assertTrue(ClusterManagementService.isNodeDown("offline"))
        assertTrue(ClusterManagementService.isNodeDown("unresponsive"))
        assertFalse(ClusterManagementService.isNodeDown("online"))
        assertFalse(ClusterManagementService.isNodeDown("booting"))
    }
}
