/*
 * Admin Settings: the season rollover wizard (#98). Steps: 1 summary, 2 backup, 3 what carries over, 4 new forms,
 * 5 new season, 6 review. GET /api/admin/season-rollover gives the summary and the last run (with Undo for 7 days);
 * POST runs it; POST /undo restores the previous settings, forms and banners. Entries are never deleted.
 */
(function () {
    let summary = null;
    let step = 1;
    // Admin Settings swaps its content for a spinner and back (a fresh copy of the HTML), so the card can vanish and
    // come back empty at any time. Remember the outcome here and fill whichever card is on the page.
    let hiddenForUser = false;
    let loadError = "";
    const CARD_ID = "season-rollover-card";
    const choice = { toYear: null, eventCode: "", matchConfig: "default", pitConfig: "default", qualConfig: "default", keepBanners: false, backupConfirmed: false };

    function t(key, fallback, values) {
        let text = (window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t(key, fallback) : fallback;
        Object.entries(values || {}).forEach(([k, v]) => { text = text.split(`{${k}}`).join(String(v)); });
        return text;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    const body = () => document.getElementById("rollover-body");
    const mb = (b) => (b / (1024 * 1024)).toFixed(1);

    function formSelect(id, value) {
        const opt = (v, label) => `<option value="${v}" ${value === v ? "selected" : ""}>${esc(label)}</option>`;
        return `<select id="${id}">
            ${opt("default", t("rollover.form_default", "The server's preset for the new season"))}
            ${opt("copy", t("rollover.form_copy", "Keep last season's form, to edit"))}
            ${opt("blank", t("rollover.form_blank", "Blank"))}
        </select>`;
    }

    function lastHtml() {
        const l = summary.last;
        if (!l) return "";
        return `<div class="notice" style="margin-bottom:12px">
            ${esc(t("rollover.last", "Last rollover: {from} to {to} by {who} on {when}.", { from: l.fromYear, to: l.toYear, who: l.performedBy, when: new Date(l.performedAt).toLocaleString() }))}
            ${l.undoneAt ? esc(t("rollover.undone", " Undone.")) : ""}
            ${l.canUndo ? `<button class="btn ghost" type="button" id="rollover-undo">${esc(t("rollover.undo", "Undo rollover"))}</button>` : ""}
        </div>`;
    }

    function render() {
        const target = body();
        if (!target || !summary) return;
        const s = summary;
        const nav = (backOk, nextLabel, nextOk = true) => `<div class="row gap-12 mt-16">
            ${backOk ? `<button class="btn ghost" type="button" data-ro="back">${esc(t("rollover.back", "Back"))}</button>` : ""}
            <button class="btn" type="button" data-ro="next" ${nextOk ? "" : "disabled"}>${esc(nextLabel)}</button></div>`;
        let html = `<p class="sf-muted">${esc(t("rollover.step", "Step {n} of 6", { n: step }))}</p>`;
        if (step === 1) {
            html += lastHtml() + `<h3>${esc(t("rollover.s1", "Last season ({year})", { year: s.currentYear }))}</h3>
                ${s.events.length ? `<table class="table"><thead><tr><th>${esc(t("rollover.event", "Event"))}</th><th>${esc(t("rollover.match", "Match"))}</th><th>${esc(t("rollover.pit", "Pit"))}</th><th>${esc(t("rollover.qual", "Qual"))}</th></tr></thead>
                <tbody>${s.events.map((e) => `<tr><td>${esc(e.eventKey)}</td><td>${e.matchEntries}</td><td>${e.pitEntries}</td><td>${e.qualEntries}</td></tr>`).join("")}</tbody></table>`
                : `<p class="sf-muted">${esc(t("rollover.no_entries", "No entries this season."))}</p>`}
                <p>${esc(t("rollover.totals", "{n} entries, about {mb} MB.", { n: s.totalEntries, mb: mb(s.approxBytes) }))}</p>` + nav(false, t("rollover.next", "Next"));
        } else if (step === 2) {
            html += `<h3>${esc(t("rollover.s2", "Back up first"))}</h3>
                <p>${esc(t("rollover.s2_text", "Download a backup before changing seasons. Open the Backup page, download a .obsidiandb file, then come back."))}</p>
                <a class="btn secondary" href="/backup" target="_blank" rel="noopener">${esc(t("rollover.open_backup", "Open Backup page"))}</a>
                <label class="row items-center gap-8 mt-12"><input type="checkbox" id="ro-backup" ${choice.backupConfirmed ? "checked" : ""}/> ${esc(t("rollover.backup_done", "I downloaded a backup"))}</label>
                <button class="btn ghost mt-8" type="button" id="ro-skip">${esc(t("rollover.skip_backup", "Skip the backup"))}</button>` + nav(true, t("rollover.next", "Next"), choice.backupConfirmed);
        } else if (step === 3) {
            html += `<h3>${esc(t("rollover.s3", "What carries over"))}</h3>
                <ul>
                    <li>${esc(t("rollover.keep_list", "Kept: users and roles, custom roles and page permissions, theme, integration keys, Slack, gamepad profiles, checklist templates, chat groups, battery inventory."))}</li>
                    <li>${esc(t("rollover.not_carried", "Stay with last season's events: pick lists, assignments, match plans and alliance selections."))}</li>
                </ul>
                <label class="row items-center gap-8"><input type="checkbox" id="ro-banners" ${choice.keepBanners ? "checked" : ""}/> ${esc(t("rollover.keep_banners", "Keep the {n} active banners", { n: s.activeBanners }))}</label>` + nav(true, t("rollover.next", "Next"));
        } else if (step === 4) {
            html += `<h3>${esc(t("rollover.s4", "New forms"))}</h3>
                <p class="sf-muted">${esc(t("rollover.s4_text", "Last season's forms are saved first as revisions labelled \"{year} season\", so you can view or restore them in Config history.", { year: s.currentYear }))}</p>
                <div class="field"><label>${esc(t("rollover.match_form", "Match form"))}</label>${formSelect("ro-match", choice.matchConfig)}</div>
                <div class="field"><label>${esc(t("rollover.pit_form", "Pit form"))}</label>${formSelect("ro-pit", choice.pitConfig)}</div>
                <div class="field"><label>${esc(t("rollover.qual_form", "Qualitative form"))}</label>${formSelect("ro-qual", choice.qualConfig)}</div>` + nav(true, t("rollover.next", "Next"));
        } else if (step === 5) {
            html += `<h3>${esc(t("rollover.s5", "New season"))}</h3>
                <div class="field"><label for="ro-year">${esc(t("rollover.year", "Season year"))}</label><input type="number" id="ro-year" value="${choice.toYear}" min="${s.currentYear + 1}" /></div>
                <div class="field"><label for="ro-code">${esc(t("rollover.event_code", "First event code (optional, without the year)"))}</label><input type="text" id="ro-code" value="${esc(choice.eventCode)}" placeholder="e.g. txhou" /></div>` + nav(true, t("rollover.next", "Next"));
        } else if (step === 6) {
            const label = (v) => ({ default: t("rollover.form_default", "The server's preset for the new season"), copy: t("rollover.form_copy", "Keep last season's form, to edit"), blank: t("rollover.form_blank", "Blank") }[v]);
            html += `<h3>${esc(t("rollover.s6", "Review"))}</h3>
                <ul>
                    <li>${esc(t("rollover.r_season", "Season {from} to {to}", { from: s.currentYear, to: choice.toYear }))}${choice.eventCode ? ` (${esc(choice.toYear + choice.eventCode)})` : ""}</li>
                    <li>${esc(t("rollover.match_form", "Match form"))}: ${esc(label(choice.matchConfig))}</li>
                    <li>${esc(t("rollover.pit_form", "Pit form"))}: ${esc(label(choice.pitConfig))}</li>
                    <li>${esc(t("rollover.qual_form", "Qualitative form"))}: ${esc(label(choice.qualConfig))}</li>
                    <li>${esc(choice.keepBanners ? t("rollover.r_banners_keep", "Banners stay on") : t("rollover.r_banners_off", "Banners are turned off"))}</li>
                </ul>
                <p class="sf-muted">${esc(t("rollover.r_undo", "You can undo this for 7 days. Entries are never deleted."))}</p>` + nav(true, t("rollover.run", "Start new season"));
        }
        target.innerHTML = html;
        const card = document.getElementById(CARD_ID);
        if (card) card.dataset.roShown = "1";
    }

    /** Fill (or hide) the card on the page if it hasn't been yet: after load, and whenever the page restores it. */
    function sync() {
        const card = document.getElementById(CARD_ID);
        if (!card || card.dataset.roShown) return;
        if (hiddenForUser) {
            card.style.display = "none"; // not an admin, or the feature is off
            card.dataset.roShown = "1";
        } else if (summary) {
            render();
        } else if (loadError) {
            const el = body();
            if (el) el.innerHTML = `<p class="sf-muted">${esc(loadError)}</p>`;
            card.dataset.roShown = "1";
        }
    }

    function readStep() {
        if (step === 3) choice.keepBanners = document.getElementById("ro-banners").checked;
        if (step === 4) {
            choice.matchConfig = document.getElementById("ro-match").value;
            choice.pitConfig = document.getElementById("ro-pit").value;
            choice.qualConfig = document.getElementById("ro-qual").value;
        }
        if (step === 5) {
            choice.toYear = parseInt(document.getElementById("ro-year").value, 10);
            choice.eventCode = document.getElementById("ro-code").value.trim().toLowerCase().replace(/^\d{4}/, "");
            if (!(choice.toYear > summary.currentYear)) {
                Obsidianscout.showToast(t("rollover.bad_year", "The new season must be after {y}.", { y: summary.currentYear }), "error");
                return false;
            }
        }
        return true;
    }

    async function run(btn) {
        btn.disabled = true;
        body().insertAdjacentHTML("beforeend", `<p class="sf-muted" id="ro-progress">${esc(t("rollover.running", "Starting the new season..."))}</p>`);
        try {
            const res = await Obsidianscout.request("/api/admin/season-rollover", { method: "POST", json: choice });
            body().innerHTML = `<h3>${esc(t("rollover.done", "New season started"))}</h3><ul>${res.steps.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
                <button class="btn ghost" type="button" data-ro="reload">${esc(t("rollover.reload", "Reload settings"))}</button>`;
        } catch (e) {
            Obsidianscout.showToast(e.message || t("rollover.failed", "Rollover failed"), "error");
            btn.disabled = false;
            document.getElementById("ro-progress")?.remove();
        }
    }

    async function load() {
        if (Obsidianscout.getMe) await Obsidianscout.getMe();
        if (Obsidianscout.hasFeature && !Obsidianscout.hasFeature("season_rollover")) {
            hiddenForUser = true;
            const card = document.getElementById(CARD_ID);
            if (card) delete card.dataset.roShown;
            sync();
            return;
        }
        // Team admins only (the server requires ADMIN); a CUSTOM user with Admin Settings never sees the card.
        const me = await Obsidianscout.getMe().catch(() => null);
        if (!me || !Obsidianscout.isAdmin(me.role)) {
            hiddenForUser = true;
            const card = document.getElementById(CARD_ID);
            if (card) delete card.dataset.roShown;
            sync();
            return;
        }
        try {
            summary = await Obsidianscout.request("/api/admin/season-rollover");
            choice.toYear = summary.suggestedYear;
            step = 1;
            render();
        } catch (e) {
            summary = null;
            const status = e && (e.status || (e.response && e.response.status));
            if (status === 401 || status === 403 || status === 404) hiddenForUser = true;
            else loadError = (e && e.message) || t("rollover.load_failed", "Couldn't load the season rollover. Reload to try again.");
            const card = document.getElementById(CARD_ID);
            if (card) delete card.dataset.roShown;
            sync();
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        if (!document.getElementById(CARD_ID)) return;
        // Listen on the document: the card element itself may be replaced by a fresh copy.
        document.addEventListener("click", async (e) => {
            if (!e.target.closest || !e.target.closest(`#${CARD_ID}`)) return;
            const el = e.target.closest("button, [data-ro]") || e.target;
            if (el.id === "ro-skip") {
                if (await window.Obsidianscout.confirmDialog(t("rollover.skip_confirm", "Skip the backup? If something goes wrong you can still Undo for 7 days, but a backup is the only full copy."))) {
                    choice.backupConfirmed = true;
                    render();
                }
            } else if (el.id === "rollover-undo") {
                if (!await window.Obsidianscout.confirmDialog(t("rollover.undo_confirm", "Undo the last rollover? The previous season year, event, forms and banners come back."))) return;
                try {
                    await Obsidianscout.request("/api/admin/season-rollover/undo", { method: "POST", json: {} });
                    Obsidianscout.showToast(t("rollover.undo_done", "Rollover undone"), "success");
                    await load();
                } catch (err) { Obsidianscout.showToast(err.message, "error"); }
            } else if (el.dataset && el.dataset.ro === "reload") {
                location.reload();
            } else if (el.dataset && el.dataset.ro === "back") {
                step = Math.max(1, step - 1);
                render();
            } else if (el.dataset && el.dataset.ro === "next") {
                if (!readStep()) return;
                if (step === 6) return run(el);
                step++;
                render();
            }
        });
        document.addEventListener("change", (e) => {
            if (e.target.id === "ro-backup") { choice.backupConfirmed = e.target.checked; render(); }
        });
        new MutationObserver(sync).observe(document.body, { childList: true, subtree: true });
        const start = () => (window.Obsidianscout && Obsidianscout.request ? load() : setTimeout(start, 100));
        start();
    });
})();
