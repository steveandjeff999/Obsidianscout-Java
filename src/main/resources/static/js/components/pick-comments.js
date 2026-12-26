/*
 * Pick-list comments (#52): a thread of Pro / Con / Note comments on one team, shared by the Pick List,
 * Alliance Selection and Team pages. Classic script: exposes window.PickComments.
 * Data: /api/pick-list/comments (scouting/PickListCommentService.kt). Comments belong to your team only.
 *
 *   PickComments.load(eventKey, { allEvents })  -> Promise<Map<teamNumber, comment[]>>, cached per event
 *   PickComments.countBadge(list)               -> small HTML badge "3" with pro/con colours, or ""
 *   PickComments.renderThread(el, { eventKey, teamNumber, canWrite, onChange, allEvents })
 *   PickComments.summaryHtml(list, max)         -> short read-only list for hover cards
 *   PickComments.invalidate()                   -> forget the cache (live updates call this)
 */
(function () {
    const cache = new Map(); // key -> Promise<Map>
    const KINDS = ["pro", "con", "note"];
    const KIND_ICON = { pro: "thumb_up", con: "thumb_down", note: "sticky_note_2" };

    function t(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    function kindLabel(kind) {
        return { pro: t("comments.pro", "Pro"), con: t("comments.con", "Con"), note: t("comments.note", "Note") }[kind] || kind;
    }
    function when(iso) {
        try {
            // formatTimestamp takes epoch seconds; the server sends ISO-8601.
            const ms = Date.parse(iso);
            if (Number.isNaN(ms)) return iso || "";
            return (window.Obsidianscout && Obsidianscout.formatTimestamp) ? Obsidianscout.formatTimestamp(Math.floor(ms / 1000)) : new Date(ms).toLocaleString();
        } catch (e) {
            return iso;
        }
    }

    function cacheKey(eventKey, allEvents) {
        return `${allEvents ? "*" : ""}${String(eventKey || "").toLowerCase()}`;
    }

    /** Deleted comments that can still be undone: left out here, deleted on the server when Undo goes away. */
    const undoable = new Set();

    function load(eventKey, opts) {
        if (window.Obsidianscout && Obsidianscout.hasFeature && !Obsidianscout.hasFeature("pick_list_comments")) {
            return Promise.resolve(new Map());
        }
        const allEvents = !!(opts && opts.allEvents);
        const key = cacheKey(eventKey, allEvents);
        if (!eventKey && !allEvents) return Promise.resolve(new Map());
        if (!cache.has(key)) {
            const params = new URLSearchParams();
            if (eventKey) params.set("eventKey", eventKey);
            if (allEvents) params.set("allEvents", "true");
            const p = Obsidianscout.request(`/api/pick-list/comments?${params.toString()}`)
                .then((list) => {
                    const byTeam = new Map();
                    (Array.isArray(list) ? list : []).forEach((c) => {
                        if (undoable.has(c.id)) return;
                        if (!byTeam.has(c.teamNumber)) byTeam.set(c.teamNumber, []);
                        byTeam.get(c.teamNumber).push(c);
                    });
                    return byTeam;
                })
                .catch((err) => {
                    cache.delete(key);
                    throw err;
                });
            cache.set(key, p);
        }
        return cache.get(key);
    }

    function invalidate() {
        cache.clear();
    }

    function countBadge(list) {
        if (!list || !list.length) return "";
        const pros = list.filter((c) => c.kind === "pro").length;
        const cons = list.filter((c) => c.kind === "con").length;
        const tone = cons > pros ? "bad" : (pros > cons ? "good" : "");
        const title = `${list.length} ${t("comments.title", "comments")}: ${pros} ${kindLabel("pro")}, ${cons} ${kindLabel("con")}`;
        return `<span class="sf-chip ${tone} pick-comment-badge" title="${esc(title)}"><span class="material-symbols-outlined" aria-hidden="true" style="font-size:14px">forum</span>${list.length}</span>`;
    }

    function summaryHtml(list, max) {
        if (!list || !list.length) return "";
        const shown = list.slice(-(max || 4));
        return `<ul class="pick-comment-summary">${shown.map((c) =>
            `<li class="kind-${esc(c.kind)}"><span class="material-symbols-outlined" aria-hidden="true">${KIND_ICON[c.kind] || "notes"}</span><span>${esc(c.body)}</span></li>`
        ).join("")}</ul>`;
    }

    function itemHtml(c, canWrite, showEvent) {
        const actions = canWrite && c.canEdit
            ? `<span class="pick-comment-actions">
                   <button type="button" class="btn small ghost" data-action="edit" aria-label="${esc(t("comments.edit", "Edit"))}"><span class="material-symbols-outlined">edit</span></button>
                   <button type="button" class="btn small ghost" data-action="delete" aria-label="${esc(t("comments.delete", "Delete"))}"><span class="material-symbols-outlined">delete</span></button>
               </span>`
            : "";
        return `<li class="pick-comment kind-${esc(c.kind)}" data-id="${esc(c.id)}">
            <div class="pick-comment-head">
                <span class="sf-chip ${c.kind === "pro" ? "good" : (c.kind === "con" ? "bad" : "")}"><span class="material-symbols-outlined" aria-hidden="true" style="font-size:14px">${KIND_ICON[c.kind] || "notes"}</span>${esc(kindLabel(c.kind))}</span>
                <strong>${esc(c.authorName || "?")}</strong>
                <span class="sf-muted">${esc(when(c.createdAt))}${showEvent && c.eventKey ? ` · ${esc(c.eventKey)}` : ""}</span>
                ${actions}
            </div>
            <div class="pick-comment-body">${esc(c.body)}</div>
        </li>`;
    }

    function formHtml(kind, body, submitLabel) {
        return `<form class="pick-comment-form">
            <div class="pick-comment-kinds" role="radiogroup" aria-label="${esc(t("comments.kind", "Type"))}">
                ${KINDS.map((k) => `<label><input type="radio" name="kind" value="${k}" ${k === kind ? "checked" : ""}/> ${esc(kindLabel(k))}</label>`).join("")}
            </div>
            <textarea name="body" rows="2" maxlength="500" placeholder="${esc(t("comments.placeholder", "Add a comment (500 characters max)"))}">${esc(body || "")}</textarea>
            <div class="row gap-8"><button type="submit" class="btn small">${esc(submitLabel)}</button></div>
        </form>`;
    }

    /**
     * Draws the thread for one team into [el] with an add box (when canWrite), and edit / delete on the caller's own
     * comments (admins: any). [onChange] runs after a change so the page can refresh badges.
     */
    async function renderThread(el, opts) {
        const { eventKey, teamNumber, canWrite, onChange, allEvents } = opts;
        if (!el) return;
        el.innerHTML = `<div class="sf-muted">${esc(t("comments.loading", "Loading comments..."))}</div>`;
        let list = [];
        try {
            const byTeam = await load(eventKey, { allEvents });
            list = byTeam.get(Number(teamNumber)) || [];
        } catch (err) {
            el.innerHTML = `<p class="notice">${esc(err.message || t("comments.load_failed", "Could not load comments"))}</p>`;
            return;
        }
        el.innerHTML = `
            <ul class="pick-comment-list">${list.map((c) => itemHtml(c, canWrite, allEvents)).join("") || `<li class="sf-muted">${esc(t("comments.none", "No comments yet."))}</li>`}</ul>
            ${canWrite && eventKey ? formHtml("note", "", t("comments.add", "Add comment")) : ""}`;

        const changed = () => {
            invalidate();
            renderThread(el, opts);
            if (typeof onChange === "function") onChange();
        };

        const addForm = el.querySelector(":scope > .pick-comment-form");
        if (addForm) {
            addForm.addEventListener("submit", async (e) => {
                e.preventDefault();
                const body = addForm.body.value.trim();
                if (!body) return;
                try {
                    await Obsidianscout.request("/api/pick-list/comments", {
                        method: "POST",
                        json: { eventKey, teamNumber: Number(teamNumber), kind: addForm.kind.value, body },
                        button: addForm.querySelector("button[type=submit]")
                    });
                    changed();
                } catch (err) {
                    Obsidianscout.showToast(err.message || t("comments.save_failed", "Could not save the comment"), "error");
                }
            });
        }

        el.querySelectorAll(".pick-comment").forEach((li) => {
            const c = list.find((x) => x.id === li.dataset.id);
            if (!c) return;
            li.querySelector('[data-action="delete"]')?.addEventListener("click", () => {
                // Hidden at once, deleted for good when Undo is no longer offered.
                undoable.add(c.id);
                changed();
                Obsidianscout.showUndoToast(t("comments.deleted", "Comment deleted"), {
                    undo: () => { undoable.delete(c.id); changed(); },
                    commit: async () => {
                        try {
                            await Obsidianscout.request(`/api/pick-list/comments/${encodeURIComponent(c.id)}`, { method: "DELETE", keepalive: true });
                        } catch (err) {
                            Obsidianscout.showToast(err.message || t("comments.delete_failed", "Could not delete the comment"), "error");
                        }
                        undoable.delete(c.id);
                        changed();
                    }
                });
            });
            li.querySelector('[data-action="edit"]')?.addEventListener("click", () => {
                const bodyEl = li.querySelector(".pick-comment-body");
                bodyEl.innerHTML = formHtml(c.kind, c.body, t("comments.save", "Save"));
                const form = bodyEl.querySelector("form");
                form.addEventListener("submit", async (e) => {
                    e.preventDefault();
                    try {
                        await Obsidianscout.request(`/api/pick-list/comments/${encodeURIComponent(c.id)}`, {
                            method: "PUT",
                            json: { kind: form.kind.value, body: form.body.value },
                            button: form.querySelector("button[type=submit]")
                        });
                        changed();
                    } catch (err) {
                        Obsidianscout.showToast(err.message || t("comments.save_failed", "Could not save the comment"), "error");
                    }
                });
            });
        });
    }

    window.PickComments = { load, invalidate, countBadge, summaryHtml, renderThread };
})();
