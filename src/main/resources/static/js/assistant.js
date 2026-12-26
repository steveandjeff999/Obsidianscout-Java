/**
 * Scouting Assistant page - ObsidianScout
 * Chat with an on-device model over the team's scouting data. Conversations stay on this device.
 */

import AI from "./ai/local-ai.js";
import UI from "./ai/ai-ui.js";
import Data from "./ai/ai-data.js";
import Tools, { normalizeChart, toolTitle } from "./ai/ai-tools.js";
import { getTutorialMode, speakZachary, stopZacharySpeech, isZacharyMuted, setZacharyMuted } from "./components/tour-wizard.js";
import { proposalCard, proposalAction } from "./components/proposal-card.js";
import { createUiControl } from "./components/ui-control.js";

function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
}

function fmt(template, values) {
    return String(template).replace(/\{(\w+)\}/g, (_, k) => (values[k] !== undefined ? values[k] : `{${k}}`));
}

const audioIconPlaying = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>`;
const audioIconMuted = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>`;

function isZacharyMode() {
    try {
        return (typeof getTutorialMode === "function" ? getTutorialMode() : localStorage.getItem("obsidianscout:tutorial_mode")) === "zachary";
    } catch (_) {
        return false;
    }
}

const state = {
    me: null,
    ctx: null,
    eventKey: "",
    threads: [],
    threadId: null,
    threadUpdatedAt: 0,
    history: [],      // [{role, content, display?}]
    controller: null,
    busy: false,
    uiControl: null,
    activeCardsEl: null
};

const el = {};

/**
 * Developer hook: scores the loaded model's tool routing on canned questions (see ai/assistant/eval.js).
 * In the console: await ObsidianscoutAssistantEval.run()  or  .run({ limit: 5 })
 */
window.ObsidianscoutAssistantEval = {
    async run(options = {}) {
        if (!state.ctx) throw new Error("Load an event on the Assistant page first.");
        const { tier } = await UI.ensureModelReady({ tierId: (el.tier && el.tier.value) || undefined });
        const { runModelEval } = await import("./ai/assistant/eval.js");
        const report = await runModelEval({
            answerQuestion: Tools.answerQuestion, ctx: state.ctx, tier, ...options,
            onResult: (row) => console.log(`[eval] ${row.tool_ok ? "ok " : "BAD"} ${row.ms}ms  ${row.question} -> ${row.ran}`)
        });
        console.table(report.rows);
        console.table([report.summary]);
        return report;
    }
};

document.addEventListener("DOMContentLoaded", async () => {
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) return;
    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();
    state.me = me;
    window.__agentMe = me.userId; // "assign me" in drafts

    ["tier", "disabled", "panel", "context", "refresh", "clear", "transcript", "suggestions", "form", "input", "stop", "send", "thread-select", "new-thread", "rename-thread", "delete-thread"].forEach((id) => {
        el[id] = document.getElementById(`assistant-${id}`);
    });
    el.threadSelect = el["thread-select"];
    el.newThread = el["new-thread"];
    el.renameThread = el["rename-thread"];
    el.deleteThread = el["delete-thread"];

    initHeroPersona();

    if (!me.localAiEnabled) {
        el.disabled.classList.remove("hidden");
        el.tier.disabled = true;
        return;
    }
    el.panel.classList.remove("hidden");
    await UI.ensureMarkdownLibs();
    await initTierSelect();
    await initDefaultEvent();
    wireForm();
    wireThreads();
    await loadAgentKinds();
    const params = new URLSearchParams(location.search);
    const linkedThread = (params.get("thread") || "").trim();
    const linkedQuestion = (params.get("q") || "").trim().slice(0, 500);
    if (linkedThread) {
        window.history.replaceState(null, "", location.pathname);
        await openThreadById(linkedThread);
    } else {
        await loadEvent(state.eventKey);
    }
    if (linkedQuestion) {
        window.history.replaceState(null, "", location.pathname);
        ask(linkedQuestion);
    }
});

let currentlySpeakingButton = null;

function resetAllAudioButtons() {
    document.querySelectorAll(".btn-assistant-audio-speak").forEach((btn) => {
        btn.innerHTML = `<i class="fa-solid fa-volume-high"></i>`;
        btn.classList.remove("is-speaking");
        btn.title = "Listen to Zachary";
        btn.setAttribute("aria-label", "Listen to Zachary");
    });
    currentlySpeakingButton = null;
}

window.addEventListener("obsidianscout:zachary-speech-stop", resetAllAudioButtons);

function updateAudioToggleIcon() {
    const audioBtn = document.getElementById("assistant-audio-toggle");
    if (!audioBtn) return;
    const muted = isZacharyMuted();
    audioBtn.innerHTML = muted ? audioIconMuted : audioIconPlaying;
    audioBtn.className = `btn-assistant-audio-toggle ${muted ? 'muted' : ''}`;
    audioBtn.title = muted ? "Unmute Zachary voice" : "Mute Zachary voice";
}

function initHeroPersona() {
    const isZachary = isZacharyMode();
    const spotlight = document.getElementById("assistant-zachary-spotlight");
    const title = document.getElementById("assistant-page-title");
    const notice = document.getElementById("assistant-page-notice");
    const hero = document.getElementById("assistant-hero");

    if (isZachary) {
        if (hero) hero.classList.add("zachary-hero");
        if (spotlight) {
            spotlight.classList.remove("hidden");
            updateAudioToggleIcon();
        }
        if (title) title.textContent = "Zachary · Scouting Assistant";
        if (notice) notice.textContent = "Your local AI scouting companion powered by on-device intelligence. Ask about teams, rankings, stats, or match strategy! We take no responsibility for anything the AI says.";
    } else {
        if (hero) hero.classList.remove("zachary-hero");
        if (spotlight) spotlight.classList.add("hidden");
        if (title) title.textContent = t("ai.assistant.title", "Scouting Assistant");
        if (notice) notice.textContent = t("ai.assistant.notice", "Ask questions about your team's scouting data. The AI runs entirely on this device; nothing you type is sent to an AI service. We take no responsibility for anything the AI says.");
    }

    const av = document.getElementById("assistant-zachary-avatar");
    if (av && !av._wired) {
        av._wired = true;
        av.addEventListener("click", () => {
            av.classList.add("zachary-wiggle");
            setTimeout(() => av.classList.remove("zachary-wiggle"), 600);
            stopZacharySpeech();
            resetAllAudioButtons();
            const quips = [
                "I'm Zachary! I analyze event statistics and ensure our scouting data integrity.",
                "Clean quantitative data is what wins alliance selections. Don't let the team down!",
                "You can ask me to compare teams by name (like 'Citrus Circuits') or by number!",
                "Try asking me to make a scatter plot or summarize what scouts wrote in qualitative notes!"
            ];
            const q = quips[Math.floor(Math.random() * quips.length)];
            const txt = document.getElementById("assistant-zachary-bubble-text");
            if (txt) txt.textContent = q;
            if (!isZacharyMuted()) speakZachary(q);
        });
    }

    const audioBtn = document.getElementById("assistant-audio-toggle");
    if (audioBtn && !audioBtn._wired) {
        audioBtn._wired = true;
        audioBtn.addEventListener("click", () => {
            stopZacharySpeech();
            resetAllAudioButtons();
            const nextMuted = !isZacharyMuted();
            setZacharyMuted(nextMuted);
            updateAudioToggleIcon();
        });
    }
}

// ------------------------------------------------------------------ selectors

async function initTierSelect() {
    const tiers = await AI.getInstalledTiers();
    el.tier.innerHTML = "";
    if (!tiers.length) {
        const opt = document.createElement("option");
        opt.textContent = t("ai.err.none_installed_short", "No models installed");
        el.tier.appendChild(opt);
        el.tier.disabled = true;
        return;
    }
    const caps = await AI.capabilities();
    const resolved = await AI.resolveTier();
    tiers.forEach((tier) => {
        const assessment = AI.assessTier(tier, caps);
        const opt = document.createElement("option");
        opt.value = tier.id;
        opt.textContent = tier.isExternal
            ? `${tier.name} · ${tier.model}`
            : `${t("ai.tier." + tier.id, tier.name)} (${tier.params})${assessment.status === "unsupported" ? " - " + t("ai.cap.unsupported", "Not supported") : assessment.status === "slow" ? " - " + t("ai.cap.slow", "Will be slow") : ""}`;
        opt.disabled = assessment.status === "unsupported";
        opt.selected = resolved && resolved.id === tier.id;
        el.tier.appendChild(opt);
    });
    el.tier.addEventListener("change", async () => {
        AI.setSelectedTierId(el.tier.value);
        await AI.unload();
    });
}

async function initDefaultEvent() {
    let settings = {};
    try {
        const res = await Obsidianscout.request("/api/settings");
        settings = res.settings || res;
    } catch (_) { /* offline */ }
    state.eventKey = String((Obsidianscout.resolveEventKey ? Obsidianscout.resolveEventKey(settings) : settings.eventKey) || "").toLowerCase();
    // Links from other pages (e.g. a team profile's "Ask the assistant") may pick the event.
    const linkedEvent = new URLSearchParams(location.search).get("event");
    if (linkedEvent) state.eventKey = linkedEvent.toLowerCase();
}

// ------------------------------------------------------------------ data + conversation

function updateContextBar(ctx) {
    if (!ctx || !el.context) return;
    const summary = fmt(t("ai.assistant.context", "{teams} teams with data · {entries} match entries · {matches} scheduled matches · loaded {time}"), {
        teams: Array.from(ctx.stats.values()).filter((s) => s.matchesScouted > 0).length,
        entries: ctx.entries.length,
        matches: ctx.matches.length,
        time: ctx.loadedAt.toLocaleTimeString()
    });
    el.context.textContent = ctx.eventKey ? `${ctx.eventKey} · ${summary}` : summary;
}

async function loadEvent(eventKey, force = false) {
    state.eventKey = eventKey || "";
    el.context.textContent = t("ai.assistant.loading_data", "Loading scouting data...");
    try {
        state.ctx = await Data.loadContext({ eventKey: state.eventKey, force });
    } catch (err) {
        el.context.textContent = err.message;
        return;
    }
    const ctx = state.ctx;
    ctx.uiControl = ensureUiControl();
    if (state.pageContext) ctx.pageContext = state.pageContext;
    // What the assistant may draft for this user (their own role decides; the server checks again on every draft).
    ctx.agent = { ...(ctx.agent || {}), kinds: state.agentKinds || [], mode: agentModeOn(), threadId: state.threadId };
    ctx.onEventChanged = (updatedCtx) => {
        state.eventKey = updatedCtx.eventKey || state.eventKey;
        updateContextBar(updatedCtx);
    };
    updateContextBar(ctx);
    await loadThreadsForEvent();
    renderSuggestions();
    if (state.agentKinds && state.agentKinds.length) refreshProposalCards();
}

// ------------------------------------------------------------------ agent (drafts for review)

const AGENT_MODE_KEY = "obsidianscout:agentMode";

/** Agent mode: on by default. Only tiers that can draft (the External AI API) use it; others only answer. */
function agentModeOn() {
    try { return localStorage.getItem(AGENT_MODE_KEY) !== "0"; } catch (_) { return true; }
}

function wireAgentMode() {
    const box = document.getElementById("assistant-agent-mode");
    if (!box) return;
    box.checked = agentModeOn();
    box.addEventListener("change", () => {
        try { localStorage.setItem(AGENT_MODE_KEY, box.checked ? "1" : "0"); } catch (_) { /* private mode */ }
        if (state.ctx && state.ctx.agent) state.ctx.agent.mode = box.checked;
    });
}

async function loadAgentKinds() {
    const links = document.getElementById("assistant-agent-links");
    try {
        state.agentKinds = await Obsidianscout.request("/api/agent/kinds", { noCache: true });
    } catch (_) {
        state.agentKinds = []; // flag off or offline: the assistant only answers
        return;
    }
    if (links) links.classList.remove("hidden");
    wireAgentMode();
    refreshReviewBadge();
    if (typeof Obsidianscout.onInvalidate === "function") {
        Obsidianscout.onInvalidate(["agent-proposals"], () => { refreshReviewBadge(); refreshProposalCards(); }, 800, () => "");
    }
}

async function refreshReviewBadge() {
    const badge = document.getElementById("assistant-review-count");
    if (!badge) return;
    try {
        const res = await Obsidianscout.request("/api/agent/pending-count", { noCache: true });
        badge.textContent = res.count;
        badge.classList.toggle("hidden", !res.count);
    } catch (_) { /* leave as is */ }
}

/** Keeps the proposal stored in the conversation in step with the server, so the model sees decisions and notes. */
const wokenProposals = new Set();

function wakeAgentOnProposalDecision(updated) {
    if (!updated || !updated.id) return;
    if (updated.status !== "applied" && updated.status !== "rejected") return;
    const key = `${updated.id}:${updated.status}`;
    if (wokenProposals.has(key) || state.busy) return;
    wokenProposals.add(key);
    if (updated.status === "applied") {
        const origin = window.location && window.location.origin ? window.location.origin : "";
        const fullUrl = updated.result && updated.result.link ? `${origin}${updated.result.link}` : "";
        const prompt = `[Proposal applied] The user approved and applied "${updated.title}" (${updated.kind}). Result: ${JSON.stringify(updated.result || {})}${fullUrl ? `. Direct link: ${fullUrl}` : ""}. Briefly confirm it is applied, include the clickable link if present, and offer any helpful next step.`;
        ask(prompt, null, null, { silentUser: true, noTools: true });
    } else if (updated.status === "rejected") {
        if (updated.reviewNote) {
            const prompt = `[Proposal rejected] "${updated.title}" was rejected with reviewer note: "${updated.reviewNote}". Revise and re-draft it.`;
            ask(prompt, null, { proposal: updated, tool: findProposalTool(updated.id), instructions: updated.reviewNote }, { silentUser: true });
        } else {
            const prompt = `[Proposal rejected] The user rejected "${updated.title}". Briefly acknowledge it was rejected and ask what they would like to change.`;
            ask(prompt, null, null, { silentUser: true, noTools: true });
        }
    }
}

function storeProposal(updated) {
    state.history.forEach((h) => (h.display || []).forEach((d) => {
        if (d.proposal && d.proposal.id === updated.id) d.proposal = updated;
    }));
    saveConversation();
}

function mountProposal(container, proposal) {
    const card = proposalCard(proposal, {
        compact: true,
        inChat: true,
        onOpen: (p) => { window.location.href = `/agent-review?id=${encodeURIComponent(p.id)}`; },
        onRevise: (p, instructions) => reviseProposal(p, instructions),
        onChange: (updated) => {
            storeProposal(updated);
            const fresh = mountProposal(document.createDocumentFragment(), updated);
            card.replaceWith(fresh);
            refreshReviewBadge();
            const toast = { applied: t("agent.toast.applied", "Change applied."), pending: t("agent.toast.submitted", "Sent for review."),
                withdrawn: t("agent.toast.withdrawn", "Draft discarded."), rejected: t("agent.toast.rejected", "Proposal rejected.") }[updated.status];
            if (toast) Obsidianscout.showToast(toast, updated.status === "applied" ? "success" : "info");
            wakeAgentOnProposalDecision(updated);
        }
    });
    card.dataset.proposalStatus = proposal.status;
    container.appendChild(card);
    return card;
}

function findProposalTool(proposalId) {
    for (let i = state.history.length - 1; i >= 0; i--) {
        const display = state.history[i] && state.history[i].display;
        if (!Array.isArray(display)) continue;
        for (const d of display) {
            if (d && d.proposal && d.proposal.id === proposalId && d.tool) return d.tool;
        }
    }
    return null;
}

function reviseProposal(p, instructions) {
    const text = String(instructions || "").trim();
    if (!text) return;
    const tool = findProposalTool(p.id);
    const message = `Revise "${p.title}": ${text}`;
    ask(message, null, { proposal: p, tool, instructions: text });
}

async function refreshProposalCards() {
    const cards = Array.from(document.querySelectorAll(".assistant-transcript .proposal-card[data-proposal-id]"));
    for (const card of cards) {
        try {
            const prevStatus = card.dataset.proposalStatus;
            const fresh = await proposalAction(card.dataset.proposalId, "");
            storeProposal(fresh);
            card.replaceWith(mountProposal(document.createDocumentFragment(), fresh));
            if ((prevStatus === "draft" || prevStatus === "pending") && (fresh.status === "applied" || fresh.status === "rejected")) {
                wakeAgentOnProposalDecision(fresh);
            }
        } catch (_) { /* deleted or no longer visible: keep the stored card */ }
    }
}

function conversationKey() {
    return `${state.me ? state.me.userId : ""}|${state.eventKey}`;
}

function renderThreadSelect() {
    if (!el.threadSelect) return;
    el.threadSelect.innerHTML = "";
    if (!state.threadId) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = t("ai.threads.new_title", "New chat");
        el.threadSelect.appendChild(opt);
    }
    state.threads.forEach((th) => {
        const opt = document.createElement("option");
        opt.value = th.id;
        const evTag = th.eventKey ? `[${th.eventKey}] ` : "";
        opt.textContent = `${evTag}${th.title || t("ai.threads.new_title", "New chat")} (${th.messageCount || 0})`;
        el.threadSelect.appendChild(opt);
    });
    el.threadSelect.value = state.threadId || "";
    if (el.renameThread) el.renameThread.disabled = !state.threadId;
    if (el.deleteThread) el.deleteThread.disabled = !state.threadId;
}

function syncAgentThreadId() {
    if (state.ctx && state.ctx.agent) state.ctx.agent.threadId = state.threadId;
}

async function openThread(id) {
    if (!id) {
        state.threadId = null;
        state.threadUpdatedAt = 0;
        state.history = [];
        syncAgentThreadId();
        renderThreadSelect();
        renderTranscript();
        return;
    }
    try {
        const dto = await Obsidianscout.request(`/api/assistant/threads/${encodeURIComponent(id)}`, { noCache: true });
        state.threadId = dto.id;
        state.threadUpdatedAt = dto.updatedAt || 0;
        try {
            const parsed = JSON.parse(dto.messagesJson || "[]");
            state.history = Array.isArray(parsed) ? parsed : [];
        } catch (_) {
            state.history = [];
        }
        syncAgentThreadId();
        renderThreadSelect();
        renderTranscript();
        if (state.agentKinds && state.agentKinds.length) refreshProposalCards();
    } catch (_) {
        // Thread may have been deleted on another device.
        state.threadId = null;
        state.threadUpdatedAt = 0;
        state.history = [];
        syncAgentThreadId();
        renderThreadSelect();
        renderTranscript();
    }
}

async function openThreadById(id) {
    try {
        const dto = await Obsidianscout.request(`/api/assistant/threads/${encodeURIComponent(id)}`, { noCache: true });
        const targetEvent = dto.eventKey || state.eventKey;
        state.threadId = dto.id;
        await loadEvent(targetEvent);
    } catch (_) {
        await loadEvent(state.eventKey);
    }
}

async function loadThreadsForEvent() {
    try {
        const list = await Obsidianscout.request("/api/assistant/threads", { noCache: true });
        state.threads = Array.isArray(list) ? list : [];
        if (state.threads.length) {
            const keep = state.threadId && state.threads.some((x) => x.id === state.threadId) ? state.threadId : state.threads[0].id;
            await openThread(keep);
            return;
        }
    } catch (_) {
        state.threads = [];
    }
    // Migrate any legacy local IndexedDB conversation once to the server.
    const saved = await AI.idbGet("conversations", conversationKey());
    const legacy = Array.isArray(saved) ? saved : [];
    if (legacy.length) {
        state.history = legacy;
        state.threadId = null;
        await saveConversation();
        renderThreadSelect();
        renderTranscript();
        return;
    }
    state.threadId = null;
    state.threadUpdatedAt = 0;
    state.history = [];
    syncAgentThreadId();
    renderThreadSelect();
    renderTranscript();
}

async function syncThreadsFromServer() {
    if (!state.me || state.busy) return;
    try {
        const list = await Obsidianscout.request("/api/assistant/threads", { noCache: true });
        state.threads = Array.isArray(list) ? list : [];
        renderThreadSelect();
        if (state.threadId) {
            const meta = state.threads.find((x) => x.id === state.threadId);
            if (meta && meta.updatedAt > state.threadUpdatedAt) {
                await openThread(state.threadId);
            }
        }
    } catch (_) { /* ignore */ }
}

function wireThreads() {
    if (el.threadSelect) {
        el.threadSelect.addEventListener("change", () => openThread(el.threadSelect.value));
    }
    if (el.newThread) {
        el.newThread.addEventListener("click", () => {
            if (state.busy) return;
            openThread(null);
        });
    }
    if (el.renameThread) {
        el.renameThread.addEventListener("click", async () => {
            if (!state.threadId || state.busy) return;
            const cur = state.threads.find((x) => x.id === state.threadId);
            const next = await window.Obsidianscout.promptDialog(t("ai.threads.rename_prompt", "Thread title:"), cur ? cur.title : "");
            if (next === null || !next.trim()) return;
            try {
                const updated = await Obsidianscout.request(`/api/assistant/threads/${encodeURIComponent(state.threadId)}`, {
                    method: "PUT",
                    json: { title: next.trim() }
                });
                state.threadUpdatedAt = updated.updatedAt || Date.now();
                await syncThreadsFromServer();
            } catch (err) {
                Obsidianscout.showToast(err.message || String(err), "error");
            }
        });
    }
    if (el.deleteThread) {
        el.deleteThread.addEventListener("click", async () => {
            if (!state.threadId || state.busy) return;
            if (!await window.Obsidianscout.confirmDialog(t("ai.threads.delete_confirm", "Delete this chat thread?"), { danger: true })) return;
            try {
                await Obsidianscout.request(`/api/assistant/threads/${encodeURIComponent(state.threadId)}`, { method: "DELETE" });
                state.threadId = null;
                state.threadUpdatedAt = 0;
                await loadThreadsForEvent(state.eventKey);
            } catch (err) {
                Obsidianscout.showToast(err.message || String(err), "error");
            }
        });
    }
    if (typeof Obsidianscout.onInvalidate === "function") {
        Obsidianscout.onInvalidate(["assistant-threads"], () => syncThreadsFromServer(), 1000, () => "");
        Obsidianscout.onInvalidate(["scouting", "qual-scouting", "pit-scouting", "matches", "teams"], () => refreshEventContextSilently(), 1200, () => "");
    }
}

async function refreshEventContextSilently(forceWhenBusy = false) {
    if (!state.eventKey || (!forceWhenBusy && state.busy)) return;
    try {
        const fresh = await Data.loadContext({ eventKey: state.eventKey, force: true });
        fresh.agent = { ...(state.ctx && state.ctx.agent ? state.ctx.agent : {}), kinds: state.agentKinds || [], mode: agentModeOn(), threadId: state.threadId };
        fresh.onEventChanged = (updatedCtx) => {
            state.eventKey = updatedCtx.eventKey || state.eventKey;
            updateContextBar(updatedCtx);
        };
        state.ctx = fresh;
        fresh.uiControl = ensureUiControl();
        updateContextBar(fresh);
    } catch (_) { /* keep existing ctx */ }
}

async function ensureActiveThread(seedTitle = "") {
    if (state.threadId) return state.threadId;
    try {
        const dto = await Obsidianscout.request("/api/assistant/threads", {
            method: "POST",
            json: { eventKey: state.eventKey || "", title: seedTitle.slice(0, 80), messagesJson: "[]" }
        });
        state.threadId = dto.id;
        state.threadUpdatedAt = dto.updatedAt || Date.now();
        syncAgentThreadId();
        state.threads = [{ id: dto.id, eventKey: dto.eventKey, title: dto.title, messageCount: dto.messageCount, createdAt: dto.createdAt, updatedAt: dto.updatedAt }, ...state.threads];
        renderThreadSelect();
        return dto.id;
    } catch (_) {
        return null;
    }
}

async function saveConversation() {
    const trimmed = state.history.slice(-80);
    await AI.idbSet("conversations", conversationKey(), trimmed.slice(-40)).catch(() => {});
    try {
        const messagesJson = JSON.stringify(trimmed);
        if (!state.threadId) {
            if (!trimmed.length) return;
            const dto = await Obsidianscout.request("/api/assistant/threads", {
                method: "POST",
                json: { eventKey: state.eventKey || "", messagesJson }
            });
            state.threadId = dto.id;
            state.threadUpdatedAt = dto.updatedAt || Date.now();
            syncAgentThreadId();
        } else {
            const dto = await Obsidianscout.request(`/api/assistant/threads/${encodeURIComponent(state.threadId)}`, {
                method: "PUT",
                json: { messagesJson }
            });
            state.threadUpdatedAt = dto.updatedAt || Date.now();
        }
        await syncThreadsFromServer();
    } catch (_) { /* offline fallback already saved in IndexedDB */ }
}

function renderSuggestions() {
    const ctx = state.ctx;
    el.suggestions.innerHTML = "";
    if (!ctx) return;
    const top = Data.rankTeams(ctx, ctx.metrics[0]).slice(0, 2).map((r) => r.teamNumber);
    const autoMetric = ctx.metrics.find((m) => m.id === "score_auto");
    // Each chip carries its tool route, so it works in every language without parsing the translated text.
    const metricLabel = (id) => (ctx.metrics.find((m) => m.id === id) || {}).label;
    const prompts = [
        autoMetric ? { text: fmt(t("ai.suggest.top_auto", "Top 5 teams by {metric}"), { metric: autoMetric.label.toLowerCase() }), route: { tool: "top_teams", args: { metric: autoMetric.label, n: 5 } } } : null,
        top.length === 2 ? { text: fmt(t("ai.suggest.compare", "Compare {a} and {b}"), { a: top[0], b: top[1] }), route: { tool: "compare_teams", args: { teams: top } } } : null,
        top.length ? { text: fmt(t("ai.suggest.notes", "Summarize the notes on {a}"), { a: top[0] }), route: { tool: "summarize_notes", args: { team: top[0] } } } : null,
        ctx.matches.length && ctx.ourTeam ? { text: t("ai.suggest.next_match", "Preview our next match"), route: { tool: "match_preview", args: { match: "next" } } } : null,
        { text: t("ai.suggest.picks", "Who should we pick for our alliance?"), route: { tool: "pick_candidates", args: { n: 8 } } },
        { text: t("ai.suggest.scatter", "Scatter auto vs teleop"), route: { tool: "scatter", args: { metric_x: metricLabel("score_auto"), metric_y: metricLabel("score_teleop") } } }
    ].filter(Boolean);
    prompts.forEach(({ text, route }) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "assistant-chip";
        chip.textContent = text;
        chip.addEventListener("click", () => ask(text, route));
        el.suggestions.appendChild(chip);
    });
}

function renderTranscript() {
    el.transcript.innerHTML = "";
    if (!state.history.length) {
        const empty = document.createElement("div");
        if (isZacharyMode()) {
            empty.className = "assistant-empty zachary-empty";
            empty.innerHTML = `
                <div class="zachary-avatar-column">
                    <img src="/assets/images/zachary.png" alt="Zachary" class="tutorial-hero-avatar zachary-interactive-avatar" id="assistant-empty-zachary-avatar" title="Click me for a tip!" />
                    <span class="zachary-avatar-badge">Zachary</span>
                </div>
                <div class="zachary-speech-bubble">
                    <div class="zachary-bubble-header">
                        <span class="zachary-name">Zachary</span>
                        <span class="zachary-badge">Your Assistant</span>
                    </div>
                    <p class="zachary-bubble-text" id="assistant-empty-zachary-text">
                        Hey there! I'm Zachary, your scouting assistant. Ask me anything about our teams, matches, alliance picks, rankings, or click a suggestion below!
                    </p>
                </div>
            `;
            const av = empty.querySelector("#assistant-empty-zachary-avatar");
            if (av) {
                av.addEventListener("click", () => {
                    av.classList.add("zachary-wiggle");
                    setTimeout(() => av.classList.remove("zachary-wiggle"), 600);
                    const quips = [
                        "Did you know you can ask me to compare teams by name (like 'Citrus Circuits') or by number?",
                        "I can search through our scouts' qualitative notes for key phrases like 'defense' or 'fast intake'!",
                        "Try asking 'Who should we pick?' for alliance selection recommendations.",
                        "Need a deep dive on any team? Just ask 'Tell me about team 254' or by their name!"
                    ];
                    const q = quips[Math.floor(Math.random() * quips.length)];
                    const txt = empty.querySelector("#assistant-empty-zachary-text");
                    if (txt) txt.textContent = q;
                    if (!isZacharyMuted()) speakZachary(q);
                });
            }
        } else {
            empty.className = "assistant-empty";
            empty.innerHTML = `<i class="fa-solid fa-robot"></i><p></p>`;
            empty.querySelector("p").textContent = t("ai.assistant.empty", "Ask a question, or pick a suggestion below. Example: \"Who has the best endgame?\"");
        }
        el.transcript.appendChild(empty);
        return;
    }
    state.history.forEach((msg) => {
        if (msg.role === "user") appendUser(msg.content);
        else renderAssistantMessage(appendAssistant(), msg);
    });
    el.transcript.scrollTop = el.transcript.scrollHeight;
}

function appendUser(text) {
    const empty = el.transcript.querySelector(".assistant-empty");
    if (empty) empty.remove();
    const bubble = document.createElement("div");
    bubble.className = "assistant-msg user";
    bubble.textContent = text;
    el.transcript.appendChild(bubble);
    return bubble;
}

function appendAssistant() {
    const bubble = document.createElement("div");
    bubble.className = "assistant-msg bot";
    const isZachary = isZacharyMode();
    const zacharyHeaderHtml = isZachary ? `
        <div class="assistant-bot-header">
            <img src="/assets/images/zachary.png" alt="Zachary" class="assistant-bot-avatar" title="Zachary" />
            <div class="assistant-bot-meta">
                <span class="assistant-bot-name">Zachary</span>
                <span class="assistant-bot-badge">Assistant</span>
            </div>
            <button type="button" class="btn-assistant-audio-speak" title="Listen to Zachary" aria-label="Listen to Zachary">
                <i class="fa-solid fa-volume-high"></i>
            </button>
        </div>
    ` : "";
    bubble.innerHTML = `${zacharyHeaderHtml}<div class="assistant-cards"></div><div class="assistant-text ai-markdown"></div><div class="assistant-status ai-muted"></div><div class="assistant-meta"></div>`;

    if (isZachary) {
        const audioBtn = bubble.querySelector(".btn-assistant-audio-speak");
        const av = bubble.querySelector(".assistant-bot-avatar");
        if (av) {
            av.addEventListener("click", () => {
                av.classList.add("zachary-wiggle");
                setTimeout(() => av.classList.remove("zachary-wiggle"), 600);
            });
        }
        if (audioBtn) {
            audioBtn.addEventListener("click", () => {
                if (currentlySpeakingButton === audioBtn || audioBtn.classList.contains("is-speaking")) {
                    stopZacharySpeech();
                    resetAllAudioButtons();
                    return;
                }

                stopZacharySpeech();
                resetAllAudioButtons();

                const textEl = bubble.querySelector(".assistant-text .ai-answer-body") || bubble.querySelector(".assistant-text");
                const rawText = textEl ? textEl.textContent : "";
                const cleanSpeakText = rawText.replace(/<thought>[\s\S]*?<\/thought>/gi, "").replace(/[#*`_]/g, "").trim();
                if (!cleanSpeakText) return;

                audioBtn.innerHTML = `<i class="fa-solid fa-circle-stop"></i>`;
                audioBtn.classList.add("is-speaking");
                audioBtn.title = "Stop listening";
                audioBtn.setAttribute("aria-label", "Stop listening");
                currentlySpeakingButton = audioBtn;

                speakZachary(cleanSpeakText, {
                    onEnd: () => {
                        if (currentlySpeakingButton === audioBtn) {
                            resetAllAudioButtons();
                        }
                    },
                    onError: () => {
                        if (currentlySpeakingButton === audioBtn) {
                            resetAllAudioButtons();
                        }
                    }
                });
            });
        }
    }
    el.transcript.appendChild(bubble);
    return bubble;
}

// ------------------------------------------------------------------ agent steps ("plan line")

const STEP_ICONS = { running: "progress_activity", done: "check_circle", error: "error", rejected: "block" };

/** The list of steps an answer took, ticked off as each tool runs. Shown once there are two or more. */
function renderSteps(bubble, steps, { open = false } = {}) {
    let box = bubble.querySelector(".agent-steps");
    if (!steps || steps.length < 2) {
        if (box) box.remove();
        return;
    }
    if (!box) {
        box = document.createElement("details");
        box.className = "agent-steps";
        bubble.insertBefore(box, bubble.querySelector(".assistant-cards"));
    }
    box.open = open;
    const done = steps.filter((s) => s.status !== "running").length;
    box.innerHTML = "";
    const summary = document.createElement("summary");
    summary.textContent = fmt(t("agent.steps.summary", "{done} of {total} steps"), { done, total: steps.length });
    box.appendChild(summary);
    const ol = document.createElement("ol");
    steps.forEach((s) => {
        const li = document.createElement("li");
        li.className = `agent-step agent-step-${s.status}`;
        const icon = document.createElement("span");
        icon.className = "material-symbols-outlined agent-ms";
        icon.setAttribute("aria-hidden", "true");
        icon.textContent = STEP_ICONS[s.status] || "radio_button_unchecked";
        const label = document.createElement("span");
        label.textContent = toolTitle(s.name);
        li.append(icon, label);
        if (s.detail) {
            const detail = document.createElement("span");
            detail.className = "agent-step-detail";
            detail.textContent = s.detail;
            li.appendChild(detail);
        }
        const sr = document.createElement("span");
        sr.className = "sr-only";
        sr.textContent = ` (${t(`agent.steps.${s.status}`, s.status)})`;
        li.appendChild(sr);
        ol.appendChild(li);
    });
    box.appendChild(ol);
}

function renderAssistantMessage(bubble, msg) {
    renderSteps(bubble, msg.steps);
    const cards = bubble.querySelector(".assistant-cards");
    cards.innerHTML = "";
    (msg.display || []).forEach((d) => renderToolCards(cards, d));
    renderAnswerText(bubble, msg.content, msg.unverified || []);
    const meta = bubble.querySelector(".assistant-meta");
    meta.innerHTML = "";
    if (msg.content) meta.appendChild(UI.aiBadge(msg.tier));
    if (msg.tier) {
        const tier = document.createElement("span");
        tier.className = "ai-muted";
        tier.textContent = msg.tier === AI.EXTERNAL_TIER_ID
            ? ` · ${t("ai.external.card_title", "External AI API")}`
            : ` · ${t("ai.tier." + msg.tier, msg.tier)}`;
        meta.appendChild(tier);
    }
}

function esc(text) {
    return String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function renderAnswerText(bubble, text, unverified) {
    const target = bubble.querySelector(".assistant-text");
    const { thought, content, isThinking } = UI.parseThoughtAndContent ? UI.parseThoughtAndContent(text || "") : { thought: "", content: text || "", isThinking: false };

    let html = "";
    if (thought || isThinking) {
        const openAttr = isThinking ? "open" : "";
        const spinnerHtml = isThinking ? `<span class="ai-thought-spinner"><i class="fa-solid fa-circle-notch fa-spin"></i></span>` : "";
        const labelText = isThinking ? t("ai.thought.thinking", "Thinking...") : t("ai.thought.process", "Thought Process");
        html += `
            <details class="ai-thought-box ${isThinking ? 'is-thinking' : ''}" ${openAttr}>
                <summary class="ai-thought-summary">
                    <span class="ai-thought-title">
                        <i class="fa-solid fa-brain"></i>
                        <span class="ai-thought-label">${esc(labelText)}</span>
                    </span>
                    ${spinnerHtml}
                </summary>
                <div class="ai-thought-content ai-markdown">${UI.renderMarkdown(thought)}</div>
            </details>
        `;
    }

    const bodyText = content || (!isThinking ? (text || "") : "");
    if (bodyText) {
        html += `<div class="ai-answer-body ai-markdown">${UI.renderMarkdown(bodyText)}</div>`;
    }

    target.innerHTML = html;
    if (unverified && unverified.length) {
        const answerBody = target.querySelector(".ai-answer-body") || target;
        markUnverified(answerBody, unverified);
    }
}

/** Wraps numbers the guardrail could not find in the data. */
function markUnverified(root, numbers) {
    const set = new Set(numbers.map(String));
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach((node) => {
        const parts = node.nodeValue.split(/(-?\d+(?:\.\d+)?)/);
        if (!parts.some((p) => set.has(String(Number(p))) && /\d/.test(p))) return;
        const frag = document.createDocumentFragment();
        parts.forEach((p) => {
            if (/^-?\d+(?:\.\d+)?$/.test(p) && set.has(String(Number(p)))) {
                const span = document.createElement("span");
                span.className = "ai-unverified";
                span.title = t("ai.unverified", "This number was not found in your scouting data - double-check it.");
                span.textContent = p;
                frag.appendChild(span);
            } else {
                frag.appendChild(document.createTextNode(p));
            }
        });
        node.parentNode.replaceChild(frag, node);
    });
}

// ------------------------------------------------------------------ tool result cards & artifacts

function renderToolCards(container, d) {
    if (d.proposal) {
        mountProposal(container, d.proposal);
        return;
    }
    if (d.artifact) container.appendChild(artifactCard(d.artifact));
    if (d.table && d.table.rows && d.table.rows.length) container.appendChild(tableCard(d.title, d.table));
    if (d.chart) container.appendChild(chartCard(d.chart));
    if (d.links && d.links.length) {
        const row = document.createElement("div");
        row.className = "assistant-links";
        d.links.forEach((link) => {
            const href = typeof link?.href === "string" ? link.href.trim() : "";
            if (!href.startsWith("/") || href.startsWith("//") || href.includes("\\")) return;
            const a = document.createElement("a");
            a.className = "btn ghost btn-sm";
            a.href = href;
            a.textContent = link.label;
            row.appendChild(a);
        });
        container.appendChild(row);
    }
}

function artifactCard(artifact) {
    const card = document.createElement("div");
    card.className = "assistant-artifact-card";
    const typeLabel = {
        strategy: "Strategy Brief",
        worksheet: "Alliance Worksheet",
        dossier: "Team Dossier",
        report: "Scouting Report",
        dashboard: "Interactive Dashboard"
    }[artifact.type] || "Artifact";

    const iconClass = {
        strategy: "fa-chess",
        worksheet: "fa-table-list",
        dossier: "fa-id-card",
        report: "fa-file-lines",
        dashboard: "fa-chart-pie"
    }[artifact.type] || "fa-file-lines";

    const escapeHtml = (str) => String(str || "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));

    card.innerHTML = `
        <div class="artifact-icon"><i class="fa-solid ${iconClass}"></i></div>
        <div class="artifact-info">
            <span class="artifact-badge">${escapeHtml(typeLabel)}</span>
            <div class="artifact-title">${escapeHtml(artifact.title || "Scouting Artifact")}</div>
            <div class="artifact-snippet">${escapeHtml(artifact.summary || artifact.markdown?.slice(0, 120)?.replace(/[#*`\n]/g, " ") || "")}</div>
        </div>
        <button type="button" class="btn btn-sm btn-open-artifact"><i class="fa-solid fa-arrow-up-right-from-square"></i> Open Artifact</button>
    `;

    card.querySelector(".btn-open-artifact").addEventListener("click", () => openArtifactModal(artifact));
    return card;
}

function openArtifactModal(artifact) {
    state.activeArtifact = artifact;
    const modal = document.getElementById("assistant-artifact-modal");
    if (!modal) return;
    const titleEl = document.getElementById("artifact-modal-title");
    const badgeEl = document.getElementById("artifact-type-badge");
    const contentEl = document.getElementById("artifact-modal-content");

    if (titleEl) titleEl.textContent = artifact.title || "Artifact";
    if (badgeEl) badgeEl.textContent = artifact.type ? artifact.type.toUpperCase() : "ARTIFACT";
    if (contentEl) {
        contentEl.innerHTML = UI.renderMarkdown(artifact.markdown || "");
        if (artifact.unverified && artifact.unverified.length) {
            markUnverified(contentEl, artifact.unverified);
            const warn = document.createElement("p");
            warn.className = "notice ai-warn";
            warn.textContent = t("ai.artifact.unverified", "Some numbers in this document were written by the AI and could not be found in your scouting data. They are underlined - double-check them.");
            contentEl.prepend(warn);
        }
    }

    modal.classList.remove("hidden");
}

function wireArtifactModal() {
    const modal = document.getElementById("assistant-artifact-modal");
    if (!modal) return;

    const btnClose = document.getElementById("artifact-btn-close");
    if (btnClose) btnClose.addEventListener("click", () => modal.classList.add("hidden"));

    const backdrop = modal.querySelector(".modal-backdrop");
    if (backdrop) backdrop.addEventListener("click", () => modal.classList.add("hidden"));

    const btnCopy = document.getElementById("artifact-btn-copy");
    if (btnCopy) {
        btnCopy.addEventListener("click", () => {
            if (state.activeArtifact && state.activeArtifact.markdown) {
                navigator.clipboard.writeText(state.activeArtifact.markdown);
                Obsidianscout.showToast("Artifact markdown copied to clipboard!", "success");
            }
        });
    }

    const btnDownload = document.getElementById("artifact-btn-download");
    if (btnDownload) {
        btnDownload.addEventListener("click", () => {
            if (state.activeArtifact) {
                const blob = new Blob([state.activeArtifact.markdown || ""], { type: "text/markdown;charset=utf-8" });
                const a = document.createElement("a");
                a.href = URL.createObjectURL(blob);
                a.download = `${String(state.activeArtifact.title || "artifact").replace(/[^a-z0-9-_]+/gi, "_")}.md`;
                a.click();
                setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            }
        });
    }
}

function tableCard(title, table) {
    const card = document.createElement("div");
    card.className = "assistant-card";
    const head = document.createElement("div");
    head.className = "assistant-card-head";
    const label = document.createElement("span");
    label.textContent = title || t("ai.card.data", "Data");
    const csv = document.createElement("button");
    csv.type = "button";
    csv.className = "btn ghost btn-sm";
    csv.innerHTML = `<span class="material-symbols-outlined">download</span> CSV`;
    csv.addEventListener("click", () => downloadCsv(title || "assistant-data", table));
    head.append(label, csv);
    const wrap = document.createElement("div");
    wrap.className = "assistant-table-wrap";
    const tbl = document.createElement("table");
    tbl.className = "table";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    table.columns.forEach((c) => { const th = document.createElement("th"); th.textContent = c; hr.appendChild(th); });
    thead.appendChild(hr);
    const tbody = document.createElement("tbody");
    table.rows.forEach((r) => {
        const tr = document.createElement("tr");
        r.forEach((c) => { const td = document.createElement("td"); td.textContent = c === null || c === undefined ? "-" : String(c); tr.appendChild(td); });
        tbody.appendChild(tr);
    });
    tbl.append(thead, tbody);
    wrap.appendChild(tbl);
    card.append(head, wrap);
    return card;
}

function downloadCsv(name, table) {
    const escCsv = (v) => {
        const s = v === null || v === undefined ? "" : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [table.columns, ...table.rows].map((r) => r.map(escCsv).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${String(name).replace(/[^a-z0-9-_]+/gi, "_").slice(0, 60) || "data"}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function themeTokens() {
    const styles = getComputedStyle(document.body);
    return {
        text: styles.getPropertyValue("--ink").trim() || "#0f172a",
        accent: styles.getPropertyValue("--accent").trim() || "#2563eb",
        grid: document.body.classList.contains("theme-dark") ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)"
    };
}

function chartCard(rawSpec) {
    // Older saved conversations may hold charts in a pre-normalised shape.
    const spec = normalizeChart(rawSpec) || rawSpec;
    const card = document.createElement("div");
    card.className = "assistant-card";
    const head = document.createElement("div");
    head.className = "assistant-card-head";
    head.textContent = spec.title || "";
    const plot = document.createElement("div");
    plot.className = "assistant-chart";
    card.append(head, plot);
    const draw = () => {
        if (!window.Plotly) { setTimeout(draw, 200); return; }
        const theme = themeTokens();
        const palette = ["#2563eb", "#f59e0b", "#10b981", "#ef4444", "#8b5cf6", "#06b6d4", "#ec4899", "#6366f1"];
        let traces;
        let layout = {
            height: 320, margin: { l: 50, r: 20, t: 20, b: 50 },
            paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
            font: { color: theme.text, size: 12 },
            showlegend: (spec.series || []).length > 1,
            legend: { orientation: "h", y: -0.25 }
        };

        if (spec.type === "scatter") {
            const pts = spec.points || [];
            const showLabels = pts.length <= 15;
            if (pts.length > 0) {
                traces = [{
                    type: "scatter", mode: showLabels ? "markers+text" : "markers",
                    x: pts.map((p) => p.x), y: pts.map((p) => p.y), text: pts.map((p) => String(p.name || p.team)),
                    textposition: "top center", textfont: { size: 10, color: theme.text },
                    marker: { size: 10, color: pts.map((p) => (p.team === spec.highlight ? "#ef4444" : theme.accent)), line: { color: "rgba(255,255,255,0.4)", width: 1 } },
                    hovertemplate: "<b>%{text}</b><br>" + (spec.xTitle || "X") + ": %{x}<br>" + (spec.yTitle || "Y") + ": %{y}<extra></extra>"
                }];
            } else if (spec.series && spec.series.length) {
                traces = spec.series.map((s, i) => {
                    const sLen = (s.x || []).length;
                    const sLabels = sLen <= 15;
                    return {
                        type: "scatter", mode: sLabels ? "markers+text" : "markers", name: s.name,
                        x: s.x, y: s.y, text: s.text || (s.x ? s.x.map((_, idx) => String(idx + 1)) : []),
                        textposition: "top center", textfont: { size: 10, color: theme.text },
                        marker: { size: 10, color: s.color || palette[i % palette.length], line: { color: "rgba(255,255,255,0.4)", width: 1 } },
                        hovertemplate: "<b>%{text}</b><br>" + (spec.xTitle || "X") + ": %{x}<br>" + (spec.yTitle || "Y") + ": %{y}<extra></extra>"
                    };
                });
            } else {
                traces = [{
                    type: "scatter", mode: "markers",
                    x: spec.x || [], y: spec.y || [], text: spec.text || [],
                    marker: { size: 10, color: theme.accent },
                    hovertemplate: "<b>%{text}</b><br>" + (spec.xTitle || "X") + ": %{x}<br>" + (spec.yTitle || "Y") + ": %{y}<extra></extra>"
                }];
            }
            layout.xaxis = { title: spec.xTitle || "", gridcolor: theme.grid, zeroline: false };
            layout.yaxis = { title: spec.yTitle || "", gridcolor: theme.grid, zeroline: false };
            layout.hovermode = "closest";
        } else if (spec.type === "line") {
            traces = (spec.series || []).map((s, i) => ({
                type: "scatter", mode: "lines+markers", name: s.name, x: s.x || spec.x, y: s.y,
                line: { color: s.color || palette[i % palette.length], width: 2.5 },
                marker: { size: 6 }
            }));
            layout.xaxis = { title: spec.xTitle || "", gridcolor: theme.grid, type: "category" };
            layout.yaxis = { title: spec.yTitle || "", gridcolor: theme.grid };
        } else if (spec.type === "radar" || spec.type === "scatterpolar") {
            traces = (spec.series || []).map((s, i) => ({
                type: "scatterpolar", r: s.r, theta: s.theta || spec.theta,
                name: s.name, fill: "toself",
                line: { color: s.color || palette[i % palette.length] }
            }));
            layout.polar = {
                radialaxis: { visible: true, gridcolor: theme.grid },
                angularaxis: { gridcolor: theme.grid }
            };
        } else if (spec.type === "pie" || spec.type === "donut") {
            traces = [{
                type: "pie", hole: spec.type === "donut" ? 0.45 : 0,
                labels: spec.labels || spec.x, values: spec.values || (spec.series && spec.series[0]?.y),
                marker: { colors: palette }
            }];
        } else if (spec.type === "box") {
            traces = (spec.series || []).map((s, i) => ({
                type: "box", name: s.name, y: s.y, boxpoints: "all", jitter: 0.3, pointpos: -1.8,
                marker: { color: palette[i % palette.length] }
            }));
            layout.yaxis = { title: spec.yTitle || "", gridcolor: theme.grid };
        } else if (spec.type === "stackedBar") {
            traces = (spec.series || []).map((s, i) => ({
                type: "bar", name: s.name, x: spec.x, y: s.y,
                marker: { color: s.color || palette[i % palette.length] }
            }));
            layout.barmode = "stack";
            layout.xaxis = { title: spec.xTitle || "", gridcolor: theme.grid, type: "category" };
            layout.yaxis = { title: spec.yTitle || "", gridcolor: theme.grid };
        } else {
            // bar / groupedBar
            const isHorizontal = spec.orientation === "h" || spec.horizontal;
            traces = (spec.series || []).map((s, i) => ({
                type: "bar", name: s.name,
                x: isHorizontal ? (s.x || s.y) : spec.x,
                y: isHorizontal ? (s.y || spec.x) : s.y,
                orientation: isHorizontal ? "h" : "v",
                marker: { color: s.color || palette[i % palette.length] }
            }));
            layout.barmode = "group";
            layout.xaxis = { title: spec.xTitle || "", gridcolor: theme.grid, type: isHorizontal ? "linear" : "category" };
            layout.yaxis = { title: spec.yTitle || "", gridcolor: theme.grid, type: isHorizontal ? "category" : "linear" };
        }

        window.Plotly.newPlot(plot, traces, layout, { responsive: true, displayModeBar: false, displaylogo: false });
    };
    setTimeout(draw, 0);
    return card;
}

// ------------------------------------------------------------------ asking

function setBusy(busy) {
    state.busy = busy;
    el.send.disabled = busy;
    el.stop.classList.toggle("hidden", !busy);
    el.input.disabled = busy;
}

function wireForm() {
    wireArtifactModal();
    el.form.addEventListener("submit", (e) => {
        e.preventDefault();
        ask(el.input.value.trim());
    });
    el.input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            el.form.requestSubmit();
        }
    });
    el.stop.addEventListener("click", () => state.controller && state.controller.abort());
    el.clear.addEventListener("click", async () => {
        state.history = [];
        await saveConversation();
        renderTranscript();
    });
    el.refresh.addEventListener("click", () => loadEvent(state.eventKey, true));
}

async function ask(question, route = null, revise = null, options = {}) {
    if (!question || state.busy || !state.ctx) return;
    stopZacharySpeech();
    if (!options.silentUser) el.input.value = "";
    setBusy(true);
    if (!options.silentUser) appendUser(question);
    const bubble = appendAssistant();
    const status = bubble.querySelector(".assistant-status");
    const cards = bubble.querySelector(".assistant-cards");
    state.activeCardsEl = cards;
    const display = [];
    const steps = [];
    let finalText = "";
    let unverified = [];
    state.controller = new AbortController();
    el.transcript.scrollTop = el.transcript.scrollHeight;

    try {
        await ensureActiveThread(question);
        if (/^(?:now\??|check(?:\s+(?:again|now|for it|it))?\??|refresh|reload|recheck|try again|update|did it show up\??|is it there\??)$/i.test(question.trim()) ||
            /\b(?:newly submitted|check again|refresh)\b/i.test(question)) {
            await refreshEventContextSilently(true);
        }
        const tierId = el.tier.value || undefined;
        const { tier } = await UI.ensureModelReady({ tierId });
        const history = state.history.map((h) => ({ role: h.role, content: h.content, display: h.display }));
        if (state.ctx.agent) state.ctx.agent.model = tier && tier.isExternal ? (tier.name || "External API") : "";
        await Tools.answerQuestion({
            question,
            history,
            ctx: state.ctx,
            tier,
            route,
            reviseProposal: revise,
            noTools: !!options.noTools,
            signal: state.controller.signal,
            onEvent: (ev) => {
                if (ev.type === "status") status.textContent = ev.text;
                else if (ev.type === "thought" && ev.full) {
                    let th = bubble.querySelector(".assistant-thought.live");
                    if (!th) {
                        th = document.createElement("details");
                        th.className = "assistant-thought live";
                        th.open = true;
                        const sum = document.createElement("summary");
                        sum.textContent = "Thinking...";
                        const pre = document.createElement("div");
                        pre.className = "assistant-thought-body";
                        th.append(sum, pre);
                        const stepsEl = bubble.querySelector(".assistant-steps");
                        if (stepsEl && stepsEl.nextSibling) bubble.insertBefore(th, stepsEl.nextSibling);
                        else bubble.insertBefore(th, cards);
                    }
                    const body = th.querySelector(".assistant-thought-body");
                    if (body) body.textContent = ev.full;
                }
                else if (ev.type === "tool_start") {
                    steps.push({ name: ev.name, status: "running" });
                    renderSteps(bubble, steps, { open: true });
                } else if (ev.type === "tool_rejected") {
                    steps.push({ name: ev.name, status: "rejected", detail: (ev.errors || [])[0] ? String(ev.errors[0]).slice(0, 140) : "" });
                    renderSteps(bubble, steps, { open: true });
                } else if (ev.type === "tool") {
                    const step = steps.slice().reverse().find((s) => s.name === ev.name && s.status === "running");
                    if (step) {
                        const err = ev.result.facts && ev.result.facts.error;
                        step.status = err ? "error" : "done";
                        step.detail = err ? String(err).slice(0, 140) : (ev.result.proposal ? ev.result.proposal.title : "");
                        renderSteps(bubble, steps, { open: true });
                    }
                    // A corrected draft (after the self-check or inline revision) replaces the card of the draft it fixes.
                    if (ev.result.replaces) {
                        const old = cards.querySelector(`.proposal-card[data-proposal-id="${CSS.escape(ev.result.replaces)}"]`);
                        if (old) old.remove();
                        else refreshProposalCards();
                        const i = display.findIndex((x) => x.proposal && x.proposal.id === ev.result.replaces);
                        if (i >= 0) display.splice(i, 1);
                    }
                    // An in-place update keeps the updated proposal synced on any earlier card in the transcript.
                    if (ev.result.updatedId && ev.result.proposal) {
                        storeProposal(ev.result.proposal);
                        el.transcript.querySelectorAll(`.proposal-card[data-proposal-id="${CSS.escape(ev.result.updatedId)}"]`)
                            .forEach((oldCard) => oldCard.replaceWith(mountProposal(document.createDocumentFragment(), ev.result.proposal)));
                    }
                    const d = {
                        tool: ev.name,
                        title: ev.result.table ? ((ev.result.facts && ev.result.facts.title) || toolTitle(ev.name)) : "",
                        table: ev.result.table || null,
                        chart: ev.result.chart || null,
                        artifact: ev.result.artifact || null,
                        proposal: ev.result.proposal || null,
                        links: ev.result.links || null,
                        // The spec behind a built table / chart, so a follow-up can edit it ("remove OPR from that table").
                        spec: ev.result.spec || null
                    };
                    display.push(d);
                    renderToolCards(cards, d);
                } else if (ev.type === "token") {
                    renderAnswerText(bubble, ev.full, []);
                } else if (ev.type === "done") {
                    finalText = ev.text;
                    unverified = ev.unverified || [];
                }
                el.transcript.scrollTop = el.transcript.scrollHeight;
            }
        });
        status.textContent = "";
        const msg = { role: "assistant", content: finalText, display, unverified, tier: tier.id, steps: steps.map(({ name, status: s, detail }) => ({ name, status: s === "running" ? "done" : s, detail })) };
        bubble.querySelectorAll(".assistant-thought.live").forEach((elTh) => elTh.remove());
        renderAssistantMessage(bubble, msg);
        if (options.silentUser) state.history.push(msg);
        else state.history.push({ role: "user", content: question }, msg);
        await saveConversation();
    } catch (err) {
        status.textContent = "";
        stopZacharySpeech();
        if (err.name === "AbortError") {
            const partial = bubble.querySelector(".assistant-text").textContent;
            if (!partial) bubble.querySelector(".assistant-text").textContent = t("ai.stopped", "Stopped.");
        } else if (err.userCancelled) {
            bubble.remove();
        } else {
            const p = document.createElement("p");
            p.className = "notice ai-warn";
            p.textContent = err.message || String(err);
            bubble.querySelector(".assistant-text").appendChild(p);
        }
    } finally {
        state.controller = null;
        state.activeCardsEl = null;
        setBusy(false);
        el.input.focus();
    }
}

function renderInlinePromptCard(cardEl) {
    const host = state.activeCardsEl || el.transcript;
    if (host) {
        host.appendChild(cardEl);
        el.transcript.scrollTop = el.transcript.scrollHeight;
    }
}

function ensureUiControl() {
    if (state.uiControl) return state.uiControl;
    state.uiControl = createUiControl({
        workspaceEl: document.getElementById("assistant-workspace"),
        paneEl: document.getElementById("assistant-ui-pane"),
        frameEl: document.getElementById("assistant-ui-frame"),
        urlEl: document.getElementById("assistant-ui-url"),
        statusEl: document.getElementById("assistant-ui-status"),
        promptEl: document.getElementById("assistant-ui-prompt"),
        logEl: document.getElementById("assistant-ui-log"),
        stopBtn: document.getElementById("assistant-ui-stop"),
        closeBtn: document.getElementById("assistant-ui-close"),
        onPermissionPrompt: ({ reason, startPath }) => new Promise((resolve) => {
            const card = document.createElement("div");
            card.className = "ui-perm-card";
            card.innerHTML = `
                <div class="ui-perm-head"><span class="material-symbols-outlined" aria-hidden="true">web</span><span>${t("ai.ui.perm_title", "Allow Web UI Control?")}</span></div>
                <p>${String(reason || "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]))}</p>
                <div class="ai-muted">Starting page: <code>${String(startPath || "/dashboard").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]))}</code></div>
                <label class="ui-perm-opts"><input type="checkbox" checked> <span>${t("ai.ui.confirm_writes", "Ask before Save / Delete / Submit clicks")}</span></label>
                <div class="ui-perm-actions">
                    <button type="button" class="btn btn-sm" data-allow="1">${t("ai.ui.allow", "Allow")}</button>
                    <button type="button" class="btn ghost btn-sm" data-deny="1">${t("ai.ui.deny", "Deny")}</button>
                </div>`;
            const chk = card.querySelector("input[type='checkbox']");
            const finish = (granted) => {
                card.querySelectorAll("button, input").forEach((x) => { x.disabled = true; });
                resolve({ granted, confirmWrites: !!(chk && chk.checked) });
            };
            card.querySelector("[data-allow]").addEventListener("click", () => finish(true));
            card.querySelector("[data-deny]").addEventListener("click", () => finish(false));
            renderInlinePromptCard(card);
        }),
        onQuestionPrompt: ({ question, options }) => new Promise((resolve) => {
            const card = document.createElement("div");
            card.className = "ui-ask-card";
            const safeQ = String(question || "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
            const safePlaceholder = String(t("ai.ui.reply_placeholder", "Type your answer...")).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]));
            card.innerHTML = `
                <div class="ui-ask-head"><span class="material-symbols-outlined" aria-hidden="true">help</span><span>${safeQ}</span></div>
                <div class="ui-ask-actions ui-ask-choices"></div>
                <div class="ui-ask-actions">
                    <input type="text" class="ui-ask-input" placeholder="${safePlaceholder}">
                    <button type="button" class="btn btn-sm" data-reply="1">${t("ai.ui.reply", "Reply")}</button>
                    <button type="button" class="btn ghost btn-sm" data-cancel="1">${t("ai.ui.cancel", "Cancel")}</button>
                </div>`;
            const choicesEl = card.querySelector(".ui-ask-choices");
            const input = card.querySelector(".ui-ask-input");
            const finish = (payload) => {
                card.querySelectorAll("button, input").forEach((x) => { x.disabled = true; });
                resolve(payload);
            };
            (options || []).forEach((opt) => {
                const b = document.createElement("button");
                b.type = "button";
                b.className = "af-chip";
                b.textContent = opt;
                b.addEventListener("click", () => finish({ answer: opt }));
                choicesEl.appendChild(b);
            });
            if (!options || !options.length) choicesEl.remove();
            card.querySelector("[data-reply]").addEventListener("click", () => {
                const val = input.value.trim();
                if (!val) { input.focus(); return; }
                finish({ answer: val });
            });
            input.addEventListener("keydown", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    const val = input.value.trim();
                    if (val) finish({ answer: val });
                }
            });
            card.querySelector("[data-cancel]").addEventListener("click", () => finish({ cancelled: true }));
            renderInlinePromptCard(card);
            input.focus();
        })
    });
    return state.uiControl;
}

function initPageContextChip() {
    const chip = document.getElementById("assistant-page-ctx");
    try {
        const raw = sessionStorage.getItem("obsidianscout:page_context");
        if (!raw) return;
        const pc = JSON.parse(raw);
        if (!pc || !pc.updatedAt || (Date.now() - pc.updatedAt) > 30 * 60 * 1000) return;
        const parts = [`Viewing ${pc.path || "/"}`];
        if (pc.team) parts.push(`team=${pc.team}`);
        if (pc.match) parts.push(`match=${pc.match}`);
        if (pc.eventKey) parts.push(`event=${pc.eventKey}`);
        state.pageContext = parts.join(", ");
        if (state.ctx) state.ctx.pageContext = state.pageContext;
        if (chip) {
            const label = pc.team ? `Team ${pc.team} (${pc.page})` : (pc.match ? `Match ${pc.match} (${pc.page})` : pc.path);
            chip.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">visibility</span><span>Page context: ${String(label).replace(/[<>&"]/g, "")}</span><button type="button" class="assistant-page-ctx-clear" aria-label="Clear page context">&times;</button>`;
            chip.classList.remove("hidden");
            chip.querySelector(".assistant-page-ctx-clear").addEventListener("click", () => {
                state.pageContext = "";
                if (state.ctx) state.ctx.pageContext = "";
                chip.classList.add("hidden");
                try { sessionStorage.removeItem("obsidianscout:page_context"); } catch (_) {}
            });
        }
    } catch (_) {}
}

document.addEventListener("DOMContentLoaded", initPageContextChip);
