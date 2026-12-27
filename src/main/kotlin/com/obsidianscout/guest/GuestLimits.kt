package com.obsidianscout.guest

import com.obsidianscout.cache.RedisClusterCoordinator
import java.util.concurrent.ConcurrentHashMap

/**
 * Fixed-window counts for guest links. Kept in Redis while it is up, so a load balancer spreading requests over the
 * cluster doesn't multiply a limit, and in this node's memory as well for when it isn't.
 */
internal object GuestLimits {
    private const val PIN_WINDOW_MS = 15 * 60_000L
    private const val PIN_FAILURES_PER_CLIENT = 5
    private const val PIN_FAILURES_PER_LINK = 20

    private const val HOUR_MS = 60 * 60_000L
    const val UPLOADS_PER_HOUR = 300
    const val UPLOADS_TOTAL = 5_000
    /** A venue often shares one address, so this only stops floods. */
    private const val REQUESTS_PER_MINUTE = 1_200
    private const val OPENS_PER_MINUTE = 60

    private const val ADD_SCRIPT =
        "local c = redis.call('INCRBY', KEYS[1], ARGV[2]) if c == tonumber(ARGV[2]) then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end return c"

    private data class Window(val start: Long, val count: Int)

    private val local = ConcurrentHashMap<String, Window>()

    private fun <T> shared(block: (redis.clients.jedis.UnifiedJedis) -> T): T? =
        if (!RedisClusterCoordinator.isReady) null else runCatching { RedisClusterCoordinator.withRedis(block) }.getOrNull()

    private fun add(key: String, windowMs: Long, amount: Int = 1): Int {
        val now = System.currentTimeMillis()
        if (local.size > 20_000) local.entries.removeIf { now - it.value.start > HOUR_MS }
        val mine = local.compute(key) { _, old ->
            if (old == null || now - old.start > windowMs) Window(now, amount) else old.copy(count = old.count + amount)
        }!!.count
        val all = shared { it.eval(ADD_SCRIPT, listOf("obsidian:guest:$key"), listOf(windowMs.toString(), amount.toString())) as? Long }
        return maxOf(mine, all?.toInt() ?: 0)
    }

    private fun count(key: String, windowMs: Long): Int {
        val now = System.currentTimeMillis()
        val mine = local[key]?.takeIf { now - it.start <= windowMs }?.count ?: 0
        return maxOf(mine, shared { it.get("obsidian:guest:$key") }?.toIntOrNull() ?: 0)
    }

    fun pinLocked(linkId: String, ip: String): Boolean =
        count("pin:$linkId", PIN_WINDOW_MS) >= PIN_FAILURES_PER_LINK || count("pin:$linkId:$ip", PIN_WINDOW_MS) >= PIN_FAILURES_PER_CLIENT

    /** Counted before the PIN is checked, so parallel tries can't slip past the limit; [pinCorrect] takes it back. */
    fun pinTried(linkId: String, ip: String) {
        add("pin:$linkId", PIN_WINDOW_MS)
        add("pin:$linkId:$ip", PIN_WINDOW_MS)
    }

    fun pinCorrect(linkId: String, ip: String) {
        add("pin:$linkId", PIN_WINDOW_MS, -1)
        add("pin:$linkId:$ip", PIN_WINDOW_MS, -1)
    }

    fun mayUpload(linkId: String): Boolean = add("uploads:$linkId", HOUR_MS) <= UPLOADS_PER_HOUR
    fun mayRequest(ip: String): Boolean = add("requests:$ip", 60_000L) <= REQUESTS_PER_MINUTE
    fun mayOpen(ip: String): Boolean = add("opens:$ip", 60_000L) <= OPENS_PER_MINUTE

    internal fun clear() = local.clear()
}
