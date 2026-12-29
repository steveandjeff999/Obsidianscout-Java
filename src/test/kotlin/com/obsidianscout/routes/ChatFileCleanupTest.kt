package com.obsidianscout.routes

import com.obsidianscout.config.JsonSupport
import java.io.File
import java.time.Instant
import kotlin.test.*

class ChatFileCleanupTest {
    private val dir = File("build/test_chat_files_${System.nanoTime()}")
    private val users = File(dir, "users/FRC/254")
    private val groups = File(dir, "groups/FRC/254")

    @BeforeTest
    fun setUp() {
        ChatFileCleanup.root = dir
        users.mkdirs()
        groups.mkdirs()
    }

    @AfterTest
    fun tearDown() {
        ChatFileCleanup.root = File("instance/chat")
        dir.deleteRecursively()
    }

    private fun message(from: String, id: String?, to: String? = null, toId: String? = null, at: String = "2026-12-01T00:00:00Z", by: List<String> = emptyList()) =
        ChatMessage(id = "$from-$at", sender = from, recipient = to, text = "hi", timestamp = at, sender_id = id, recipient_id = toId, reactions = by.map { MessageReaction(it, "👍") })

    private fun members(vararg names: String) = File(groups, "pit_members.json").apply { writeText(JsonSupport.json.encodeToString(names.toList())) }

    @Test
    fun forgetsAPersonEverywhereAndLeavesOthersAlone() {
        val received = File(users, "ann_kid_chat_history.json").also { saveMessages(it, listOf(message("ann", "1", "kid", "9"))) }
        val older = File(users, "bob_kid_chat_history.json").also { saveMessages(it, listOf(message("kid", null, "bob"))) }
        val others = File(users, "ann_bob_chat_history.json").also { saveMessages(it, listOf(message("ann", "1", "bob", "2"))) }
        val state = File(users, "chat_state_kid.json").apply { writeText("{}") }
        val group = File(groups, "pit_group_chat_history.json").also { saveMessages(it, listOf(message("kid", "9", "pit"), message("ann", "1", "pit", by = listOf("kid", "bob")))) }
        val list = members("ann", "kid")
        // Another team's "kid" is someone else.
        val elsewhere = File(dir, "users/FRC/118/bob_kid_chat_history.json").also { saveMessages(it, listOf(message("kid", null, "bob"))) }

        ChatFileCleanup.forget(setOf("9"), "kid", "FRC", 254)
        assertTrue(!received.exists() && !older.exists() && !state.exists())
        assertTrue(others.exists() && elsewhere.exists())
        val left = loadMessages(group).single()
        assertEquals("ann" to listOf("bob"), left.sender to left.reactions.map { it.username })
        assertEquals(1, left.reactions_summary.single().count)
        assertEquals("""["ann"]""", list.readText().filterNot { it.isWhitespace() })
    }

    @Test
    fun messagesSentDuringACleanupAreKept() {
        val group = File(groups, "pit_group_chat_history.json")
        val senders = (1..4).map { n ->
            kotlin.concurrent.thread {
                repeat(40) { i ->
                    appendMessage(group, message("s$n-$i", "$n", "pit"))
                    appendMessage(group, message("old$n-$i", "$n", "pit", at = "2020-01-01T00:00:00Z"))
                }
            }
        }
        while (senders.any { it.isAlive }) ChatFileCleanup.removeOlderThan(Instant.parse("2026-01-01T00:00:00Z"))
        ChatFileCleanup.removeOlderThan(Instant.parse("2026-01-01T00:00:00Z"))
        assertEquals(160, loadMessages(group).size)
    }

    @Test
    fun anotherServerFindsThemByAccountId() {
        val group = File(groups, "pit_group_chat_history.json").also { saveMessages(it, listOf(message("kid", "9", "pit"), message("ann", "1", "pit", by = listOf("kid")))) }
        val list = members("ann", "kid")
        ChatFileCleanup.forget(setOf("9"))
        assertEquals(emptyList(), loadMessages(group).single().reactions)
        assertFalse("kid" in list.readText())
        ChatFileCleanup.forget(emptySet())
        assertEquals(1, loadMessages(group).size)
    }

    @Test
    fun dropsOldMessages() {
        val direct = File(users, "ann_bob_chat_history.json").also { saveMessages(it, listOf(message("ann", "1", at = "2025-01-01T00:00:00Z"))) }
        val group = File(groups, "pit_group_chat_history.json").also {
            saveMessages(it, listOf(message("ann", "1", at = "2025-01-01T00:00:00Z"), message("ann", "1"), message("ann", "1", at = "unknown")))
        }
        val cutoff = Instant.parse("2026-01-01T00:00:00Z")
        assertEquals(2, ChatFileCleanup.removeOlderThan(cutoff, dryRun = true))
        assertTrue(direct.exists())
        assertEquals(2, ChatFileCleanup.removeOlderThan(cutoff))
        assertFalse(direct.exists())
        assertEquals(2, loadMessages(group).size)
        assertEquals(0, ChatFileCleanup.removeOlderThan(cutoff))
    }
}
