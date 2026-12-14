// Pre-event checklist on Admin Settings (GET /api/event-readiness). Wording lives here; the server sends
// each check's id, status and numbers.
(function () {
    function tr(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }

    function esc(value) {
        if (value === null || value === undefined) return "";
        return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&#039;");
    }

    function fill(text, params) {
        return text.replace(/\{(\w+)\}/g, (_, k) => (params && params[k] !== undefined ? params[k] : ""));
    }

    function ago(ms) {
        const minutes = Math.max(0, Math.round((Date.now() - Number(ms)) / 60000));
        if (minutes < 60) return `${minutes} min ago`;
        const hours = Math.round(minutes / 60);
        if (hours < 48) return `${hours} h ago`;
        return `${Math.round(hours / 24)} days ago`;
    }

    // [title, detail by status]. {name} placeholders come from the check's params.
    const TEXT = {
        event_selected: ["Event selected", {
            ok: "{name} ({eventKey}){when}",
            fail: "No event is set, or {eventKey} isn't in the event list. Pick the event under Settings."
        }],
        api_keys: ["Data source keys", {
            ok: "Using {sources}.",
            fail: "No TBA key or FIRST API credentials. Teams and the match schedule can't sync without one."
        }],
        shared_keys_rate_limited: ["Shared API keys", {
            warn: "The server's shared {sources} key is being rate limited. Add your team's own key so syncing keeps working at the event."
        }],
        teams_synced: ["Team list", {
            ok: "{count} teams synced.",
            fail: "No teams synced for this event yet. Run a sync from Events."
        }],
        schedule_synced: ["Qualification schedule", {
            ok: "{count} qualification matches synced.",
            warn: "No qualification matches yet. This is normal until the schedule is published, usually the night before quals."
        }],
        last_sync: ["Last sync", {
            ok: "Event data synced {ago}.",
            warn: "Event data hasn't synced recently{agoSuffix}. Run a sync so the schedule and teams are current."
        }],
        stats_sources: ["Prediction sources", {
            ok: "{sources} turned on.",
            warn: "A stats source is turned on but has no {missing} key, so its numbers will be empty.",
            info: "No EPA, xP or OPR source is turned on. Predictions will use scouting data only."
        }],
        match_config: ["Match scouting form", {
            ok: "{fields} fields, {scoring} of them score points.",
            warn: "{fields} fields, but none score points, so scouted totals and predictions will show 0.",
            fail: "The match scouting form has no fields."
        }],
        pit_config: ["Pit scouting form", {
            ok: "{fields} fields.",
            warn: "The pit scouting form has no fields."
        }],
        scouts: ["Scouts", {
            ok: "{count} accounts on your team.",
            warn: "{count} of the {needed} accounts needed to scout every robot in a match."
        }],
        match_assignments: ["Match assignments", {
            ok: "Every qualification match is assigned ({assigned} of {total} robot slots).",
            warn: "{assigned} of {total} robot slots in qualification matches are assigned ({percent}%)."
        }],
        pit_assignments: ["Pit assignments", {
            ok: "{count} pit assignments made.",
            info: "No pit scouting assignments yet."
        }]
    };

    const STATUS = {
        ok: { icon: "check_circle", label: "Ready" },
        warn: { icon: "warning", label: "Check" },
        fail: { icon: "cancel", label: "Problem" },
        info: { icon: "info", label: "Note" }
    };

    function checkHtml(c) {
        const def = TEXT[c.id];
        const params = Object.assign({}, c.params);
        if (c.id === "event_selected" && params.daysUntil !== undefined) {
            const d = Number(params.daysUntil);
            params.when = d > 1 ? `, starts in ${d} days` : d === 1 ? ", starts tomorrow" : d === 0 ? ", starts today" : `, started ${params.startDate || ""}`;
        } else {
            params.when = params.when || "";
        }
        if (c.id === "last_sync") {
            params.ago = params.syncedAt ? ago(params.syncedAt) : "";
            params.agoSuffix = params.syncedAt ? ` (last ${ago(params.syncedAt)})` : "";
        }
        const title = def ? tr(`readiness.${c.id}`, def[0]) : c.id;
        const detailTemplate = def && def[1][c.status] ? tr(`readiness.${c.id}_${c.status}`, def[1][c.status]) : "";
        const st = STATUS[c.status] || STATUS.info;
        const fix = c.link && c.status !== "ok"
            ? `<a class="readiness-fix" href="${esc(c.link)}">${esc(tr("readiness.fix", "Fix"))}</a>`
            : "";
        return `<li class="readiness-item readiness-${esc(c.status)}">
            <span class="material-symbols-outlined" aria-hidden="true">${st.icon}</span>
            <div class="readiness-text">
                <div class="readiness-title">${esc(title)} <span class="sr-only">(${esc(st.label)})</span></div>
                <div class="readiness-detail">${esc(fill(detailTemplate, params))}</div>
            </div>
            ${fix}
        </li>`;
    }

    async function load(card) {
        let data;
        const me = await Obsidianscout.getMe().catch(() => null);
        if (!me || !Obsidianscout.canUseAdminPage(me.role, "admin-settings")) return;
        try {
            data = await Obsidianscout.request("/api/event-readiness");
        } catch (error) {
            // Not an admin, or an older server: leave the card hidden.
            card.classList.add("hidden");
            return;
        }
        const issues = data.failCount + data.warnCount;
        const summary = data.failCount
            ? `${data.failCount} ${data.failCount === 1 ? tr("readiness.problem", "problem") : tr("readiness.problems", "problems")}${data.warnCount ? `, ${data.warnCount} ${tr("readiness.to_check", "to check")}` : ""}`
            : data.warnCount
                ? `${data.warnCount} ${tr("readiness.to_check", "to check")}`
                : tr("readiness.all_ready", "All set");
        const open = issues > 0;
        card.innerHTML = `
            <details class="readiness-details"${open ? " open" : ""}>
                <summary class="readiness-summary">
                    <span class="material-symbols-outlined readiness-summary-icon readiness-${data.failCount ? "fail" : data.warnCount ? "warn" : "ok"}" aria-hidden="true">${data.failCount ? "cancel" : data.warnCount ? "warning" : "check_circle"}</span>
                    <span class="readiness-summary-text">
                        <strong>${esc(tr("readiness.title", "Event readiness"))}</strong>
                        <span class="notice">${esc(data.eventName || data.eventKey || "")}${data.eventName || data.eventKey ? " · " : ""}${esc(summary)}</span>
                    </span>
                    <button type="button" class="btn ghost readiness-refresh" aria-label="${esc(tr("readiness.refresh", "Run checks again"))}"><span class="material-symbols-outlined">refresh</span></button>
                </summary>
                <ul class="readiness-list">${data.checks.map(checkHtml).join("")}</ul>
            </details>`;
        card.classList.remove("hidden");
        card.querySelector(".readiness-refresh").addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            load(card);
        });
    }

    // The server only answers admins (403 otherwise), so no role check is repeated here.
    document.addEventListener("DOMContentLoaded", () => {
        const card = document.getElementById("event-readiness-card");
        if (!card) return;
        const start = () => window.Obsidianscout ? load(card) : setTimeout(start, 50);
        start();
    });
})();
