package com.obsidianscout.db

import org.jetbrains.exposed.v1.core.Table
import org.jetbrains.exposed.v1.jdbc.Database
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import java.sql.Connection
import java.sql.SQLException

private val consoleLog = org.slf4j.LoggerFactory.getLogger("com.obsidianscout.db.CockroachSchemaSetup")

/**
 * Fast first-time table creation for CockroachDB, and repair of a setup that was cut short.
 *
 * Adding an index to a table that already exists is a background job in CockroachDB, taking many seconds each on slow
 * storage, even if the table is empty. An index made in the same transaction as its table needs no job.
 */
internal object CockroachSchemaSetup {
    /** Small enough that a slow machine finishes each transaction well within [BATCH_TIMEOUT]. */
    private const val TABLES_PER_BATCH = 10
    private const val BATCH_TIMEOUT = "300s"
    private const val MAX_ATTEMPTS = 3
    private val INDEXED_TABLE = Regex("""\sON\s+"?(\w+)"?\s*\(""", RegexOption.IGNORE_CASE)

    /**
     * Creates every table of [tables] not in [existing], each batch all or nothing. [extraIndexes] are "CREATE INDEX"
     * statements for indexes the table definitions don't have, and [handWritten] has the statements for tables whose
     * definition isn't the one used here. Never throws: a batch that fails is rolled back and left to the caller.
     */
    fun createMissingTables(
        conn: Connection,
        db: Database,
        tables: List<Table>,
        existing: Set<String>,
        extraIndexes: List<String>,
        handWritten: Map<String, List<String>>
    ) {
        val missing = tables.filter { it.tableName.lowercase() !in existing }
        if (missing.isEmpty()) return
        try {
            val statements = transaction(db) {
                db.dialectMetadata.resetCaches()
                SchemaUtils.createStatements(*missing.filter { it.tableName.lowercase() !in handWritten }.toTypedArray())
            }
            val batches = batches(handWritten.filterKeys { it !in existing }.values.flatten() + statements, extraIndexes)
            consoleLog.info("[Database] Creating ${missing.size} missing tables in ${batches.size} steps...")
            val startedAt = System.nanoTime()
            val created = conn.createStatement().use { stmt ->
                stmt.execute("SET statement_timeout = '$BATCH_TIMEOUT'")
                // By default CockroachDB commits before every schema change, which would split the batch up again.
                // Releases too old to have this setting don't do that.
                runCatching { stmt.execute("SET autocommit_before_ddl = off") }
                batches.withIndex().count { (i, batch) ->
                    runBatch(conn, batch).also { ok -> if (ok) consoleLog.info("[Database] Table setup: step ${i + 1} of ${batches.size} done.") }
                }
            }
            if (created == batches.size) {
                consoleLog.info("[Database] Created ${missing.size} tables in ${(System.nanoTime() - startedAt) / 1_000_000_000}s.")
            }
        } catch (e: Exception) {
            consoleLog.warn("[Database] Fast table setup is not available, creating tables one at a time: ${e.message}")
        } finally {
            runCatching { if (!conn.autoCommit) conn.rollback() }
            conn.autoCommit = true
            runCatching { conn.createStatement().use { it.execute("RESET autocommit_before_ddl") } }
            runCatching { conn.createStatement().use { it.execute("SET statement_timeout = '60s'") } }
            runCatching { transaction(db) { db.dialectMetadata.resetCaches() } }
        }
    }

    /** Groups [statements] by table, keeping their order; anything after the last table's indexes stays in the last batch. */
    internal fun batches(statements: List<String>, extraIndexes: List<String>): List<List<String>> {
        val perTable = mutableListOf<MutableList<String>>()
        for (sql in statements) {
            if (perTable.isEmpty() || createdTable(sql) != null) perTable.add(mutableListOf())
            perTable.last().add(sql)
        }
        val extrasByTable = extraIndexes.groupBy { INDEXED_TABLE.find(it)?.groupValues?.get(1)?.lowercase() }
        for (group in perTable) createdTable(group.first())?.let { group += extrasByTable[it].orEmpty() }
        return perTable.chunked(TABLES_PER_BATCH) { it.flatten() }
    }

    private val CREATED_TABLE = Regex("""^\s*CREATE TABLE (?:IF NOT EXISTS )?"?(\w+)"?""", RegexOption.IGNORE_CASE)
    private fun createdTable(sql: String): String? = CREATED_TABLE.find(sql)?.groupValues?.get(1)?.lowercase()

    private fun runBatch(conn: Connection, batch: List<String>): Boolean {
        for (attempt in 1..MAX_ATTEMPTS) {
            try {
                conn.autoCommit = false
                conn.createStatement().use { stmt -> batch.forEach { stmt.executeUpdate(it) } }
                conn.commit()
                return true
            } catch (e: SQLException) {
                runCatching { conn.rollback() }
                // 40001: another server changed the schema at the same moment; the whole transaction may be run again.
                if (e.sqlState != "40001" || attempt == MAX_ATTEMPTS) {
                    consoleLog.warn("[Database] A table setup step failed, creating its tables one at a time instead: ${e.message}")
                    return false
                }
            } finally {
                runCatching { conn.autoCommit = true }
            }
        }
        return false
    }

    /** Lower-case column names of every table, in one query; asking table by table is slow. Empty if it can't be read. */
    fun columnsByTable(conn: Connection): Map<String, Set<String>> = try {
        val columns = mutableMapOf<String, MutableSet<String>>()
        conn.createStatement().use { stmt ->
            stmt.executeQuery("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()").use { rs ->
                while (rs.next()) columns.getOrPut(rs.getString(1).lowercase()) { mutableSetOf() } += rs.getString(2).lowercase()
            }
        }
        columns
    } catch (_: SQLException) {
        emptyMap()
    }

    private data class IndexShape(val unique: Boolean, val columns: List<String>)

    /**
     * Adds indexes that a setup cut short by a timeout or shutdown left out of [existing] tables. Without its unique
     * index, a table's upserts fail. Only empty tables are changed: building an index on a big one could slow down a live
     * server, and a unique one fails on duplicates, so those are only logged. Never throws.
     */
    fun repairIndexes(conn: Connection, db: Database, tables: List<Table>, existing: Set<String>) {
        try {
            val names = mutableMapOf<String, MutableSet<String>>()
            val shapes = mutableMapOf<String, MutableSet<IndexShape>>()
            conn.createStatement().use { stmt ->
                stmt.executeQuery(
                    """
                    SELECT table_name, index_name, non_unique, string_agg(column_name, ',' ORDER BY seq_in_index)
                    FROM information_schema.statistics
                    WHERE table_schema = current_schema() AND implicit = 'NO' AND storing = 'NO'
                    GROUP BY table_name, index_name, non_unique
                    """.trimIndent()
                ).use { rs ->
                    while (rs.next()) {
                        val table = rs.getString(1).lowercase()
                        names.getOrPut(table) { mutableSetOf() } += rs.getString(2).lowercase()
                        shapes.getOrPut(table) { mutableSetOf() } +=
                            IndexShape(rs.getString(3) == "NO", rs.getString(4).lowercase().split(","))
                    }
                }
            }
            for (table in tables) {
                val name = table.tableName.lowercase()
                // No indexes at all means the query didn't cover this table: every table has a primary key.
                if (name !in existing || name !in names) continue
                val missing = table.indices.filter { index ->
                    index.columns.isNotEmpty() && index.functions.isNullOrEmpty() &&
                        index.indexName.lowercase() !in names.getValue(name) &&
                        IndexShape(index.unique, index.columns.map { it.name.lowercase() }) !in shapes.getValue(name)
                }
                if (missing.isEmpty()) continue
                val labels = missing.joinToString { it.indexName }
                val isEmpty = conn.createStatement().use { stmt ->
                    stmt.executeQuery("SELECT 1 FROM \"$name\" LIMIT 1").use { !it.next() }
                }
                if (!isEmpty) {
                    consoleLog.info("[Database] Table $name has data but lacks these indexes, so they were not added automatically: $labels")
                    continue
                }
                consoleLog.info("[Database] Finishing the setup of table $name: adding $labels")
                val statements = transaction(db) { missing.flatMap { it.createStatement() } }
                for (sql in statements) {
                    try {
                        conn.createStatement().use { it.executeUpdate(sql) }
                    } catch (e: SQLException) {
                        consoleLog.warn("[Database] Could not add an index to $name, will try again on the next start ($sql): ${e.message}")
                    }
                }
            }
        } catch (e: Exception) {
            consoleLog.warn("[Database] Could not check for missing indexes: ${e.message}")
        }
    }
}
