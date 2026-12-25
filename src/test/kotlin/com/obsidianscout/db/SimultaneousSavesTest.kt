package com.obsidianscout.db

import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.SqliteConfig
import org.jetbrains.exposed.v1.core.Table
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.io.File
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals

/** SQLite refuses a transaction that read before another one saved; the app has to run it again instead of failing. */
class SimultaneousSavesTest {
    private val dbFile = File("build/tmp/simultaneous-saves-test.db")

    private object Counter : Table("test_counter") {
        val value = integer("value")
    }

    @BeforeTest
    fun setUp() {
        dbFile.parentFile?.mkdirs()
        dbFile.delete()
        DatabaseFactory.init(DatabaseConfig(type = "sqlite", sqlite = SqliteConfig(file = dbFile.path)), runMigration = true, isCockroach = false)
        transaction {
            SchemaUtils.create(Counter)
            Counter.insert { it[value] = 0 }
        }
    }

    @AfterTest
    fun tearDown() {
        DatabaseFactory.close()
        dbFile.delete()
    }

    private fun increment() {
        val current = Counter.selectAll().single()[Counter.value]
        Counter.update { it[value] = current + 1 }
    }

    private fun saveFromManyThreads(save: () -> Unit) {
        val pool = Executors.newFixedThreadPool(8)
        try {
            pool.invokeAll(List(160) { Callable { save() } }).forEach { it.get() }
        } finally {
            pool.shutdown()
        }
        assertEquals(160, transaction { Counter.selectAll().single()[Counter.value] })
    }

    @Test
    fun `plain transactions all succeed`() = saveFromManyThreads { transaction { increment() } }

    @Test
    fun `retry-wrapped transactions all succeed`() = saveFromManyThreads { writeTransactionWithRetry { increment() } }
}
