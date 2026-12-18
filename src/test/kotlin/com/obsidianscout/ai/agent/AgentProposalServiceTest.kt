package com.obsidianscout.ai.agent

import com.obsidianscout.auth.ApiException
import com.obsidianscout.auth.UserRole
import com.obsidianscout.auth.UserSession
import com.obsidianscout.config.DatabaseConfig
import com.obsidianscout.config.FeatureFlagUpdateRequest
import com.obsidianscout.config.FeatureFlags
import com.obsidianscout.config.SqliteConfig
import com.obsidianscout.db.AgentProposals
import com.obsidianscout.db.ApiMatches
import com.obsidianscout.db.DatabaseFactory
import com.obsidianscout.db.ScoutingAssignments
import com.obsidianscout.db.Users
import com.obsidianscout.integrations.SettingsService
import com.obsidianscout.scouting.MatchChecklistService
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.jetbrains.exposed.v1.core.eq
import org.jetbrains.exposed.v1.jdbc.insert
import org.jetbrains.exposed.v1.jdbc.insertAndGetId
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import org.jetbrains.exposed.v1.jdbc.update
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AgentProposalServiceTest {

    private val testDbFile = File("build/test_agent_proposals_${System.currentTimeMillis()}.db")
    private val event = "2026agt"

    private lateinit var admin: UserSession
    private lateinit var admin2: UserSession
    private lateinit var analyst: UserSession
    private lateinit var scout: UserSession
    private lateinit var custom: UserSession
    private lateinit var otherTeamAdmin: UserSession

    @BeforeTest
    fun setUp() {
        testDbFile.parentFile?.mkdirs()
        if (testDbFile.exists()) testDbFile.delete()
        DatabaseFactory.init(DatabaseConfig(type = "sqlite", sqlite = SqliteConfig(file = testDbFile.path)), runMigration = true, isCockroach = false)
        admin = user("lead", 254, UserRole.ADMIN)
        admin2 = user("mentor", 254, UserRole.ADMIN)
        analyst = user("strat", 254, UserRole.ANALYTICS)
        scout = user("alex", 254, UserRole.SCOUT)
        custom = user("helper", 254, UserRole.CUSTOM)
        otherTeamAdmin = user("rival", 1678, UserRole.ADMIN)
        transaction {
            (1..3).forEach { n ->
                ApiMatches.insert {
                    it[id] = UUID.randomUUID()
                    it[matchKey] = "${event}_qm$n"
                    it[eventKey] = event
                    it[compLevel] = "qm"
                    it[matchNumber] = n
                    // Stored as sync writes it: JSON arrays of team keys.
                    it[redTeams] = """["frc254","frc1","frc2"]"""
                    it[blueTeams] = """["frc3","frc4","frc5"]"""
                    it[dataJson] = "{}"
                    it[updatedAt] = Instant.now()
                }
            }
        }
    }

    @AfterTest
    fun tearDown() {
        DatabaseFactory.close()
        if (testDbFile.exists()) testDbFile.delete()
    }

    private fun user(name: String, team: Int, role: UserRole): UserSession {
        val id = transaction {
            Users.insertAndGetId {
                it[username] = name
                it[passwordHash] = "hash"
                it[teamNumber] = team
                it[program] = "FRC"
                it[Users.role] = role.name
                it[createdAt] = Instant.now()
            }.value.toString()
        }
        return UserSession(id, name, team, "FRC", role, name)
    }

    private fun assignPayload(vararg adds: Pair<UserSession, Pair<Int, Int>>): JsonObject = buildJsonObject {
        put("eventKey", event)
        put("add", buildJsonArray {
            adds.forEach { (who, slot) ->
                add(buildJsonObject {
                    put("assignedUserId", who.userId)
                    put("assignmentType", "MATCH")
                    put("matchKey", "${event}_qm${slot.first}")
                    put("targetTeamNumber", slot.second)
                })
            }
        })
    }

    private fun assignmentCount() = transaction { ScoutingAssignments.selectAll().count() }

    private fun status(e: ApiException) = e.status

    // ------------------------------------------------------------------ the agent has the requester's access

    @Test
    fun accessMirrorsTheRouteGuards() {
        val assignments = AccessRule.AdminOrPage("assignments")
        assertNotNull(AgentAccess.acting(admin, assignments))
        assertNull(AgentAccess.acting(scout, assignments))
        assertNull(AgentAccess.acting(analyst, assignments))
        assertNull(AgentAccess.acting(custom, assignments), "CUSTOM without the page")

        SettingsService.setCustomUserPages(254, "FRC", custom.userId, listOf("assignments"))
        val acting = AgentAccess.acting(custom, assignments)
        assertNotNull(acting, "CUSTOM with the page acts like requireAdminOrPage")
        assertEquals(UserRole.ADMIN, acting.role)

        assertNotNull(AgentAccess.acting(analyst, AccessRule.AnalyticsOrAbove))
        assertNull(AgentAccess.acting(scout, AccessRule.AnalyticsOrAbove))
        assertNull(AgentAccess.acting(admin.copy(publicView = true), AccessRule.AnalyticsOrAbove))
    }

    @Test
    fun aScoutCannotDraftAssignments() {
        val e = assertFailsWith<ApiException> {
            AgentProposalService.create(scout, CreateProposalRequest("assignments", assignPayload(scout to (1 to 254))))
        }
        assertEquals(HttpStatusCode.Forbidden, status(e))
        assertEquals(0, transaction { AgentProposals.selectAll().count() })
        assertFalse(AgentProposalService.kinds(scout).first { it.id == "assignments" }.canDraft)
        assertTrue(AgentProposalService.kinds(admin).first { it.id == "assignments" }.canDraft)
    }

    @Test
    fun draftsAreValidatedAgainstTheTeamAndSchedule() {
        val outsider = assertFailsWith<ApiException> {
            AgentProposalService.create(admin, CreateProposalRequest("assignments", assignPayload(otherTeamAdmin to (1 to 254))))
        }
        assertEquals(HttpStatusCode.BadRequest, status(outsider))
        val notInMatch = assertFailsWith<ApiException> {
            AgentProposalService.create(admin, CreateProposalRequest("assignments", assignPayload(scout to (1 to 9999))))
        }
        assertEquals(HttpStatusCode.BadRequest, status(notInMatch))
        val unknownField = assertFailsWith<ApiException> {
            val p = JsonObject(assignPayload(scout to (1 to 254)) + ("sneaky" to JsonPrimitive(true)))
            AgentProposalService.create(admin, CreateProposalRequest("assignments", p))
        }
        assertEquals(HttpStatusCode.BadRequest, status(unknownField))
    }

    // ------------------------------------------------------------------ lifecycle

    @Test
    fun draftSubmitApproveAppliesOnceWithTheRequestersAccess() {
        SettingsService.setCustomUserPages(254, "FRC", custom.userId, listOf("assignments"))
        val draft = AgentProposalService.create(custom, CreateProposalRequest("assignments", assignPayload(scout to (1 to 254), scout to (2 to 1)), rationale = "Fill Q1 and Q2"))
        assertEquals("draft", draft.status)
        assertNotNull(draft.preview)
        assertEquals(2, draft.preview.counts["added"])
        assertEquals(0L, assignmentCount())

        // Other people do not see a draft until it is submitted.
        assertTrue(AgentProposalService.list(admin, null, false).proposals.none { it.id == draft.id })
        assertFailsWith<ApiException> { AgentProposalService.approve(admin, draft.id, ReviewProposalRequest()) }

        val pending = AgentProposalService.submit(custom, draft.id)
        assertEquals("pending", pending.status)
        assertTrue(AgentProposalService.list(admin, null, false).proposals.any { it.id == draft.id && it.canReview })
        assertEquals(1, AgentProposalService.pendingCount(admin))

        // A scout may not review it, even though they are the one being assigned: it is not even visible to them.
        val scoutTry = assertFailsWith<ApiException> { AgentProposalService.approve(scout, draft.id, ReviewProposalRequest()) }
        assertEquals(HttpStatusCode.NotFound, status(scoutTry))

        val applied = AgentProposalService.approve(admin, draft.id, ReviewProposalRequest(note = "ok", fingerprint = pending.fingerprint))
        assertEquals("applied", applied.status)
        assertEquals(2L, assignmentCount())

        // The applied proposal keeps the preview the reviewer approved, instead of flagging its own rows as clashes.
        val reopened = AgentProposalService.get(admin, draft.id)
        assertEquals(2, reopened.preview?.counts?.get("added"))
        assertTrue(reopened.preview?.warnings.orEmpty().isEmpty(), "no self-conflicts: ${reopened.preview?.warnings}")

        val again = assertFailsWith<ApiException> { AgentProposalService.approve(admin2, draft.id, ReviewProposalRequest()) }
        assertEquals(HttpStatusCode.Conflict, status(again))
        assertEquals(2L, assignmentCount())
        assertTrue(applied.history.map { it.action }.containsAll(listOf("created", "submitted", "applied")))
    }

    @Test
    fun approvalIsRefusedWhenTheRequesterLostAccess() {
        SettingsService.setCustomUserPages(254, "FRC", custom.userId, listOf("assignments"))
        val p = AgentProposalService.create(custom, CreateProposalRequest("assignments", assignPayload(scout to (1 to 254)), submit = true))
        SettingsService.setCustomUserPages(254, "FRC", custom.userId, null)
        val e = assertFailsWith<ApiException> { AgentProposalService.approve(admin, p.id, ReviewProposalRequest(fingerprint = p.fingerprint)) }
        assertEquals(HttpStatusCode.Conflict, status(e))
        assertEquals(0L, assignmentCount())
    }

    @Test
    fun approvalIsRefusedWhenTheDataChangedSinceTheReviewerLooked() {
        val p = AgentProposalService.create(admin, CreateProposalRequest("assignments", assignPayload(scout to (1 to 254)), submit = true))
        // Someone fills the same seat by hand after the draft was made.
        com.obsidianscout.scouting.ScoutingAssignmentService.bulkCreateAssignments(
            admin,
            com.obsidianscout.scouting.BulkCreateAssignmentsRequest(event, listOf(com.obsidianscout.scouting.BulkAssignmentItem(
                assignedUserId = admin.userId, assignmentType = "MATCH", matchKey = "${event}_qm1", targetTeamNumber = 254, matchNumber = 1, compLevel = "qm", allianceColor = "red"
            )))
        )
        val e = assertFailsWith<ApiException> { AgentProposalService.approve(admin2, p.id, ReviewProposalRequest(fingerprint = p.fingerprint)) }
        assertEquals(HttpStatusCode.Conflict, status(e))
        val fresh = AgentProposalService.get(admin2, p.id)
        assertTrue(fresh.stale)
        assertTrue(fresh.preview!!.warnings.isNotEmpty(), "the seat conflict is shown")
    }

    @Test
    fun expiredProposalsCannotBeApproved() {
        val p = AgentProposalService.create(admin, CreateProposalRequest("assignments", assignPayload(scout to (1 to 254)), submit = true))
        transaction {
            AgentProposals.update({ AgentProposals.id eq UUID.fromString(p.id) }) { it[expiresAt] = Instant.now().minusSeconds(60) }
        }
        val e = assertFailsWith<ApiException> { AgentProposalService.approve(admin2, p.id, ReviewProposalRequest()) }
        assertEquals(HttpStatusCode.Conflict, status(e))
        assertEquals("expired", AgentProposalService.get(admin, p.id).status)
    }

    @Test
    fun rejectKeepsTheNoteAndOtherTeamsSeeNothing() {
        val p = AgentProposalService.create(analyst, CreateProposalRequest("picklist.rank", buildJsonObject {
            put("eventKey", event)
            put("ranking", JsonArray(listOf(JsonPrimitive(1), JsonPrimitive(2), JsonPrimitive(3))))
        }, submit = true))
        assertEquals("ranked_list_diff", p.preview!!.view)

        val notFound = assertFailsWith<ApiException> { AgentProposalService.get(otherTeamAdmin, p.id) }
        assertEquals(HttpStatusCode.NotFound, status(notFound))
        assertTrue(AgentProposalService.list(otherTeamAdmin, null, false).proposals.isEmpty())

        val rejected = AgentProposalService.reject(admin, p.id, ReviewProposalRequest(note = "Put 3 first"))
        assertEquals("rejected", rejected.status)
        assertEquals("Put 3 first", rejected.reviewNote)
    }

    @Test
    fun onlyTheRequesterCanWithdraw() {
        val p = AgentProposalService.create(admin, CreateProposalRequest("assignments", assignPayload(scout to (1 to 254)), submit = true))
        assertFailsWith<ApiException> { AgentProposalService.withdraw(admin2, p.id) }
        assertEquals("withdrawn", AgentProposalService.withdraw(admin, p.id).status)
    }

    // ------------------------------------------------------------------ phases 2-7 kinds

    @Test
    fun matchPlanNotesAllowsAnyMemberAndWritesNotes() {
        val p = AgentProposalService.create(scout, CreateProposalRequest(
            "match_plan.notes",
            buildJsonObject {
                put("eventKey", event)
                put("plans", buildJsonArray {
                    add(buildJsonObject {
                        put("matchKey", "${event}_qm1")
                        put("notes", "## Roles\n- 254 scores\n")
                    })
                })
            },
            submit = true
        ))
        assertEquals("document", p.preview?.view)
        val applied = AgentProposalService.approve(scout, p.id, ReviewProposalRequest(fingerprint = p.fingerprint))
        assertEquals("applied", applied.status)
        val saved = com.obsidianscout.scouting.MatchPlanningService.getPlan(scout, event, "${event}_qm1")
        assertNotNull(saved)
        assertTrue(saved.planJson.contains("254 scores"))
    }

    @Test
    fun strategyChecklistAndBatteryKindsPreviewAndApply() {
        val checklist = AgentProposalService.create(scout, CreateProposalRequest(
            "checklist.update",
            buildJsonObject {
                put("eventKey", event)
                put("matchKey", "${event}_qm1")
                put("addItems", buildJsonArray {
                    add(buildJsonObject {
                        put("list", "Pre-Match")
                        put("text", "Check bumper bolts")
                        put("priority", "high")
                    })
                })
                put("matchNotes", "Queue early for Q1")
            },
            submit = true
        ))
        assertEquals("checklist_diff", checklist.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin, checklist.id, ReviewProposalRequest(fingerprint = checklist.fingerprint)).status)

        com.obsidianscout.scouting.BatteryTrackerService.saveInventory(
            scout,
            com.obsidianscout.scouting.BatteryInventoryRequest("""{"batteries":{"bat-7":{"name":"Bat-7"}}}""")
        )
        val plan = AgentProposalService.create(scout, CreateProposalRequest(
            "battery.plan",
            buildJsonObject {
                put("eventKey", event)
                put("pins", buildJsonArray {
                    add(buildJsonObject {
                        put("matchKey", "${event}_qm1")
                        put("battery", "bat-7")
                    })
                })
            },
            submit = true
        ))
        assertEquals("checklist_diff", plan.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin, plan.id, ReviewProposalRequest(fingerprint = plan.fingerprint)).status)
    }

    @Test
    fun opsShiftsAndPitGroupsPreviewAndApply() {
        val shifts = AgentProposalService.create(admin, CreateProposalRequest(
            "assignments.shifts",
            buildJsonObject {
                put("eventKey", event)
                put("shifts", buildJsonArray {
                    add(buildJsonObject {
                        put("name", "Morning")
                        put("day", "2026-03-14")
                        put("startTime", "08:30")
                        put("endTime", "12:00")
                        put("matchScouterIds", buildJsonArray { add(JsonPrimitive(scout.userId)) })
                    })
                })
            },
            submit = true
        ))
        assertEquals("schedule_timeline", shifts.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin2, shifts.id, ReviewProposalRequest(fingerprint = shifts.fingerprint)).status)

        val pit = AgentProposalService.create(admin, CreateProposalRequest(
            "pit_groups",
            buildJsonObject {
                put("groups", buildJsonArray {
                    add(buildJsonObject {
                        put("name", "Group A")
                        put("memberIds", buildJsonArray { add(JsonPrimitive(scout.userId)) })
                    })
                })
            },
            submit = true
        ))
        assertEquals("field_table", pit.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin2, pit.id, ReviewProposalRequest(fingerprint = pit.fingerprint)).status)
    }

    @Test
    fun pickListCommentsAndEntryCorrectionsEnforceAccess() {
        val comments = AgentProposalService.create(analyst, CreateProposalRequest(
            "picklist.comments",
            buildJsonObject {
                put("eventKey", event)
                put("comments", buildJsonArray {
                    add(buildJsonObject {
                        put("team", 254)
                        put("kind", "pro")
                        put("body", "Fast auto")
                    })
                })
            },
            submit = true
        ))
        assertEquals("field_table", comments.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin, comments.id, ReviewProposalRequest(fingerprint = comments.fingerprint)).status)

        val config = com.obsidianscout.config.ConfigService.getConfig(254, "FRC")
        val field = config.fields.first {
            it.type.lowercase() in setOf("number", "counter", "slider", "rating", "stepper") &&
                it.id !in setOf("team", "teamNumber", "targetTeamNumber", "match", "matchKey", "matchNumber", "eventKey", "event")
        }
        val initialData = buildJsonObject {
            put("eventKey", event)
            put("matchKey", "${event}_qm1")
            put("match", 1)
            put("matchNumber", 1)
            put("team", 254)
            put("teamNumber", 254)
            put("targetTeamNumber", 254)
            config.fields.forEach { f ->
                when (f.id) {
                    "team", "teamNumber", "targetTeamNumber" -> put(f.id, 254)
                    "match", "matchNumber" -> put(f.id, 1)
                    field.id -> put(f.id, 40)
                    else -> if (f.required) {
                        when (f.type.lowercase()) {
                            "number", "counter", "slider", "rating", "stepper" -> put(f.id, f.min ?: 0)
                            "checkbox", "boolean", "toggle" -> put(f.id, false)
                            "select", "dropdown", "radio" -> put(f.id, f.options.firstOrNull()?.value ?: "ok")
                            else -> put(f.id, "ok")
                        }
                    }
                }
            }
        }
        val entryId = transaction {
            com.obsidianscout.db.ScoutingEntries.insertAndGetId {
                it[ownerTeamNumber] = 254
                it[program] = "FRC"
                it[submittedByUserId] = UUID.fromString(scout.userId)
                it[targetTeamNumber] = 254
                it[eventKey] = event
                it[matchKey] = "${event}_qm1"
                it[matchNumber] = 1
                it[dataJson] = initialData.toString()
                it[createdAt] = Instant.now()
            }.value.toString()
        }
        val fixReq = CreateProposalRequest(
            "entries.correct",
            buildJsonObject {
                put("eventKey", event)
                put("fixes", buildJsonArray {
                    add(buildJsonObject {
                        put("entryId", entryId)
                        put("field", field.id)
                        put("value", 4)
                        put("reason", "Typo")
                    })
                })
            },
            submit = true
        )
        assertEquals(HttpStatusCode.Forbidden, status(assertFailsWith<ApiException> { AgentProposalService.create(analyst, fixReq) }))
        val fix = AgentProposalService.create(admin, fixReq)
        assertEquals("field_table", fix.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin2, fix.id, ReviewProposalRequest(fingerprint = fix.fingerprint)).status)
    }

    @Test
    fun commsAndReportsKindsPreviewAndApply() {
        val post = AgentProposalService.create(admin, CreateProposalRequest(
            "event_info.post",
            buildJsonObject {
                put("title", "Lunch")
                put("body", "Lunch at 12:30")
            },
            submit = true
        ))
        assertEquals("document", post.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin2, post.id, ReviewProposalRequest(fingerprint = post.fingerprint)).status)

        val banner = AgentProposalService.create(admin, CreateProposalRequest(
            "banner.create",
            buildJsonObject {
                put("message", "Stand Wi-Fi is down")
                put("bannerType", "warning")
            },
            submit = true
        ))
        assertEquals("document", banner.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin2, banner.id, ReviewProposalRequest(fingerprint = banner.fingerprint)).status)

        val push = AgentProposalService.create(admin, CreateProposalRequest(
            "notify.push",
            buildJsonObject {
                put("title", "Playoffs")
                put("body", "Head to the stands")
                put("roles", buildJsonArray { add(JsonPrimitive("SCOUT")) })
            },
            submit = true
        ))
        assertEquals("notification", push.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin2, push.id, ReviewProposalRequest(fingerprint = push.fingerprint)).status)

        val report = AgentProposalService.create(analyst, CreateProposalRequest(
            "analytics.report",
            buildJsonObject {
                put("title", "Scoring overview")
                put("eventKey", event)
                put("widgets", buildJsonArray {
                    add(buildJsonObject {
                        put("type", "bar")
                        put("title", "Total")
                        put("measure", "calc_total_score")
                    })
                })
            },
            submit = true
        ))
        assertEquals("field_table", report.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin, report.id, ReviewProposalRequest(fingerprint = report.fingerprint)).status)

        val share = AgentProposalService.create(analyst, CreateProposalRequest(
            "share.create",
            buildJsonObject {
                put("title", "Pit data")
                put("resourceType", "pit_data")
                put("eventKey", event)
            },
            submit = true
        ))
        assertEquals("field_table", share.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin, share.id, ReviewProposalRequest(fingerprint = share.fingerprint)).status)

        val imp = AgentProposalService.create(admin, CreateProposalRequest(
            "schedule.import",
            buildJsonObject {
                put("eventKey", event)
                put("text", "4 254 1678 118 148 971 6328")
                put("mode", "merge")
            },
            submit = true
        ))
        assertEquals("field_table", imp.preview?.view)
        assertEquals("applied", AgentProposalService.approve(admin2, imp.id, ReviewProposalRequest(fingerprint = imp.fingerprint)).status)
    }

    @Test
    fun disabledFeatureFlagHidesKindAndRejectsCreate() {
        FeatureFlags.update(FeatureFlags.MATCH_CHECKLIST, FeatureFlagUpdateRequest(state = "off"), "test")
        try {
            assertFalse(AgentProposalService.kinds(admin).any { it.id == "checklist.update" })
            val e = assertFailsWith<ApiException> {
                AgentProposalService.create(admin, CreateProposalRequest(
                    "checklist.update",
                    buildJsonObject {
                        put("eventKey", event)
                        put("matchKey", "${event}_qm1")
                        put("matchNotes", "Should fail")
                    }
                ))
            }
            assertEquals(HttpStatusCode.Forbidden, status(e))
        } finally {
            FeatureFlags.update(FeatureFlags.MATCH_CHECKLIST, FeatureFlagUpdateRequest(state = "on"), "test")
        }
    }

    @Test
    fun checklistEditAndRemoveLifecycle() {
        val addProposal = AgentProposalService.create(admin, CreateProposalRequest(
            "checklist.update",
            buildJsonObject {
                put("eventKey", event)
                put("addItems", buildJsonArray {
                    add(buildJsonObject {
                        put("list", "Pre-Match")
                        put("text", "Wipe bumpers")
                        put("priority", "normal")
                    })
                    add(buildJsonObject {
                        put("list", "Pre-Match")
                        put("text", "Old battery tape")
                        put("priority", "low")
                    })
                })
            },
            submit = true
        ))
        assertEquals("applied", AgentProposalService.approve(admin2, addProposal.id, ReviewProposalRequest(fingerprint = addProposal.fingerprint)).status)

        val editProposal = AgentProposalService.create(admin, CreateProposalRequest(
            "checklist.update",
            buildJsonObject {
                put("eventKey", event)
                put("addItems", buildJsonArray {
                    add(buildJsonObject {
                        put("list", "Pre-Match")
                        put("text", "Check radio LED")
                        put("priority", "critical")
                    })
                })
                put("editItems", buildJsonArray {
                    add(buildJsonObject {
                        put("list", "Pre-Match")
                        put("oldText", "Wipe bumpers")
                        put("text", "Clean bumpers and intake")
                        put("priority", "high")
                    })
                })
                put("removeItems", buildJsonArray {
                    add(buildJsonObject {
                        put("list", "Pre-Match")
                        put("text", "Old battery tape")
                    })
                })
            },
            submit = true
        ))
        assertEquals("checklist_diff", editProposal.preview?.view)
        assertEquals(1, editProposal.preview?.counts?.get("added"))
        assertEquals(1, editProposal.preview?.counts?.get("changed"))
        assertEquals(1, editProposal.preview?.counts?.get("removed"))

        val fpBefore = editProposal.fingerprint
        assertEquals("applied", AgentProposalService.approve(admin2, editProposal.id, ReviewProposalRequest(fingerprint = fpBefore)).status)

        val tpl = Json.parseToJsonElement(MatchChecklistService.getTemplate(admin).dataJson).jsonObject
        val fields = tpl["fields"]?.jsonArray.orEmpty().map { it.jsonObject }
        assertTrue(fields.any { it["text"]?.jsonPrimitive?.content == "Clean bumpers and intake" && it["priority"]?.jsonPrimitive?.content == "high" })
        assertTrue(fields.any { it["text"]?.jsonPrimitive?.content == "Check radio LED" })
        assertFalse(fields.any { it["text"]?.jsonPrimitive?.content == "Old battery tape" })
        assertNotEquals(fpBefore, ChecklistKind.fingerprint(admin, editProposal.payload))

        // Fuzzy + cross-list matching: "Pre-Match" + "Clean bumpers" resolves the item even if the caller guessed the list.
        val fuzzyEdit = AgentProposalService.create(admin, CreateProposalRequest(
            "checklist.update",
            buildJsonObject {
                put("eventKey", event)
                put("editItems", buildJsonArray {
                    add(buildJsonObject {
                        put("list", "On the Field")
                        put("oldText", "Clean bumpers")
                        put("priority", "critical")
                    })
                })
            },
            submit = true
        ))
        assertEquals("applied", AgentProposalService.approve(admin2, fuzzyEdit.id, ReviewProposalRequest(fingerprint = fuzzyEdit.fingerprint)).status)
        val tpl2 = Json.parseToJsonElement(MatchChecklistService.getTemplate(admin).dataJson).jsonObject
        val fields2 = tpl2["fields"]?.jsonArray.orEmpty().map { it.jsonObject }
        assertTrue(fields2.any { it["text"]?.jsonPrimitive?.content == "Clean bumpers and intake" && it["priority"]?.jsonPrimitive?.content == "critical" })
    }
}
