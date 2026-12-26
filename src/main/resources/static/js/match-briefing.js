/*
 * Match Briefing page: one match on one page for the drive team, on a phone or printed.
 * Data: /api/matches/briefing (analytics/MatchBriefingService.kt). Opens on the team's next match; ?match= picks another.
 */
document.addEventListener("DOMContentLoaded", async () => {
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) return;
    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();

    const t = (key, fallback, values = {}) =>
        Object.entries(values).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, v), Obsidianscout.t(key, fallback));
    const esc = Obsidianscout.escapeHtml;
    const status = document.getElementById("briefing-status");
    const host = document.getElementById("briefing");
    const select = document.getElementById("match-select");
    const params = new URLSearchParams(window.location.search);
    select.setAttribute("aria-label", t("briefing.match", "Match"));
    let eventKey = "";
    let chosen = params.get("match") || params.get("matchKey") || "";
    let data = null;

    const one = (n) => n == null ? "–" : (Math.round(n * 10) / 10).toString();
    const percent = (p) => p > 0 && p < 0.01 ? "<1%" : p < 1 && p > 0.99 ? ">99%" : `${Math.round(p * 100)}%`;

    function showStatus(html) {
        status.innerHTML = html;
        status.classList.remove("hidden");
        host.classList.add("hidden");
    }

    const statHtml = (label, value) => `<div class="briefing-stat"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
    const listHtml = (stats) => stats.map((s) => `<li><span>${esc(s.label)}</span> <strong>${esc(s.value)}</strong></li>`).join("");

    function reliabilityHtml(team) {
        const words = {
            steady: t("briefing.steady", "Steady"), varies: t("briefing.varies", "Varies"), streaky: t("briefing.streaky", "Very up and down")
        };
        const range = team.low != null && team.matchesScouted > 1 ? ` (${one(team.low)}–${one(team.high)})` : "";
        const main = team.consistency ? `${words[team.consistency]}${range}` : t("briefing.too_few", "Too few matches to tell");
        return `<p>${esc(main)}</p>${team.problems.length ? `<ul class="briefing-list">${listHtml(team.problems)}</ul>` : ""}`;
    }

    const noteSource = (note) => ({
        pro: t("briefing.source_pro", "Pro"), con: t("briefing.source_con", "Con"), note: t("briefing.source_note", "Note"),
        qual: t("briefing.source_qual", "Qualitative"), match: t("briefing.source_match", "Match"), pit: t("briefing.source_pit", "Pit")
    })[note.source] || note.source;

    function teamHtml(team) {
        const recent = team.recentAverage == null ? "" : statHtml(t("briefing.last_three", "Last 3"), one(team.recentAverage));
        const phases = [["auto", t("briefing.auto", "Auto")], ["teleop", t("briefing.teleop", "Teleop")], ["endgame", t("briefing.endgame", "Endgame")]]
            .filter(([key]) => team[key] != null).map(([key, label]) => statHtml(label, one(team[key]))).join("");
        const rank = team.pointsRank ? t("briefing.rank", "#{rank} of {count}", { rank: team.pointsRank, count: data.teamsRanked }) : "";
        const scouted = team.matchesScouted
            ? `<dl class="briefing-stats">${statHtml(t("briefing.scouted_average", "Scouted avg"), one(team.scoutedAverage))}${recent}${phases}</dl>`
            : `<p class="briefing-none">${esc(t("briefing.not_scouted", "Not scouted at this event yet"))}</p>`;
        const climb = !data.tracksClimb ? "" : `<h4>${esc(t("briefing.climb", "Climb"))}</h4>${team.climb.length
            ? `<ul class="briefing-list">${listHtml(team.climb)}</ul>` : `<p class="briefing-none">${esc(t("briefing.no_data", "No data"))}</p>`}`;
        return `<article class="briefing-team${team.isUs ? " is-us" : ""}">
            <header>
                <h3><a href="/team?teamNumber=${team.teamNumber}&eventKey=${encodeURIComponent(eventKey)}">${team.teamNumber}</a>${team.isUs ? ` <span class="badge">${esc(t("briefing.us", "Us"))}</span>` : ""}</h3>
                <span class="briefing-name">${esc(team.nickname || "")}</span>
                <span class="briefing-points">${team.points == null ? "–" : esc(t("briefing.points", "{points} pts", { points: one(team.points) }))} <small>${esc(rank)}</small></span>
            </header>
            ${scouted}
            <div class="briefing-columns">
                ${climb ? `<div>${climb}</div>` : ""}
                <div><h4>${esc(t("briefing.reliability", "Reliability"))}</h4>${reliabilityHtml(team)}</div>
            </div>
            ${team.pit.length ? `<h4>${esc(t("briefing.robot", "Robot"))}</h4><ul class="briefing-list is-inline">${listHtml(team.pit)}</ul>` : ""}
            ${team.notes.length ? `<h4>${esc(t("briefing.notes", "Notes"))}</h4><ul class="briefing-notes">${team.notes.map((n) =>
                `<li><strong>${esc([noteSource(n), n.match].filter(Boolean).join(", "))}:</strong> ${esc(n.text)}</li>`).join("")}</ul>` : ""}
        </article>`;
    }

    function allianceHtml(alliance) {
        const color = alliance.color === "red" ? t("briefing.red", "Red") : t("briefing.blue", "Blue");
        const role = !data.ourAlliance ? "" : alliance.color === data.ourAlliance ? t("briefing.partners", "Partners") : t("briefing.opponents", "Opponents");
        return `<section class="card briefing-alliance is-${alliance.color}">
            <h2>${esc(role ? `${role} (${color})` : color)}</h2>${alliance.teams.map(teamHtml).join("")}</section>`;
    }

    function render() {
        const { match, red, blue } = data;
        const ordered = data.ourAlliance === "blue" ? [blue, red] : [red, blue];
        const time = match.time ? Obsidianscout.formatTimestamp(match.time, data.timezone) : t("briefing.no_time", "Time not published");
        const played = data.redScore != null && data.blueScore != null;
        const side = (a) => `<div class="briefing-score is-${a.color}">
            <span>${esc(a.color === "red" ? t("briefing.red", "Red") : t("briefing.blue", "Blue"))}</span>
            <strong>${data.hasStrengths ? Math.round(a.score) : "–"}</strong>
            <span>${data.hasStrengths ? esc(t("briefing.win_chance", "{chance} to win", { chance: percent(a.winChance) })) : ""}</span></div>`;
        const notes = [
            data.hasStrengths ? t("briefing.basis", "Predicted from {sources}. Scores usually land within {spread} points of this.",
                { sources: data.metrics.join(", "), spread: Math.round(Math.max(red.scoreSd, blue.scoreSd)) })
                : t("briefing.no_strengths", "There's no scouting, statistics or results to predict from yet."),
            data.tracksClimb ? "" : t("briefing.no_climb_field", "Your match form has no climb question, so climb isn't shown."),
            data.tracksProblems ? "" : t("briefing.no_problem_field", "Your match form doesn't ask about breakdowns, so reliability only shows how steady the scoring is.")
        ].filter(Boolean);
        host.innerHTML = `
            <section class="card briefing-summary">
                <div class="briefing-title"><h2>${esc(match.label)}</h2><span>${esc(time)}</span><span>${esc(eventKey.toUpperCase())}</span></div>
                <div class="briefing-scores">${ordered.map(side).join("")}</div>
                ${played ? `<p><strong>${esc(t("briefing.final_score", "Final score: red {red}, blue {blue}", { red: data.redScore, blue: data.blueScore }))}</strong></p>` : ""}
                <p class="notice">${esc(notes.join(" "))}</p>
            </section>
            <div class="briefing-alliances">${ordered.map(allianceHtml).join("")}</div>`;
        status.classList.add("hidden");
        host.classList.remove("hidden");
        document.getElementById("open-predictor").href = `/predictor?matchKey=${encodeURIComponent(match.matchKey)}`;
    }

    async function load() {
        if (!eventKey) {
            showStatus(esc(t("briefing.no_event", "Your team hasn't set its current event yet. An admin can do that in Admin Settings.")));
            return;
        }
        const asked = chosen;
        try {
            const query = `eventKey=${encodeURIComponent(eventKey)}${asked ? `&matchKey=${encodeURIComponent(asked)}` : ""}`;
            const fresh = await Obsidianscout.request(`/api/matches/briefing?${query}`);
            if (asked !== chosen) return;
            data = fresh;
            const next = `<option value="">${esc(t("briefing.next_match", "Our next match"))}</option>`;
            select.innerHTML = next + data.matches.map((m) => `<option value="${esc(m.matchKey)}">${esc(m.label)}${m.played ? ` (${esc(t("briefing.played", "played"))})` : ""}</option>`).join("");
            select.value = asked && data.match ? data.match.matchKey : "";
            if (!data.match) {
                showStatus(esc(asked ? t("briefing.not_found", "That match isn't on this event's schedule.")
                    : t("briefing.no_matches", "No match schedule with your team on it yet. This fills in when the schedule is published.")));
                return;
            }
            render();
        } catch (error) {
            if (asked === chosen && !data) {
                showStatus("");
                Obsidianscout.showRetryButton(status, t("briefing.load_failed", "Couldn't load the briefing: {error}", { error: error.message }), load);
            }
        }
    }

    select.addEventListener("change", () => {
        chosen = select.value;
        data = null;
        const url = new URL(window.location.href);
        url.searchParams.delete("matchKey");
        if (chosen) url.searchParams.set("match", chosen);
        else url.searchParams.delete("match");
        window.history.replaceState(window.history.state, "", url);
        load();
    });
    document.getElementById("print-briefing").addEventListener("click", () => window.print());

    showStatus(esc(t("briefing.loading", "Loading the briefing...")));
    try {
        const { settings } = await Obsidianscout.request("/api/settings");
        eventKey = params.get("eventKey") || Obsidianscout.resolveEventKey(settings) || "";
        await load();
        Obsidianscout.liveRefresh(["scouting", "schedule"], load, { eventKey: () => eventKey });
    } catch (error) {
        showStatus("");
        Obsidianscout.showRetryButton(status, t("briefing.load_failed", "Couldn't load the briefing: {error}", { error: error.message }), () => window.location.reload());
    }
});
