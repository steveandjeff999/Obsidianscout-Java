@file:OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)

package com.obsidianscout.analytics

import com.obsidianscout.integrations.TeamCacheOverrideService
import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.AnalyticsWidget
import com.obsidianscout.config.ConfigService
import com.obsidianscout.config.ScoutingConfig
import com.obsidianscout.config.ScoutingField
import com.obsidianscout.db.ApiTeams
import com.obsidianscout.db.readTransaction
import com.obsidianscout.scouting.ScoutingEntryRecord
import com.obsidianscout.scouting.ScoutingService
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.jdbc.andWhere
import org.jetbrains.exposed.v1.jdbc.selectAll
import java.time.Instant

@Serializable
data class AnalyticsSeriesPoint(
    val label: String,
    val value: Double
)

@Serializable
data class AnalyticsWidgetResult(
    val id: String,
    val title: String,
    val type: String,
    val value: Double? = null,
    val series: List<AnalyticsSeriesPoint> = emptyList()
)

@Serializable
data class AnalyticsResponse(
    val generatedAt: String,
    val widgets: List<AnalyticsWidgetResult>
)

@Serializable
data class TeamComparisonMetric(
    val id: String,
    val title: String,
    val phase: String = "overview",
    val type: String = "number",
    val unit: String? = null,
    val pointsPer: Double? = null
)

@Serializable
data class TeamComparisonData(
    val teamNumber: Int,
    val nickname: String? = null,
    val matchesScouted: Int = 0,
    val epa: Double? = null,
    @kotlinx.serialization.json.JsonNames("exp")
    val xP: Double? = null,
    val opr: Double? = null,
    val avgTotalPoints: Double = 0.0,
    val avgAutoPoints: Double = 0.0,
    val avgTeleopPoints: Double = 0.0,
    val avgEndgamePoints: Double = 0.0,
    val maxPoints: Double = 0.0,
    val metrics: Map<String, Double> = emptyMap(),
    val metricSeries: Map<String, List<AnalyticsSeriesPoint>> = emptyMap(),
    val widgets: List<AnalyticsWidgetResult> = emptyList()
)

@Serializable
data class TeamComparisonResponse(
    val eventKey: String? = null,
    val metricDefinitions: List<TeamComparisonMetric> = emptyList(),
    val teams: Map<String, TeamComparisonData> = emptyMap(),
    /** "scouted" (scouting averages) or "match13" ([Match13Compare]). */
    val source: String = "scouted",
    /** Why there is nothing to compare, when that is the case. */
    val note: String? = null
)

object AnalyticsService {
    fun mergePrescoutEntries(
        currentEventEntries: List<ScoutingEntryRecord>,
        prescoutEntries: List<ScoutingEntryRecord>,
        currentEventKey: String,
        forceUsePrescout: Boolean = false
    ): List<ScoutingEntryRecord> {
        val targetEventKey = currentEventKey.trim()
        val filteredCurrent = if (targetEventKey.isNotBlank()) {
            currentEventEntries.filter { it.eventKey.equals(targetEventKey, ignoreCase = true) && !it.isPrescout }
        } else {
            currentEventEntries.filter { !it.isPrescout }
        }
        val groupedCurrent = filteredCurrent.groupBy { it.targetTeamNumber }
        val groupedPrescout = prescoutEntries.filter { it.isPrescout }.groupBy { it.targetTeamNumber }
        
        val result = filteredCurrent.toMutableList()
        groupedPrescout.forEach { (teamNumber, pEntries) ->
            val currentCount = groupedCurrent[teamNumber]?.size ?: 0
            if (forceUsePrescout || currentCount < 3) {
                result.addAll(pEntries)
            }
        }
        return result
    }

    fun compareTeams(session: UserSession, teamNumbers: List<Int>, eventKeyParam: String?): TeamComparisonResponse {
        val statboticsOn = com.obsidianscout.config.FeatureFlags.statboticsOn(session.teamNumber, session.program)
        val config = ConfigService.getConfig(session.teamNumber, session.program)
        val eventKey = eventKeyParam?.trim()?.ifBlank { null }
        val recencyBias = com.obsidianscout.scouting.AllianceService
            .getEffectiveSettings(session.teamNumber, session.program).recencyBias
        
        // #28: one record per robot per match while double_scout_merge is on (no change otherwise).
        val allEntries = com.obsidianscout.scouting.DoubleScoutService.mergeForAnalytics(
            ScoutingService.listEntries(session, includePrescout = true, all = true), session)
        
        val teamInfoMap = readTransaction {
            val query = ApiTeams.selectAll().where { ApiTeams.teamNumber inList teamNumbers }
            if (eventKey != null) {
                query.andWhere { ApiTeams.eventKey eq eventKey.lowercase() }
            }
            TeamCacheOverrideService.patchTeamRows(query.toList(), session.teamNumber, session.program).associateBy { it[ApiTeams.teamNumber] }
        }

        val teamDataMap = mutableMapOf<String, TeamComparisonData>()

        for (teamNum in teamNumbers) {
            val allTeamEntries = allEntries.filter { it.targetTeamNumber == teamNum }
            val eventEntries = if (eventKey != null) {
                allTeamEntries.filter { it.eventKey?.equals(eventKey, ignoreCase = true) == true && !it.isPrescout }
            } else {
                allTeamEntries.filter { !it.isPrescout }
            }
            val prescoutEntries = allTeamEntries.filter { it.isPrescout }

            val entries = if (eventKey == null || eventEntries.size < 3) {
                eventEntries + prescoutEntries
            } else {
                eventEntries
            }

            val count = entries.size
            val weights = RecencyWeighting.weights(entries, recencyBias)
            // Weighted mean over the entries that have a value; weights stay tied to their entry.
            fun weightedMean(value: (ScoutingEntryRecord) -> Double?): Double? {
                var sum = 0.0
                var totalWeight = 0.0
                entries.forEachIndexed { i, entry ->
                    val v = value(entry) ?: return@forEachIndexed
                    sum += v * weights[i]
                    totalWeight += weights[i]
                }
                return if (totalWeight > 0.0) sum / totalWeight else null
            }
            val avgTotal = weightedMean { scoreEntry(config, it) } ?: 0.0
            val maxTotal = if (count > 0) entries.maxOf { scoreEntry(config, it) } else 0.0
            
            val autoFields = mutableListOf<ScoutingField>()
            val endgameFields = mutableListOf<ScoutingField>()
            val teleopFields = mutableListOf<ScoutingField>()
            config.fields.forEach { f ->
                val p = f.phase?.lowercase()?.trim() ?: "teleop"
                when {
                    p.contains("auto") -> autoFields.add(f)
                    p.contains("end") || p.contains("climb") -> endgameFields.add(f)
                    p.contains("prematch") || p.contains("postmatch") -> { /* not counted as teleop points */ }
                    else -> teleopFields.add(f)
                }
            }

            val avgAuto = weightedMean { e -> autoFields.sumOf { fieldScore(it, e.data[it.id]) } } ?: 0.0
            val avgEndgame = weightedMean { e -> endgameFields.sumOf { fieldScore(it, e.data[it.id]) } } ?: 0.0
            val avgTeleop = weightedMean { e -> teleopFields.sumOf { fieldScore(it, e.data[it.id]) } } ?: 0.0

            val metrics = mutableMapOf<String, Double>()
            val metricSeries = mutableMapOf<String, List<AnalyticsSeriesPoint>>()

            metrics["avg_total"] = avgTotal
            metrics["avg_auto"] = avgAuto
            metrics["avg_teleop"] = avgTeleop
            metrics["avg_endgame"] = avgEndgame
            metrics["max_points"] = maxTotal
            metrics["matches_scouted"] = count.toDouble()

            config.fields.forEach { field ->
                val fType = field.type.lowercase()
                if (fType in listOf("label", "divider", "section", "header")) return@forEach
                if (fType in listOf("counter", "number", "slider", "rating", "timer")) {
                    metrics[field.id] = weightedMean { readNumber(it.data[field.id]) } ?: 0.0
                } else if (fType in listOf("checkbox", "toggle", "boolean")) {
                    val share = weightedMean { e -> readBoolean(e.data[field.id])?.let { if (it) 1.0 else 0.0 } }
                    metrics[field.id] = (share ?: 0.0) * 100.0
                } else if (fType in listOf("select", "radio")) {
                    val counts = mutableMapOf<String, Int>()
                    entries.forEach { e ->
                        val raw = readLabel(e.data[field.id]) ?: return@forEach
                        val optLabel = field.options.firstOrNull { it.value == raw || it.label == raw }?.label ?: raw
                        counts[optLabel] = (counts[optLabel] ?: 0) + 1
                    }
                    metricSeries[field.id] = counts.entries
                        .sortedByDescending { it.value }
                        .map { AnalyticsSeriesPoint(it.key, it.value.toDouble()) }
                }
            }

            val teamRow = teamInfoMap[teamNum]
            val nickname = teamRow?.get(ApiTeams.nickname) ?: teamRow?.get(ApiTeams.name)
            val epa = if (statboticsOn) teamRow?.get(ApiTeams.epa) else null
            val xP = teamRow?.get(ApiTeams.match13xP)
            val opr = teamRow?.get(ApiTeams.opr)
            if (epa != null) metrics["epa"] = epa
            if (xP != null) metrics["xP"] = xP
            if (opr != null) metrics["opr"] = opr

            val customWidgets = generate(config, entries).widgets

            teamDataMap[teamNum.toString()] = TeamComparisonData(
                teamNumber = teamNum,
                nickname = nickname,
                matchesScouted = count,
                epa = epa,
                xP = xP,
                opr = opr,
                avgTotalPoints = avgTotal,
                avgAutoPoints = avgAuto,
                avgTeleopPoints = avgTeleop,
                avgEndgamePoints = avgEndgame,
                maxPoints = maxTotal,
                metrics = metrics,
                metricSeries = metricSeries,
                widgets = customWidgets
            )
        }

        val metricDefs = mutableListOf<TeamComparisonMetric>()
        metricDefs.add(TeamComparisonMetric("avg_total", "Average Total Points", "overview", "number", "pts", 1.0))
        metricDefs.add(TeamComparisonMetric("avg_auto", "Auto Points (Avg)", "overview", "number", "pts"))
        metricDefs.add(TeamComparisonMetric("avg_teleop", "Teleop Points (Avg)", "overview", "number", "pts"))
        metricDefs.add(TeamComparisonMetric("avg_endgame", "Endgame Points (Avg)", "overview", "number", "pts"))
        metricDefs.add(TeamComparisonMetric("max_points", "Max Match Points", "overview", "number", "pts"))
        metricDefs.add(TeamComparisonMetric("matches_scouted", "Matches Scouted", "overview", "number", "matches"))
        if (statboticsOn) metricDefs.add(TeamComparisonMetric("epa", "Statbotics EPA", "overview", "number", "EPA"))
        metricDefs.add(TeamComparisonMetric("xP", "Match 13 xP", "overview", "number", "xP"))
        metricDefs.add(TeamComparisonMetric("opr", "TBA OPR", "overview", "number", "OPR"))

        config.fields.forEach { field ->
            val fType = field.type.lowercase()
            if (fType in listOf("label", "divider", "section", "header", "text", "textarea", "image", "static_text", "info")) return@forEach
            val phase = field.phase?.lowercase() ?: "teleop"
            val displayType = if (fType in listOf("checkbox", "toggle", "boolean")) "percentage"
            else if (fType in listOf("select", "radio", "multiselect")) "bar"
            else "number"
            val unit = if (displayType == "percentage") "%" else (if (field.pointsPer != null && field.pointsPer > 0) "${field.pointsPer} pts" else null)
            metricDefs.add(
                TeamComparisonMetric(
                    id = field.id,
                    title = field.label.ifBlank { field.id },
                    phase = phase,
                    type = displayType,
                    unit = unit,
                    pointsPer = field.pointsPer
                )
            )
        }

        config.analytics.forEach { w ->
            metricDefs.add(
                TeamComparisonMetric(
                    id = "custom_${w.id}",
                    title = w.title,
                    phase = "custom",
                    type = w.type.lowercase()
                )
            )
        }

        return TeamComparisonResponse(
            eventKey = eventKey,
            metricDefinitions = metricDefs,
            teams = teamDataMap
        )
    }

    fun generateDefaultWidgets(config: ScoutingConfig): List<AnalyticsWidget> {
        val widgets = mutableListOf<AnalyticsWidget>()
        widgets.add(AnalyticsWidget(id = "entryCount", title = "Entries Collected", type = "count"))
        widgets.add(AnalyticsWidget(id = "avgScore", title = "Average Score", type = "score_avg"))
        widgets.add(AnalyticsWidget(id = "totalScore", title = "Total Points", type = "score_total"))

        config.fields.forEach { field ->
            val fieldType = field.type.lowercase()
            if (fieldType == "section" || fieldType == "header" || fieldType == "label" || fieldType == "spacer") {
                return@forEach
            }
            val titleLabel = field.label.ifBlank { field.id }
            when (fieldType) {
                "counter", "number", "rating", "slider", "range" -> {
                    widgets.add(AnalyticsWidget(id = "avg_${field.id}", title = "Avg $titleLabel", type = "avg", fieldId = field.id))
                    if (fieldType == "counter" || field.pointsPer != null) {
                        widgets.add(AnalyticsWidget(id = "sum_${field.id}", title = "Total $titleLabel", type = "sum", fieldId = field.id))
                    }
                }
                "timer" -> {
                    widgets.add(AnalyticsWidget(id = "avg_${field.id}", title = "Avg $titleLabel (s)", type = "avg", fieldId = field.id))
                }
                "checkbox", "toggle", "boolean" -> {
                    widgets.add(AnalyticsWidget(id = "rate_${field.id}", title = "$titleLabel Rate", type = "rate", fieldId = field.id))
                }
                "select", "radio", "multiselect" -> {
                    widgets.add(AnalyticsWidget(id = "bar_${field.id}", title = "$titleLabel Breakdown", type = "bar", fieldId = field.id))
                }
            }
        }
        return widgets
    }

    fun generate(config: ScoutingConfig, entries: List<ScoutingEntryRecord>): AnalyticsResponse {
        val widgetsToProcess = if (config.analytics.isNotEmpty()) {
            config.analytics
        } else {
            generateDefaultWidgets(config)
        }
        val widgets = widgetsToProcess.map { widget ->
            when (widget.type.lowercase()) {
                "count" -> widgetResult(widget, value = entries.size.toDouble())
                "avg" -> widgetResult(widget, value = average(widget, entries))
                "sum" -> widgetResult(widget, value = sum(widget, entries))
                "min" -> widgetResult(widget, value = min(widget, entries))
                "max" -> widgetResult(widget, value = max(widget, entries))
                "rate", "pct", "percentage" -> widgetResult(widget, value = rate(widget, entries))
                "bar" -> widgetResult(widget, series = barSeries(config, widget, entries))
                "score_total" -> widgetResult(widget, value = totalScore(config, entries))
                "score_avg" -> widgetResult(widget, value = averageScore(config, entries))
                else -> widgetResult(widget, value = 0.0)
            }
        }
        return AnalyticsResponse(
            generatedAt = Instant.now().toString(),
            widgets = widgets
        )
    }

    private fun average(widget: AnalyticsWidget, entries: List<ScoutingEntryRecord>): Double {
        val values = collectNumbers(widget, entries)
        return if (values.isEmpty()) 0.0 else values.average()
    }

    private fun sum(widget: AnalyticsWidget, entries: List<ScoutingEntryRecord>): Double {
        val values = collectNumbers(widget, entries)
        return values.sum()
    }

    private fun min(widget: AnalyticsWidget, entries: List<ScoutingEntryRecord>): Double {
        val values = collectNumbers(widget, entries)
        return if (values.isEmpty()) 0.0 else values.minOrNull() ?: 0.0
    }

    private fun max(widget: AnalyticsWidget, entries: List<ScoutingEntryRecord>): Double {
        val values = collectNumbers(widget, entries)
        return if (values.isEmpty()) 0.0 else values.maxOrNull() ?: 0.0
    }

    private fun rate(widget: AnalyticsWidget, entries: List<ScoutingEntryRecord>): Double {
        if (entries.isEmpty()) return 0.0
        val values = collectNumbers(widget, entries)
        return if (values.isEmpty()) 0.0 else (values.sum() / entries.size) * 100.0
    }

    private fun collectNumbers(widget: AnalyticsWidget, entries: List<ScoutingEntryRecord>): List<Double> {
        val fieldId = widget.fieldId ?: return emptyList()
        return entries.mapNotNull { entry ->
            val el = entry.data[fieldId]
            readNumber(el) ?: readBoolean(el)?.let { if (it) 1.0 else 0.0 }
        }
    }

    private fun barSeries(config: ScoutingConfig, widget: AnalyticsWidget, entries: List<ScoutingEntryRecord>): List<AnalyticsSeriesPoint> {
        val fieldId = widget.fieldId ?: return emptyList()
        val field = config.fields.firstOrNull { it.id == fieldId }
        val counts = mutableMapOf<String, Int>()

        field?.options?.forEach { opt ->
            val label = opt.label.ifBlank { opt.value }
            counts[label] = 0
        }

        entries.forEach { entry ->
            val raw = readLabel(entry.data[fieldId]) ?: return@forEach
            val label = field?.options?.firstOrNull { it.value == raw || it.label == raw }?.let { it.label.ifBlank { it.value } } ?: raw
            counts[label] = (counts[label] ?: 0) + 1
        }
        return counts.entries
            .filter { (field?.options?.isNotEmpty() == true) || it.value > 0 }
            .sortedByDescending { it.value }
            .map { AnalyticsSeriesPoint(it.key, it.value.toDouble()) }
    }

    private fun widgetResult(
        widget: AnalyticsWidget,
        value: Double? = null,
        series: List<AnalyticsSeriesPoint> = emptyList()
    ): AnalyticsWidgetResult {
        return AnalyticsWidgetResult(
            id = widget.id,
            title = widget.title,
            type = widget.type.lowercase(),
            value = value,
            series = series
        )
    }

    private fun readLabel(element: JsonElement?): String? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is kotlinx.serialization.json.JsonNull) return null
        return primitive.content
    }

    private fun readNumber(element: JsonElement?): Double? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is kotlinx.serialization.json.JsonNull) return null
        return primitive.content.toDoubleOrNull() ?: primitive.content.toIntOrNull()?.toDouble()
    }

    private fun readBoolean(element: JsonElement?): Boolean? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is kotlinx.serialization.json.JsonNull) return null
        return when (primitive.content.lowercase()) {
            "true" -> true
            "false" -> false
            else -> null
        }
    }

    private fun totalScore(config: ScoutingConfig, entries: List<ScoutingEntryRecord>): Double {
        return entries.sumOf { entry -> scoreEntry(config, entry) }
    }

    private fun averageScore(config: ScoutingConfig, entries: List<ScoutingEntryRecord>): Double {
        if (entries.isEmpty()) {
            return 0.0
        }
        return totalScore(config, entries) / entries.size
    }

    fun scoreEntry(config: ScoutingConfig, entry: ScoutingEntryRecord): Double {
        return config.fields.sumOf { field -> fieldScore(field, entry.data[field.id]) }
    }

    fun fieldScore(field: ScoutingField, element: JsonElement?): Double {
        if (element == null || element is kotlinx.serialization.json.JsonNull) {
            return 0.0
        }
        return when (field.type.lowercase()) {
            "counter", "number", "rating", "slider", "range", "timer" -> {
                val value = readNumber(element) ?: return 0.0
                (field.pointsPer ?: 0.0) * value
            }
            "checkbox", "toggle", "boolean" -> {
                val enabled = readBoolean(element) ?: false
                if (enabled) field.pointsPer ?: 0.0 else 0.0
            }
            "select", "radio" -> {
                val label = readLabel(element) ?: return 0.0
                val option = field.options.firstOrNull { it.value == label || it.label == label }
                option?.points ?: 0.0
            }
            "multiselect" -> {
                val arr = element as? kotlinx.serialization.json.JsonArray ?: return 0.0
                arr.sumOf { item ->
                    val label = readLabel(item) ?: return@sumOf 0.0
                    val option = field.options.firstOrNull { it.value == label || it.label == label }
                    option?.points ?: 0.0
                }
            }
            else -> 0.0
        }
    }
}
