/**
 * One assistant proposal as a card: kind, title, status, preview, reasons, and the actions this user may take.
 * Used by the assistant chat (compact) and the Assistant Reviews page (full). All decisions go to /api/agent/...,
 * where the server checks them against the requesting user's own access.
 */
import { renderProposalPreview } from "./proposal-preview.js";

const t = (key, fallback) => (window.Obsidianscout && typeof Obsidianscout.t === "function" ? Obsidianscout.t(key, fallback) : fallback);
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ms = (name) => `<span class="agent-ms" aria-hidden="true">${name}</span>`;

export const STATUS_META = {
    draft: { icon: "edit_note", label: () => t("agent.status.draft", "Draft") },
    pending: { icon: "hourglass_top", label: () => t("agent.status.pending", "Waiting for review") },
    applying: { icon: "progress_activity", label: () => t("agent.status.applying", "Applying") },
    applied: { icon: "check_circle", label: () => t("agent.status.applied", "Applied") },
    rejected: { icon: "cancel", label: () => t("agent.status.rejected", "Rejected") },
    failed: { icon: "error", label: () => t("agent.status.failed", "Failed") },
    expired: { icon: "timer_off", label: () => t("agent.status.expired", "Expired") },
    withdrawn: { icon: "undo", label: () => t("agent.status.withdrawn", "Withdrawn") }
};

export function statusChip(status) {
    const meta = STATUS_META[status] || { icon: "help", label: () => status };
    return `<span class="proposal-status" data-status="${esc(status)}">${ms(meta.icon)}${esc(meta.label())}</span>`;
}

export function timeAgo(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return t("agent.time.now", "just now");
    if (s < 3600) return t("agent.time.min", "{n} min ago").replace("{n}", Math.round(s / 60));
    if (s < 86400) return t("agent.time.hour", "{n} h ago").replace("{n}", Math.round(s / 3600));
    return new Date(ms).toLocaleDateString();
}

export async function proposalAction(id, action, body = {}) {
    const path = `/api/agent/proposals/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;
    return Obsidianscout.request(path, { method: action ? "POST" : "GET", json: action ? body : undefined, noCache: !action });
}

const QUICK_REASONS = [
    () => t("agent.reject.q1", "Wrong people"),
    () => t("agent.reject.q2", "Too many matches for one scout"),
    () => t("agent.reject.q3", "Wrong matches"),
    () => t("agent.reject.q4", "Not needed")
];

/**
 * @param p        AgentProposalDto
 * @param options  { compact, onChange(updatedDto), onOpen(dto): open the full view, inChat }
 */
export function proposalCard(p, options = {}) {
    const { compact = false, onChange = () => {}, onOpen = null, onRevise = null, inChat = false } = options;
    const card = document.createElement("article");
    card.className = "proposal-card";
    card.dataset.proposalId = p.id;
    card.setAttribute("aria-label", `${p.kindLabel}: ${p.title}`);

    const open = p.status === "draft" || p.status === "pending";
    const meta = [
        p.mine ? t("agent.meta.you_asked", "You asked") : t("agent.meta.asked_by", "Asked by {name}").replace("{name}", p.createdByName),
        timeAgo(p.createdAt),
        p.reviewedByName ? (p.status === "rejected" ? t("agent.meta.rejected_by", "rejected by {name}") : t("agent.meta.reviewed_by", "reviewed by {name}")).replace("{name}", p.reviewedByName) : null
    ].filter(Boolean).join(" · ");

    card.innerHTML = `
        <div class="proposal-card-head">
            <div class="proposal-card-icon">${ms(esc(p.icon || "smart_toy"))}</div>
            <div class="proposal-card-titles">
                <div class="proposal-card-kind">${esc(p.kindLabel)}</div>
                <div class="proposal-card-title">${esc(p.title)}</div>
                <div class="proposal-card-meta">${esc(meta)}</div>
            </div>
            ${statusChip(p.status)}
        </div>
        <div class="proposal-card-body"></div>
        ${p.stale && open ? `<div class="agent-stale">${ms("sync_problem")} ${esc(t("agent.stale", "The data changed since this was drafted. The preview below shows the change against today's data."))}</div>` : ""}
        ${p.rationale ? `<details class="proposal-why"${compact ? "" : " open"}><summary>${esc(t("agent.why", "Why the assistant suggests this"))}</summary><p>${esc(p.rationale)}</p></details>` : ""}
        ${p.reviewNote ? `<p class="proposal-card-result">${ms("comment")} ${esc(t("agent.review_note", "Reviewer's note:"))} ${esc(p.reviewNote)}</p>` : ""}
        <div class="proposal-card-result-slot"></div>
        <div class="proposal-card-actions"></div>
        <div class="agent-reject"></div>
        <div class="agent-revise"></div>`;

    const bodyEl = card.querySelector(".proposal-card-body");
    const preview = renderProposalPreview(p.preview, { compact, error: p.previewError });
    bodyEl.appendChild(preview);
    if (compact && onOpen) preview.addEventListener("pv:expand", () => onOpen(p));

    const resultSlot = card.querySelector(".proposal-card-result-slot");
    if (p.status === "applied" && p.result) {
        const safeHref = typeof p.result.link === "string" && p.result.link.startsWith("/") && !p.result.link.startsWith("//") && !p.result.link.includes("\\") ? p.result.link : "";
        const link = safeHref ? ` <a href="${esc(safeHref)}">${esc(t("agent.view_result", "View the change"))}</a>` : "";
        resultSlot.innerHTML = `<p class="proposal-card-result">${ms("check_circle")} ${esc(t("agent.applied_msg", "Applied."))}${link}</p>`;
    } else if (p.status === "failed" && p.result && p.result.error) {
        resultSlot.innerHTML = `<p class="proposal-card-result pv-error">${ms("error")} ${esc(p.result.error)}</p>`;
    }

    const actions = card.querySelector(".proposal-card-actions");
    const rejectBox = card.querySelector(".agent-reject");
    const reviseBox = card.querySelector(".agent-revise");
    const button = (label, icon, cls, handler) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `btn btn-sm ${cls}`;
        b.innerHTML = `${ms(icon)}${esc(label)}`;
        b.addEventListener("click", async () => {
            actions.querySelectorAll("button").forEach((x) => { x.disabled = true; });
            try {
                const updated = await handler();
                if (updated) onChange(updated);
            } catch (err) {
                Obsidianscout.showToast(err.message || String(err), "error");
                // A conflict usually means the data moved on: reload so the reviewer sees the current preview.
                if (err.status === 409) {
                    try { onChange(await proposalAction(p.id, "")); } catch (_) { /* keep the card as is */ }
                }
            } finally {
                actions.querySelectorAll("button").forEach((x) => { x.disabled = false; });
            }
        });
        actions.appendChild(b);
        return b;
    };
    const approve = () => proposalAction(p.id, "approve", { fingerprint: p.fingerprint });

    if (open) {
        if (p.status === "draft" && p.mine) {
            button(t("agent.btn.submit", "Submit for review"), "send", "", () => proposalAction(p.id, "submit"));
            if (p.canReview) {
                button(t("agent.btn.apply_now", "Apply now"), "bolt", "ghost", async () => {
                    if (!await window.Obsidianscout.confirmDialog(t("agent.confirm.apply_now", "Apply this change now? It's made with your own access, the same as doing it on the page."))) return null;
                    return approve();
                });
            }
        } else if (p.status === "pending" && p.canReview) {
            button(t("agent.btn.approve", "Approve and apply"), "check", "", async () => {
                if (!await window.Obsidianscout.confirmDialog(t("agent.confirm.approve", "Apply this change for {name}?").replace("{name}", p.mine ? t("agent.meta.you", "you") : p.createdByName))) return null;
                return approve();
            });
        }
        if (p.canReview && !(p.status === "draft" && p.mine)) {
            button(t("agent.btn.reject", "Reject"), "close", "ghost", async () => {
                rejectBox.classList.toggle("open");
                if (rejectBox.classList.contains("open")) rejectBox.querySelector("textarea")?.focus();
                return null;
            });
            rejectBox.innerHTML = `
                <label class="sr-only" for="reject-${esc(p.id)}">${esc(t("agent.reject.reason", "Reason"))}</label>
                <div class="agent-quick-reasons">${QUICK_REASONS.map((r) => `<button type="button" class="af-chip">${esc(r())}</button>`).join("")}</div>
                <textarea id="reject-${esc(p.id)}" maxlength="500" placeholder="${esc(t("agent.reject.placeholder", "Tell the assistant what to fix (optional). It sees this if asked to try again."))}"></textarea>
                <div class="proposal-card-actions"><button type="button" class="btn btn-sm danger">${ms("close")}${esc(t("agent.btn.confirm_reject", "Reject"))}</button></div>`;
            const area = rejectBox.querySelector("textarea");
            rejectBox.querySelectorAll(".agent-quick-reasons button").forEach((b) => b.addEventListener("click", () => {
                area.value = area.value ? `${area.value}; ${b.textContent}` : b.textContent;
                area.focus();
            }));
            rejectBox.querySelector(".btn.danger").addEventListener("click", async (e) => {
                const rejectBtn = e.currentTarget;
                rejectBtn.disabled = true;
                try {
                    onChange(await proposalAction(p.id, "reject", { note: area.value.trim() || null }));
                } catch (err) {
                    Obsidianscout.showToast(err.message || String(err), "error");
                    rejectBtn.disabled = false;
                }
            });
        }
        if (p.mine) {
            button(p.status === "draft" ? t("agent.btn.discard", "Discard") : t("agent.btn.withdraw", "Withdraw"), "delete", "ghost", () => proposalAction(p.id, "withdraw"));
        }
    }
    if (onRevise && ["draft", "pending", "rejected", "failed", "expired"].includes(p.status)) {
        const isReDraft = p.status === "rejected" || p.status === "failed" || p.status === "expired";
        const btnLabel = isReDraft
            ? t("agent.btn.revise_rejected", "Revise & re-draft")
            : t("agent.btn.ask_edit", "Ask assistant to edit");
        button(btnLabel, "auto_fix_high", "ghost", async () => {
            reviseBox.classList.toggle("open");
            if (reviseBox.classList.contains("open")) reviseBox.querySelector("textarea")?.focus();
            return null;
        });
        const useNoteChip = p.reviewNote
            ? `<div class="agent-quick-reasons"><button type="button" class="af-chip">${esc(t("agent.revise.use_note", "Use reviewer's note"))}</button></div>`
            : "";
        reviseBox.innerHTML = `
            <label class="sr-only" for="revise-${esc(p.id)}">${esc(t("agent.revise.label", "Changes for the assistant"))}</label>
            ${useNoteChip}
            <textarea id="revise-${esc(p.id)}" maxlength="500" placeholder="${esc(t("agent.revise.placeholder", "Tell the assistant what to change (e.g. add Seth Herod, change wording, skip Q12)..."))}">${p.reviewNote ? esc(p.reviewNote) : ""}</textarea>
            <div class="proposal-card-actions"><button type="button" class="btn btn-sm">${ms("auto_fix_high")}${esc(t("agent.btn.send_revise", "Send to assistant"))}</button></div>`;
        const revArea = reviseBox.querySelector("textarea");
        const revSend = reviseBox.querySelector(".proposal-card-actions .btn");
        if (p.reviewNote) {
            reviseBox.querySelector(".agent-quick-reasons button")?.addEventListener("click", () => {
                revArea.value = p.reviewNote;
                revArea.focus();
            });
        }
        const submitRevise = () => {
            const text = revArea.value.trim();
            if (!text) { revArea.focus(); return; }
            reviseBox.classList.remove("open");
            onRevise(p, text);
        };
        revSend.addEventListener("click", submitRevise);
        revArea.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                submitRevise();
            }
        });
    }
    if (compact && onOpen) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn btn-sm ghost";
        b.innerHTML = `${ms("open_in_full")}${esc(t("agent.btn.full", "Full preview"))}`;
        b.addEventListener("click", () => onOpen(p));
        actions.appendChild(b);
    }
    if (inChat && p.status === "pending" && !p.canReview) {
        const note = document.createElement("p");
        note.className = "proposal-card-meta";
        note.textContent = t("agent.sent_note", "Sent to reviewers. You'll get a notification when it's decided.");
        actions.after(note);
    }
    return card;
}

export default { proposalCard, proposalAction, statusChip, timeAgo, STATUS_META };
