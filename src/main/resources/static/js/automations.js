/**
 * Agent Automations management page (/automations).
 * Lets teams create, edit, pause/resume, run, and inspect background agent automations.
 */

const TEMPLATES = [
    {
        name: "Assign scouts to new matches",
        triggerType: "new_matches",
        scheduleMode: "interval",
        scheduleTimesUtc: [],
        intervalMinutes: 60,
        cooldownMinutes: 2,
        executionMode: "approval",
        icon: "group_add",
        instruction: "When new matches are added to the schedule, check unassigned seats and assign available scouts evenly."
    },
    {
        name: "Scouting coverage check",
        triggerType: "schedule",
        intervalMinutes: 30,
        cooldownMinutes: 5,
        executionMode: "approval",
        icon: "fact_check",
        instruction: "Check scouting coverage on played matches. If any played matches are missing scouting entries, notify admins or post a summary in team chat."
    },
    {
        name: "Match completed recap",
        triggerType: "match_completed",
        intervalMinutes: 60,
        cooldownMinutes: 3,
        executionMode: "approval",
        icon: "scoreboard",
        instruction: "After a match finishes, check if any upcoming unassigned matches need scouts and draft assignments if needed."
    },
    {
        name: "Event readiness & reminder",
        triggerType: "schedule",
        intervalMinutes: 120,
        cooldownMinutes: 10,
        executionMode: "approval",
        icon: "notifications_active",
        instruction: "Check for unassigned upcoming matches and send a reminder notification to scouts if coverage gaps remain."
    }
];

const state = {
    automations: [],
    filter: "all",
    editingId: null,
    userRole: "SCOUT"
};

const el = {};

const t = (key, fallback, vars) => {
    const fn = window.Obsidianscout && window.Obsidianscout.t;
    let str = fn ? fn(key, fallback) : fallback;
    if (vars) Object.entries(vars).forEach(([k, v]) => { str = str.replace(`{${k}}`, v); });
    return str;
};

function escapeHtml(s) {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function triggerLabel(a) {
    switch (a.triggerType) {
        case "new_matches": return t("agent.auto.trigger.new_matches", "When new matches are added");
        case "match_completed": return t("agent.auto.trigger.match_completed", "When a match finishes");
        case "our_match_upcoming": return `${a.leadMinutes || 15}m before our match`;
        case "event_changed": return "When active event changes";
        case "scouting_submitted": return t("agent.auto.trigger.scouting_submitted", "When scouting data is submitted");
        case "pit_submitted": return "When pit scouting is submitted";
        case "discrepancy_detected": return "When discrepancy is detected";
        case "assignment_changed": return "When assignments change";
        case "battery_updated": return "When battery tracker changes";
        case "checklist_updated": return "When checklist changes";
        case "device_low_battery": return "When device is low battery";
        case "picklist_updated": return "When pick list updates";
        case "match_plan_updated": return "When match plan updates";
        case "chat_message": return "When chat message is sent";
        case "user_joined": return "When new user joins";
        case "proposal_decided": return "When proposal is decided";
        case "schedule":
            if (a.scheduleMode === "daily_utc" && Array.isArray(a.scheduleTimesUtc) && a.scheduleTimesUtc.length) {
                return `Daily at ${a.scheduleTimesUtc.join(", ")} UTC`;
            }
            return t("agent.auto.trigger.schedule_every", "Every {n} min", { n: a.intervalMinutes || 60 });
        default: return t("agent.auto.trigger.manual", "Manual run only");
    }
}

function triggerIcon(type) {
    switch (type) {
        case "new_matches": return "event_available";
        case "match_completed": return "flag";
        case "our_match_upcoming": return "alarm";
        case "event_changed": return "swap_horiz";
        case "scouting_submitted": return "edit_note";
        case "pit_submitted": return "build";
        case "discrepancy_detected": return "warning";
        case "assignment_changed": return "assignment";
        case "battery_updated": return "battery_charging_full";
        case "checklist_updated": return "checklist";
        case "device_low_battery": return "tablet_android";
        case "picklist_updated": return "format_list_numbered";
        case "match_plan_updated": return "strategy";
        case "chat_message": return "forum";
        case "user_joined": return "person_add";
        case "proposal_decided": return "fact_check";
        case "schedule": return "schedule";
        default: return "play_circle";
    }
}

function formatTime(ms) {
    if (!ms) return "—";
    try { return new Date(ms).toLocaleString(); } catch (_) { return "—"; }
}

function renderTemplates() {
    if (!el.templatesGrid) return;
    el.templatesGrid.innerHTML = TEMPLATES.map((tpl, idx) => `
        <button type="button" class="auto-template-btn" data-tpl="${idx}">
            <span class="agent-ms" aria-hidden="true">${tpl.icon}</span>
            <span>${escapeHtml(tpl.name)}</span>
        </button>
    `).join("");
    el.templatesGrid.querySelectorAll("[data-tpl]").forEach((btn) => {
        btn.addEventListener("click", () => {
            const tpl = TEMPLATES[Number(btn.dataset.tpl)];
            if (tpl) openEditor(null, tpl);
        });
    });
}

function renderList() {
    if (!el.list) return;
    const filtered = state.automations.filter((a) => {
        if (state.filter === "active") return !!a.enabled;
        if (state.filter === "paused") return !a.enabled;
        return true;
    });
    if (!filtered.length) {
        el.list.innerHTML = `
            <div class="auto-empty">
                <span class="agent-ms" aria-hidden="true">bolt</span>
                <p>${escapeHtml(t("agent.auto.empty", "No automations yet. Click New Automation or pick a template above to get started."))}</p>
            </div>
        `;
        return;
    }

    el.list.innerHTML = filtered.map((a) => {
        const modeClass = a.executionMode === "autonomous" ? "auto-badge-autonomous" : "auto-badge-approval";
        const modeLabel = a.executionMode === "autonomous"
            ? t("agent.auto.mode.autonomous", "Fully autonomous")
            : t("agent.auto.mode.approval", "Requires approval");
        const modeIcon = a.executionMode === "autonomous" ? "bolt" : "fact_check";
        const statusClass = `auto-status-${escapeHtml(a.lastStatus || "idle")}`;
        const eventScope = a.eventKey ? a.eventKey : t("agent.auto.active_event", "Active event");
        return `
            <article class="auto-card ${a.enabled ? "" : "is-paused"}" data-id="${escapeHtml(a.id)}">
                <div class="auto-card-top">
                    <div class="auto-card-title-row">
                        <span class="agent-ms auto-card-icon" aria-hidden="true">${triggerIcon(a.triggerType)}</span>
                        <div>
                            <h3 class="auto-card-name">${escapeHtml(a.name)}</h3>
                            <div class="auto-card-badges">
                                <span class="auto-badge"><span class="agent-ms" aria-hidden="true">${triggerIcon(a.triggerType)}</span> ${escapeHtml(triggerLabel(a))}</span>
                                <span class="auto-badge ${modeClass}"><span class="agent-ms" aria-hidden="true">${modeIcon}</span> ${escapeHtml(modeLabel)}</span>
                                <span class="auto-badge">${escapeHtml(eventScope)}</span>
                                ${a.filterText ? `<span class="auto-badge">filter: ${escapeHtml(a.filterText)}</span>` : ""}
                                <span class="auto-badge ${statusClass}">${escapeHtml((a.lastStatus || "idle").toUpperCase())}</span>
                            </div>
                        </div>
                    </div>
                    <label class="auto-switch" title="${escapeHtml(a.enabled ? "Pause" : "Enable")}">
                        <input type="checkbox" class="auto-toggle-cb" data-id="${escapeHtml(a.id)}" ${a.enabled ? "checked" : ""} ${a.canEdit ? "" : "disabled"} />
                        <span class="auto-switch-slider"></span>
                    </label>
                </div>
                <p class="auto-card-instruction">${escapeHtml(a.instruction)}</p>
                ${a.lastSummary ? `<div class="auto-card-summary"><strong>${escapeHtml(t("agent.auto.last_run", "Last run"))}:</strong> ${escapeHtml(a.lastSummary)}</div>` : ""}
                <div class="auto-card-meta">
                    <span>${escapeHtml(t("agent.auto.runs_count", "{n} runs", { n: a.runCount || 0 }))} · ${escapeHtml(t("agent.auto.last_at", "Last: {t}", { t: formatTime(a.lastRunAt) }))}${a.nextRunAt ? ` · Next: ${escapeHtml(formatTime(a.nextRunAt))}` : ""}${a.eventTimezone ? ` · TZ: ${escapeHtml(a.eventTimezone)}` : ""}</span>
                    <div class="auto-card-actions">
                        <button type="button" class="btn ghost btn-sm auto-dryrun-btn" data-id="${escapeHtml(a.id)}" ${a.canEdit ? "" : "disabled"}>
                            <span class="agent-ms" aria-hidden="true">science</span> Test (Dry run)
                        </button>
                        <button type="button" class="btn ghost btn-sm auto-run-btn" data-id="${escapeHtml(a.id)}" ${a.canEdit ? "" : "disabled"}>
                            <span class="agent-ms" aria-hidden="true">play_arrow</span> ${escapeHtml(t("agent.auto.run_now", "Run now"))}
                        </button>
                        <button type="button" class="btn ghost btn-sm auto-history-btn" data-id="${escapeHtml(a.id)}">
                            <span class="agent-ms" aria-hidden="true">history</span> ${escapeHtml(t("agent.auto.history_btn", "History"))}
                        </button>
                        ${a.canEdit ? `
                            <button type="button" class="btn ghost btn-sm auto-edit-btn" data-id="${escapeHtml(a.id)}">
                                <span class="agent-ms" aria-hidden="true">edit</span> ${escapeHtml(t("common.edit", "Edit"))}
                            </button>
                            <button type="button" class="btn ghost btn-sm danger auto-del-btn" data-id="${escapeHtml(a.id)}">
                                <span class="agent-ms" aria-hidden="true">delete</span>
                            </button>
                        ` : ""}
                    </div>
                </div>
            </article>
        `;
    }).join("");

    el.list.querySelectorAll(".auto-toggle-cb").forEach((cb) => {
        cb.addEventListener("change", () => toggleAutomation(cb.dataset.id, cb.checked));
    });
    el.list.querySelectorAll(".auto-dryrun-btn").forEach((btn) => {
        btn.addEventListener("click", () => dryRunAutomationNow(btn.dataset.id, btn));
    });
    el.list.querySelectorAll(".auto-run-btn").forEach((btn) => {
        btn.addEventListener("click", () => runAutomationNow(btn.dataset.id, btn));
    });
    el.list.querySelectorAll(".auto-history-btn").forEach((btn) => {
        btn.addEventListener("click", () => openHistory(btn.dataset.id));
    });
    el.list.querySelectorAll(".auto-edit-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
            const item = state.automations.find((x) => x.id === btn.dataset.id);
            if (item) openEditor(item);
        });
    });
    el.list.querySelectorAll(".auto-del-btn").forEach((btn) => {
        btn.addEventListener("click", () => deleteAutomation(btn.dataset.id));
    });
}

function updateTriggerFieldsVisibility() {
    const type = el.trigger ? el.trigger.value : "manual";
    const schedMode = el.schedMode ? el.schedMode.value : "interval";
    if (el.schedModeWrap) el.schedModeWrap.classList.toggle("hidden", type !== "schedule");
    if (el.intervalWrap) el.intervalWrap.classList.toggle("hidden", type !== "schedule" || schedMode === "daily_utc");
    if (el.timesWrap) el.timesWrap.classList.toggle("hidden", type !== "schedule" || schedMode !== "daily_utc");
    if (el.leadWrap) el.leadWrap.classList.toggle("hidden", type !== "our_match_upcoming");
    if (el.cooldownWrap) el.cooldownWrap.classList.toggle("hidden", type === "schedule" || type === "manual" || type === "our_match_upcoming");
    const modeEl = document.querySelector('input[name="auto-mode"]:checked');
    if (el.capWrap) el.capWrap.classList.toggle("hidden", !modeEl || modeEl.value !== "autonomous");
}

function openEditor(existing = null, template = null) {
    state.editingId = existing ? existing.id : null;
    const src = existing || template || {
        name: "",
        instruction: "",
        triggerType: "new_matches",
        scheduleMode: "interval",
        scheduleTimesUtc: [],
        intervalMinutes: 60,
        cooldownMinutes: 2,
        leadMinutes: 15,
        filterText: "",
        executionMode: "approval",
        eventKey: ""
    };
    el.modalTitle.textContent = existing
        ? t("agent.auto.modal.edit", "Edit Automation")
        : t("agent.auto.modal.create", "Create Automation");
    el.name.value = src.name || "";
    el.instruction.value = src.instruction || "";
    el.trigger.value = src.triggerType || "new_matches";
    if (el.schedMode) el.schedMode.value = src.scheduleMode === "daily_utc" ? "daily_utc" : "interval";
    if (el.timesUtc) el.timesUtc.value = Array.isArray(src.scheduleTimesUtc) ? src.scheduleTimesUtc.join(", ") : "";
    el.interval.value = src.intervalMinutes || 60;
    el.cooldown.value = src.cooldownMinutes ?? 2;
    if (el.lead) el.lead.value = src.leadMinutes || 15;
    if (el.filter) el.filter.value = src.filterText || "";
    const capVal = src.maxAutonomousPerHour ?? 10;
    if (el.capUnlimited) el.capUnlimited.checked = capVal === 0;
    if (el.cap) {
        el.cap.value = capVal === 0 ? 0 : capVal;
        el.cap.disabled = capVal === 0;
    }
    el.eventKey.value = src.eventKey || "";
    const mode = src.executionMode === "autonomous" ? "autonomous" : "approval";
    document.querySelectorAll('input[name="auto-mode"]').forEach((r) => {
        r.checked = r.value === mode;
    });
    el.formError.classList.add("hidden");
    el.formError.textContent = "";
    updateTriggerFieldsVisibility();
    el.editorModal.classList.remove("hidden");
    el.name.focus();
}

function closeModals() {
    el.editorModal.classList.add("hidden");
    el.historyModal.classList.add("hidden");
}

async function saveAutomation() {
    const modeEl = document.querySelector('input[name="auto-mode"]:checked');
    const body = {
        name: el.name.value.trim(),
        instruction: el.instruction.value.trim(),
        triggerType: el.trigger.value,
        scheduleMode: el.schedMode ? el.schedMode.value : "interval",
        scheduleTimesUtc: el.timesUtc ? el.timesUtc.value.split(",").map((s) => s.trim()).filter(Boolean) : [],
        intervalMinutes: Number(el.interval.value) || 60,
        cooldownMinutes: Number(el.cooldown.value) || 0,
        leadMinutes: el.lead ? (Number(el.lead.value) || 15) : 15,
        filterText: el.filter ? el.filter.value.trim() : "",
        maxAutonomousPerHour: (el.capUnlimited && el.capUnlimited.checked)
            ? 0
            : (el.cap ? Math.max(0, Number(el.cap.value) || 0) : 10),
        executionMode: modeEl ? modeEl.value : "approval",
        eventKey: el.eventKey.value.trim() || null
    };
    el.formError.classList.add("hidden");
    el.saveBtn.disabled = true;
    try {
        if (state.editingId) {
            await window.Obsidianscout.request(`/api/agent/automations/${encodeURIComponent(state.editingId)}`, {
                method: "PUT",
                json: body,
                noCache: true
            });
        } else {
            await window.Obsidianscout.request("/api/agent/automations", {
                method: "POST",
                json: body,
                noCache: true
            });
        }
        closeModals();
        await loadAutomations();
    } catch (err) {
        el.formError.textContent = (err && err.message) || "Failed to save automation.";
        el.formError.classList.remove("hidden");
    } finally {
        el.saveBtn.disabled = false;
    }
}

async function toggleAutomation(id, enabled) {
    try {
        await window.Obsidianscout.request(`/api/agent/automations/${encodeURIComponent(id)}/toggle`, {
            method: "POST",
            json: { enabled },
            noCache: true
        });
        await loadAutomations();
    } catch (err) {
        const msg = (err && err.message) || "Could not update automation.";
        if (window.Obsidianscout?.showToast) window.Obsidianscout.showToast(msg, "error"); else alert(msg);
        await loadAutomations();
    }
}

async function dryRunAutomationNow(id, btn) {
    if (btn) btn.disabled = true;
    const item = state.automations.find((x) => x.id === id);
    el.historyTitle.textContent = item ? `Dry-Run Test: ${item.name}` : "Dry-Run Test";
    el.runsList.innerHTML = `<p class="notice">Running headless dry-run against live data (no proposals will be created or applied)...</p>`;
    el.historyModal.classList.remove("hidden");
    try {
        const r = await window.Obsidianscout.request(`/api/agent/automations/${encodeURIComponent(id)}/dry-run`, {
            method: "POST",
            json: {},
            noCache: true
        });
        const logs = (r.logs || []).map((l) => `<li><code>${escapeHtml(l.tool)}</code>: ${escapeHtml(l.detail)}</li>`).join("");
        el.runsList.innerHTML = `
            <div class="auto-run-item">
                <div class="auto-run-top">
                    <span class="auto-badge auto-badge-approval">DRY RUN</span>
                    <span class="auto-run-reason">${escapeHtml(r.triggerReason || "")}</span>
                    <span class="auto-run-time">${escapeHtml(formatTime(r.startedAt))}</span>
                </div>
                <p class="auto-run-summary">${escapeHtml(r.summary || "—")}</p>
                ${logs ? `<details class="auto-run-logs" open><summary>${escapeHtml(t("agent.auto.history.steps", "Tool steps ({n})", { n: r.logs.length }))}</summary><ul>${logs}</ul></details>` : ""}
            </div>
        `;
    } catch (err) {
        el.runsList.innerHTML = `<p class="notice">${escapeHtml((err && err.message) || "Dry-run failed.")}</p>`;
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function runAutomationNow(id, btn) {
    if (btn) btn.disabled = true;
    try {
        await window.Obsidianscout.request(`/api/agent/automations/${encodeURIComponent(id)}/run`, {
            method: "POST",
            json: {},
            noCache: true
        });
        await loadAutomations();
    } catch (err) {
        const msg = (err && err.message) || "Run failed.";
        if (window.Obsidianscout?.showToast) window.Obsidianscout.showToast(msg, "error"); else alert(msg);
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function deleteAutomation(id) {
    if (!confirm(t("agent.auto.confirm_delete", "Delete this automation and its run history?"))) return;
    try {
        await window.Obsidianscout.request(`/api/agent/automations/${encodeURIComponent(id)}`, {
            method: "DELETE",
            noCache: true
        });
        await loadAutomations();
    } catch (err) {
        const msg = (err && err.message) || "Delete failed.";
        if (window.Obsidianscout?.showToast) window.Obsidianscout.showToast(msg, "error"); else alert(msg);
    }
}

async function openHistory(id) {
    const item = state.automations.find((x) => x.id === id);
    el.historyTitle.textContent = item ? `${t("agent.auto.history.title", "Run History")}: ${item.name}` : t("agent.auto.history.title", "Run History");
    el.runsList.innerHTML = `<p class="notice">${escapeHtml(t("agent.loading", "Loading..."))}</p>`;
    el.historyModal.classList.remove("hidden");
    try {
        const runs = await window.Obsidianscout.request(`/api/agent/automations/${encodeURIComponent(id)}/runs?limit=25`, { noCache: true });
        if (!Array.isArray(runs) || !runs.length) {
            el.runsList.innerHTML = `<p class="notice">${escapeHtml(t("agent.auto.history.empty", "No runs recorded yet."))}</p>`;
            return;
        }
        el.runsList.innerHTML = runs.map((r) => {
            const proposals = (r.proposalIds || []).map((pid) => `<a class="btn ghost btn-sm" href="/agent-review?id=${encodeURIComponent(pid)}"><span class="agent-ms" aria-hidden="true">open_in_new</span> Review proposal</a>`).join("");
            const logs = (r.logs || []).map((l) => `<li><code>${escapeHtml(l.tool)}</code>: ${escapeHtml(l.detail)}</li>`).join("");
            return `
                <div class="auto-run-item">
                    <div class="auto-run-top">
                        <span class="auto-badge auto-status-${escapeHtml(r.status)}">${escapeHtml(r.status.toUpperCase())}</span>
                        <span class="auto-run-reason">${escapeHtml(r.triggerReason)}</span>
                        <span class="auto-run-time">${escapeHtml(formatTime(r.startedAt))}</span>
                    </div>
                    <p class="auto-run-summary">${escapeHtml(r.summary || "—")}</p>
                    ${proposals ? `<div class="auto-run-proposals">${proposals}</div>` : ""}
                    ${logs ? `<details class="auto-run-logs"><summary>${escapeHtml(t("agent.auto.history.steps", "Tool steps ({n})", { n: r.logs.length }))}</summary><ul>${logs}</ul></details>` : ""}
                </div>
            `;
        }).join("");
    } catch (err) {
        el.runsList.innerHTML = `<p class="notice">${escapeHtml((err && err.message) || "Failed to load history.")}</p>`;
    }
}

async function loadAutomations() {
    try {
        const list = await window.Obsidianscout.request("/api/agent/automations", { noCache: true });
        state.automations = Array.isArray(list) ? list : [];
        renderList();
    } catch (err) {
        el.list.innerHTML = `<p class="notice">${escapeHtml((err && err.message) || "Failed to load automations.")}</p>`;
    }
}

document.addEventListener("DOMContentLoaded", async () => {
    el.list = document.getElementById("auto-list");
    el.templatesGrid = document.getElementById("auto-templates-grid");
    el.newBtn = document.getElementById("auto-new-btn");
    el.editorModal = document.getElementById("auto-editor-modal");
    el.historyModal = document.getElementById("auto-history-modal");
    el.modalTitle = document.getElementById("auto-modal-title");
    el.name = document.getElementById("auto-name");
    el.instruction = document.getElementById("auto-instruction");
    el.trigger = document.getElementById("auto-trigger");
    el.schedMode = document.getElementById("auto-sched-mode");
    el.schedModeWrap = document.getElementById("auto-sched-mode-wrap");
    el.timesUtc = document.getElementById("auto-times-utc");
    el.timesWrap = document.getElementById("auto-times-wrap");
    el.interval = document.getElementById("auto-interval");
    el.intervalWrap = document.getElementById("auto-interval-wrap");
    el.lead = document.getElementById("auto-lead");
    el.leadWrap = document.getElementById("auto-lead-wrap");
    el.cooldown = document.getElementById("auto-cooldown");
    el.cooldownWrap = document.getElementById("auto-cooldown-wrap");
    el.filter = document.getElementById("auto-filter");
    el.cap = document.getElementById("auto-cap");
    el.capUnlimited = document.getElementById("auto-cap-unlimited");
    el.capWrap = document.getElementById("auto-cap-wrap");
    el.eventKey = document.getElementById("auto-event");
    el.formError = document.getElementById("auto-form-error");
    el.saveBtn = document.getElementById("auto-save-btn");
    el.historyTitle = document.getElementById("auto-history-title");
    el.runsList = document.getElementById("auto-runs-list");

    renderTemplates();

    if (el.newBtn) el.newBtn.addEventListener("click", () => openEditor(null));
    if (el.trigger) el.trigger.addEventListener("change", updateTriggerFieldsVisibility);
    if (el.schedMode) el.schedMode.addEventListener("change", updateTriggerFieldsVisibility);
    if (el.capUnlimited && el.cap) {
        el.capUnlimited.addEventListener("change", () => {
            el.cap.disabled = el.capUnlimited.checked;
            if (el.capUnlimited.checked) el.cap.value = 0;
            else if (Number(el.cap.value) === 0) el.cap.value = 10;
        });
    }
    document.querySelectorAll('input[name="auto-mode"]').forEach((r) => {
        r.addEventListener("change", updateTriggerFieldsVisibility);
    });
    if (el.saveBtn) el.saveBtn.addEventListener("click", saveAutomation);

    document.querySelectorAll("[data-close]").forEach((btn) => {
        btn.addEventListener("click", closeModals);
    });
    document.querySelectorAll("[data-filter]").forEach((tab) => {
        tab.addEventListener("click", () => {
            state.filter = tab.dataset.filter || "all";
            document.querySelectorAll("[data-filter]").forEach((tEl) => {
                tEl.setAttribute("aria-selected", tEl === tab ? "true" : "false");
            });
            renderList();
        });
    });

    while (!window.Obsidianscout?.requireAuth) {
        await new Promise((r) => setTimeout(r, 30));
    }
    const me = await window.Obsidianscout.requireAuth();
    if (!me) return;
    window.Obsidianscout.setUserBadge?.(me);
    window.Obsidianscout.setActiveNav?.();
    window.Obsidianscout.adjustNavForRole?.(me);
    window.Obsidianscout.wireLogout?.();

    state.userRole = (me && me.role) || "SCOUT";
    const canAutonomous = ["ANALYTICS", "ADMIN", "SUPERADMIN"].includes(String(state.userRole).toUpperCase());
    const autoRadio = document.querySelector('input[name="auto-mode"][value="autonomous"]');
    const autoCard = document.getElementById("auto-mode-autonomous-card");
    if (autoRadio && !canAutonomous) {
        autoRadio.disabled = true;
        if (autoCard) autoCard.classList.add("is-disabled");
    }

    await loadAutomations();

    window.Obsidianscout.onInvalidate?.(["agent-automations"], () => loadAutomations(), 600, () => "");
});
