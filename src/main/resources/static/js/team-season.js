// Season tab on the team page: season-long stats from every data source (GET /api/team-season).
// Loaded only when the tab is opened, since it calls external APIs.
(function () {
    const seasonCache = new Map(); // year -> response
    let teamNumber = null;
    let loadedYear = null;
    let loading = false;

    function tr(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }

    function esc(value) {
        if (value === null || value === undefined) return "";
        return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&#039;");
    }

    function num(value, digits = 1) {
        return (value === null || value === undefined || !isFinite(value)) ? "--" : Number(value).toFixed(digits);
    }

    function isFtc() {
        return window.Obsidianscout && typeof Obsidianscout.getProgram === "function" && Obsidianscout.getProgram() === "FTC";
    }

    function ordinal(n) {
        const s = ["th", "st", "nd", "rd"], v = n % 100;
        return n + (s[(v - 20) % 10] || s[v] || s[0]);
    }

    const SOURCE_LABELS = {
        tba: "The Blue Alliance",
        first: "FIRST API",
        statbotics: "Statbotics",
        match13: "Match 13",
        ftcscout: "FTC Scout",
        scouting: "Our scouting"
    };

    const SOURCE_STATUS = {
        ok: { icon: "check_circle", text: "" },
        empty: { icon: "radio_button_unchecked", text: "no data" },
        skipped: { icon: "remove_circle_outline", text: "not used" },
        error: { icon: "error", text: "unavailable" }
    };

    const SKIP_REASONS = {
        no_key: "no API key set",
        disabled: "turned off in Admin Settings",
        tba_used: "TBA already answered"
    };

    const EVENT_TYPES = {
        regional: "Regional", district: "District", district_cmp: "District Champs",
        district_cmp_division: "District Champs Division", cmp_division: "Champs Division",
        cmp_finals: "Champs", champs_div: "Champs Division", einstein: "Einstein",
        offseason: "Offseason", preseason: "Preseason", foc: "Festival of Champions",
        qualifier: "Qualifier", league_meet: "League Meet", league_tournament: "League Tournament",
        championship: "Championship", firstchampionship: "FIRST Championship", scrimmage: "Scrimmage"
    };

    const PLAYOFF_LEVELS = { ef: "Eighthfinals", qf: "Quarterfinals", sf: "Semifinals", f: "Finals" };
    const PICK_LABELS = ["Captain", "1st pick", "2nd pick", "3rd pick"];

    function defaultYear() {
        try {
            if (typeof state !== "undefined" && state.settings && state.settings.year) return Number(state.settings.year);
        } catch (_) { /* team.js not loaded yet */ }
        return new Date().getFullYear();
    }

    function fillYearSelect(select) {
        const base = defaultYear();
        const current = Number(select.value) || base;
        select.innerHTML = "";
        for (let y = base; y >= base - 4; y--) {
            const opt = document.createElement("option");
            opt.value = String(y);
            opt.textContent = isFtc() ? `${y}-${String(y + 1).slice(2)}` : String(y);
            select.appendChild(opt);
        }
        select.value = String(current);
    }

    async function load(year, force) {
        if (loading) return;
        const body = document.getElementById("season-body");
        const sourcesEl = document.getElementById("season-sources");
        if (!force && seasonCache.has(year)) {
            render(seasonCache.get(year));
            loadedYear = year;
            return;
        }
        loading = true;
        sourcesEl.innerHTML = "";
        body.innerHTML = `<div class="card" style="text-align:center; padding: 40px;"><div class="spinner" style="margin: 0 auto 12px; width: 36px; height: 36px;"></div><div class="notice">${esc(tr("team.season_loading", "Gathering the season from every data source..."))}</div></div>`;
        try {
            const data = await Obsidianscout.request(`/api/team-season?teamNumber=${encodeURIComponent(teamNumber)}&year=${encodeURIComponent(year)}`);
            seasonCache.set(year, data);
            loadedYear = year;
            render(data);
        } catch (error) {
            body.innerHTML = "";
            const message = error && error.status === 429
                ? tr("team.season_rate_limited", "Too many season lookups for your team right now. Try again in a minute.")
                : tr("team.season_failed", "Couldn't load season stats: ") + (error.message || "");
            Obsidianscout.showRetryButton(body, message, () => load(year, true));
        } finally {
            loading = false;
        }
    }

    function render(data) {
        const title = document.getElementById("season-title");
        if (title) title.textContent = `${tr("team.season_stats", "Season Stats")} · ${isFtc() ? `${data.year}-${String(data.year + 1).slice(2)}` : data.year}`;
        renderSources(data.sources || []);

        const body = document.getElementById("season-body");
        const hasAnything = (data.events || []).length || (data.ratings || []).length || (data.awards || []).length;
        if (!hasAnything) {
            body.innerHTML = `<div class="card" style="text-align:center; padding: 32px; color: var(--muted);">${esc(tr("team.season_empty", "No season data found for this team and year."))}</div>`;
            return;
        }
        body.innerHTML = [
            summaryHtml(data),
            ranksHtml(data),
            eventsHtml(data),
            awardsHtml(data)
        ].filter(Boolean).join("");
    }

    function renderSources(sources) {
        const el = document.getElementById("season-sources");
        el.innerHTML = sources.map(s => {
            const st = SOURCE_STATUS[s.status] || SOURCE_STATUS.error;
            let note = st.text;
            if (s.status === "skipped" && SKIP_REASONS[s.detail]) note = SKIP_REASONS[s.detail];
            const title = s.status === "error" && s.detail ? ` title="${esc(s.detail)}"` : "";
            return `<span class="season-source season-source-${esc(s.status)}"${title}>
                <span class="material-symbols-outlined" aria-hidden="true">${st.icon}</span>
                <span>${esc(SOURCE_LABELS[s.id] || s.id)}${note ? ` <span class="season-source-note">(${esc(note)})</span>` : ""}</span>
            </span>`;
        }).join("");
    }

    function tile(label, value, sub, source) {
        return `<div class="team-stat-card season-tile">
            <div class="stat-label">${esc(label)}</div>
            <div class="stat-val">${value}</div>
            ${sub ? `<div class="season-tile-sub">${sub}</div>` : ""}
            ${source ? `<div class="season-tile-source">${esc(source)}</div>` : ""}
        </div>`;
    }

    function rating(data, source, metric) {
        return (data.ratings || []).find(r => r.source === source && r.metric === metric) || null;
    }

    function rankText(r) {
        if (!r || !r.rank) return "";
        return r.outOf ? `#${r.rank} of ${r.outOf.toLocaleString()}` : `#${r.rank}`;
    }

    function summaryHtml(data) {
        const s = data.summary || {};
        const tiles = [];

        if (s.wins !== null && s.wins !== undefined) {
            const record = `${s.wins}-${s.losses ?? 0}${s.ties ? `-${s.ties}` : ""}`;
            tiles.push(tile(tr("team.season_record", "Record"), esc(record),
                s.winRate !== null && s.winRate !== undefined ? `${(s.winRate * 100).toFixed(0)}% ${esc(tr("team.season_win_rate", "win rate"))}` : ""));
        }
        tiles.push(tile(tr("team.season_events", "Events"), esc(`${s.eventsPlayed}`),
            s.eventsScheduled > s.eventsPlayed ? esc(`${s.eventsScheduled - s.eventsPlayed} ${tr("team.season_upcoming", "upcoming")}`) : ""));
        if (s.bestRank) {
            tiles.push(tile(tr("team.season_best_rank", "Best Qual Rank"), esc(`#${s.bestRank}`),
                s.averageRank ? esc(`${tr("team.season_avg", "avg")} ${num(s.averageRank)}`) : ""));
        }

        const epa = rating(data, "statbotics", "epa");
        if (epa) {
            const auto = rating(data, "statbotics", "epa_auto");
            const tele = rating(data, "statbotics", "epa_teleop");
            const end = rating(data, "statbotics", "epa_endgame");
            const parts = [auto && `Auto ${num(auto.value)}`, tele && `Tele ${num(tele.value)}`, end && `End ${num(end.value)}`].filter(Boolean).join(" · ");
            const range = (s.epaStart !== null && s.epaStart !== undefined && s.epaMax) ? ` · ${num(s.epaStart)} → ${num(s.epaMax)} peak` : "";
            tiles.push(tile(tr("team.season_epa", "Season EPA"), num(epa.value), esc([rankText(epa), parts].filter(Boolean).join(" · ") + range), "Statbotics"));
        }
        const xp = rating(data, "match13", "xp");
        if (xp) tiles.push(tile(tr("team.season_xp", "Season xP"), num(xp.value), esc(rankText(xp)), "Match 13"));

        const ftcOpr = rating(data, "ftcscout", "opr");
        if (ftcOpr) {
            const auto = rating(data, "ftcscout", "opr_auto");
            const tele = rating(data, "ftcscout", "opr_teleop");
            const end = rating(data, "ftcscout", "opr_endgame");
            const parts = [auto && `Auto ${num(auto.value)}`, tele && `Tele ${num(tele.value)}`, end && `End ${num(end.value)}`].filter(Boolean).join(" · ");
            tiles.push(tile(tr("team.season_opr", "Season OPR"), num(ftcOpr.value), esc([rankText(ftcOpr), parts].filter(Boolean).join(" · ")), "FTC Scout"));
        }
        if (s.bestOpr !== null && s.bestOpr !== undefined) {
            tiles.push(tile(tr("team.season_best_opr", "Best Event OPR"), num(s.bestOpr),
                s.averageOpr !== null && s.averageOpr !== undefined ? esc(`${tr("team.season_avg", "avg")} ${num(s.averageOpr)}`) : "",
                isFtc() ? "FTC Scout" : "The Blue Alliance"));
        }
        tiles.push(tile(tr("team.season_scouted", "Scouted Avg"),
            s.scoutedAveragePoints !== null && s.scoutedAveragePoints !== undefined ? num(s.scoutedAveragePoints) : "--",
            esc(`${s.scoutedMatches} ${s.scoutedMatches === 1 ? tr("team.season_match", "match") : tr("team.season_matches", "matches")} · ${s.scoutedEvents} ${s.scoutedEvents === 1 ? tr("team.season_event_lower", "event") : tr("team.season_events_lower", "events")}`),
            tr("team.season_our_scouting", "Our scouting")));
        if (s.awardCount) tiles.push(tile(tr("team.season_awards", "Awards"), esc(String(s.awardCount)), ""));

        const meta = [data.nickname, data.rookieYear ? `${tr("team.season_rookie", "Rookie year")} ${data.rookieYear}` : null].filter(Boolean).map(esc).join(" · ");
        return `${meta ? `<p class="notice" style="margin: 0 0 12px;">${meta}</p>` : ""}<div class="team-stats-grid season-tiles">${tiles.join("")}</div>`;
    }

    function ranksHtml(data) {
        const ranks = data.ranks || [];
        if (!ranks.length) return "";
        const scopeLabel = { world: "World", country: "Country", state: "State/Province", district: "District" };
        const rows = ranks.map(r => {
            const label = r.label ? `${scopeLabel[r.scope] || r.scope} (${r.label})` : (scopeLabel[r.scope] || r.scope);
            const pct = r.percentile !== null && r.percentile !== undefined ? `top ${Math.max(0.1, (1 - r.percentile) * 100).toFixed(1)}%` : "";
            const width = r.percentile !== null && r.percentile !== undefined ? Math.round(r.percentile * 100) : 0;
            return `<div class="season-rank-row">
                <div class="season-rank-label">${esc(label)}</div>
                <div class="season-rank-bar" role="img" aria-label="${esc(`${label}: rank ${r.rank}${r.teamCount ? ` of ${r.teamCount}` : ""}`)}"><span style="width: ${width}%"></span></div>
                <div class="season-rank-value"><strong>#${esc(r.rank)}</strong>${r.teamCount ? ` / ${esc(r.teamCount.toLocaleString())}` : ""} <span class="notice">${esc(pct)}</span></div>
            </div>`;
        }).join("");
        return `<div class="card mt-20">
            <h2>${esc(tr("team.season_epa_ranks", "EPA Rankings"))}</h2>
            <p class="notice">${esc(tr("team.season_epa_ranks_desc", "Where this team's season EPA ranks among all teams, from Statbotics."))}</p>
            <div class="mt-12">${rows}</div>
        </div>`;
    }

    function playoffText(e) {
        const parts = [];
        if (e.allianceNumber) {
            const pick = (e.alliancePick !== null && e.alliancePick !== undefined) ? ` ${PICK_LABELS[e.alliancePick] || ordinal(e.alliancePick) + " pick"}` : "";
            parts.push(`A${e.allianceNumber}${pick}`);
        }
        if (e.playoffLevel) {
            const level = PLAYOFF_LEVELS[e.playoffLevel] || e.playoffLevel.toUpperCase();
            if (e.playoffStatus === "won") parts.push(e.playoffLevel === "f" ? "Won event" : `Won ${level}`);
            else if (e.playoffStatus === "eliminated") parts.push(`Out in ${level}`);
            else if (e.playoffStatus === "playing") parts.push(`Playing ${level}`);
            else parts.push(level);
        } else if (e.playoffWins !== null && e.playoffWins !== undefined) {
            parts.push(`${e.playoffWins}-${e.playoffLosses ?? 0}${e.playoffTies ? `-${e.playoffTies}` : ""} playoffs`);
        }
        return parts.join(" · ");
    }

    function eventsHtml(data) {
        const events = data.events || [];
        if (!events.length) return "";
        const hasEpa = events.some(e => e.epa !== null && e.epa !== undefined);
        const hasOpr = events.some(e => e.opr !== null && e.opr !== undefined);
        const hasPlayoffs = events.some(e => playoffText(e));
        const rows = events.map(e => {
            const status = e.status ? `<span class="season-status season-status-${esc(e.status)}">${esc(e.status)}</span>` : "";
            const type = e.type ? (EVENT_TYPES[e.type.toLowerCase()] || e.type) : "";
            const when = [e.week !== null && e.week !== undefined ? `Week ${e.week}` : null, e.startDate ? e.startDate.slice(0, 10) : null].filter(Boolean).join(" · ");
            const record = (e.qualWins !== null && e.qualWins !== undefined) ? `${e.qualWins}-${e.qualLosses ?? 0}${e.qualTies ? `-${e.qualTies}` : ""}` : "--";
            const rank = e.qualRank ? `#${e.qualRank}${e.numTeams ? ` / ${e.numTeams}` : ""}` : "--";
            const scouted = e.scoutedMatches ? `${num(e.scoutedAveragePoints)} <span class="notice">(${e.scoutedMatches})</span>` : "--";
            const current = e.isCurrentEvent ? ` <span class="meta-pill season-current">${esc(tr("team.season_current", "Current event"))}</span>` : "";
            return `<tr${e.isCurrentEvent ? ' class="season-row-current"' : ""}>
                <td><strong>${esc(e.name || e.eventKey)}</strong>${current}<div class="notice season-event-meta">${esc([e.eventKey, type, when].filter(Boolean).join(" · "))}</div></td>
                <td>${status}</td>
                <td>${esc(rank)}</td>
                <td>${esc(record)}</td>
                <td>${e.rankingScore !== null && e.rankingScore !== undefined ? num(e.rankingScore, 2) : "--"}</td>
                ${hasPlayoffs ? `<td>${esc(playoffText(e) || "--")}</td>` : ""}
                ${hasEpa ? `<td>${num(e.epa)}</td>` : ""}
                ${hasOpr ? `<td>${num(e.opr)}</td>` : ""}
                <td>${scouted}</td>
            </tr>`;
        }).join("");
        return `<div class="card mt-20">
            <h2>${esc(tr("team.season_event_by_event", "Event by Event"))}</h2>
            <p class="notice">${esc(tr("team.season_event_by_event_desc", "In date order, so you can see how the team trended through the season. Scouted is our average scouted points (matches scouted)."))}</p>
            <div class="table-scroll mt-12">
                <table class="table season-events-table">
                    <thead><tr>
                        <th>${esc(tr("team.season_event", "Event"))}</th>
                        <th>${esc(tr("team.season_status", "Status"))}</th>
                        <th>${esc(tr("team.season_rank", "Rank"))}</th>
                        <th>${esc(tr("team.season_qual_record", "Qual W-L-T"))}</th>
                        <th>${esc(isFtc() ? tr("team.season_rp", "Avg RP") : tr("team.season_ranking_score", "Ranking Score"))}</th>
                        ${hasPlayoffs ? `<th>${esc(tr("team.season_playoffs", "Playoffs"))}</th>` : ""}
                        ${hasEpa ? `<th>EPA</th>` : ""}
                        ${hasOpr ? `<th>OPR</th>` : ""}
                        <th>${esc(tr("team.season_scouted_col", "Scouted"))}</th>
                    </tr></thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        </div>`;
    }

    function awardsHtml(data) {
        const awards = data.awards || [];
        if (!awards.length) return "";
        const names = new Map((data.events || []).map(e => [e.eventKey, e.name]));
        const items = awards.map(a => {
            const where = a.eventKey ? (names.get(a.eventKey.toLowerCase()) || a.eventKey) : "";
            return `<li class="season-award"><span class="material-symbols-outlined" aria-hidden="true">emoji_events</span><span><strong>${esc(a.name)}</strong>${where ? `<span class="notice"> · ${esc(where)}</span>` : ""}</span></li>`;
        }).join("");
        return `<div class="card mt-20"><h2>${esc(tr("team.season_awards", "Awards"))}</h2><ul class="season-awards mt-12">${items}</ul></div>`;
    }

    document.addEventListener("DOMContentLoaded", () => {
        const params = new URLSearchParams(window.location.search);
        teamNumber = parseInt(params.get("teamNumber"), 10);
        const tabBtn = document.querySelector('.team-tab-btn[data-tab="season"]');
        const yearSelect = document.getElementById("season-year");
        const refreshBtn = document.getElementById("season-refresh");
        if (!tabBtn || !yearSelect || !teamNumber || isNaN(teamNumber)) return;

        tabBtn.addEventListener("click", () => {
            fillYearSelect(yearSelect);
            const year = Number(yearSelect.value);
            if (loadedYear !== year) load(year, false);
        });
        yearSelect.addEventListener("change", () => load(Number(yearSelect.value), false));
        refreshBtn.addEventListener("click", () => load(Number(yearSelect.value), true));
    });
})();
