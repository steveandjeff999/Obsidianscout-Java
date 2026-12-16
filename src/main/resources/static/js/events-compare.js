/*
 * Events page: Compare events (#50). GET /api/events/compare?keys=a,b,c returns field-strength numbers for each
 * event; this draws a table and a Plotly box plot of every team's rating. Picked events are kept in the URL (?compare=)
 * so a comparison can be shared.
 */
(function () {
    const MAX = 8;
    let events = [];
    const picked = [];

    function t(key, fallback, values) {
        let text = (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
        Object.entries(values || {}).forEach(([k, v]) => { text = text.split(`{${k}}`).join(String(v)); });
        return text;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    const num = (v) => (v == null ? "–" : v.toFixed(1));
    const nameFor = (key) => (events.find((e) => e.eventKey === key) || {}).name || key;

    function renderChips() {
        const box = document.getElementById("event-compare-chips");
        box.innerHTML = picked.map((k) => `
            <span class="event-compare-chip">${esc(nameFor(k))}
                <button type="button" data-remove="${esc(k)}" aria-label="${esc(t("compare_events.remove", "Remove"))}"><span class="material-symbols-outlined" style="font-size:16px">close</span></button>
            </span>`).join("");
        const url = new URL(window.location.href);
        if (picked.length) url.searchParams.set("compare", picked.join(","));
        else url.searchParams.delete("compare");
        history.replaceState(null, "", url);
    }

    function add(raw) {
        const value = String(raw || "").trim();
        if (!value) return;
        const match = events.find((e) => e.eventKey.toLowerCase() === value.toLowerCase())
            || events.find((e) => (e.name || "").toLowerCase() === value.toLowerCase())
            || events.find((e) => `${e.name} (${e.eventKey})`.toLowerCase() === value.toLowerCase());
        const key = (match ? match.eventKey : value).toLowerCase();
        if (picked.includes(key)) return;
        if (picked.length >= MAX) {
            Obsidianscout.showToast?.(t("compare_events.max", "Compare at most 8 events at a time"), "warning");
            return;
        }
        picked.push(key);
        renderChips();
    }

    async function run() {
        const status = document.getElementById("event-compare-status");
        const table = document.getElementById("event-compare-table");
        const plot = document.getElementById("event-compare-plot");
        if (!picked.length) {
            status.textContent = t("compare_events.pick", "Add at least one event.");
            return;
        }
        status.textContent = t("compare_events.loading", "Loading ratings...");
        let data;
        try {
            data = await Obsidianscout.request(`/api/events/compare?keys=${encodeURIComponent(picked.join(","))}`);
        } catch (e) {
            status.textContent = e.message || t("compare_events.failed", "Could not compare events");
            return;
        }
        const list = data.events || [];
        const metric = (list.find((e) => e.metric) || {}).metric || "EPA";
        status.textContent = t("compare_events.source", "Ratings: {metric}. Our rank uses our best rating from these events where we aren't entered.", { metric });
        const rows = list.map((e) => {
            if (e.error) return `<tr><td>${esc(nameFor(e.eventKey))}</td><td colspan="8" class="sf-muted">${esc(e.error)}</td></tr>`;
            const picks = e.pickListTeams.length
                ? `<span title="${esc(e.pickListTeams.join(", "))}">${e.pickListTeams.length}</span>`
                : "0";
            return `<tr>
                <td><strong>${esc(nameFor(e.eventKey))}</strong><br><span class="sf-muted" style="font-size:12px">${esc(e.eventKey)}</span></td>
                <td>${e.teamCount}</td>
                <td>${num(e.average)}</td>
                <td>${num(e.median)}</td>
                <td>${num(e.top8Average)}</td>
                <td>${num(e.top24Average)}</td>
                <td>${e.depth}</td>
                <td>${e.ourRank ? `${e.ourRank} / ${e.teamCount}` : "–"}</td>
                <td>${picks}</td>
            </tr>`;
        }).join("");
        table.innerHTML = `
            <thead><tr>
                <th>${esc(t("compare_events.col.event", "Event"))}</th>
                <th>${esc(t("compare_events.col.teams", "Teams"))}</th>
                <th>${esc(t("compare_events.col.avg", "Average"))}</th>
                <th>${esc(t("compare_events.col.median", "Median"))}</th>
                <th title="${esc(t("compare_events.tip.top8", "Average of the 8 best ratings: how strong the captains are"))}">${esc(t("compare_events.col.top8", "Top 8 avg"))}</th>
                <th title="${esc(t("compare_events.tip.top24", "Average of the 24 best ratings: how strong the playoff field is"))}">${esc(t("compare_events.col.top24", "Top 24 avg"))}</th>
                <th title="${esc(t("compare_events.tip.depth", "Teams rated at or above the event average"))}">${esc(t("compare_events.col.depth", "Depth"))}</th>
                <th title="${esc(t("compare_events.tip.our_rank", "Where our rating would place in this field"))}">${esc(t("compare_events.col.our_rank", "Our rank"))}</th>
                <th title="${esc(t("compare_events.tip.picks", "Teams from our pick lists' Want lists that are entered"))}">${esc(t("compare_events.col.picks", "Pick-list teams"))}</th>
            </tr></thead><tbody>${rows}</tbody>`;
        table.classList.remove("hidden");

        const ok = list.filter((e) => !e.error && e.ratings.length);
        if (!window.Plotly || !ok.length) {
            plot.classList.add("hidden");
            return;
        }
        plot.classList.remove("hidden");
        const styles = getComputedStyle(document.documentElement);
        const ink = styles.getPropertyValue("--ink").trim() || "#ccc";
        const muted = styles.getPropertyValue("--muted").trim() || "#888";
        const traces = ok.map((e) => ({ type: "box", name: nameFor(e.eventKey), y: e.ratings, boxpoints: "all", jitter: 0.4, pointpos: 0, marker: { size: 4 } }));
        const ours = ok.filter((e) => e.ourRating != null);
        if (ours.length) {
            traces.push({
                type: "scatter", mode: "markers", name: t("compare_events.us", "Us"),
                x: ours.map((e) => nameFor(e.eventKey)), y: ours.map((e) => e.ourRating),
                marker: { symbol: "diamond", size: 12, color: ink, line: { width: 1, color: muted } }
            });
        }
        window.Plotly.react(plot, traces, {
            paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
            font: { color: ink }, showlegend: false, margin: { t: 20, r: 10, b: 60, l: 50 },
            yaxis: { title: metric, gridcolor: "rgba(127,127,127,0.2)", zeroline: false }
        }, { displayModeBar: false, responsive: true });
    }

    async function init() {
        const me = Obsidianscout.getMe ? await Obsidianscout.getMe() : null;
        const isFtc = String((me && me.program) || "").toUpperCase() === "FTC";
        // FRC field strength comes from Statbotics EPA, so it goes when Statbotics is flagged off.
        const statboticsOff = !isFtc && Obsidianscout.hasFeature && !Obsidianscout.hasFeature("statbotics");
        if (statboticsOff || (Obsidianscout.hasFeature && !Obsidianscout.hasFeature("event_compare"))) {
            document.getElementById("event-compare-card")?.classList.add("hidden");
            return;
        }
        try {
            const settingsRes = await Obsidianscout.request("/api/settings");
            const year = settingsRes && settingsRes.settings && settingsRes.settings.year;
            events = await Obsidianscout.request(`/api/events?${year ? `year=${encodeURIComponent(year)}&` : ""}cached=1`) || [];
        } catch (e) { events = []; }
        document.getElementById("event-compare-options").innerHTML = events
            .map((e) => `<option value="${esc(e.eventKey)}">${esc(e.name || e.eventKey)}</option>`).join("");
        const fromUrl = new URLSearchParams(window.location.search).get("compare");
        if (fromUrl) {
            fromUrl.split(",").forEach(add);
            run();
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        const input = document.getElementById("event-compare-input");
        if (!input) return;
        document.getElementById("event-compare-add").addEventListener("click", () => { add(input.value); input.value = ""; });
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(input.value); input.value = ""; } });
        document.getElementById("event-compare-run").addEventListener("click", run);
        document.getElementById("event-compare-chips").addEventListener("click", (e) => {
            const btn = e.target.closest("[data-remove]");
            if (!btn) return;
            picked.splice(picked.indexOf(btn.dataset.remove), 1);
            renderChips();
        });
        const start = () => (window.Obsidianscout && Obsidianscout.request ? init() : setTimeout(start, 100));
        start();
    });
})();
