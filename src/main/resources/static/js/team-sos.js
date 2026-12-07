/*
 * Team page: the strength-of-schedule card (#21) at the top of the Match Schedule tab.
 * GET /api/matches/strength-of-schedule?eventKey=&teamNumber= gives the whole, played and remaining SOS plus the
 * three hardest and easiest matches. The card stays hidden when the role can't see Projected Rankings.
 */
(function () {
    let loaded = false;

    function t(key, fallback, values) {
        let text = (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
        Object.entries(values || {}).forEach(([k, v]) => { text = text.split(`{${k}}`).join(String(v)); });
        return text;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    function signed(n) {
        return (n >= 0 ? "+" : "") + n.toFixed(1);
    }
    function sosText(part) {
        return part && part.sos !== null && part.sos !== undefined ? part.sos.toFixed(2) : "–";
    }
    function tone(part) {
        if (!part || part.sos == null) return "";
        return part.sos >= 0.55 ? "sos-hard" : part.sos <= 0.45 ? "sos-easy" : "";
    }

    function matchList(items) {
        if (!items || !items.length) return `<p class="sf-muted">–</p>`;
        return `<ul class="sos-match-list">${items.map((m) => `
            <li title="${esc(t("sos.tip_match", "Partners {p} pts, opponents {o} pts compared to average", { p: signed(m.partnerHelp), o: signed(m.opponentDifficulty) }))}">
                <span>${esc(m.label)}${m.played ? ` <span class="sf-muted">(${esc(t("sos.played", "played"))})</span>` : ""}</span>
                <span>${esc(t("sos.avg_wins", "avg robot wins {pct}%", { pct: Math.round(m.avgRobotWinProb * 100) }))}</span>
            </li>`).join("")}</ul>`;
    }

    async function load(teamNumber) {
        if (loaded) return;
        loaded = true;
        if (window.Obsidianscout && Obsidianscout.hasFeature && !Obsidianscout.hasFeature("strength_of_schedule")) return;
        const card = document.getElementById("team-sos-card");
        const body = document.getElementById("team-sos-body");
        let settings = {};
        try {
            const res = await Obsidianscout.request("/api/settings");
            settings = (res && res.settings) || {};
        } catch (e) { /* offline */ }
        const urlEvent = new URLSearchParams(window.location.search).get("eventKey");
        const eventKey = (urlEvent || Obsidianscout.resolveEventKey(settings) || "").toLowerCase();
        if (!eventKey) return;
        let data;
        try {
            data = await Obsidianscout.request(`/api/matches/strength-of-schedule?eventKey=${encodeURIComponent(eventKey)}&teamNumber=${encodeURIComponent(teamNumber)}`);
        } catch (e) {
            return; // no access or no data: keep the card hidden
        }
        const team = (data.teams || [])[0];
        card.classList.remove("hidden");
        if (!team) {
            body.innerHTML = `<p class="sf-muted">${esc(data.note || t("sos.none", "This team has no qualification matches in the schedule yet."))}</p>`;
            return;
        }
        const stat = (label, part) => `
            <div class="team-stat-card">
                <div class="stat-label">${esc(label)}</div>
                <div class="stat-val ${tone(part)}">${sosText(part)}</div>
                <div class="sf-muted" style="font-size:12px">${esc(t("sos.n_matches", "{n} matches", { n: part ? part.matches : 0 }))}</div>
            </div>`;
        const full = team.full || {};
        body.innerHTML = `
            <div class="sos-card-grid">
                ${stat(t("sos.full", "Whole schedule"), team.full)}
                ${stat(t("sos.played_part", "Played"), team.played)}
                ${stat(t("sos.remaining", "Matches left"), team.remaining)}
                <div class="team-stat-card">
                    <div class="stat-label">${esc(t("sos.partners_opponents", "Partners / opponents"))}</div>
                    <div class="stat-val" style="font-size:18px">${full.partnerHelp != null ? signed(full.partnerHelp) : "–"} / ${full.opponentDifficulty != null ? signed(full.opponentDifficulty) : "–"}</div>
                    <div class="sf-muted" style="font-size:12px">${esc(t("sos.pts_vs_avg", "points compared to average"))}</div>
                </div>
            </div>
            <div class="sos-columns">
                <div><h3>${esc(t("sos.hardest", "Hardest matches"))}</h3>${matchList(team.hardest)}</div>
                <div><h3>${esc(t("sos.easiest", "Easiest matches"))}</h3>${matchList(team.easiest)}</div>
            </div>
            <p class="sf-muted" style="font-size:12px;margin-top:8px">${esc(t("sos.source", "Strength from {metrics}.", { metrics: (data.strengthMetrics || []).join(" + ") }))}${data.note ? " " + esc(data.note) : ""}</p>`;
    }

    document.addEventListener("DOMContentLoaded", () => {
        const teamNumber = parseInt(new URLSearchParams(window.location.search).get("teamNumber"), 10);
        if (!teamNumber || isNaN(teamNumber)) return;
        const start = () => (window.Obsidianscout && Obsidianscout.request ? load(teamNumber) : setTimeout(start, 100));
        const btn = document.querySelector('.team-tab-btn[data-tab="schedule"]');
        btn?.addEventListener("click", start);
        if (btn?.classList.contains("active")) start();
    });
})();
