/*
 * Data Validation: the Scout Disagreements tab (#28). GET /api/data-validation/disagreements lists robot-matches
 * whose entries disagree, with a field-by-field comparison; POST /api/data-validation/resolutions stores the decision
 * (keep A / keep B / average / both fine, or clear).
 */
(function () {
    let data = null;

    function t(key, fallback, values) {
        let text = (window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t(key, fallback) : fallback;
        Object.entries(values || {}).forEach(([k, v]) => { text = text.split(`{${k}}`).join(String(v)); });
        return text;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    function show(v) {
        if (v === null || v === undefined) return "–";
        if (typeof v === "object") return JSON.stringify(v);
        return String(v);
    }
    function eventKey() {
        return ((document.getElementById("event-select") || {}).value || "").toLowerCase();
    }
    const choiceLabel = (d) => {
        if (!d.choice) return "";
        if (d.choice === "keep") {
            const idx = d.entries.findIndex((e) => e.id === d.chosenEntryId);
            return t("dv.kept", "Kept {who}", { who: idx >= 0 ? String.fromCharCode(65 + idx) : "?" });
        }
        return d.choice === "average" ? t("dv.averaged", "Averaged") : t("dv.both_fine", "Both fine");
    };

    function render() {
        const list = document.getElementById("dis-list");
        const note = document.getElementById("dis-merge-note");
        if (!data) return;
        note.classList.toggle("hidden", data.mergeOn);
        note.textContent = t("dv.merge_off", "Double-scout merging is off for your team, so analytics still count each entry. Decisions are saved and used once it is turned on.");
        const showResolved = document.getElementById("dis-show-resolved").checked;
        const items = data.items.filter((d) => showResolved || !d.choice);
        if (!items.length) {
            list.innerHTML = `<p class="sf-muted">${esc(data.items.length ? t("dv.all_reviewed", "Everything has been reviewed.") : t("dv.none", "No disagreements at this event."))}</p>`;
            return;
        }
        list.innerHTML = items.map((d, i) => {
            const letters = d.entries.map((_, j) => String.fromCharCode(65 + j));
            const header = d.entries.map((e, j) => `<th>${letters[j]}: ${esc(e.username || t("dv.scout", "Scout"))}${e.ownerTeamNumber ? ` <span class="sf-muted">(${e.ownerTeamNumber})</span>` : ""}</th>`).join("");
            const rows = d.diffs.map((f) => `<tr><td>${esc(f.key)}</td>${f.values.map((v) => `<td>${esc(show(v))}</td>`).join("")}</tr>`).join("");
            const keepButtons = d.entries.map((e, j) => `<button class="btn ghost" type="button" data-dis="${i}" data-choice="keep" data-entry="${esc(e.id)}">${esc(t("dv.keep", "Keep {who}", { who: letters[j] }))}</button>`).join("");
            const status = d.choice ? `<span class="badge">${esc(choiceLabel(d))}${d.resolvedBy ? ` · ${esc(d.resolvedBy)}` : ""}</span>` : "";
            return `<div class="card" style="margin-bottom:12px">
                <div class="row items-center justify-between wrap gap-8">
                    <strong>${esc(d.matchKey)} · ${esc(t("dv.team", "Team {n}", { n: d.targetTeamNumber }))}</strong>
                    ${status}
                </div>
                <div class="table-scroll mt-12"><table class="table validation-table">
                    <thead><tr><th>${esc(t("dv.field", "Field"))}</th>${header}</tr></thead><tbody>${rows}</tbody>
                </table></div>
                <div class="row gap-8 wrap mt-12">
                    ${keepButtons}
                    <button class="btn ghost" type="button" data-dis="${i}" data-choice="average">${esc(t("dv.use_average", "Use the average"))}</button>
                    <button class="btn ghost" type="button" data-dis="${i}" data-choice="both_fine">${esc(t("dv.both_fine", "Both fine"))}</button>
                    ${d.choice ? `<button class="btn ghost" type="button" data-dis="${i}" data-choice="clear">${esc(t("dv.undo", "Undo decision"))}</button>` : ""}
                    <a class="btn ghost" href="/match-planning?matchKey=${encodeURIComponent(d.matchKey)}">${esc(t("dv.open_match", "Open match"))}</a>
                </div>
            </div>`;
        }).join("");
        list._items = items;
    }

    async function load() {
        const list = document.getElementById("dis-list");
        const key = eventKey();
        if (!key) {
            list.innerHTML = `<p class="sf-muted">${esc(t("dv.pick_event", "Pick an event."))}</p>`;
            return;
        }
        list.innerHTML = `<p class="sf-muted">${esc(t("dv.loading", "Loading..."))}</p>`;
        try {
            data = await Obsidianscout.request(`/api/data-validation/disagreements?eventKey=${encodeURIComponent(key)}`);
            render();
        } catch (e) {
            list.innerHTML = `<p class="notice">${esc(e.message || t("dv.load_failed", "Could not load disagreements"))}</p>`;
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        const tab = document.querySelector('.tab[data-tab="disagreements-view"]');
        if (!tab) return;
        tab.addEventListener("click", load);
        document.getElementById("event-select")?.addEventListener("change", () => { if (tab.classList.contains("active")) load(); });
        document.getElementById("dis-show-resolved").addEventListener("change", render);
        document.getElementById("dis-list").addEventListener("click", async (e) => {
            const btn = e.target.closest("[data-choice]");
            if (!btn) return;
            const d = (document.getElementById("dis-list")._items || [])[Number(btn.dataset.dis)];
            if (!d) return;
            btn.disabled = true;
            try {
                await Obsidianscout.request("/api/data-validation/resolutions", {
                    method: "POST",
                    json: { eventKey: d.eventKey, matchKey: d.matchKey, targetTeamNumber: d.targetTeamNumber, choice: btn.dataset.choice, chosenEntryId: btn.dataset.entry || null }
                });
                await load();
            } catch (err) {
                Obsidianscout.showToast?.(err.message || t("dv.save_failed", "Could not save"), "error");
                btn.disabled = false;
            }
        });
    });
})();
