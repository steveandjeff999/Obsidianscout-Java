package com.obsidianscout.scouting

import org.jetbrains.exposed.v1.core.*
import org.jetbrains.exposed.v1.jdbc.*
import com.obsidianscout.auth.UserSession
import com.obsidianscout.db.MatchPlans
import kotlinx.serialization.Serializable
import org.jetbrains.exposed.v1.core.and
import org.jetbrains.exposed.v1.jdbc.selectAll
import org.jetbrains.exposed.v1.jdbc.transactions.transaction
import com.obsidianscout.db.readTransaction
import org.jetbrains.exposed.v1.jdbc.upsert
import java.time.Instant

@Serializable
data class MatchPlanResponse(
    val planJson: String,
    val updatedAt: Long
)

@Serializable
data class MatchPlanSummary(
    val matchKey: String,
    val planJson: String,
    val updatedAt: Long
)

@Serializable
data class MatchPlanUpdateRequest(
    val eventKey: String,
    val matchKey: String,
    val planJson: String
)

@Serializable
data class MatchPlanUpdateResponse(
    val updatedAt: Long
)

object MatchPlanningService {

    private fun resolveOwnerKey(session: UserSession): String {
        val allianceId = AllianceService.getActiveAllianceId(session.teamNumber, session.program)
        return if (allianceId != null) {
            "alliance_$allianceId"
        } else {
            "team_${session.teamNumber}_${session.program}"
        }
    }

    fun getPlan(session: UserSession, eventKey: String, matchKey: String): MatchPlanResponse {
        return readTransaction {
            val owner = resolveOwnerKey(session)
            val row = MatchPlans
                .selectAll().where {
                    (MatchPlans.ownerKey eq owner) and
                    (MatchPlans.eventKey eq eventKey) and
                    (MatchPlans.matchKey eq matchKey)
                }
                .firstOrNull() ?: run {
                    if (owner.startsWith("team_")) {
                        MatchPlans.selectAll().where {
                            (MatchPlans.ownerKey eq "team_${session.teamNumber}") and
                            (MatchPlans.eventKey eq eventKey) and
                            (MatchPlans.matchKey eq matchKey)
                        }.firstOrNull()
                    } else null
                }

            if (row != null) {
                MatchPlanResponse(
                    planJson = row[MatchPlans.planJson],
                    updatedAt = row[MatchPlans.updatedAt].toEpochMilli()
                )
            } else {
                MatchPlanResponse(
                    planJson = "{}",
                    updatedAt = 0L
                )
            }
        }
    }

    /** Every saved plan for an event in one response, so a device can take the whole event offline. */
    fun listForEvent(session: UserSession, eventKey: String): List<MatchPlanSummary> {
        return readTransaction {
            val owner = resolveOwnerKey(session)
            val toSummary = { row: ResultRow ->
                MatchPlanSummary(
                    matchKey = row[MatchPlans.matchKey],
                    planJson = row[MatchPlans.planJson],
                    updatedAt = row[MatchPlans.updatedAt].toEpochMilli()
                )
            }
            val plans = MatchPlans.selectAll().where {
                (MatchPlans.ownerKey eq owner) and (MatchPlans.eventKey eq eventKey)
            }.map(toSummary)
            if (!owner.startsWith("team_")) return@readTransaction plans

            // Same legacy owner key fallback as getPlan, for matches the current key has no row for.
            val have = plans.map { it.matchKey }.toSet()
            plans + MatchPlans.selectAll().where {
                (MatchPlans.ownerKey eq "team_${session.teamNumber}") and (MatchPlans.eventKey eq eventKey)
            }.map(toSummary).filter { it.matchKey !in have }
        }
    }

    fun updatePlan(session: UserSession, request: MatchPlanUpdateRequest): MatchPlanUpdateResponse {
        return transaction {
            val owner = resolveOwnerKey(session)
            val now = Instant.now()

            MatchPlans.upsert(
                MatchPlans.ownerKey,
                MatchPlans.eventKey,
                MatchPlans.matchKey
            ) {
                it[ownerKey] = owner
                it[eventKey] = request.eventKey
                it[matchKey] = request.matchKey
                it[planJson] = request.planJson
                it[updatedAt] = now
            }

            MatchPlanUpdateResponse(updatedAt = now.toEpochMilli())
        }.also {
            runCatching {
                com.obsidianscout.ai.agent.AgentAutomationService.emitEvent(
                    triggerType = "match_plan_updated",
                    teamNumber = session.teamNumber,
                    program = session.program,
                    eventKey = request.eventKey,
                    reason = "Match plan updated for ${request.matchKey} by ${session.username}",
                    context = mapOf("match_key" to request.matchKey, "actor" to session.username)
                )
            }
        }
    }
}
