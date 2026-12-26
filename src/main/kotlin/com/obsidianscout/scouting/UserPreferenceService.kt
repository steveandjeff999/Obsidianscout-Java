package com.obsidianscout.scouting

import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.JsonSupport
import com.obsidianscout.db.UserPreferences
import com.obsidianscout.db.Users
import com.obsidianscout.db.readTransaction
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.core.dao.id.EntityID
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.time.Instant
import java.util.UUID

/**
 * Small per-user settings that follow the user to every device ([UserPreferences]). A separate table rather than
 * `Users` columns, so login sessions and snapshots of the user row don't change.
 */
object UserPreferenceService {
    const val PINNED_PAGES = "pinned_pages"
    const val MAX_PINNED = 8
    private val pageId = Regex("^[a-z0-9-]{1,40}$")
    private val listSerializer = ListSerializer(String.serializer())

    fun get(userId: String, key: String): String? {
        val uuid = runCatching { UUID.fromString(userId) }.getOrNull() ?: return null
        return readTransaction {
            UserPreferences.selectAll().where { (UserPreferences.userId eq uuid) and (UserPreferences.prefKey eq key) }
                .firstOrNull()?.get(UserPreferences.valueJson)
        }
    }

    fun remove(userId: String, key: String) {
        val uuid = UUID.fromString(userId)
        transaction { UserPreferences.deleteWhere { (UserPreferences.userId eq uuid) and (UserPreferences.prefKey eq key) } }
    }

    fun set(userId: String, key: String, valueJson: String) {
        val uuid = UUID.fromString(userId)
        val now = Instant.now()
        transaction {
            val changed = UserPreferences.update({ (UserPreferences.userId eq uuid) and (UserPreferences.prefKey eq key) }) {
                it[UserPreferences.valueJson] = valueJson
                it[updatedAt] = now
            }
            if (changed == 0) {
                UserPreferences.insert {
                    it[UserPreferences.userId] = EntityID(uuid, Users)
                    it[prefKey] = key
                    it[UserPreferences.valueJson] = valueJson
                    it[updatedAt] = now
                }
            }
        }
    }

    /** Page ids in the user's order. Pages the user can't open are kept (the client hides them) so they return with access. */
    fun pinnedPages(userId: String): List<String> =
        get(userId, PINNED_PAGES)?.let { raw -> runCatching { JsonSupport.json.decodeFromString(listSerializer, raw) }.getOrNull() }
            ?.let(::cleanPages) ?: emptyList()

    internal fun cleanPages(pages: List<String>): List<String> =
        pages.map { it.trim().lowercase() }.filter { pageId.matches(it) }.distinct().take(MAX_PINNED)

    fun setPinnedPages(session: UserSession, pages: List<String>): List<String> {
        val clean = cleanPages(pages)
        set(session.userId, PINNED_PAGES, JsonSupport.json.encodeToString(listSerializer, clean))
        return clean
    }
}
