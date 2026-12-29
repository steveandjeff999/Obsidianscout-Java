package com.obsidianscout.config

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Converts app-config.json files from releases that kept database settings in several places (database_type,
 * db_username, db_password, cockroach_port, google_sheet_*, database.url, and PostgreSQL values that CockroachDB fell
 * back to). Each database type now has one complete section. The old precedence rules are applied here one last time,
 * so a converted server connects exactly where it did before.
 */
object ConfigUpgrade {
    private val OLD_TOP_LEVEL = listOf(
        "database_type", "db_username", "db_password", "google_sheet_url", "google_sheet_password", "cockroach_port"
    )

    fun isOldFormat(root: JsonObject): Boolean = OLD_TOP_LEVEL.any { it in root } || "url" in root.obj("database")

    /** False when [text] isn't a JSON object. */
    fun isOldFormat(text: String): Boolean = parse(text)?.let(::isOldFormat) ?: false

    /** Returns [text] in the current format; text that is already current, or isn't a JSON object, is returned as is. */
    fun upgrade(text: String): String {
        val root = parse(text)?.takeIf(::isOldFormat) ?: return text
        return JsonSupport.json.encodeToString(JsonElement.serializer(), upgrade(root))
    }

    private fun upgrade(root: JsonObject): JsonObject {
        val db = root.obj("database")
        val ck = db.obj("cockroach").toMutableMap()
        val pg = db.obj("postgres").toMutableMap()
        val cluster = db.obj("cockroach").obj("cluster").toMutableMap()

        val declaredType = db.str("type").ifBlank { "sqlite" }
        val oldType = root.str("database_type").trim().lowercase()
        val type = if (declaredType.equals("sqlite", true) && oldType in setOf("postgres", "postgresql", "cockroach")) oldType else declaredType

        // Releases before 0.7.9.1 always wrote database_type and only ran a cluster when it said "cockroach". Any other
        // value next to type "cockroach" is a direct connection, and a sheet address left in the file was ignored.
        val isDirect = declaredType.equals("cockroach", true) && oldType.isNotEmpty() && oldType != "cockroach"

        // An updater may have added the new, empty cluster section before this runs, so only a filled-in one counts.
        val oldSheet = if (isDirect) "" else root.str("google_sheet_url").trim()
        if (oldSheet.isNotEmpty() && JsonObject(cluster).str("google_sheet_url").isBlank()) {
            cluster["google_sheet_url"] = JsonPrimitive(oldSheet)
            cluster["google_sheet_password"] = JsonPrimitive(root.str("google_sheet_password"))
            // Clusters logged in with db_username / db_password and ignored cockroach.user / cockroach.password.
            val password = root.str("db_password")
            val user = root.str("db_username").trim()
            ck["user"] = JsonPrimitive(user.ifEmpty { if (password.isBlank()) "root" else CockroachConfig.CLUSTER_APP_USER })
            ck["password"] = JsonPrimitive(password)
            root.port("cockroach_port")?.takeIf { it != COCKROACH_PORT }?.let { ck["port"] = JsonPrimitive(it) }
        } else if (type.equals("cockroach", true) && JsonObject(cluster).str("google_sheet_url").isBlank()) {
            usePostgresFallbacks(ck, JsonObject(pg))
        }

        val sharedUrl = db.str("url").trim()
        if (type.equals("cockroach", true)) {
            val url = sharedUrl.ifEmpty { JsonObject(ck).str("url").trim() }.ifEmpty { JsonObject(pg).str("url").trim() }
            if (url.isNotEmpty()) ck["url"] = JsonPrimitive(url)
        } else if (sharedUrl.isNotEmpty() && !type.equals("sqlite", true)) {
            pg["url"] = JsonPrimitive(sharedUrl)
        }

        if (cluster.isNotEmpty()) ck["cluster"] = JsonObject(cluster)
        val newDb = LinkedHashMap<String, JsonElement>(db)
        newDb.remove("url")
        newDb["type"] = JsonPrimitive(type)
        if (pg.isNotEmpty()) newDb["postgres"] = JsonObject(pg)
        if (ck.isNotEmpty()) newDb["cockroach"] = JsonObject(ck)

        val out = LinkedHashMap<String, JsonElement>(root)
        OLD_TOP_LEVEL.forEach(out::remove)
        out["database"] = JsonObject(newDb)
        return JsonObject(out)
    }

    /** A direct CockroachDB connection used PostgreSQL's settings wherever its own were blank or at their defaults. */
    private fun usePostgresFallbacks(ck: MutableMap<String, JsonElement>, pg: JsonObject) {
        val own = JsonObject(ck.toMap())
        val pgHost = pg.str("host")
        if ((own.str("host").isBlank() || own.str("host") == "localhost") && pgHost.isNotBlank() && pgHost != "localhost") {
            ck["host"] = JsonPrimitive(pgHost)
        }
        val port = own.port("port") ?: COCKROACH_PORT
        val pgPort = pg.port("port") ?: POSTGRES_PORT
        if (port == COCKROACH_PORT && pgPort != POSTGRES_PORT) ck["port"] = JsonPrimitive(pgPort)
        if (pg.str("ssl").equals("true", true)) ck["ssl"] = JsonPrimitive(true)
        // A key that is missing gets CockroachDB's own default; only one that was blanked used PostgreSQL's value.
        if ("user" in own && own.str("user").isBlank()) ck["user"] = JsonPrimitive(pg.str("user").ifBlank { "postgres" })
        if ("database" in own && own.str("database").isBlank()) {
            ck["database"] = JsonPrimitive(pg.str("database").ifBlank { "obsidianscoutjava" })
        }
    }

    private const val COCKROACH_PORT = 26257
    private const val POSTGRES_PORT = 5432

    private fun parse(text: String): JsonObject? =
        runCatching { JsonSupport.json.parseToJsonElement(text) as? JsonObject }.getOrNull()

    private fun JsonObject.obj(key: String): JsonObject = this[key] as? JsonObject ?: JsonObject(emptyMap())
    private fun JsonObject.str(key: String): String = (this[key] as? JsonPrimitive)?.contentOrNull ?: ""
    private fun JsonObject.port(key: String): Int? = str(key).toIntOrNull()?.takeIf { it in 1..65534 }
}
