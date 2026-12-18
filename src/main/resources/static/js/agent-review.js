/**
 * Assistant Reviews: the queue of changes the assistant drafted (AGENT_ASSISTANT_PLAN, "Review page").
 * Data: /api/agent/proposals (ai/agent/AgentProposalService.kt). The server only returns proposals this user may see:
 * their own, and submitted ones of a kind their role could make themselves.
 */
import { proposalCard, proposalAction, statusChip, timeAgo } from "./components/proposal-card.js";

const t = (key, fallback) => (window.Obsidianscout && typeof Obsidianscout.t === "function" ? Obsidianscout.t(key, fallback) : fallback);
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ms = (name) => `<span class="agent-ms" aria-hidden="true">${name}</span>`;

const state = { tab: "review", proposals: [], selectedId: null, kinds: [], members: null, me: null };
const el = {};

function waitForCommon() {
    return new Promise((resolve) => {
        if (window.Obsidianscout && window.Obsidianscout.requireAuth) return resolve();
        const timer = setInterval(() => {
            if (window.Obsidianscout && window.Obsidianscout.requireAuth) { clearInterval(timer); resolve(); }
        }, 30);
    });
}

document.addEventListener("DOMContentLoaded", async () => {
    await waitForCommon();
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) return;
    state.me = me;
    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();

    el.list = document.getElementById("agent-list");
    el.detail = document.getElementById("agent-detail");
    el.layout = document.getElementById("agent-layout");
    el.count = document.getElementById("agent-review-count");
    el.kind = document.getElementById("agent-kind-filter");
    el.person = document.getElementById("agent-person-filter");

    document.querySelectorAll(".agent-tab").forEach((tab) => tab.addEventListener("click", () => selectTab(tab.dataset.tab)));
    el.kind.addEventListener("change", renderList);
    el.person.addEventListener("change", renderList);

    try {
        state.kinds = await Obsidianscout.request("/api/agent/kinds", { noCache: true });
    } catch (err) {
        el.list.innerHTML = `<div class="agent-empty">${ms("block")}${esc(err.status === 404 ? t("agent.off", "The assistant agent is not turned on for your team.") : (err.message || String(err)))}</div>`;
        return;
    }
    state.kinds.forEach((k) => el.kind.insertAdjacentHTML("beforeend", `<option value="${esc(k.id)}">${esc(k.label)}</option>`));

    const params = new URLSearchParams(location.search);
    state.selectedId = params.get("id");
    // With nothing waiting for review, someone opening the page from a "your draft" link wants their own tab.
    await load();
    const hasReview = state.proposals.some(isReviewItem);
    if (!hasReview && state.proposals.some((p) => p.mine && (p.status === "draft" || p.status === "pending"))) selectTab("mine", false);
    if (state.selectedId) openDetail(state.selectedId);

    if (typeof Obsidianscout.onInvalidate === "function") {
        Obsidianscout.onInvalidate(["agent-proposals"], () => load(true), 600, () => "");
    }
});

const isReviewItem = (p) => p.status === "pending" && p.canReview;
const isMineOpen = (p) => p.mine && (p.status === "draft" || p.status === "pending");
const isHistory = (p) => !(p.status === "draft" || p.status === "pending");

async function load(quiet = false) {
    try {
        const res = await Obsidianscout.request("/api/agent/proposals?limit=200", { noCache: true });
        state.proposals = res.proposals || [];
        el.count.textContent = res.pendingReviewCount;
        el.count.classList.toggle("hidden", !res.pendingReviewCount);
    } catch (err) {
        if (!quiet) el.list.innerHTML = `<div class="agent-empty">${ms("cloud_off")}${esc(err.message || String(err))}</div>`;
        return;
    }
    const people = Array.from(new Map(state.proposals.map((p) => [p.createdBy, p.createdByName])).entries());
    const keep = el.person.value;
    el.person.innerHTML = `<option value="">${esc(t("agent.filter.anyone", "Anyone"))}</option>` + people.map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join("");
    el.person.value = people.some(([id]) => id === keep) ? keep : "";
    renderList();
    if (state.selectedId && quiet) openDetail(state.selectedId, true);
}

function selectTab(tab, render = true) {
    state.tab = tab;
    document.querySelectorAll(".agent-tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
    el.list.setAttribute("aria-labelledby", `tab-${tab}`);
    if (render) renderList();
}

function visible() {
    const filter = { review: isReviewItem, mine: isMineOpen, history: isHistory }[state.tab];
    return state.proposals.filter(filter)
        .filter((p) => !el.kind.value || p.kind === el.kind.value)
        .filter((p) => !el.person.value || p.createdBy === el.person.value);
}

function emptyState() {
    const text = {
        review: t("agent.empty.review", "Nothing waiting for review. When someone asks the assistant for a change that your role can make, it shows up here."),
        mine: t("agent.empty.mine", "You have no open drafts. Ask the assistant for a change, like \"assign quals 1-20\"."),
        history: t("agent.empty.history", "No decided proposals yet.")
    }[state.tab];
    return `<div class="agent-empty">${ms("inbox")}<p>${esc(text)}</p><p><a href="/assistant-features">${esc(t("agent.link.features", "What the assistant can do"))}</a></p></div>`;
}

function renderList() {
    const items = visible();
    if (!items.length) {
        el.list.innerHTML = emptyState();
        if (!state.selectedId) el.detail.innerHTML = "";
        return;
    }
    el.list.innerHTML = "";
    items.forEach((p) => {
        const warn = p.preview && p.preview.warnings ? p.preview.warnings.filter((w) => w.level !== "info").length : 0;
        const b = document.createElement("button");
        b.type = "button";
        b.className = "agent-list-item";
        b.setAttribute("aria-current", String(p.id === state.selectedId));
        b.innerHTML = `
            <div class="agent-li-top"><span class="agent-li-title">${ms(esc(p.icon))} ${esc(p.title)}</span>${statusChip(p.status)}</div>
            <div class="agent-li-meta">${esc(p.mine ? t("agent.meta.you_asked", "You asked") : t("agent.meta.asked_by", "Asked by {name}").replace("{name}", p.createdByName))} · ${esc(timeAgo(p.createdAt))}${p.eventKey ? ` · ${esc(p.eventKey)}` : ""}</div>
            <div class="agent-li-meta">${esc(p.preview ? p.preview.summary : (p.previewError || ""))}</div>
            ${warn ? `<div class="agent-li-warn">${ms("warning")} ${esc(t("agent.warn_count", "{n} warning(s)").replace("{n}", warn))}</div>` : ""}
            ${p.stale ? `<div class="agent-li-warn">${ms("sync_problem")} ${esc(t("agent.stale_short", "Data changed since drafted"))}</div>` : ""}`;
        b.addEventListener("click", () => openDetail(p.id));
        el.list.appendChild(b);
    });
}

async function openDetail(id, quiet = false) {
    state.selectedId = id;
    const url = new URL(location.href);
    url.searchParams.set("id", id);
    history.replaceState(null, "", url);
    el.list.querySelectorAll(".agent-list-item").forEach((b, i) => b.setAttribute("aria-current", String(visible()[i] && visible()[i].id === id)));
    if (!quiet) el.detail.innerHTML = `<div class="agent-empty">${ms("hourglass_top")}${esc(t("agent.loading", "Loading..."))}</div>`;
    let p;
    try {
        p = await proposalAction(id, "");
    } catch (err) {
        el.detail.innerHTML = `<div class="agent-empty">${ms("search_off")}${esc(err.message || String(err))}</div>`;
        return;
    }
    renderDetail(p);
}

function renderDetail(p) {
    el.layout.classList.add("has-detail");
    el.detail.innerHTML = "";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "btn ghost btn-sm agent-back";
    back.innerHTML = `${ms("arrow_back")}${esc(t("agent.back", "Back to the list"))}`;
    back.addEventListener("click", () => {
        el.layout.classList.remove("has-detail");
        state.selectedId = null;
        el.detail.innerHTML = "";
    });
    el.detail.appendChild(back);

    const card = proposalCard(p, {
        compact: false,
        onChange: (updated) => {
            const i = state.proposals.findIndex((x) => x.id === updated.id);
            if (i >= 0) state.proposals[i] = updated; else state.proposals.unshift(updated);
            if (el.count) {
                const pendingCount = state.proposals.filter((x) => x.status === "pending" && x.canReview).length;
                el.count.textContent = pendingCount ? String(pendingCount) : "";
                el.count.classList.toggle("hidden", !pendingCount);
            }
            renderDetail(updated);
            renderList();
            if (updated.status === "applied") Obsidianscout.showToast(t("agent.toast.applied", "Change applied."), "success");
            if (updated.status === "rejected") Obsidianscout.showToast(t("agent.toast.rejected", "Proposal rejected."), "info");
        }
    });
    el.detail.appendChild(card);
    if (p.mine && p.threadId) {
        const link = document.createElement("a");
        link.className = "btn ghost btn-sm";
        link.style.marginTop = "10px";
        link.href = `/assistant?thread=${encodeURIComponent(p.threadId)}`;
        link.innerHTML = `${ms("forum")}${esc(t("agent.open_thread", "Open chat thread"))}`;
        el.detail.appendChild(link);
    }

    if (p.canEdit) addEditor(card, p);
    addHistory(p);
}

// ------------------------------------------------------------------ editing before approval

async function addEditor(card, p) {
    const actions = card.querySelector(".proposal-card-actions");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-sm ghost";
    btn.innerHTML = `${ms("edit")}${esc(t("agent.btn.edit", "Edit"))}`;
    actions.appendChild(btn);
    const box = document.createElement("div");
    box.className = "agent-editor hidden";
    card.appendChild(box);
    btn.addEventListener("click", async () => {
        box.classList.toggle("hidden");
        if (box.classList.contains("hidden") || box.dataset.ready) return;
        box.dataset.ready = "1";
        if (p.kind === "assignments") await assignmentsEditor(box, p);
        else if (p.kind === "picklist.rank") pickListEditor(box, p);
        else box.innerHTML = `<p class="pv-empty">${esc(t("agent.edit.unsupported", "This kind can't be edited here."))}</p>`;
    });
}

async function saveEdit(p, payload) {
    const updated = await Obsidianscout.request(`/api/agent/proposals/${encodeURIComponent(p.id)}`, { method: "PUT", json: { payload } });
    const i = state.proposals.findIndex((x) => x.id === updated.id);
    if (i >= 0) state.proposals[i] = updated;
    renderDetail(updated);
    renderList();
    Obsidianscout.showToast(t("agent.toast.saved", "Draft updated. Check the preview, then approve."), "success");
}

async function assignmentsEditor(box, p) {
    if (!state.members) {
        try {
            state.members = await Obsidianscout.request("/api/agent/members", { noCache: true });
        } catch (err) {
            box.innerHTML = `<p class="pv-error">${esc(err.message || String(err))}</p>`;
            return;
        }
    }
    const payload = JSON.parse(JSON.stringify(p.payload));
    const options = (selected) => state.members.map((m) => `<option value="${esc(m.id)}"${m.id === selected ? " selected" : ""}>${esc(m.name)}</option>`).join("");
    const label = (a) => a.assignmentType === "PIT" ? `${t("agent.edit.pit", "Pit")} ${a.targetTeamNumber}` :
        `${(a.matchKey || "").split("_").pop().toUpperCase()}${a.targetTeamNumber ? ` · ${a.targetTeamNumber}` : ""}${a.allianceColor ? ` · ${a.allianceColor}` : ""}`;
    const rows = [
        ...(payload.add || []).map((a, i) => ({ list: "add", i, what: `${t("agent.edit.new", "New")}: ${label(a)}`, user: a.assignedUserId })),
        ...(payload.change || []).map((c, i) => ({ list: "change", i, what: t("agent.edit.reassign", "Reassign"), user: c.assignedUserId })),
        ...(payload.remove || []).map((id, i) => ({ list: "remove", i, what: t("agent.edit.remove", "Remove an assignment"), user: null }))
    ];
    box.innerHTML = `
        <h4>${esc(t("agent.edit.title", "Edit the draft"))}</h4>
        <p class="pv-empty">${esc(t("agent.edit.hint", "Change who scouts, or untick a line to leave it out. Saving re-checks everything."))}</p>
        <div class="table-scroll"><table class="table"><thead><tr><th>${esc(t("agent.edit.keep", "Keep"))}</th><th>${esc(t("agent.edit.what", "Change"))}</th><th>${esc(t("agent.edit.scout", "Scout"))}</th></tr></thead><tbody>
        ${rows.map((r, n) => `<tr><td><input type="checkbox" checked data-n="${n}" aria-label="${esc(t("agent.edit.keep", "Keep"))}"></td><td>${esc(r.what)}</td><td>${r.user ? `<select data-n="${n}">${options(r.user)}</select>` : ""}</td></tr>`).join("")}
        </tbody></table></div>
        <div class="proposal-card-actions"><button type="button" class="btn btn-sm">${ms("save")}${esc(t("agent.btn.save", "Save changes"))}</button></div>`;
    box.querySelector(".btn").addEventListener("click", async (e) => {
        const saveBtn = e.currentTarget;
        saveBtn.disabled = true;
        const keep = new Set(Array.from(box.querySelectorAll("input[type=checkbox]")).filter((c) => c.checked).map((c) => Number(c.dataset.n)));
        box.querySelectorAll("select").forEach((s) => {
            const r = rows[Number(s.dataset.n)];
            payload[r.list][r.i].assignedUserId = s.value;
        });
        const next = { ...payload, add: [], change: [], remove: [] };
        rows.forEach((r, n) => { if (keep.has(n)) next[r.list].push(payload[r.list][r.i]); });
        try {
            await saveEdit(p, next);
        } catch (err) {
            Obsidianscout.showToast(err.message || String(err), "error");
            saveBtn.disabled = false;
        }
    });
}

function pickListEditor(box, p) {
    const payload = JSON.parse(JSON.stringify(p.payload));
    box.innerHTML = `
        <h4>${esc(t("agent.edit.title", "Edit the draft"))}</h4>
        <label class="field"><span>${esc(t("agent.edit.order", "Teams in order, best first (one per line or comma separated)"))}</span>
        <textarea rows="8">${esc((payload.ranking || []).join("\n"))}</textarea></label>
        <label class="field"><span>${esc(t("agent.edit.dnp", "Add to Do Not Pick"))}</span><input type="text" value="${esc((payload.dnpAdd || []).join(", "))}"></label>
        <div class="proposal-card-actions"><button type="button" class="btn btn-sm">${ms("save")}${esc(t("agent.btn.save", "Save changes"))}</button></div>`;
    const nums = (s) => s.split(/[\s,]+/).map((x) => parseInt(x, 10)).filter((n) => n > 0);
    box.querySelector(".btn").addEventListener("click", async (e) => {
        const saveBtn = e.currentTarget;
        saveBtn.disabled = true;
        payload.ranking = nums(box.querySelector("textarea").value);
        payload.dnpAdd = nums(box.querySelector("input").value);
        try {
            await saveEdit(p, payload);
        } catch (err) {
            Obsidianscout.showToast(err.message || String(err), "error");
            saveBtn.disabled = false;
        }
    });
}

function addHistory(p) {
    if (!p.history || !p.history.length) return;
    const labels = {
        created: t("agent.h.created", "drafted"), edited: t("agent.h.edited", "edited"), submitted: t("agent.h.submitted", "submitted for review"),
        applied: t("agent.h.applied", "approved and applied"), failed: t("agent.h.failed", "approved, but it failed"),
        rejected: t("agent.h.rejected", "rejected"), withdrawn: t("agent.h.withdrawn", "withdrawn")
    };
    const box = document.createElement("div");
    box.className = "agent-history";
    box.innerHTML = `<strong>${esc(t("agent.history", "History"))}</strong><ol>${p.history.map((h) =>
        `<li>${esc(new Date(h.at).toLocaleString())}: ${esc(h.actorName)} ${esc(labels[h.action] || h.action)}${h.detail && h.action !== "created" ? ` (${esc(h.detail)})` : ""}</li>`).join("")}</ol>
        ${p.model ? `<p class="pv-empty">${esc(t("agent.drafted_with", "Drafted with {model}").replace("{model}", p.model))}</p>` : ""}`;
    el.detail.appendChild(box);
}
