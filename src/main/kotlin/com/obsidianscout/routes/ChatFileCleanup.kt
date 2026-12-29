package com.obsidianscout.routes

import com.obsidianscout.config.JsonSupport
import java.io.File
import java.time.Instant

/**
 * Removes messages from the app's chat files (instance/chat/{users|groups}/{program}/{team}/), which the chat tables
 * don't cover. Each server has its own files, so every server has to run this for itself.
 */
object ChatFileCleanup {
    private const val HISTORY = "_chat_history.json"
    private const val MEMBERS = "_members.json"

    /** Replaced in tests. */
    internal var root = File("instance/chat")

    private fun teamDirs(kind: String): List<File> =
        File(root, kind).listFiles { f -> f.isDirectory }.orEmpty().flatMap { it.listFiles { f -> f.isDirectory }.orEmpty().toList() }

    private fun histories(dir: File): List<File> = dir.listFiles { f -> f.isFile && f.name.endsWith(HISTORY) }.orEmpty().toList()

    /** How many messages are older than [cutoff]; also deletes them unless [dryRun]. Messages without a readable time are kept. */
    fun removeOlderThan(cutoff: Instant, dryRun: Boolean = false): Long {
        var removed = 0L
        for (kind in listOf("users", "groups")) for (file in teamDirs(kind).flatMap(::histories)) synchronized(chatFileLock) {
            val messages = loadMessages(file)
            val kept = messages.filterNot { m -> runCatching { Instant.parse(m.timestamp) }.getOrNull()?.isBefore(cutoff) == true }
            removed += messages.size - kept.size
            if (dryRun || kept.size == messages.size) return@synchronized
            if (kept.isEmpty() && kind == "users") delete(file) else saveMessages(file, kept)
        }
        return removed
    }

    /**
     * Removes the people with these account [ids]: their direct conversations as a whole, and their messages, reactions
     * and membership in groups. [username] finds messages in [program] team [team] from before messages had account ids.
     */
    fun forget(ids: Set<String>, username: String? = null, program: String? = null, team: Int? = null): Unit = synchronized(chatFileLock) {
        if (ids.isEmpty()) return
        val dirs = (teamDirs("users") + teamDirs("groups")).groupBy { it.parentFile.name to it.name }
        for ((key, places) in dirs) {
            val names = HashSet<String>()
            if (username != null && key.first.equals(program, ignoreCase = true) && key.second == team.toString()) names += username
            fun theirs(id: String?, name: String?) = if (id != null) id in ids else name != null && name in names

            // Other servers only know the id, so the name for the rest comes from the messages.
            for (file in places.flatMap(::histories)) for (m in loadMessages(file)) {
                if (m.sender_id in ids) names += m.sender
                if (m.recipient_id in ids) m.recipient?.let { names += it }
            }
            for (dir in places) {
                val direct = dir.parentFile.parentFile.name == "users"
                for (file in histories(dir)) {
                    val messages = loadMessages(file)
                    if (direct) {
                        if (messages.any { theirs(it.sender_id, it.sender) || theirs(it.recipient_id, it.recipient) }) delete(file)
                        continue
                    }
                    val kept = messages.filterNot { theirs(it.sender_id, it.sender) }.map { m ->
                        val reactions = m.reactions.filter { it.username !in names }
                        if (reactions.size == m.reactions.size) m
                        else m.copy(reactions = reactions, reactions_summary = reactions.groupBy { it.emoji }.map { ReactionSummary(it.key, it.value.size) })
                    }
                    if (kept != messages) saveMessages(file, kept)
                }
                dir.listFiles { f -> f.isFile }.orEmpty().forEach { file ->
                    if (direct && names.any { file.name == "chat_state_$it.json" }) delete(file)
                    if (!direct && file.name.endsWith(MEMBERS)) {
                        val members = runCatching { JsonSupport.json.decodeFromString<List<String>>(file.readText()) }.getOrNull() ?: return@forEach
                        if (members.any { it in names }) file.writeText(JsonSupport.json.encodeToString(members - names))
                    }
                }
            }
        }
    }

    private fun delete(file: File) {
        java.nio.file.Files.deleteIfExists(file.toPath())
    }
}
