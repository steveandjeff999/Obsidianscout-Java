package com.obsidianscout.config

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.db.PitScoutingConfigs
import com.obsidianscout.db.ScoutingConfigs
import com.obsidianscout.db.QualitativeScoutingConfigs
import com.obsidianscout.db.DefaultConfigs
import com.obsidianscout.db.DeletedDefaultConfigs
import com.obsidianscout.db.ScoutingAlliances
import com.obsidianscout.scouting.AllianceService
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerialName
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.jetbrains.exposed.v1.core.SortOrder
import org.jetbrains.exposed.v1.jdbc.SchemaUtils
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import com.obsidianscout.db.readTransaction
import org.jetbrains.exposed.v1.jdbc.update
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.jdbc.deleteWhere
import java.nio.file.Files
import java.nio.file.Paths
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.CancellationException

private val consoleLog = org.slf4j.LoggerFactory.getLogger("com.obsidianscout.config.ConfigService")


@Serializable
data class DefaultConfigDTO(
    val id: String? = null,
    val name: String,
    val program: String,
    val configType: String,
    val configJson: String,
    val isDefault: Boolean = false,
    val updatedAt: String? = null
)

@Serializable
data class ScoutingConfig(
    val version: Int = 1,
    val title: String = "ObsidianScout",
    val fields: List<ScoutingField> = emptyList(),
    val analytics: List<AnalyticsWidget> = emptyList(),
    @SerialName("tba_key") val tbaKey: String? = null,
    @SerialName("first_username") val firstUsername: String? = null,
    @SerialName("first_key") val firstKey: String? = null,
    @SerialName("event_code") val eventCode: String? = null,
    @SerialName("enable_robot_role_collection") val enableRobotRoleCollection: Boolean = false,
    /**
     * Optional canvas layout for the match scouting form (see /js/components/canvas-form.js). The fields above stay
     * the source of truth for what is collected; the layout only says where widgets and tap buttons sit. Kept as raw
     * JSON so older apps and servers simply ignore it, and omitted from output when absent.
     */
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    val layout: JsonObject? = null
)

@Serializable
data class ScoutingField(
    val id: String,
    val label: String,
    val type: String,
    val required: Boolean = false,
    val phase: String? = null,
    val options: List<ScoutingOption> = emptyList(),
    val min: Int? = null,
    val max: Int? = null,
    val step: Int? = null,
    val doubleStep: Int? = null,
    val pointsPer: Double? = null,
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    val description: String? = null,
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    val placeholder: String? = null,
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    val defaultValue: JsonElement? = null,
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    val mode: String? = null
)

@Serializable
data class ScoutingOption(
    val label: String,
    val value: String,
    val points: Double = 0.0
)

@Serializable
data class AnalyticsWidget(
    val id: String,
    val title: String,
    val type: String,
    val fieldId: String? = null
)

object ConfigService {
    private val defaultConfigPath = Paths.get("config", "default-scouting-config.json")
    private val defaultPitConfigPath = Paths.get("config", "default-pit-scouting-config.json")
    private val defaultQualitativeConfigPath = Paths.get("config", "default-qualitative-scouting-config.json")

    fun getDefaultsDirectory(): java.nio.file.Path {
        val dir = listOf(
            Paths.get("config", "defaults"),
            Paths.get("Obsidianscout", "config", "defaults"),
            Paths.get("..", "config", "defaults")
        ).firstOrNull { Files.exists(it) } ?: Paths.get("config", "defaults")
        if (!Files.exists(dir)) {
            try { Files.createDirectories(dir) } catch (_: Exception) {}
        }
        return dir
    }

    fun ensureDefaultConfig() {
        val defaultsDir = getDefaultsDirectory()

        transaction {
            SchemaUtils.create(DefaultConfigs, DeletedDefaultConfigs, ScoutingConfigs, PitScoutingConfigs, QualitativeScoutingConfigs, com.obsidianscout.db.SeasonCanvasDefaults)

            val deletedPresets = DeletedDefaultConfigs.selectAll().map { row ->
                Triple(
                    row[DeletedDefaultConfigs.name].lowercase(),
                    row[DeletedDefaultConfigs.program].uppercase(),
                    row[DeletedDefaultConfigs.configType].lowercase()
                )
            }.toSet()

            // Auto-update default presets from files physically included in the update bundle (config/defaults/*.json)
            if (Files.exists(defaultsDir) && Files.isDirectory(defaultsDir)) {
                val diskFiles = try {
                    Files.list(defaultsDir).use { stream ->
                        stream.filter { it.toString().endsWith(".json") }.toList()
                    }
                } catch (_: Exception) {
                    emptyList()
                }

                diskFiles.forEach { filePath ->
                    try {
                        val fileName = filePath.fileName.toString()
                        val baseName = fileName.removeSuffix(".json")
                        val lastDash = baseName.lastIndexOf('-')
                        if (lastDash > 0) {
                            val presetName = baseName.substring(0, lastDash)
                            val type = baseName.substring(lastDash + 1).lowercase()
                            if (type == "match" || type == "pit" || type == "qualitative") {
                                val prog = when {
                                    presetName.startsWith("ftc", ignoreCase = true) -> "FTC"
                                    presetName.startsWith("frc", ignoreCase = true) -> "FRC"
                                    else -> {
                                        DefaultConfigs.selectAll()
                                            .where { (DefaultConfigs.name eq presetName) and (DefaultConfigs.configType eq type) }
                                            .firstOrNull()?.get(DefaultConfigs.program) ?: "FRC"
                                    }
                                }

                                // If this preset was explicitly deleted via the Web UI, do not re-insert it and delete from disk!
                                if (deletedPresets.contains(Triple(presetName.lowercase(), prog.uppercase(), type.lowercase()))) {
                                    try {
                                        Files.deleteIfExists(filePath)
                                        consoleLog.info("[ConfigService] Removed deleted preset file '$fileName' from disk on startup.")
                                    } catch (e: Exception) {
                                        consoleLog.warn("[ConfigService] Could not remove deleted preset file '$fileName'", e)
                                    }
                                    return@forEach
                                }

                                val fileJson = Files.readString(filePath)
                                val normalizedSourceJson = normalizeConfigJson(fileJson)

                                val existing = DefaultConfigs
                                    .selectAll().where { (DefaultConfigs.program eq prog) and (DefaultConfigs.name eq presetName) and (DefaultConfigs.configType eq type) }
                                    .firstOrNull()

                                if (existing == null) {
                                    val isDef = presetName.endsWith("2026")
                                    DefaultConfigs.insert {
                                        it[name] = presetName
                                        it[program] = prog
                                        it[configType] = type
                                        it[configJson] = normalizedSourceJson
                                        it[isDefault] = isDef
                                        it[updatedAt] = Instant.now()
                                    }
                                    if (isDef) {
                                        syncActiveDefaultToTeamZero(prog, type, normalizedSourceJson)
                                    }
                                } else {
                                    val existingNormalized = normalizeConfigJson(existing[DefaultConfigs.configJson])
                                    if (existingNormalized != normalizedSourceJson) {
                                        DefaultConfigs.update({ DefaultConfigs.id eq existing[DefaultConfigs.id] }) {
                                            it[configJson] = normalizedSourceJson
                                            it[updatedAt] = Instant.now()
                                        }
                                        consoleLog.info("[ConfigService] Updated default config '$presetName' ($type) to latest from update bundle.")
                                        if (existing[DefaultConfigs.isDefault]) {
                                            syncActiveDefaultToTeamZero(prog, type, normalizedSourceJson)
                                        }
                                    }
                                }
                            }
                        }
                    } catch (e: Exception) {
                        consoleLog.warn("[ConfigService] Warning reading bundle file $filePath: ${e.message}")
                    }
                }
            }

            // Ensure active defaults in DefaultConfigs are synced to team 0
            listOf("FRC", "FTC").forEach { prog ->
                listOf("match", "pit", "qualitative").forEach { type ->
                    val activeRow = DefaultConfigs
                        .selectAll().where { (DefaultConfigs.program eq prog) and (DefaultConfigs.configType eq type) and (DefaultConfigs.isDefault eq true) }
                        .firstOrNull()
                    if (activeRow != null) {
                        val activeJson = activeRow[DefaultConfigs.configJson]
                        syncActiveDefaultToTeamZero(prog, type, activeJson)
                    }
                }
            }

            // Migrate all existing general phases across all server config tables to teleop
            try {
                ScoutingConfigs.selectAll().forEach { row ->
                    val oldJson = row[ScoutingConfigs.configJson]
                    val normalized = normalizeConfigJson(oldJson)
                    if (normalized != oldJson) {
                        ScoutingConfigs.update({ ScoutingConfigs.id eq row[ScoutingConfigs.id] }) {
                            it[configJson] = normalized
                            it[updatedAt] = Instant.now()
                        }
                    }
                }
            } catch (e: Exception) { consoleLog.warn("[ConfigService] Could not update the phases of the match configs", e) }

            try {
                PitScoutingConfigs.selectAll().forEach { row ->
                    val oldJson = row[PitScoutingConfigs.configJson]
                    val normalized = normalizeConfigJson(oldJson)
                    if (normalized != oldJson) {
                        PitScoutingConfigs.update({ PitScoutingConfigs.id eq row[PitScoutingConfigs.id] }) {
                            it[configJson] = normalized
                            it[updatedAt] = Instant.now()
                        }
                    }
                }
            } catch (e: Exception) { consoleLog.warn("[ConfigService] Could not update the phases of the pit configs", e) }

            try {
                QualitativeScoutingConfigs.selectAll().forEach { row ->
                    val oldJson = row[QualitativeScoutingConfigs.configJson]
                    val normalized = normalizeConfigJson(oldJson)
                    if (normalized != oldJson) {
                        QualitativeScoutingConfigs.update({ QualitativeScoutingConfigs.id eq row[QualitativeScoutingConfigs.id] }) {
                            it[configJson] = normalized
                            it[updatedAt] = Instant.now()
                        }
                    }
                }
            } catch (e: Exception) { consoleLog.warn("[ConfigService] Could not update the phases of the qualitative configs", e) }

            try {
                DefaultConfigs.selectAll().forEach { row ->
                    val oldJson = row[DefaultConfigs.configJson]
                    val normalized = normalizeConfigJson(oldJson)
                    if (normalized != oldJson) {
                        DefaultConfigs.update({ DefaultConfigs.id eq row[DefaultConfigs.id] }) {
                            it[configJson] = normalized
                            it[updatedAt] = Instant.now()
                        }
                    }
                }
            } catch (e: Exception) { consoleLog.warn("[ConfigService] Could not update the phases of the default configs", e) }

            try {
                ScoutingAlliances.selectAll().forEach { row ->
                    val matchOld = row[ScoutingAlliances.matchConfigJson]
                    val pitOld = row[ScoutingAlliances.pitConfigJson]
                    val qualOld = row[ScoutingAlliances.qualitativeConfigJson]
                    val matchNorm = matchOld?.let { normalizeConfigJson(it) }
                    val pitNorm = pitOld?.let { normalizeConfigJson(it) }
                    val qualNorm = qualOld?.let { normalizeConfigJson(it) }

                    if ((matchNorm != null && matchNorm != matchOld) ||
                        (pitNorm != null && pitNorm != pitOld) ||
                        (qualNorm != null && qualNorm != qualOld)) {
                        ScoutingAlliances.update({ ScoutingAlliances.id eq row[ScoutingAlliances.id] }) {
                            if (matchNorm != null) it[matchConfigJson] = matchNorm
                            if (pitNorm != null) it[pitConfigJson] = pitNorm
                            if (qualNorm != null) it[qualitativeConfigJson] = qualNorm
                            it[updatedAt] = Instant.now()
                        }
                    }
                }
            } catch (e: Exception) { consoleLog.warn("[ConfigService] Could not update the phases of the alliance configs", e) }
        }
    }

    fun getDefaultConfigs(program: String = "FRC", configType: String? = null): List<DefaultConfigDTO> {
        val targetType = configType?.let {
            when (it.lowercase()) {
                "game", "match" -> "match"
                "qual", "qualitative" -> "qualitative"
                else -> it.lowercase()
            }
        }
        return readTransaction {
            val query = if (targetType != null) {
                DefaultConfigs.selectAll().where { (DefaultConfigs.program eq program) and (DefaultConfigs.configType eq targetType) }
            } else {
                DefaultConfigs.selectAll().where { DefaultConfigs.program eq program }
            }

            query.orderBy(DefaultConfigs.isDefault to SortOrder.DESC, DefaultConfigs.name to SortOrder.ASC).map { row ->
                DefaultConfigDTO(
                    id = row[DefaultConfigs.id].value.toString(),
                    name = row[DefaultConfigs.name],
                    program = row[DefaultConfigs.program],
                    configType = row[DefaultConfigs.configType],
                    configJson = row[DefaultConfigs.configJson],
                    isDefault = row[DefaultConfigs.isDefault],
                    updatedAt = row[DefaultConfigs.updatedAt].toString()
                )
            }
        }
    }

    fun applyDefaultConfig(teamNumber: Int, program: String, configType: String, presetName: String): ScoutingConfig {
        val targetType = when (configType.lowercase()) {
            "game", "match" -> "match"
            "qual", "qualitative" -> "qualitative"
            else -> configType.lowercase()
        }
        val defaultRow = readTransaction {
            DefaultConfigs
                .selectAll().where { (DefaultConfigs.program eq program) and (DefaultConfigs.name eq presetName) and (DefaultConfigs.configType eq targetType) }
                .firstOrNull()
                ?: DefaultConfigs
                    .selectAll().where { (DefaultConfigs.name eq presetName) and (DefaultConfigs.configType eq targetType) }
                    .firstOrNull()
        } ?: throw IllegalArgumentException("Default configuration preset '$presetName' of type '$targetType' not found")

        if (defaultRow[DefaultConfigs.program] != program) {
            throw IllegalArgumentException("Cannot apply preset '$presetName' (${defaultRow[DefaultConfigs.program]}) to team in program $program")
        }

        val jsonContent = defaultRow[DefaultConfigs.configJson]

        return when (targetType) {
            "match" -> updateConfig(teamNumber, program, jsonContent)
            "pit" -> updatePitConfig(teamNumber, program, jsonContent)
            "qualitative" -> updateQualitativeConfig(teamNumber, program, jsonContent)
            else -> throw IllegalArgumentException("Unknown config type: $configType")
        }
    }

    fun resetToDefaultConfig(teamNumber: Int, program: String, configType: String): ScoutingConfig {
        val targetType = when (configType.lowercase()) {
            "game", "match" -> "match"
            "qual", "qualitative" -> "qualitative"
            else -> configType.lowercase()
        }
        val defaultJson = readTransaction {
            DefaultConfigs
                .selectAll().where { (DefaultConfigs.program eq program) and (DefaultConfigs.configType eq targetType) and (DefaultConfigs.isDefault eq true) }
                .firstOrNull()?.get(DefaultConfigs.configJson)
        } ?: when (targetType) {
            "match" -> getConfigJson(0, program, local = true)
            "pit" -> getPitConfigJson(0, program, local = true)
            "qualitative" -> getQualitativeConfigJson(0, program, local = true)
            else -> throw IllegalArgumentException("Unknown config type: $configType")
        }

        return when (targetType) {
            "match" -> updateConfig(teamNumber, program, defaultJson)
            "pit" -> updatePitConfig(teamNumber, program, defaultJson)
            "qualitative" -> updateQualitativeConfig(teamNumber, program, defaultJson)
            else -> throw IllegalArgumentException("Unknown config type: $configType")
        }
    }

    fun getAllDefaultConfigs(): List<DefaultConfigDTO> {
        return readTransaction {
            DefaultConfigs.selectAll().orderBy(DefaultConfigs.program to SortOrder.ASC, DefaultConfigs.name to SortOrder.ASC).map { row ->
                DefaultConfigDTO(
                    id = row[DefaultConfigs.id].value.toString(),
                    name = row[DefaultConfigs.name],
                    program = row[DefaultConfigs.program],
                    configType = row[DefaultConfigs.configType],
                    configJson = row[DefaultConfigs.configJson],
                    isDefault = row[DefaultConfigs.isDefault],
                    updatedAt = row[DefaultConfigs.updatedAt].toString()
                )
            }
        }
    }

    private fun savePresetFileOnDisk(name: String, configType: String, jsonText: String, isDefault: Boolean = false, program: String = "FRC") {
        try {
            val defaultsDir = getDefaultsDirectory()
            val targetType = when (configType.lowercase()) {
                "game", "match" -> "match"
                "qual", "qualitative" -> "qualitative"
                else -> configType.lowercase()
            }
            val hasCrossProgramCollision = readTransaction {
                DefaultConfigs.selectAll().where {
                    (DefaultConfigs.name eq name) and
                        (DefaultConfigs.configType eq targetType) and
                        (DefaultConfigs.program neq program)
                }.any()
            }
            val diskBaseName = if (hasCrossProgramCollision && !name.startsWith(program, ignoreCase = true)) {
                "${program.lowercase()}_$name"
            } else {
                name
            }
            val filePath = defaultsDir.resolve("$diskBaseName-$targetType.json")
            com.obsidianscout.utils.SafeFileUtils.atomicWriteString(filePath, jsonText.trim() + "\n")

            if (isDefault && program.equals("FRC", ignoreCase = true)) {
                val primaryFile = when (targetType) {
                    "match" -> defaultConfigPath
                    "pit" -> defaultPitConfigPath
                    "qualitative" -> defaultQualitativeConfigPath
                    else -> null
                }
                if (primaryFile != null) {
                    primaryFile.parent?.let { if (!Files.exists(it)) Files.createDirectories(it) }
                    com.obsidianscout.utils.SafeFileUtils.atomicWriteString(primaryFile, jsonText.trim() + "\n")
                }
            }
        } catch (e: Exception) {
            consoleLog.warn("Warning: Could not save preset file to disk: ${e.message}")
        }
    }

    /**
     * Reads all default configs from the database and clones any added or modified presets to local disk.
     * Also detects if any presets were deleted from the database and removes them locally across all cluster nodes.
     * Used on initial boot and in multi-server cluster replication.
     */
    fun syncFromDatabaseToLocalDisk() {
        try {
            val defaultsDir = getDefaultsDirectory()
            val (dbPresets, deletedPresets) = readTransaction {
                val active = DefaultConfigs.selectAll().map { row ->
                    Triple(
                        "${row[DefaultConfigs.name]}-${row[DefaultConfigs.configType]}.json",
                        row[DefaultConfigs.configJson],
                        row[DefaultConfigs.isDefault] to (row[DefaultConfigs.program] to row[DefaultConfigs.configType])
                    )
                }
                val deleted = DeletedDefaultConfigs.selectAll().map { row ->
                    "${row[DeletedDefaultConfigs.name]}-${row[DeletedDefaultConfigs.configType]}.json"
                }.toSet()
                active to deleted
            }

            val activeFileNames = dbPresets.map { it.first }.toSet()

            // 1. Purge deleted/orphaned files from disk on this cluster node
            if (Files.exists(defaultsDir) && Files.isDirectory(defaultsDir)) {
                try {
                    Files.list(defaultsDir).use { stream ->
                        stream.filter { it.toString().endsWith(".json") }.forEach { diskFilePath ->
                            val fName = diskFilePath.fileName.toString()
                            if (deletedPresets.contains(fName) || (!activeFileNames.contains(fName) && deletedPresets.any { it.equals(fName, ignoreCase = true) })) {
                                try {
                                    Files.deleteIfExists(diskFilePath)
                                    consoleLog.info("[ClusterConfigSync] Purged deleted default config '$fName' from local disk.")
                                } catch (e: Exception) {
                                    consoleLog.warn("[ClusterConfigSync] Warning deleting preset file $fName: ${e.message}")
                                }
                            }
                        }
                    }
                } catch (e: Exception) {
                    consoleLog.warn("[ClusterConfigSync] Warning scanning defaults directory: ${e.message}")
                }
            }

            // 2. Clone or update active presets
            dbPresets.forEach { (fileName, jsonContent, meta) ->
                val filePath = defaultsDir.resolve(fileName)
                val needsWrite = if (!Files.exists(filePath)) {
                    true
                } else {
                    try {
                        Files.readString(filePath).trim() != jsonContent.trim()
                    } catch (_: Exception) {
                        true
                    }
                }

                if (needsWrite) {
                    com.obsidianscout.utils.SafeFileUtils.atomicWriteString(filePath, jsonContent.trim() + "\n")
                    consoleLog.info("[ClusterConfigSync] Cloned/Updated default config '$fileName' to local disk.")
                }

                val (isDefault, progType) = meta
                val (prog, type) = progType
                if (isDefault && prog.equals("FRC", ignoreCase = true)) {
                    val primaryFile = when (type.lowercase()) {
                        "match" -> defaultConfigPath
                        "pit" -> defaultPitConfigPath
                        "qualitative" -> defaultQualitativeConfigPath
                        else -> null
                    }
                    if (primaryFile != null) {
                        val primaryNeedsWrite = if (!Files.exists(primaryFile)) {
                            true
                        } else {
                            try {
                                Files.readString(primaryFile).trim() != jsonContent.trim()
                            } catch (_: Exception) {
                                true
                            }
                        }
                        if (primaryNeedsWrite) {
                            try {
                                primaryFile.parent?.let { if (!Files.exists(it)) Files.createDirectories(it) }
                                com.obsidianscout.utils.SafeFileUtils.atomicWriteString(primaryFile, jsonContent.trim() + "\n")
                                consoleLog.info("[ClusterConfigSync] Synced active default config '${primaryFile.fileName}' to local disk.")
                            } catch (e: Exception) {
                                consoleLog.warn("Warning: Could not sync active default config to $primaryFile: ${e.message}")
                            }
                        }
                    }
                }
            }
        } catch (e: Exception) {
            consoleLog.error("[ClusterConfigSync] Warning: Failed to sync default configs from database to local disk: ${e.message}")
        }
    }

    @Volatile
    private var clusterSyncJob: Job? = null

    /**
     * Starts background polling of CockroachDB/PostgreSQL default_configs table for multi-server clusters.
     * Automatically clones new or changed default configs across all cluster nodes to their local disk,
     * and automatically purges deleted presets across all nodes.
     */
    fun startBackgroundClusterSync(intervalSeconds: Long = 30) {
        if (clusterSyncJob?.isActive == true) return

        clusterSyncJob = CoroutineScope(Dispatchers.IO + SupervisorJob()).launch {
            consoleLog.info("[ClusterConfigSync] Background cluster default configs sync monitor started (polling every $intervalSeconds seconds)...")
            while (isActive) {
                try {
                    delay(intervalSeconds * 1000)
                    syncFromDatabaseToLocalDisk()
                } catch (e: CancellationException) {
                    break
                } catch (e: Exception) {
                    // Suppress and retry next cycle
                }
            }
        }
    }

    fun stopBackgroundClusterSync() {
        clusterSyncJob?.cancel()
        clusterSyncJob = null
    }

    private fun syncActiveDefaultToTeamZero(program: String, configType: String, json: String) {
        val targetType = when (configType.lowercase()) {
            "game", "match" -> "match"
            "qual", "qualitative" -> "qualitative"
            else -> configType.lowercase()
        }
        when (targetType) {
            "match" -> {
                val existing = ScoutingConfigs.selectAll().where { (ScoutingConfigs.teamNumber eq 0) and (ScoutingConfigs.program eq program) }.firstOrNull()
                if (existing == null) {
                    ScoutingConfigs.insert {
                        it[teamNumber] = 0
                        it[ScoutingConfigs.program] = program
                        it[configJson] = json
                        it[updatedAt] = Instant.now()
                    }
                } else {
                    ScoutingConfigs.update({ (ScoutingConfigs.teamNumber eq 0) and (ScoutingConfigs.program eq program) }) {
                        it[configJson] = json
                        it[updatedAt] = Instant.now()
                    }
                }
            }
            "pit" -> {
                val existing = PitScoutingConfigs.selectAll().where { (PitScoutingConfigs.teamNumber eq 0) and (PitScoutingConfigs.program eq program) }.firstOrNull()
                if (existing == null) {
                    PitScoutingConfigs.insert {
                        it[teamNumber] = 0
                        it[PitScoutingConfigs.program] = program
                        it[configJson] = json
                        it[updatedAt] = Instant.now()
                    }
                } else {
                    PitScoutingConfigs.update({ (PitScoutingConfigs.teamNumber eq 0) and (PitScoutingConfigs.program eq program) }) {
                        it[configJson] = json
                        it[updatedAt] = Instant.now()
                    }
                }
            }
            "qualitative" -> {
                val existing = QualitativeScoutingConfigs.selectAll().where { (QualitativeScoutingConfigs.teamNumber eq 0) and (QualitativeScoutingConfigs.program eq program) }.firstOrNull()
                if (existing == null) {
                    QualitativeScoutingConfigs.insert {
                        it[teamNumber] = 0
                        it[QualitativeScoutingConfigs.program] = program
                        it[configJson] = json
                        it[updatedAt] = Instant.now()
                    }
                } else {
                    QualitativeScoutingConfigs.update({ (QualitativeScoutingConfigs.teamNumber eq 0) and (QualitativeScoutingConfigs.program eq program) }) {
                        it[configJson] = json
                        it[updatedAt] = Instant.now()
                    }
                }
            }
        }
    }

    fun createDefaultConfig(dto: DefaultConfigDTO): DefaultConfigDTO {
        val normalizedJson = normalizeConfigJson(dto.configJson)
        val newId = transaction {
            val existingConflict = DefaultConfigs.selectAll()
                .where { (DefaultConfigs.name eq dto.name) and (DefaultConfigs.program eq dto.program) and (DefaultConfigs.configType eq dto.configType) }
                .firstOrNull()
            if (existingConflict != null) {
                throw com.obsidianscout.auth.ApiException(
                    io.ktor.http.HttpStatusCode.Conflict,
                    "A default config preset named '${dto.name}' already exists for ${dto.program} ${dto.configType}"
                )
            }
            // If the preset was previously deleted, remove it from DeletedDefaultConfigs
            DeletedDefaultConfigs.deleteWhere {
                (DeletedDefaultConfigs.name eq dto.name) and
                (DeletedDefaultConfigs.program eq dto.program) and
                (DeletedDefaultConfigs.configType eq dto.configType)
            }

            if (dto.isDefault) {
                DefaultConfigs.update({ (DefaultConfigs.program eq dto.program) and (DefaultConfigs.configType eq dto.configType) }) {
                    it[isDefault] = false
                }
                syncActiveDefaultToTeamZero(dto.program, dto.configType, normalizedJson)
            }
            DefaultConfigs.insert {
                it[name] = dto.name
                it[program] = dto.program
                it[configType] = dto.configType
                it[configJson] = normalizedJson
                it[isDefault] = dto.isDefault
                it[updatedAt] = Instant.now()
            }[DefaultConfigs.id].value
        }
        savePresetFileOnDisk(dto.name, dto.configType, normalizedJson, dto.isDefault, dto.program)
        return dto.copy(id = newId.toString(), configJson = normalizedJson, updatedAt = Instant.now().toString())
    }

    fun updateDefaultConfig(id: String, dto: DefaultConfigDTO): DefaultConfigDTO {
        val normalizedJson = normalizeConfigJson(dto.configJson)
        val uuid = UUID.fromString(id)
        transaction {
            val existingConflict = DefaultConfigs.selectAll()
                .where { (DefaultConfigs.name eq dto.name) and (DefaultConfigs.program eq dto.program) and (DefaultConfigs.configType eq dto.configType) and (DefaultConfigs.id neq uuid) }
                .firstOrNull()
            if (existingConflict != null) {
                throw com.obsidianscout.auth.ApiException(
                    io.ktor.http.HttpStatusCode.Conflict,
                    "A default config preset named '${dto.name}' already exists for ${dto.program} ${dto.configType}"
                )
            }
            // If the preset was previously deleted, remove it from DeletedDefaultConfigs
            DeletedDefaultConfigs.deleteWhere {
                (DeletedDefaultConfigs.name eq dto.name) and
                (DeletedDefaultConfigs.program eq dto.program) and
                (DeletedDefaultConfigs.configType eq dto.configType)
            }

            if (dto.isDefault) {
                DefaultConfigs.update({ (DefaultConfigs.program eq dto.program) and (DefaultConfigs.configType eq dto.configType) }) {
                    it[isDefault] = false
                }
                syncActiveDefaultToTeamZero(dto.program, dto.configType, normalizedJson)
            }
            DefaultConfigs.update({ DefaultConfigs.id eq uuid }) {
                it[name] = dto.name
                it[program] = dto.program
                it[configType] = dto.configType
                it[configJson] = normalizedJson
                it[isDefault] = dto.isDefault
                it[updatedAt] = Instant.now()
            }
        }
        savePresetFileOnDisk(dto.name, dto.configType, normalizedJson, dto.isDefault, dto.program)
        return dto.copy(id = id, configJson = normalizedJson, updatedAt = Instant.now().toString())
    }

    fun deleteDefaultConfig(id: String): Boolean {
        val uuid = UUID.fromString(id)
        return transaction {
            val existing = DefaultConfigs.selectAll().where { DefaultConfigs.id eq uuid }.firstOrNull()
            if (existing != null) {
                val name = existing[DefaultConfigs.name]
                val prog = existing[DefaultConfigs.program]
                val type = existing[DefaultConfigs.configType]

                // Record deletion in DeletedDefaultConfigs tombstone so reboots and updates don't re-create it
                DeletedDefaultConfigs.deleteWhere {
                    (DeletedDefaultConfigs.name eq name) and
                    (DeletedDefaultConfigs.program eq prog) and
                    (DeletedDefaultConfigs.configType eq type)
                }
                DeletedDefaultConfigs.insert {
                    it[DeletedDefaultConfigs.name] = name
                    it[DeletedDefaultConfigs.program] = prog
                    it[DeletedDefaultConfigs.configType] = type
                    it[DeletedDefaultConfigs.deletedAt] = Instant.now()
                }

                // Delete local file immediately on this server
                try {
                    val defaultsDir = getDefaultsDirectory()
                    Files.deleteIfExists(defaultsDir.resolve("$name-$type.json"))
                    Files.deleteIfExists(defaultsDir.resolve("${prog.lowercase()}_$name-$type.json"))
                    consoleLog.info("[ConfigService] Deleted default config file on local disk: $name-$type.json")
                } catch (e: Exception) {
                    consoleLog.warn("[ConfigService] Warning deleting local preset file: ${e.message}")
                }
            }
            DefaultConfigs.deleteWhere { DefaultConfigs.id eq uuid } > 0
        }
    }

    /** Where the [kind] ("match", "pit" or "qualitative") form a team uses comes from: "alliance", "team" or "default". */
    fun configSource(kind: String, teamNumber: Int, program: String = "FRC"): String = readTransaction {
        val alliance = AllianceService.getActiveAllianceId(teamNumber, program)?.let { id ->
            ScoutingAlliances.selectAll().where { ScoutingAlliances.id eq id }.firstOrNull()?.get(
                when (kind) {
                    "pit" -> ScoutingAlliances.pitConfigJson
                    "qualitative" -> ScoutingAlliances.qualitativeConfigJson
                    else -> ScoutingAlliances.matchConfigJson
                }
            )
        }
        val hasOwn = when (kind) {
            "pit" -> !PitScoutingConfigs.selectAll().where { (PitScoutingConfigs.teamNumber eq teamNumber) and (PitScoutingConfigs.program eq program) }.empty()
            "qualitative" -> !QualitativeScoutingConfigs.selectAll()
                .where { (QualitativeScoutingConfigs.teamNumber eq teamNumber) and (QualitativeScoutingConfigs.program eq program) }.empty()
            else -> !ScoutingConfigs.selectAll().where { (ScoutingConfigs.teamNumber eq teamNumber) and (ScoutingConfigs.program eq program) }.empty()
        }
        if (!alliance.isNullOrBlank()) "alliance" else if (hasOwn) "team" else "default"
    }

    fun getConfigJson(teamNumber: Int, program: String = "FRC", local: Boolean = false): String {
        return try { readTransaction {
            if (!local) {
                val activeAllianceId = AllianceService.getActiveAllianceId(teamNumber, program)
                if (activeAllianceId != null) {
                    val allianceConfig = ScoutingAlliances
                        .selectAll().where { ScoutingAlliances.id eq activeAllianceId }
                        .firstOrNull()
                        ?.get(ScoutingAlliances.matchConfigJson)
                    if (!allianceConfig.isNullOrBlank()) {
                        return@readTransaction allianceConfig
                    }
                }
            }

            // Try team-specific config first
            val teamConfig = ScoutingConfigs
                .selectAll().where { (ScoutingConfigs.teamNumber eq teamNumber) and (ScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
                ?.get(ScoutingConfigs.configJson)

            if (teamConfig != null) {
                return@readTransaction teamConfig
            }

            // Fall back to active default preset if set
            val activeDefault = DefaultConfigs
                .selectAll().where { (DefaultConfigs.program eq program) and (DefaultConfigs.configType eq "match") and (DefaultConfigs.isDefault eq true) }
                .firstOrNull()
                ?.get(DefaultConfigs.configJson)
            if (activeDefault != null) {
                return@readTransaction activeDefault
            }

            // Fall back to team 0 (global default)
            ScoutingConfigs
                .selectAll().where { (ScoutingConfigs.teamNumber eq 0) and (ScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
                ?.get(ScoutingConfigs.configJson)
        } } catch (_: Throwable) { null } ?: loadDefaultConfigText(program)
    }

    fun getConfig(teamNumber: Int, program: String = "FRC", local: Boolean = false): ScoutingConfig {
        val jsonText = normalizeConfigJson(getConfigJson(teamNumber, program, local))
        return JsonSupport.json.decodeFromString(jsonText)
    }

    fun updateConfig(teamNumber: Int, program: String = "FRC", newJson: String): ScoutingConfig {
        val normalizedJson = normalizeConfigJson(newJson)
        val parsed = JsonSupport.json.decodeFromString<ScoutingConfig>(normalizedJson)
        validateConfigStructure(parsed)
        transaction {

            val row = ScoutingConfigs
                .selectAll().where { (ScoutingConfigs.teamNumber eq teamNumber) and (ScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
            if (row == null) {
                ScoutingConfigs.insert {
                    it[ScoutingConfigs.teamNumber] = teamNumber
                    it[ScoutingConfigs.program] = program
                    it[configJson] = normalizedJson
                    it[updatedAt] = Instant.now()
                }
            } else {
                ScoutingConfigs.update({ ScoutingConfigs.id eq row[ScoutingConfigs.id] }) {
                    it[configJson] = normalizedJson
                    it[updatedAt] = Instant.now()
                }
            }
        }
        return parsed
    }

    fun getPitConfigJson(teamNumber: Int, program: String = "FRC", local: Boolean = false): String {
        return try { readTransaction {
            if (!local) {
                val activeAllianceId = AllianceService.getActiveAllianceId(teamNumber, program)
                if (activeAllianceId != null) {
                    val allianceConfig = ScoutingAlliances
                        .selectAll().where { ScoutingAlliances.id eq activeAllianceId }
                        .firstOrNull()
                        ?.get(ScoutingAlliances.pitConfigJson)
                    if (!allianceConfig.isNullOrBlank()) {
                        return@readTransaction allianceConfig
                    }
                }
            }

            val teamConfig = PitScoutingConfigs
                .selectAll().where { (PitScoutingConfigs.teamNumber eq teamNumber) and (PitScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
                ?.get(PitScoutingConfigs.configJson)

            if (teamConfig != null) {
                return@readTransaction teamConfig
            }

            // Fall back to active default preset if set
            val activeDefault = DefaultConfigs
                .selectAll().where { (DefaultConfigs.program eq program) and (DefaultConfigs.configType eq "pit") and (DefaultConfigs.isDefault eq true) }
                .firstOrNull()
                ?.get(DefaultConfigs.configJson)
            if (activeDefault != null) {
                return@readTransaction activeDefault
            }

            PitScoutingConfigs
                .selectAll().where { (PitScoutingConfigs.teamNumber eq 0) and (PitScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
                ?.get(PitScoutingConfigs.configJson)
        } } catch (_: Throwable) { null } ?: loadDefaultPitConfigText(program)
    }

    fun getPitConfig(teamNumber: Int, program: String = "FRC", local: Boolean = false): ScoutingConfig {
        val jsonText = normalizeConfigJson(getPitConfigJson(teamNumber, program, local))
        return JsonSupport.json.decodeFromString(jsonText)
    }

    fun updatePitConfig(teamNumber: Int, program: String = "FRC", newJson: String): ScoutingConfig {
        val normalizedJson = normalizeConfigJson(newJson)
        val parsed = JsonSupport.json.decodeFromString<ScoutingConfig>(normalizedJson)
        validateConfigStructure(parsed)
        transaction {

            val row = PitScoutingConfigs
                .selectAll().where { (PitScoutingConfigs.teamNumber eq teamNumber) and (PitScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
            if (row == null) {
                PitScoutingConfigs.insert {
                    it[PitScoutingConfigs.teamNumber] = teamNumber
                    it[PitScoutingConfigs.program] = program
                    it[configJson] = normalizedJson
                    it[updatedAt] = Instant.now()
                }
            } else {
                PitScoutingConfigs.update({ PitScoutingConfigs.id eq row[PitScoutingConfigs.id] }) {
                    it[configJson] = normalizedJson
                    it[updatedAt] = Instant.now()
                }
            }
        }
        return parsed
    }

    fun getQualitativeConfigJson(teamNumber: Int, program: String = "FRC", local: Boolean = false): String {
        return try { readTransaction {
            if (!local) {
                val activeAllianceId = AllianceService.getActiveAllianceId(teamNumber, program)
                if (activeAllianceId != null) {
                    val allianceConfig = ScoutingAlliances
                        .selectAll().where { ScoutingAlliances.id eq activeAllianceId }
                        .firstOrNull()
                        ?.get(ScoutingAlliances.qualitativeConfigJson)
                    if (!allianceConfig.isNullOrBlank()) {
                        return@readTransaction allianceConfig
                    }
                }
            }

            val teamConfig = QualitativeScoutingConfigs
                .selectAll().where { (QualitativeScoutingConfigs.teamNumber eq teamNumber) and (QualitativeScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
                ?.get(QualitativeScoutingConfigs.configJson)

            if (teamConfig != null) {
                return@readTransaction teamConfig
            }

            // Fall back to active default preset if set
            val activeDefault = DefaultConfigs
                .selectAll().where { (DefaultConfigs.program eq program) and (DefaultConfigs.configType eq "qualitative") and (DefaultConfigs.isDefault eq true) }
                .firstOrNull()
                ?.get(DefaultConfigs.configJson)
            if (activeDefault != null) {
                return@readTransaction activeDefault
            }

            QualitativeScoutingConfigs
                .selectAll().where { (QualitativeScoutingConfigs.teamNumber eq 0) and (QualitativeScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
                ?.get(QualitativeScoutingConfigs.configJson)
        } } catch (_: Throwable) { null } ?: loadDefaultQualitativeConfigText(program)
    }

    fun getQualitativeConfig(teamNumber: Int, program: String = "FRC", local: Boolean = false): ScoutingConfig {
        val jsonText = normalizeConfigJson(getQualitativeConfigJson(teamNumber, program, local))
        return JsonSupport.json.decodeFromString(jsonText)
    }

    fun updateQualitativeConfig(teamNumber: Int, program: String = "FRC", newJson: String): ScoutingConfig {
        val normalizedJson = normalizeConfigJson(newJson)
        val parsed = JsonSupport.json.decodeFromString<ScoutingConfig>(normalizedJson)
        validateConfigStructure(parsed)
        transaction {

            val row = QualitativeScoutingConfigs
                .selectAll().where { (QualitativeScoutingConfigs.teamNumber eq teamNumber) and (QualitativeScoutingConfigs.program eq program) }
                .limit(1)
                .firstOrNull()
            if (row == null) {
                QualitativeScoutingConfigs.insert {
                    it[QualitativeScoutingConfigs.teamNumber] = teamNumber
                    it[QualitativeScoutingConfigs.program] = program
                    it[configJson] = normalizedJson
                    it[updatedAt] = Instant.now()
                }
            } else {
                QualitativeScoutingConfigs.update({ QualitativeScoutingConfigs.id eq row[QualitativeScoutingConfigs.id] }) {
                    it[configJson] = normalizedJson
                    it[updatedAt] = Instant.now()
                }
            }
        }
        return parsed
    }

    private fun loadDefaultConfigText(program: String = "FRC"): String {
        return if (program == "FTC") {
            JsonSupport.json.encodeToString(defaultConfig().copy(title = "FTC 2026 Into The Deep Scouting"))
        } else if (Files.exists(defaultConfigPath)) {
            Files.readString(defaultConfigPath)
        } else {
            JsonSupport.json.encodeToString(defaultConfig())
        }
    }

    private fun loadDefaultPitConfigText(program: String = "FRC"): String {
        return if (program == "FTC") {
            JsonSupport.json.encodeToString(defaultPitConfig().copy(title = "FTC 2026 Into The Deep Pit Scouting"))
        } else if (Files.exists(defaultPitConfigPath)) {
            Files.readString(defaultPitConfigPath)
        } else {
            JsonSupport.json.encodeToString(defaultPitConfig())
        }
    }

    private fun loadDefaultQualitativeConfigText(program: String = "FRC"): String {
        return if (program == "FTC") {
            JsonSupport.json.encodeToString(defaultQualitativeConfig().copy(title = "FTC 2026 Into The Deep Qualitative Scouting"))
        } else if (Files.exists(defaultQualitativeConfigPath)) {
            Files.readString(defaultQualitativeConfigPath)
        } else {
            JsonSupport.json.encodeToString(defaultQualitativeConfig())
        }
    }

    internal fun defaultConfig(): ScoutingConfig {
        return ScoutingConfig(
            version = 3,
            title = "ObsidianScout",
            fields = listOf(
                ScoutingField(
                    id = "sectionAuto",
                    label = "Auto",
                    type = "section"
                ),
                ScoutingField(
                    id = "autoScore",
                    label = "Auto Score",
                    type = "counter",
                    min = 0,
                    max = 10,
                    step = 1,
                    pointsPer = 3.0
                ),
                ScoutingField(
                    id = "sectionTeleop",
                    label = "Teleop",
                    type = "section"
                ),
                ScoutingField(
                    id = "teleopCycles",
                    label = "Teleop Cycles",
                    type = "counter",
                    min = 0,
                    max = 30,
                    step = 1,
                    pointsPer = 1.0
                ),
                ScoutingField(
                    id = "sectionEndgame",
                    label = "Endgame",
                    type = "section"
                ),
                ScoutingField(
                    id = "endgame",
                    label = "Endgame Result",
                    type = "select",
                    options = listOf(
                        ScoutingOption("Park", "Park", 5.0),
                        ScoutingOption("Climb", "Climb", 12.0),
                        ScoutingOption("Fail", "Fail", 0.0)
                    )
                ),
                ScoutingField(
                    id = "driverRating",
                    label = "Driver Rating",
                    type = "rating",
                    min = 1,
                    max = 5,
                    pointsPer = 2.0
                ),
                ScoutingField(
                    id = "notes",
                    label = "Notes",
                    type = "textarea"
                )
            ),
            analytics = listOf(
                AnalyticsWidget(
                    id = "entryCount",
                    title = "Entries Collected",
                    type = "count"
                ),
                AnalyticsWidget(
                    id = "avgScore",
                    title = "Average Score",
                    type = "score_avg"
                ),
                AnalyticsWidget(
                    id = "autoAvg",
                    title = "Auto Score Avg",
                    type = "avg",
                    fieldId = "autoScore"
                ),
                AnalyticsWidget(
                    id = "teleopAvg",
                    title = "Teleop Cycles Avg",
                    type = "avg",
                    fieldId = "teleopCycles"
                ),
                AnalyticsWidget(
                    id = "totalScore",
                    title = "Total Points",
                    type = "score_total"
                )
            )
        )
    }

    internal fun defaultPitConfig(): ScoutingConfig {
        return ScoutingConfig(
            version = 1,
            title = "ObsidianScout Pit Scouting",
            fields = listOf(
                ScoutingField(
                    id = "sectionRobot",
                    label = "Robot",
                    type = "section"
                ),
                ScoutingField(
                    id = "teamName",
                    label = "Team Name",
                    type = "textarea"
                ),
                ScoutingField(
                    id = "driveTrain",
                    label = "Drive Train",
                    type = "select",
                    options = listOf(
                        ScoutingOption("Swerve", "swerve"),
                        ScoutingOption("Tank", "tank"),
                        ScoutingOption("Mecanum", "mecanum"),
                        ScoutingOption("Other", "other")
                    )
                ),
                ScoutingField(
                    id = "robotWeight",
                    label = "Robot Weight",
                    type = "number",
                    min = 0,
                    max = 150
                ),
                ScoutingField(
                    id = "sectionCapabilities",
                    label = "Capabilities",
                    type = "section"
                ),
                ScoutingField(
                    id = "hasAuto",
                    label = "Has Autonomous",
                    type = "checkbox"
                ),
                ScoutingField(
                    id = "spareBatteries",
                    label = "Spare Batteries",
                    type = "counter",
                    min = 0,
                    step = 1
                ),
                ScoutingField(
                    id = "pitNotes",
                    label = "Pit Notes",
                    type = "textarea"
                )
            ),
            analytics = listOf(
                AnalyticsWidget(
                    id = "pitEntryCount",
                    title = "Pit Entries Collected",
                    type = "count"
                )
            )
        )
    }

    internal fun defaultQualitativeConfig(): ScoutingConfig {
        return ScoutingConfig(
            version = 1,
            title = "ObsidianScout Qualitative Scouting",
            fields = listOf(
                ScoutingField(
                    id = "sectionObservations",
                    label = "Observations",
                    type = "section"
                ),
                ScoutingField(
                    id = "overallRating",
                    label = "Overall Rating",
                    type = "rating",
                    min = 1,
                    max = 5
                ),
                ScoutingField(
                    id = "driveNotes",
                    label = "Drive Notes",
                    type = "textarea"
                ),
                ScoutingField(
                    id = "autoNotes",
                    label = "Auto Notes",
                    type = "textarea"
                ),
                ScoutingField(
                    id = "teleopNotes",
                    label = "Teleop Notes",
                    type = "textarea"
                ),
                ScoutingField(
                    id = "endgameNotes",
                    label = "Endgame Notes",
                    type = "textarea"
                ),
                ScoutingField(
                    id = "recommendation",
                    label = "Recommendation",
                    type = "textarea"
                )
            ),
            analytics = emptyList()
        )
    }

    /**
     * Dropdown options with no value, as "Field: Option". Picking one would store an empty answer
     * that reads the same as "never answered", so the data is effectively lost.
     */
    fun blankOptionValues(json: String): List<String> {
        val fields = runCatching { (JsonSupport.json.parseToJsonElement(json) as? JsonObject)?.get("fields") as? JsonArray }
            .getOrNull() ?: return emptyList()
        val problems = mutableListOf<String>()
        for (fieldElement in fields) {
            val field = fieldElement as? JsonObject ?: continue
            val options = field["options"] as? JsonArray ?: continue
            val fieldLabel = extractStringLabel(field["label"]).ifBlank { (field["id"] as? JsonPrimitive)?.content ?: "?" }
            for (option in options) {
                val (value, label) = when (option) {
                    is JsonPrimitive -> option.content to option.content
                    is JsonObject -> ((option["value"] as? JsonPrimitive)?.takeUnless { it is JsonNull }?.content ?: "") to
                        extractStringLabel(option["label"])
                    else -> "" to ""
                }
                if (value.isBlank()) problems.add("$fieldLabel: ${label.ifBlank { "(no label)" }}")
            }
        }
        return problems
    }

    /** Rejects a config save that has a dropdown option without a value. */
    fun requireNoBlankOptionValues(json: String) {
        val problems = blankOptionValues(json)
        if (problems.isNotEmpty()) {
            throw com.obsidianscout.auth.ApiException(
                io.ktor.http.HttpStatusCode.BadRequest,
                "Every dropdown option needs a value, otherwise picking it saves nothing. Missing: ${problems.joinToString("; ")}"
            )
        }
    }

    private fun extractStringLabel(labelElement: JsonElement?): String {
        if (labelElement == null || labelElement is JsonNull) return ""
        if (labelElement is JsonPrimitive) {
            return labelElement.content
        }
        if (labelElement is JsonObject) {
            val enLabel = labelElement["en"]
            if (enLabel is JsonPrimitive && enLabel !is JsonNull) {
                return enLabel.content
            }
            for (value in labelElement.values) {
                if (value is JsonPrimitive && value !is JsonNull) {
                    return value.content
                }
            }
        }
        return ""
    }

    internal fun validateConfigStructure(config: ScoutingConfig) {
        val seenIds = mutableSetOf<String>()
        for (field in config.fields) {
            val id = field.id.trim()
            if (id.isEmpty()) {
                throw IllegalArgumentException("Config field id cannot be blank.")
            }
            if (!seenIds.add(id)) {
                throw IllegalArgumentException("Duplicate config field id '$id'.")
            }
            if (field.min != null && field.max != null && field.min > field.max) {
                throw IllegalArgumentException("Field '$id' has min (${field.min}) > max (${field.max}).")
            }
            if (field.step != null && field.step <= 0) {
                throw IllegalArgumentException("Field '$id' has invalid step (${field.step}); must be > 0.")
            }
            if (field.doubleStep != null && field.doubleStep <= 0) {
                throw IllegalArgumentException("Field '$id' has invalid doubleStep (${field.doubleStep}); must be > 0.")
            }
        }
    }

    internal fun normalizeConfigJson(text: String): String {
        val element = JsonSupport.json.parseToJsonElement(text)
        val obj = element as? JsonObject ?: return text
        val fields = obj["fields"] as? JsonArray ?: return text
        var anyFieldChanged = false
        val normalizedFields = fields.map { fieldElement ->
            val fieldObj = fieldElement as? JsonObject ?: return@map fieldElement

            val originalLabel = fieldObj["label"]
            val normalizedLabelStr = extractStringLabel(originalLabel)
            val labelChanged = originalLabel !is JsonPrimitive || originalLabel is JsonNull || originalLabel.content != normalizedLabelStr

            // Phase migration: general or blank -> teleop (leave null/absent alone)
            val phaseElem = fieldObj["phase"] as? JsonPrimitive
            val originalPhase = if (phaseElem != null && phaseElem !is JsonNull) phaseElem.content else null
            var phaseChanged = false
            var finalPhase = originalPhase
            if (originalPhase != null && (originalPhase.equals("general", ignoreCase = true) || originalPhase.isBlank())) {
                finalPhase = "teleop"
                phaseChanged = true
            }

            val options = fieldObj["options"] as? JsonArray
            var optionsChanged = false
            val transformedOptions = options?.map { option ->
                when (option) {
                    is JsonPrimitive -> {
                        if (option is JsonNull) return@map option
                        optionsChanged = true
                        val value = option.content
                        JsonObject(
                            mapOf(
                                "label" to JsonPrimitive(value),
                                "value" to JsonPrimitive(value),
                                "points" to JsonPrimitive(0)
                            )
                        )
                    }
                    is JsonObject -> {
                        val originalOptLabel = option["label"]
                        val normalizedOptLabelStr = extractStringLabel(originalOptLabel)
                        val optLabelChanged = originalOptLabel !is JsonPrimitive || originalOptLabel is JsonNull || originalOptLabel.content != normalizedOptLabelStr

                        val valPrim = option["value"] as? JsonPrimitive
                        val value = if (valPrim != null && valPrim !is JsonNull) valPrim.content else null
                        val ptsPrim = option["points"] as? JsonPrimitive
                        val pointsRaw = if (ptsPrim != null && ptsPrim !is JsonNull) ptsPrim.content else null
                        val points = pointsRaw?.toDoubleOrNull() ?: 0.0

                        val finalLabel = if (normalizedOptLabelStr.isNotEmpty()) normalizedOptLabelStr else (value ?: "")
                        val finalValue = value ?: normalizedOptLabelStr

                        val needsUpdate = optLabelChanged || value == null || option["points"] == null || option["points"] is JsonNull
                        if (needsUpdate) {
                            optionsChanged = true
                        }
                        JsonObject(
                            option + mapOf(
                                "label" to JsonPrimitive(finalLabel),
                                "value" to JsonPrimitive(finalValue),
                                "points" to JsonPrimitive(points)
                            )
                        )
                    }
                    else -> option
                }
            }

            val fieldChanged = labelChanged || optionsChanged || phaseChanged
            if (fieldChanged) {
                anyFieldChanged = true
                val updatedFieldMap = fieldObj.toMutableMap()
                updatedFieldMap["label"] = JsonPrimitive(normalizedLabelStr)
                if (finalPhase != null) {
                    updatedFieldMap["phase"] = JsonPrimitive(finalPhase)
                }
                if (transformedOptions != null) {
                    updatedFieldMap["options"] = JsonArray(transformedOptions)
                }
                JsonObject(updatedFieldMap)
            } else {
                fieldElement
            }
        }

        if (!anyFieldChanged) {
            return text
        }

        val normalized = JsonObject(obj + ("fields" to JsonArray(normalizedFields)))
        return JsonSupport.json.encodeToString(JsonElement.serializer(), normalized)
    }
}
