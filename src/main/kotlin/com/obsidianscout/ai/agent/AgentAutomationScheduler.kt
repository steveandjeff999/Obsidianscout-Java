package com.obsidianscout.ai.agent

import com.obsidianscout.integrations.ClusterLease
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory

object AgentAutomationScheduler {
    private val log = LoggerFactory.getLogger("com.obsidianscout.ai.agent.AgentAutomationScheduler")
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var job: Job? = null

    private const val LEASE_KEY = "agent-automations"
    private const val LEASE_SECONDS = 120L

    fun start() {
        if (job != null && job?.isActive == true) return
        job = scope.launch {
            log.info("[AgentAutomationScheduler] Background automation scheduler started.")
            while (isActive) {
                try {
                    if (ClusterLease.tryAcquire(LEASE_KEY, LEASE_SECONDS) == ClusterLease.Result.ACQUIRED) {
                        AgentProposalService.expireDueAll()
                        AgentAutomationService.recoverStaleRuns()
                        AgentAutomationService.runDueScheduled()
                        AgentAutomationService.checkUpcomingOurMatches()
                        AgentAutomationService.sendDailyDigestsIfDue()
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    log.error("[AgentAutomationScheduler] Sweep error: {}", e.message)
                }
                delay(60_000)
            }
        }
    }

    fun stop() {
        job?.cancel()
        job = null
        AgentAutomationService.stop()
        runCatching { ClusterLease.release(LEASE_KEY) }
        log.info("[AgentAutomationScheduler] Background automation scheduler stopped.")
    }
}
