/*
 * Playoff Bracket page: the event's playoff schedule once it has synced, or the Alliance Selection board until then. The bracket and the odds come from
 * js/services/playoff-bracket.js; this draws them. Winners picked here are only a what-if, kept on this device.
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
    const status = document.getElementById("bracket-status");
    const body = document.getElementById("bracket-body");
    const eventFilter = document.getElementById("event-filter");
    const clearButton = document.getElementById("clear-picks");
    eventFilter.setAttribute("aria-label", t("bracket.event", "Event"));
    let eventKey = "";
    let data = null;
    let picks = {};

    const picksKey = () => `obsidianscout:bracket-picks:${me.teamNumber}:${eventKey}`;
    const percent = (p) => p > 0 && p < 0.01 ? "<1%" : p < 1 && p > 0.99 ? ">99%" : `${Math.round(p * 100)}%`;

    function readPicks() {
        try { picks = JSON.parse(Obsidianscout.safeGetItem(picksKey()) || "{}") || {}; } catch (_) { picks = {}; }
    }

    function savePicks() {
        Obsidianscout.safeSetItem(picksKey(), JSON.stringify(picks));
        render();
    }

    function showStatus(html) {
        status.innerHTML = html;
        status.classList.remove("hidden");
        body.classList.add("hidden");
    }

    const sourceLabel = (source) => source.seed ? t("bracket.bye", "Bye")
        : source.winnerOf ? t("bracket.winner_of", "Winner of match {match}", { match: source.winnerOf })
            : t("bracket.loser_of", "Loser of match {match}", { match: source.loserOf });

    function sideHtml(m, side) {
        const alliance = m[side];
        if (!alliance) return `<div class="bracket-side is-empty">${esc(m.bye && m.winner ? t("bracket.bye", "Bye") : sourceLabel(m.sources[side === "a" ? 0 : 1]))}</div>`;
        const wins = m.winner === alliance;
        const chance = side === "a" ? m.chance : 1 - m.chance;
        const scores = m.games.map((g) => side === "a" ? g.scoreA : g.scoreB).join(" · ");
        const right = m.status === "played" ? scores : m.bye ? "" : [scores, percent(chance)].filter(Boolean).join(" · ");
        const inside = `
            <span class="bracket-seed">${alliance.seed}</span>
            <span class="bracket-teams">${alliance.teams.map((x) => x.teamNumber).join(" ")}</span>
            <span class="bracket-value">${esc(right)}</span>`;
        const classes = `bracket-side${wins && !m.bye ? " is-winner" : ""}${m.status === "picked" && wins ? " is-picked" : ""}`;
        if (m.bye || m.status === "played") return `<div class="${classes}">${inside}</div>`;
        const label = t("bracket.pick_label", "Alliance {seed} wins, {chance} chance", { seed: alliance.seed, chance: percent(chance) });
        return `<button type="button" class="${classes}" data-match="${m.id}" data-seed="${alliance.seed}" aria-pressed="${m.status === "picked" && wins}" aria-label="${esc(label)}">${inside}</button>`;
    }

    function matchHtml(m) {
        const title = m.side === "final" ? t("bracket.final", "Final") : t("bracket.match", "Match {match}", { match: m.id });
        const tag = m.status === "played" ? t("bracket.played", "Played") : m.status === "picked" ? t("bracket.your_pick", "Your pick")
            : m.projected && !m.bye ? t("bracket.projected", "If favourites win") : "";
        const time = m.status !== "played" && !m.bye && data.times[m.id] ? Obsidianscout.formatTimestamp(data.times[m.id], data.timezone) : "";
        return `<div class="bracket-match${m.projected ? " is-projected" : ""}">
            <div class="bracket-match-head"><strong>${esc(title)}</strong><span>${esc([tag, time].filter(Boolean).join(" · "))}</span></div>
            ${sideHtml(m, "a")}${sideHtml(m, "b")}
        </div>`;
    }

    function renderRounds(host, matches) {
        const rounds = new Map();
        matches.forEach((m) => rounds.set(m.round, [...(rounds.get(m.round) || []), m]));
        host.innerHTML = [...rounds.values()].map((list) => `<div class="bracket-round">${list.map(matchHtml).join("")}</div>`).join("");
    }

    function render() {
        const input = { alliances: data.alliances, results: data.results, winners: data.winners, size: data.size, picks, isFtc: data.isFtc };
        const matches = window.PlayoffBracket.resolve(input);
        renderRounds(document.getElementById("bracket-upper"), matches.filter((m) => m.side !== "lower"));
        const lower = matches.filter((m) => m.side === "lower");
        renderRounds(document.getElementById("bracket-lower"), lower);
        document.getElementById("bracket-lower-card").classList.toggle("hidden", lower.length === 0);
        clearButton.classList.toggle("hidden", Object.keys(picks).length === 0);

        const bySeed = new Map(data.alliances.map((a) => [a.seed, a]));
        document.getElementById("bracket-odds").innerHTML = `<div class="table-wrap"><table class="table bracket-odds-table">
            <thead><tr>
                <th>${esc(t("bracket.alliance", "Alliance"))}</th><th>${esc(t("bracket.teams", "Teams"))}</th>
                <th>${esc(t("bracket.expected_score", "Expected score"))}</th><th>${esc(t("bracket.reach_final", "Reaches final"))}</th><th>${esc(t("bracket.wins_event", "Wins event"))}</th>
            </tr></thead><tbody>${window.PlayoffBracket.odds(input).map((o) => {
                const a = bySeed.get(o.seed);
                const teams = a.teams.map((x) => `<a href="/team?teamNumber=${x.teamNumber}&eventKey=${encodeURIComponent(eventKey)}">${x.teamNumber}</a>${x.playing ? "" : ` (${esc(t("bracket.reserve", "reserve"))})`}`).join(", ");
                return `<tr><td>${a.seed}</td><td>${teams}</td><td>${data.hasStrengths ? Math.round(a.score) : "–"}</td><td>${percent(o.final)}</td>
                    <td><span class="bracket-odds-bar" style="--odds:${(o.title * 100).toFixed(1)}%"></span>${percent(o.title)}</td></tr>`;
            }).join("")}</tbody></table></div>`;

        const notes = [];
        document.getElementById("bracket-source").textContent = data.source === "schedule"
            ? t("bracket.from_schedule", "Alliances, seeds and results come from the event's playoff schedule.")
            : t("bracket.from_board", "The playoff schedule hasn't synced yet, so this uses your Alliance Selection board. It switches over by itself.");
        document.getElementById("edit-alliances").classList.toggle("hidden", data.source === "schedule");
        notes.push(data.hasStrengths
            ? t("bracket.basis", "Predicted from {sources}, scaled to this event's real scores.", { sources: data.metrics.join(", ") })
            : t("bracket.no_strengths", "There's no scouting, statistics or results for these teams yet, so every match is shown as even."));
        const short = data.alliances.filter((a) => a.teams.filter((x) => x.playing).length < (data.isFtc ? 2 : 3)).map((a) => a.seed);
        if (short.length) notes.push(t("bracket.short", "Not full yet: alliance {seeds}. Its score counts only the robots picked so far.", { seeds: short.join(", ") }));
        const top = Math.max(...data.alliances.map((a) => a.seed));
        if (!(data.isFtc ? [2, 4, 6, 8] : [4, 8]).includes(data.alliances.length) || top !== data.alliances.length) {
            notes.push(t("bracket.byes", "Alliances that don't exist count as byes."));
        }
        if (data.isFtc && top > 2) notes.push(t("bracket.ftc_final", "In the final, the alliance from the lower bracket has to win twice and the other only once."));
        document.getElementById("bracket-basis").textContent = notes.join(" ");
        status.classList.add("hidden");
        body.classList.remove("hidden");
    }

    async function load() {
        if (!eventKey) {
            showStatus(esc(t("bracket.no_event", "Choose an event to see its bracket.")));
            return;
        }
        const asked = eventKey;
        try {
            const fresh = await Obsidianscout.request(`/api/playoff-bracket?eventKey=${encodeURIComponent(asked)}`);
            if (asked !== eventKey) return;
            data = fresh;
            if (data.alliances.length < 2) {
                showStatus(`<h2>${esc(t("bracket.empty_title", "No alliances yet"))}</h2>
                    <p class="notice">${esc(t("bracket.empty", "The bracket fills in when the playoff schedule is published. Until then, put at least two alliances on the Alliance Selection board."))}</p>
                    <a class="btn mt-12" href="/alliance-selection">${esc(t("bracket.open_selection", "Open Alliance Selection"))}</a>`);
                return;
            }
            render();
        } catch (error) {
            if (asked === eventKey && !data) {
                showStatus("");
                Obsidianscout.showRetryButton(status, t("bracket.load_failed", "Couldn't load the bracket: {error}", { error: error.message }), load);
            }
        }
    }

    function openEvent(key) {
        eventKey = key;
        data = null;
        readPicks();
        showStatus(esc(t("bracket.loading", "Loading the bracket...")));
        return load();
    }

    body.addEventListener("click", (event) => {
        const button = event.target.closest("button[data-match]");
        if (!button) return;
        const { match, seed } = button.dataset;
        if (picks[match] === Number(seed)) delete picks[match];
        else picks[match] = Number(seed);
        savePicks();
        body.querySelector(`button[data-match="${match}"][data-seed="${seed}"]`)?.focus();
    });
    clearButton.addEventListener("click", () => {
        const before = picks;
        const key = eventKey;
        picks = {};
        savePicks();
        Obsidianscout.showUndoToast(t("bracket.picks_cleared", "Picks cleared"), {
            undo: () => {
                if (eventKey !== key) return;
                picks = { ...before, ...picks };
                savePicks();
            }
        });
    });

    try {
        const { settings } = await Obsidianscout.request("/api/settings");
        const current = new URLSearchParams(window.location.search).get("eventKey") || Obsidianscout.resolveEventKey(settings) || "";
        const events = await Obsidianscout.request(`/api/events?year=${settings.year}&cached=1`).catch(() => []);
        const options = events.map((e) => [e.eventKey, `${e.name} (${e.eventKey})`]);
        if (current && !options.some(([key]) => key === current)) options.unshift([current, current.toUpperCase()]);
        if (!current) options.unshift(["", t("bracket.choose_event", "Choose an event")]);
        eventFilter.innerHTML = options.map(([key, name]) => `<option value="${esc(key)}"${key === current ? " selected" : ""}>${esc(name)}</option>`).join("");
        eventFilter.addEventListener("change", () => openEvent(eventFilter.value));
        await openEvent(current);
        Obsidianscout.liveRefresh(["alliance-selection", "schedule", "scouting"], load, { eventKey: () => eventKey });
    } catch (error) {
        showStatus("");
        Obsidianscout.showRetryButton(status, t("bracket.load_failed", "Couldn't load the bracket: {error}", { error: error.message }), () => window.location.reload());
    }
});
