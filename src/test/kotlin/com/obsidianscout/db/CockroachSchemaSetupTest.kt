package com.obsidianscout.db

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class CockroachSchemaSetupTest {

    @Test
    fun `a table and all its indexes stay in one batch and in order`() {
        val statements = (1..25).flatMap {
            listOf("CREATE TABLE IF NOT EXISTS t$it (id UUID PRIMARY KEY)", "ALTER TABLE t$it ADD CONSTRAINT ux_t$it UNIQUE (id)")
        }
        val extra = listOf("CREATE INDEX IF NOT EXISTS idx_t12 ON t12 (id, name)", "CREATE INDEX IF NOT EXISTS idx_old ON not_new (id)")
        val batches = CockroachSchemaSetup.batches(statements, extra)

        assertEquals(3, batches.size)
        for (n in 1..25) {
            val batch = batches.single { "CREATE TABLE IF NOT EXISTS t$n (id UUID PRIMARY KEY)" in it }
            assertTrue(batch.indexOf("ALTER TABLE t$n ADD CONSTRAINT ux_t$n UNIQUE (id)") > batch.indexOf("CREATE TABLE IF NOT EXISTS t$n (id UUID PRIMARY KEY)"))
        }
        assertTrue(extra[0] in batches[1], "The extra index belongs with its table")
        // Indexes on tables that already exist are left to the normal migrations.
        assertEquals(statements.size + 1, batches.sumOf { it.size })
        assertEquals(statements, batches.flatten() - extra[0])
    }

    @Test
    fun `nothing to create gives no batches`() = assertEquals(emptyList(), CockroachSchemaSetup.batches(emptyList(), listOf("CREATE INDEX a ON b (c)")))
}
