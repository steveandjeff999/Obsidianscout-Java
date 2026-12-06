/*
 * My Stats (#14): the signed-in user's own scouting record, for one event, a season or all time.
 * Data: GET /api/user/my-stats (scouting/MyStatsService.kt), built from the same numbers as Scout Report.
 */
function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
}

function esc(value) {
    return Obsidianscout.escapeHtml(value == null ? "" : String(value));
}

function fmt(value, digits) {
    if (value == null || Number.isNaN(Number(value))) return "–";
    return Number(value).toFixed(digits == null ? 0 : digits);
}

document.addEventListener("DOMContentLoaded", async () => {
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) return;

    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();

    const scope = document.getElementById("mystats-scope");
    const eventSelect = document.getElementById("mystats-event");
    const yearSelect = document.getElementById("mystats-year");
    const eventField = document.getElementById("mystats-event-field");
    const yearField = document.getElementById("mystats-year-field");
    const kpis = document.getElementById("mystats-kpis");
    const accuracyBox = document.getElementById("mystats-accuracy");
    const tbody = document.querySelector("#mystats-recent tbody");
    const recentEmpty = document.getElementById("mystats-recent-empty");
    const chart = document.getElementById("mystats-chart");
    const chartEmpty = document.getElementById("mystats-chart-empty");
    const canOpenEntries = typeof Obsidianscout.isPageAccessible === "function" && Obsidianscout.isPageAccessible("all-data", me.role);

    let settings = {};
    try {
        const res = await Obsidianscout.request("/api/settings");
        settings = (res && res.settings) || {};
    } catch (e) { /* offline: no default event */ }
    const currentEvent = (Obsidianscout.resolveEventKey(settings) || "").toLowerCase();
    let optionsLoaded = false;

    function fillOptions(options) {
        if (optionsLoaded) return;
        optionsLoaded = true;
        const events = (options && options.events) || [];
        const years = (options && options.years) || [];
        const eventKeys = events.map((e) => e.eventKey);
        if (currentEvent && !eventKeys.includes(currentEvent)) {
            events.unshift({ eventKey: currentEvent, name: null });
        }
        eventSelect.innerHTML = events.map((e) =>
            `<option value="${esc(e.eventKey)}" ${e.eventKey === currentEvent ? "selected" : ""}>${esc(e.name ? `${e.name} (${e.eventKey})` : e.eventKey)}</option>`
        ).join("") || `<option value="">${esc(t("mystats.no_events", "No entries yet."))}</option>`;
        const thisYear = new Date().getFullYear();
        const allYears = years.length ? years : [thisYear];
        yearSelect.innerHTML = allYears.map((y) => `<option value="${y}">${y}</option>`).join("");
    }

    function kpi(value, label) {
        return `<div class="sf-kpi"><div class="sf-kpi-value">${esc(value)}</div><div class="sf-kpi-label">${esc(label)}</div></div>`;
    }

    function renderAccuracy(stats) {
        if (stats.accuracyHidden) {
            accuracyBox.innerHTML = `<p class="notice">${esc(t("mystats.accuracy_hidden", "Your team admin has turned off accuracy numbers for scouts."))}</p>`;
            return;
        }
        const a = stats.accuracy;
        if (!a) {
            accuracyBox.innerHTML = `<p class="notice">${esc(t("mystats.accuracy_none", "Accuracy shows up once alliances you scouted have an official score."))}</p>`;
            return;
        }
        let tip = t("mystats.tip_good", "Your counts are close to the official scores. Keep it up.");
        if (a.bias != null && Math.abs(a.bias) >= 2) {
            tip = a.bias > 0
                ? t("mystats.tip_over", "You tend to over-count by about {n} points per alliance. Double-check before tapping.").replace("{n}", fmt(Math.abs(a.bias), 1))
                : t("mystats.tip_under", "You tend to under-count by about {n} points per alliance. Watch for actions you might miss.").replace("{n}", fmt(Math.abs(a.bias), 1));
        }
        accuracyBox.innerHTML = `
            <h2 class="mt-20" style="margin-bottom: 4px;">${esc(t("mystats.accuracy", "Accuracy"))}</h2>
            <p class="notice" style="margin-top: 0;">${esc(t("mystats.accuracy_notice", "Based on {n} alliances with an official score (season {y}), fouls removed.").replace("{n}", a.alliances).replace("{y}", a.season || ""))}</p>
            <div class="sf-kpis">
                ${kpi(a.accuracyPct != null ? `${fmt(a.accuracyPct, 1)}%` : "–", t("mystats.accuracy_pct", "Accuracy"))}
                ${kpi(fmt(a.avgError, 1), t("mystats.avg_error", "Average points off"))}
                ${kpi(a.bias == null ? "–" : `${a.bias > 0 ? "+" : ""}${fmt(a.bias, 1)}`, t("mystats.bias", "Over (+) or under (−)"))}
            </div>
            <div class="sf-tip"><span class="material-symbols-outlined" aria-hidden="true">lightbulb</span><span>${esc(tip)}</span></div>`;
    }

    function renderChart(stats) {
        const events = stats.events || [];
        if (!events.length || typeof Plotly === "undefined") {
            chart.innerHTML = "";
            chartEmpty.classList.toggle("hidden", events.length > 0);
            return;
        }
        chartEmpty.classList.add("hidden");
        const labels = events.map((e) => e.eventName || e.eventKey);
        const styles = getComputedStyle(document.body);
        const ink = styles.getPropertyValue("--ink").trim() || "#222";
        Plotly.newPlot(chart, [
            { type: "bar", name: t("mystats.match", "Match"), x: labels, y: events.map((e) => e.matchEntries) },
            { type: "bar", name: t("mystats.pit", "Pit"), x: labels, y: events.map((e) => e.pitEntries) },
            { type: "bar", name: t("mystats.qual", "Qual"), x: labels, y: events.map((e) => e.qualEntries) }
        ], {
            barmode: "stack",
            margin: { t: 10, r: 10, b: 60, l: 40 },
            paper_bgcolor: "rgba(0,0,0,0)",
            plot_bgcolor: "rgba(0,0,0,0)",
            font: { color: ink },
            legend: { orientation: "h" }
        }, { displayModeBar: false, responsive: true });
    }

    function renderRecent(stats) {
        const rows = stats.recent || [];
        recentEmpty.classList.toggle("hidden", rows.length > 0);
        const kindLabel = { match: t("mystats.match", "Match"), pit: t("mystats.pit", "Pit"), qual: t("mystats.qual", "Qual") };
        tbody.innerHTML = rows.map((r) => {
            // createdAt is ISO-8601; formatTimestamp takes epoch seconds.
            const ms = Date.parse(r.createdAt);
            const when = Number.isNaN(ms) ? "" : (Obsidianscout.formatTimestamp ? Obsidianscout.formatTimestamp(Math.floor(ms / 1000)) : new Date(ms).toLocaleString());
            const open = canOpenEntries
                ? `<a class="btn small ghost" href="/all-data?entryId=${encodeURIComponent(r.id)}">${esc(t("mystats.open", "Open"))}</a>`
                : "";
            const kind = `${kindLabel[r.kind] || r.kind}${r.isPrescout ? ` (${t("mystats.prescout", "prescout")})` : ""}`;
            return `<tr>
                <td>${esc(when)}</td>
                <td>${esc(kind)}</td>
                <td>${esc(r.eventKey || "–")}</td>
                <td>${esc(r.matchNumber != null ? r.matchNumber : "–")}</td>
                <td>${esc(r.targetTeamNumber != null ? r.targetTeamNumber : "–")}</td>
                <td>${open}</td>
            </tr>`;
        }).join("");
    }

    async function load() {
        eventField.classList.toggle("hidden", scope.value !== "event");
        yearField.classList.toggle("hidden", scope.value !== "year");
        const params = new URLSearchParams();
        if (scope.value === "event" && eventSelect.value) params.set("eventKey", eventSelect.value);
        else if (scope.value === "event" && currentEvent) params.set("eventKey", currentEvent);
        if (scope.value === "year" && yearSelect.value) params.set("year", yearSelect.value);
        kpis.innerHTML = `<div class="sf-muted">${esc(t("mystats.loading", "Loading..."))}</div>`;
        try {
            const stats = await Obsidianscout.request(`/api/user/my-stats?${params.toString()}`);
            fillOptions(stats.options);
            const completion = stats.assignmentsTotal ? `${Math.round((stats.assignmentsCompleted / stats.assignmentsTotal) * 100)}%` : "–";
            kpis.innerHTML = [
                kpi(stats.matchEntries, t("mystats.match_entries", "Match entries")),
                kpi(stats.matchesScouted, t("mystats.matches_scouted", "Matches scouted")),
                kpi(stats.pitEntries, t("mystats.pit_entries", "Pit entries")),
                kpi(stats.qualEntries, t("mystats.qual_entries", "Qual entries")),
                kpi(stats.prescoutEntries, t("mystats.prescout_entries", "Prescout entries")),
                kpi(stats.teamsScouted, t("mystats.teams_scouted", "Teams scouted")),
                kpi(`${stats.assignmentsCompleted}/${stats.assignmentsTotal}`, t("mystats.assignments_done", "Assignments done")),
                kpi(completion, t("mystats.completion", "Completion")),
                kpi(stats.assignmentsMissed, t("mystats.missed", "Missed")),
                kpi(stats.onTimeStreak, t("mystats.streak", "Completed in a row"))
            ].join("");
            renderAccuracy(stats);
            renderChart(stats);
            renderRecent(stats);
        } catch (err) {
            kpis.innerHTML = `<p class="notice">${esc(err.message || t("mystats.load_failed", "Could not load your stats"))}</p>`;
        }
    }

    scope.addEventListener("change", load);
    eventSelect.addEventListener("change", load);
    yearSelect.addEventListener("change", load);
    load();
});
