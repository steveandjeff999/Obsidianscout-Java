package com.obsidianscout.db.orchestration

import com.obsidianscout.config.AppConfig
import com.obsidianscout.config.CockroachConfig
import com.obsidianscout.config.DatabaseConfig
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** When the app may start its own CockroachDB, what it tells the operator otherwise, and cleanup when a start fails. */
class LocalSingleNodeTest {

    private fun db(ck: CockroachConfig = CockroachConfig()) = DatabaseConfig(type = "cockroach", cockroach = ck)
    private fun plan(db: DatabaseConfig, attempt: Int = 1, reachable: Boolean = false) =
        CockroachOrchestrator.planLocalStart(db, attempt, reachable, "/srv/config/app-config.json")

    @Test
    fun `auto start is off by default and never starts a database`() {
        assertFalse(CockroachConfig().auto_start)
        for (attempt in 1..50) assertFalse(plan(db(), attempt).startLocal)
    }

    @Test
    fun `repeated failures explain how to turn auto start on`() {
        assertNull(plan(db(), 1).message)
        assertNull(plan(db(), 2).message)
        val message = assertNotNull(plan(db(), 3).message)
        assertContains(message, "/srv/config/app-config.json")
        assertContains(message, "\"auto_start\": true")
        assertContains(message, "restart the server")
        assertContains(message, "new, empty database")
        assertNull(plan(db(), 4).message)
        assertNotNull(plan(db(), 13).message)
    }

    @Test
    fun `the hint is only shown where auto start could help`() {
        assertNull(plan(db(), 3, reachable = true).message)
        assertNull(plan(db(CockroachConfig(host = "192.0.2.123")), 3).message)
        assertNull(plan(db(CockroachConfig(url = "jdbc:postgresql://localhost:26257/x")), 3).message)
        // Following the hint must be enough, so it also names anything that would block the start.
        assertContains(assertNotNull(plan(db(CockroachConfig(password = "secret")), 3).message), "a password is set")
        assertFalse(assertNotNull(plan(db(CockroachConfig(password = "secret")), 3).message).contains("secret"))
    }

    @Test
    fun `auto start runs only when nothing is listening`() {
        val on = db(CockroachConfig(auto_start = true))
        assertTrue(plan(on).startLocal)
        assertFalse(plan(on, reachable = true).startLocal)
        assertTrue(plan(db(CockroachConfig(host = "127.0.0.1", auto_start = true))).startLocal)
        // Older release bundles shipped this placeholder.
        assertTrue(plan(db(CockroachConfig(password = "changeme", auto_start = true))).startLocal)
    }

    @Test
    fun `auto start refuses exposed hosts and configured credentials`() {
        val refused = listOf(
            db(CockroachConfig(auto_start = true, host = "0.0.0.0")),
            db(CockroachConfig(auto_start = true, host = "192.168.1.20")),
            db(CockroachConfig(auto_start = true, user = "scout")),
            db(CockroachConfig(auto_start = true, password = "secret")),
            db(CockroachConfig(auto_start = true, ssl = true)),
            db(CockroachConfig(auto_start = true, database = "Bad-Name")),
            db(CockroachConfig(auto_start = true, url = "jdbc:postgresql://localhost:26257/x")),
        )
        for (config in refused) {
            val plan = plan(config)
            assertFalse(plan.startLocal, "Must refuse $config")
            assertContains(assertNotNull(plan.message), "auto_start is on")
        }
    }

    @Test
    fun `a failed start stops its process and restart stays in single-node mode`() {
        val commands = mutableListOf<List<String>>()
        val processes = mutableListOf<Process>()
        // Stays alive without ever opening the port, like a database that is too slow to start.
        val javaExe = ProcessHandle.current().info().command().get()
        val source = kotlin.io.path.createTempFile("Sleeper", ".java").toFile()
        source.writeText("public class Sleeper { public static void main(String[] a) throws Exception { Thread.sleep(120000); } }")
        val port = java.net.ServerSocket(0).use { it.localPort }.coerceAtMost(65534)
        val orchestrator = CockroachOrchestrator(AppConfig()).apply {
            installer = {}
            singleNodeStartTimeoutSeconds = 2
            launcher = { cmd ->
                assertTrue(processes.none { it.isAlive }, "The previous process must be gone before another starts")
                commands += cmd
                ProcessBuilder(javaExe, source.absolutePath).start().also { processes += it }
            }
        }
        try {
            assertFailsWith<IllegalStateException> { orchestrator.orchestrateLocalSingleNode(port, "scoutdb") }
            assertTrue(processes.single().waitFor(5, TimeUnit.SECONDS))
            assertFalse(orchestrator.isProcessAlive())

            assertFailsWith<IllegalStateException> { orchestrator.restart() }
            assertEquals(2, commands.size)
            assertEquals(commands[0], commands[1])
            assertTrue(processes[1].waitFor(5, TimeUnit.SECONDS))
            assertEquals("start-single-node", commands[1][1])
            assertContains(commands[1], "--listen-addr=127.0.0.1:$port")
            assertTrue(commands[1].any { it.startsWith("--store=") && it.endsWith("single-node-data") })
        } finally {
            processes.forEach { it.destroyForcibly() }
            source.delete()
        }
    }

    @Test
    fun `a stopped database is started again until the app stops it`() {
        val javaExe = ProcessHandle.current().info().command().get()
        val starts = java.util.concurrent.atomic.AtomicInteger()
        val port = java.net.ServerSocket(0).use { it.localPort }.coerceAtMost(65534)
        val orchestrator = CockroachOrchestrator(AppConfig()).apply {
            installer = {}
            singleNodeStartTimeoutSeconds = 1
            // Ends at once, like a database that keeps crashing.
            launcher = { starts.incrementAndGet(); ProcessBuilder(javaExe, "-version").start() }
        }
        try {
            orchestrator.startSingleNodeMonitor(20)
            Thread.sleep(200)
            assertEquals(0, starts.get(), "Nothing to watch before one was started")

            assertFailsWith<IllegalStateException> { orchestrator.orchestrateLocalSingleNode(port, "scoutdb") }
            orchestrator.startSingleNodeMonitor(20)
            val deadline = System.currentTimeMillis() + 30_000
            while (starts.get() < 3 && System.currentTimeMillis() < deadline) Thread.sleep(50)
            assertTrue(starts.get() >= 3, "Started ${starts.get()} times")
        } finally {
            orchestrator.stop()
        }
        // One start may already have been under way.
        Thread.sleep(2500)
        val after = starts.get()
        Thread.sleep(1500)
        assertEquals(after, starts.get(), "Stopped on purpose, so it stays stopped")
    }

    @Test
    fun `a restart under way when the app stops doesn't leave a database running`() {
        val javaExe = ProcessHandle.current().info().command().get()
        val starts = java.util.concurrent.atomic.AtomicInteger()
        val installs = java.util.concurrent.atomic.AtomicInteger()
        val restarting = java.util.concurrent.CountDownLatch(1)
        val stopped = java.util.concurrent.CountDownLatch(1)
        val port = java.net.ServerSocket(0).use { it.localPort }.coerceAtMost(65534)
        val orchestrator = CockroachOrchestrator(AppConfig()).apply {
            // The monitor's restart is held here, just before it starts the process, until the app has stopped.
            installer = {
                if (installs.incrementAndGet() == 2) {
                    restarting.countDown()
                    stopped.await(30, java.util.concurrent.TimeUnit.SECONDS)
                }
            }
            singleNodeStartTimeoutSeconds = 1
            launcher = { starts.incrementAndGet(); ProcessBuilder(javaExe, "-version").start() }
        }
        try {
            assertFailsWith<IllegalStateException> { orchestrator.orchestrateLocalSingleNode(port, "scoutdb") }
            orchestrator.startSingleNodeMonitor(20)
            assertTrue(restarting.await(30, java.util.concurrent.TimeUnit.SECONDS), "The monitor never tried a restart")
        } finally {
            orchestrator.stop()
            stopped.countDown()
        }
        Thread.sleep(1000)
        assertEquals(1, starts.get(), "Nothing may start after the app stopped")
    }
}
