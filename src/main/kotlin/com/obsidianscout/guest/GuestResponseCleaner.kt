package com.obsidianscout.guest

import com.obsidianscout.config.JsonSupport
import com.obsidianscout.config.ScoutingField
import com.obsidianscout.publicdata.PublicDataService
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Cleans everything a guest reads: no credentials, scout names, typed text or photos. Stricter than the public data
 * view, which only hides text that looks like notes.
 */
object GuestResponseCleaner {
    private val CONFIG_PATHS = mapOf("config" to GuestForm.MATCH, "pit-config" to GuestForm.PIT, "qual-config" to GuestForm.QUAL)
    private val ENTRY_KEYS = setOf("eventKey", "targetTeamNumber", "matchKey", "matchNumber", "type", "robotRoles")
    /** Properties that say which field an object is about, as in `{"fieldId": "notes", "values": [...]}`. */
    private val FIELD_REFERENCES = setOf("fieldId", "field", "id", "key", "metric")
    /** The custom analytics dataset has every key of an entry's answers with its form in front: `match_story`. */
    private val ANSWER_PREFIXES = listOf("match_", "pit_", "qual_")

    private fun withoutPrefix(key: String): String? = ANSWER_PREFIXES.firstOrNull { key.startsWith(it) }?.let { key.removePrefix(it) }

    fun clean(path: String, body: JsonElement, guest: GuestContext): JsonElement {
        val withoutSecrets = PublicDataService.sanitize(body, includeNotes = false, freeTextIds = emptySet())
        CONFIG_PATHS[path]?.let { return markFields(withoutSecrets, guest, it) }
        val fields = GuestForm.ALL.flatMap { GuestLinkService.configFor(it, guest.teamNumber, guest.program).fields }.filter { GuestFields.isInput(it) }.groupBy { it.id }
        val charts = GuestLinkService.configFor(GuestForm.MATCH, guest.teamNumber, guest.program).analytics.groupBy({ it.id }, { it.fieldId })
        return Cleaner(fields, charts).clean(withoutSecrets)
    }

    /** Tells the website and the app which fields to grey out, so neither keeps its own list of field types. */
    private fun markFields(config: JsonElement, guest: GuestContext, form: String): JsonElement {
        val obj = config as? JsonObject ?: return config
        val open = GuestLinkService.configFor(form, guest.teamNumber, guest.program).fields
            .filter { GuestFields.canAnswer(it, guest.excludedFields[form].orEmpty()) }.map { it.id }.toSet()
        val fields = (obj["fields"] as? JsonArray)?.map { f ->
            val field = f as? JsonObject ?: return@map f
            JsonObject(field + ("guestAllowed" to JsonPrimitive((field["id"] as? JsonPrimitive)?.contentOrNull in open)))
        } ?: return config
        return JsonObject(obj + ("fields" to JsonArray(fields)))
    }

    private class Cleaner(private val fields: Map<String, List<ScoutingField>>, private val charts: Map<String, List<String?>>) {
        private val blocked = fields.filterValues { list -> list.none { GuestFields.canAnswer(it, emptySet()) } }.keys

        fun clean(element: JsonElement): JsonElement = when (element) {
            is JsonObject -> JsonObject(element.mapNotNull { (key, value) ->
                when {
                    key == "data" && value is JsonObject -> key to answers(value)
                    key.equals("dataJson", ignoreCase = true) && value is JsonPrimitive && value.isString -> key to JsonPrimitive(
                        (runCatching { JsonSupport.json.parseToJsonElement(value.content) }.getOrNull() as? JsonObject)?.let { answers(it).toString() } ?: "{}"
                    )
                    // A field's own id may start the same way; that is handled below like any other.
                    key !in fields && withoutPrefix(key) != null -> withoutPrefix(key)!!.let { id ->
                        if (id in ENTRY_KEYS) value else answer(id, value)
                    }?.let { key to it }
                    key in blocked -> null
                    key == "series" && value is JsonArray -> key to chartPoints(value, charts[(element["id"] as? JsonPrimitive)?.contentOrNull].orEmpty())
                    key == "metricSeries" && value is JsonObject -> key to JsonObject(value.filterKeys { it !in blocked }.mapValues { (id, points) -> (points as? JsonArray)?.let { chartPoints(it, listOf(id)) } ?: clean(points) })
                    key in fields && value is JsonPrimitive && value.isString -> answer(key, value)?.let { key to it }
                    else -> key to clean(value)
                }
            }.toMap())
            is JsonArray -> JsonArray(element.filterNot { isAboutBlockedField(it) }.map { clean(it) })
            is JsonPrimitive -> if (element.isString && isPhoto(element.content)) JsonPrimitive("") else element
        }

        private fun isAboutBlockedField(element: JsonElement): Boolean =
            element is JsonObject && FIELD_REFERENCES.any { ref ->
                val id = (element[ref] as? JsonPrimitive)?.contentOrNull ?: return@any false
                id in blocked || (id !in fields && withoutPrefix(id) in blocked)
            }

        private fun answer(id: String, value: JsonElement): JsonElement? =
            fields[id].orEmpty().filter { GuestFields.canAnswer(it, emptySet()) }.firstNotNullOfOrNull { GuestFields.answer(it, value) }

        private fun answers(data: JsonObject): JsonObject = JsonObject(data.mapNotNull { (key, value) ->
            if (key in ENTRY_KEYS) key to value else answer(key, value)?.let { key to it }
        }.toMap())

        /**
         * A chart's labels are the answers it counts, so they stay only when its field is one a guest may answer and the
         * label is one of its choices, or a number or yes/no where it has none. Any other could be typed text and is
         * blanked, with its count kept.
         */
        private fun chartPoints(points: JsonArray, fieldIds: List<String?>): JsonArray {
            val counted = fieldIds.map { id -> fields[id].orEmpty() }
            val open = counted.isNotEmpty() && counted.all { list -> list.isNotEmpty() && list.all { GuestFields.canAnswer(it, emptySet()) } }
            val options = counted.flatten().flatMap { it.options }.flatMap { listOf(it.label, it.value) }.toSet()
            return JsonArray(points.map { point ->
                val label = ((point as? JsonObject)?.get("label") as? JsonPrimitive)?.contentOrNull ?: return@map clean(point)
                val safe = open && if (options.isNotEmpty()) label in options else label.toDoubleOrNull() != null || label.toBooleanStrictOrNull() != null
                if (safe) point else JsonObject(point + ("label" to JsonPrimitive("")))
            })
        }

        private fun isPhoto(text: String) = text.startsWith("data:") || text.contains("/api/blobs/")
    }
}
