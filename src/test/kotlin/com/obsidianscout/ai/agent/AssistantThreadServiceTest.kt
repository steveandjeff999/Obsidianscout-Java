package com.obsidianscout.ai.agent

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.SqliteConfig
import com.obsidianscout.db.DatabaseFactory
import com.obsidianscout.db.Users
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.io.File
import java.time.Instant
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class AssistantThreadServiceTest {
    private val testDbFile = File("build/test_assistant_threads_${System.currentTimeMillis()}.db")
    private lateinit var scout: UserSession
    private lateinit var otherUser: UserSession
    private lateinit var otherTeam: UserSession

    @BeforeTest
    fun setUp() {
        testDbFile.parentFile?.mkdirs()
        if (testDbFile.exists()) testDbFile.delete()
        DatabaseFactory.init(DatabaseConfig(type = "sqlite", sqlite = SqliteConfig(file = testDbFile.path)), runMigration = true, isCockroach = false)
        scout = user("alex", 254, UserRole.SCOUT)
        otherUser = user("sam", 254, UserRole.ADMIN)
        otherTeam = user("rival", 1678, UserRole.ADMIN)
    }

    @AfterTest
    fun tearDown() {
        DatabaseFactory.close()
        if (testDbFile.exists()) testDbFile.delete()
    }

    private fun user(name: String, team: Int, role: UserRole): UserSession {
        val id = transaction {
            Users.insertAndGetId {
                it[username] = name
                it[passwordHash] = "hash"
                it[teamNumber] = team
                it[program] = "FRC"
                it[Users.role] = role.name
                it[createdAt] = Instant.now()
            }.value.toString()
        }
        return UserSession(id, name, team, "FRC", role, name)
    }

    @Test
    fun threadCrudAutoTitleAndUserIsolation() {
        val msgs = """[{"role":"user","content":"Who has the best auto?"},{"role":"assistant","content":"254."}]"""
        val t1 = AssistantThreadService.create(scout, CreateThreadRequest(eventKey = "2026Hop", messagesJson = msgs))
        assertEquals("2026hop", t1.eventKey)
        assertEquals("Who has the best auto?", t1.title)
        assertEquals(2, t1.messageCount)

        val t2 = AssistantThreadService.create(scout, CreateThreadRequest(eventKey = "2026cur", title = "Curie picks", messagesJson = "[]"))
        assertEquals(1, AssistantThreadService.list(scout, "2026hop").size)
        assertEquals(2, AssistantThreadService.list(scout, null).size)

        // Same team different user and other team cannot read, update, or delete.
        assertTrue(AssistantThreadService.list(otherUser, null).isEmpty())
        assertEquals(HttpStatusCode.NotFound, assertFailsWith<ApiException> { AssistantThreadService.get(otherUser, t1.id) }.status)
        assertEquals(HttpStatusCode.NotFound, assertFailsWith<ApiException> { AssistantThreadService.get(otherTeam, t1.id) }.status)
        assertEquals(HttpStatusCode.NotFound, assertFailsWith<ApiException> { AssistantThreadService.delete(otherUser, t1.id) }.status)

        val updated = AssistantThreadService.update(scout, t1.id, UpdateThreadRequest(title = "Auto leaders"))
        assertEquals("Auto leaders", updated.title)

        AssistantThreadService.delete(scout, t2.id)
        assertEquals(1, AssistantThreadService.list(scout, null).size)
    }

    @Test
    fun proposalStoresAndReturnsOriginatingThreadId() {
        val thread = AssistantThreadService.create(otherUser, CreateThreadRequest(eventKey = "2026hop", title = "Lunch notice"))
        val p = AgentProposalService.create(
            otherUser,
            CreateProposalRequest(
                kind = "notify.push",
                payload = buildJsonObject {
                    put("title", "Lunch")
                    put("body", "Lunch is ready")
                    put("roles", kotlinx.serialization.json.buildJsonArray { add(kotlinx.serialization.json.JsonPrimitive("SCOUT")) })
                },
                threadId = thread.id
            )
        )
        assertEquals(thread.id, p.threadId)
        assertEquals(thread.id, AgentProposalService.get(otherUser, p.id).threadId)
    }
}
