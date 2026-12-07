package com.obsidianscout.scouting

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Pure parts of #14 (my stats), #17 (photo history), #28 (double-scout merge), #52 (comments) and #76 (device warnings). */
class SelectedFeaturesScoutingTest {

    // ---- #76 device thresholds
    @Test fun `no warning above thresholds`() = assertNull(DeviceStatusService.warningFor(80, false, 4000))

    @Test fun `battery warn and urgent`() {
        assertEquals("warn", DeviceStatusService.warningFor(20, false, null)!!.level)
        assertEquals("urgent", DeviceStatusService.warningFor(10, false, null)!!.level)
        assertEquals("battery", DeviceStatusService.warningFor(15, null, null)!!.kind)
    }

    @Test fun `no battery warning while charging`() = assertNull(DeviceStatusService.warningFor(5, true, null))

    @Test fun `storage warns below limits and urgent beats battery warn`() {
        assertEquals(DeviceWarning("storage", "warn"), DeviceStatusService.warningFor(null, null, 499))
        assertNull(DeviceStatusService.warningFor(null, null, 500))
        assertEquals(DeviceWarning("storage", "urgent"), DeviceStatusService.warningFor(18, false, 100))
        assertEquals(DeviceWarning("battery", "urgent"), DeviceStatusService.warningFor(9, false, 100))
    }

    // ---- #17 photo detection
    @Test fun `image values`() {
        assertTrue(PhotoHistoryService.isImageValue("/api/blobs/0123abcd-0123-4567-89ab-0123456789ab"))
        assertTrue(PhotoHistoryService.isImageValue("data:image/jpeg;base64,AAAA"))
        assertFalse(PhotoHistoryService.isImageValue("/api/blobs/../etc/passwd"))
        assertFalse(PhotoHistoryService.isImageValue("data:text/html;base64,AAAA"))
        assertFalse(PhotoHistoryService.isImageValue("hello"))
    }

    @Test fun `images found in lists and objects`() {
        val a = "data:image/png;base64,AAAA"
        val b = "/api/blobs/0123abcd-0123-4567-89ab-0123456789ab"
        val v = JsonArray(listOf(JsonPrimitive(a), buildJsonObject { put("src", b) }, JsonPrimitive("note")))
        assertEquals(listOf(a, b), PhotoHistoryService.imagesIn(v))
        assertEquals(emptyList(), PhotoHistoryService.imagesIn(JsonPrimitive(3)))
    }

    // ---- #14 my stats streak
    @Test fun `streak counts back from the latest played assignment`() {
        val f = listOf(
            MyStatsService.AssignmentFacts("COMPLETED", true, 1),
            MyStatsService.AssignmentFacts("PENDING", true, 2),
            MyStatsService.AssignmentFacts("COMPLETED", true, 3),
            MyStatsService.AssignmentFacts("COMPLETED", true, 4),
            MyStatsService.AssignmentFacts("PENDING", false, 5) // not played yet: neither missed nor breaking the streak
        )
        val s = MyStatsService.summarize(f)
        assertEquals(5, s.total)
        assertEquals(3, s.completed)
        assertEquals(1, s.missed)
        assertEquals(2, s.streak)
    }

    // ---- #52 comment cleaning
    @Test fun `comment body is trimmed, stripped and capped`() {
        assertEquals("hi there", PickListCommentService.clean("  hi\u0000 there\u0007 "))
        assertEquals(PickListCommentService.MAX_BODY, PickListCommentService.clean("x".repeat(900)).length)
        assertEquals("line1\nline2", PickListCommentService.clean("line1\nline2"))
    }

    // ---- #28 merge rules
    @Test fun `numbers average, yes wins, choices by majority with earliest on a tie`() {
        assertEquals(5.0, DoubleScoutService.mergeValues(listOf(JsonPrimitive(4), JsonPrimitive(6)))!!.jsonPrimitive.double)
        assertEquals(JsonPrimitive(true), DoubleScoutService.mergeValues(listOf(JsonPrimitive(false), JsonPrimitive(true))))
        assertEquals(JsonPrimitive("L2"), DoubleScoutService.mergeValues(listOf(JsonPrimitive("L2"), JsonPrimitive("L3"))))
        assertEquals(JsonPrimitive("L3"), DoubleScoutService.mergeValues(listOf(JsonPrimitive("L2"), JsonPrimitive("L3"), JsonPrimitive("L3"))))
        assertEquals(7.0, DoubleScoutService.mergeValues(listOf(null, JsonPrimitive(7)))!!.jsonPrimitive.double)
        assertNull(DoubleScoutService.mergeValues(listOf(null, null)))
    }

    @Test fun `merge keeps identity keys from the oldest entry`() {
        val a = buildJsonObject { put("scouterName", "A"); put("auto", 2); put("climb", "L1") }
        val b = buildJsonObject { put("scouterName", "B"); put("auto", 4); put("climb", "L1") }
        val m = DoubleScoutService.mergeData(listOf(a, b))
        assertEquals("A", m["scouterName"]!!.jsonPrimitive.content)
        assertEquals(3.0, m["auto"]!!.jsonPrimitive.double)
        assertEquals("L1", m["climb"]!!.jsonPrimitive.content)
    }

    private fun entry(id: String, owner: Int, auto: Int, createdAt: String) = ScoutingEntryRecord(
        id = id, ownerTeamNumber = owner, targetTeamNumber = 254, eventKey = "2026txhou", matchKey = "2026txhou_qm1",
        matchNumber = 1, data = buildJsonObject { put("auto", auto) }, createdAt = createdAt
    )

    @Test fun `merge combines only our own team's entries and leaves partners' alone`() {
        val ours1 = entry("o1", 1, 2, "2026-03-01T10:00:00Z")
        val ours2 = entry("o2", 1, 4, "2026-03-01T10:01:00Z")
        val partner = entry("p1", 2, 10, "2026-03-01T09:59:00Z")
        val out = DoubleScoutService.merge(listOf(ours1, ours2, partner), 1, emptyMap())
        assertEquals(2, out.size)
        val partnerOut = out.single { it.ownerTeamNumber == 2 }
        assertEquals(10.0, partnerOut.data["auto"]!!.jsonPrimitive.double)
        val oursOut = out.single { it.ownerTeamNumber == 1 }
        assertEquals("o1", oursOut.id)
        assertEquals(3.0, oursOut.data["auto"]!!.jsonPrimitive.double)
    }

    @Test fun `our entry and a partner's for the same robot-match are not averaged`() {
        val ours = entry("o1", 1, 2, "2026-03-01T10:00:00Z")
        val partner = entry("p1", 2, 10, "2026-03-01T09:00:00Z")
        val out = DoubleScoutService.merge(listOf(ours, partner), 1, emptyMap())
        assertEquals(setOf("o1", "p1"), out.map { it.id }.toSet())
        // The existing tie-break then still prefers our own entry.
        assertEquals("o1", ScoutingService.resolveEntriesList(out, 1, all = false).single().id)
    }

    @Test fun `diffs ignore identity keys and compare photos by presence`() {
        val a = buildJsonObject { put("scouterName", "A"); put("auto", 2); put("photo", "data:image/png;base64,AAAA") }
        val b = buildJsonObject { put("scouterName", "B"); put("auto", 2); put("photo", "data:image/png;base64,BBBB") }
        assertTrue(DoubleScoutService.diffs(listOf(a, b)).isEmpty())
        val c = buildJsonObject { put("auto", 5) }
        assertEquals(listOf("auto", "photo"), DoubleScoutService.diffs(listOf(a, c)).map { it.key })
    }
}
