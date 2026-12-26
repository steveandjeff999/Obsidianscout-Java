/*
 * The double-elimination playoff bracket: who plays whom, what has happened, and how likely each alliance is to win it.
 * The server (analytics/PlayoffBracketService.kt) supplies the alliances with their expected scores and the played
 * matches; everything here is worked out from those, with no page or network involved.
 *
 * FRC events play the eight-alliance bracket and leave byes for missing alliances (2026 game manual, 10.6), and
 * four-division championships play a four-alliance one (11.4). FTC has a bracket for each of 2, 4, 6 and 8
 * alliances (game manual, 13.7). Match ids are the official match numbers.
 *
 * Alliances: [{ seed, teams: [{ teamNumber }], score, scoreSd }]
 * Results:   [{ red: [team], blue: [team], redScore, blueScore, time, setNumber, matchNumber, compLevel, winner }]
 *            winner ("red" or "blue") is set when the event named one, which settles a tied score
 * Winners:   { [matchId]: seed }, alliances already seen in their next match
 * Picks:     { [matchId]: seed }, winners the viewer chose for matches that haven't been played
 */
(function (root) {
    "use strict";

    const seed = (n) => ({ seed: n });
    const won = (n) => ({ winnerOf: n });
    const lost = (n) => ({ loserOf: n });
    const match = (id, side, round, a, b) => ({ id, side, round, a, b });

    /** Missing seeds are byes. */
    const EIGHT = [
        match(1, "upper", 1, seed(1), seed(8)), match(2, "upper", 1, seed(4), seed(5)),
        match(3, "upper", 1, seed(2), seed(7)), match(4, "upper", 1, seed(3), seed(6)),
        match(5, "lower", 2, lost(1), lost(2)), match(6, "lower", 2, lost(3), lost(4)),
        match(7, "upper", 2, won(1), won(2)), match(8, "upper", 2, won(3), won(4)),
        match(9, "lower", 3, lost(7), won(6)), match(10, "lower", 3, lost(8), won(5)),
        match(11, "upper", 4, won(7), won(8)), match(12, "lower", 4, won(10), won(9)),
        match(13, "lower", 5, lost(11), won(12)),
        match("F", "final", 6, won(11), won(13))
    ];
    /** FTC only. */
    const SIX = [
        match(1, "upper", 1, seed(4), seed(5)), match(2, "upper", 1, seed(3), seed(6)),
        match(3, "upper", 2, seed(1), won(1)), match(4, "upper", 2, seed(2), won(2)),
        match(5, "lower", 3, lost(3), lost(2)), match(6, "lower", 3, lost(4), lost(1)),
        match(7, "upper", 4, won(3), won(4)), match(8, "lower", 4, won(6), won(5)),
        match(9, "lower", 5, lost(7), won(8)),
        match("F", "final", 6, won(7), won(9))
    ];
    /** The four-division championship bracket in FRC, also used for a board with up to four alliances. */
    const FRC_FOUR = [
        match(1, "upper", 1, seed(1), seed(4)), match(2, "upper", 1, seed(2), seed(3)),
        match(3, "upper", 2, won(1), won(2)), match(4, "lower", 2, lost(1), lost(2)),
        match(5, "lower", 3, lost(3), won(4)),
        match("F", "final", 4, won(3), won(5))
    ];
    /** FTC numbers matches 3 and 4 the other way round. */
    const FOUR = [
        match(1, "upper", 1, seed(1), seed(4)), match(2, "upper", 1, seed(2), seed(3)),
        match(3, "lower", 2, lost(1), lost(2)), match(4, "upper", 2, won(1), won(2)),
        match(5, "lower", 3, lost(4), won(3)),
        match("F", "final", 4, won(4), won(5))
    ];

    const TWO = [match("F", "final", 1, seed(1), seed(2))];

    /** size is the official bracket when the schedule shows it: FRC can play four alliances in either of two brackets. */
    function structureFor(alliances, isFtc = false, size = null) {
        const top = size || Math.max(0, ...alliances.map((a) => a.seed));
        if (isFtc && top <= 2) return TWO;
        if (isFtc && top > 4 && top <= 6) return SIX;
        return top > 4 ? EIGHT : isFtc ? FOUR : FRC_FOUR;
    }

    /**
     * Wins needed in the final, [upper bracket side, lower bracket side]. FRC plays to two wins. In FTC an alliance is out
     * after two losses, so the side that hasn't lost yet needs only one, unless the final is the whole bracket.
     */
    function finalNeeds(isFtc, structure) {
        return isFtc && structure !== TWO ? [1, 2] : [2, 2];
    }

    function normalCdf(z) {
        const t = 1 / (1 + 0.2316419 * Math.abs(z));
        const tail = 0.3989422804014327 * Math.exp(-z * z / 2) *
            t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
        return z >= 0 ? 1 - tail : tail;
    }

    /** The chance alliance a beats alliance b in one match. */
    function winChance(a, b) {
        const sd = Math.sqrt(a.scoreSd * a.scoreSd + b.scoreSd * b.scoreSd);
        return sd > 0 ? normalCdf((a.score - b.score) / sd) : 0.5;
    }

    /** The chance of taking a series when a still needs `needA` wins, b needs `needB`, and a wins each match with p. */
    function seriesChance(p, needA, needB) {
        if (needA <= 0) return 1;
        if (needB <= 0) return 0;
        return p * seriesChance(p, needA - 1, needB) + (1 - p) * seriesChance(p, needA, needB - 1);
    }

    /** True when most of a side's robots are on this alliance, which allows for a substitute from outside it. */
    function isSide(robots, alliance) {
        const members = new Set(alliance.teams.map((t) => t.teamNumber));
        const hits = robots.filter((n) => members.has(n)).length;
        return hits > 0 && hits * 2 >= robots.length;
    }

    /** Takes the earliest unused result between two alliances: { scoreA, scoreB, lead (above 0 when a won), result } or null. */
    function takeResult(pool, a, b) {
        for (let i = 0; i < pool.length; i++) {
            const r = pool[i];
            const straight = isSide(r.red, a) && isSide(r.blue, b);
            if (!straight && !(isSide(r.red, b) && isSide(r.blue, a))) continue;
            pool.splice(i, 1);
            const scoreA = straight ? r.redScore : r.blueScore;
            const scoreB = straight ? r.blueScore : r.redScore;
            const lead = r.winner ? ((r.winner === "red") === straight ? 1 : -1) : Math.sign(scoreA - scoreB);
            return { scoreA, scoreB, lead, aIsRed: straight, result: r };
        }
        return null;
    }

    const levelRank = { ef: 0, qf: 1, playoff: 1, sf: 2, f: 3 };
    function playOrder(a, b) {
        return (levelRank[a.compLevel] ?? 1) - (levelRank[b.compLevel] ?? 1)
            || (a.time && b.time ? a.time - b.time : 0)
            || (a.setNumber || 0) - (b.setNumber || 0)
            || (a.matchNumber || 0) - (b.matchNumber || 0);
    }

    /**
     * Fills in the bracket. Each match gets:
     *   a, b        the alliances in it, or null while undecided (or for a bye)
     *   bye         true when at most one alliance can ever be here
     *   status      "played", "picked" (the viewer chose), or "open"
     *   winner      the alliance that goes on: decided by a result or pick, else the favourite
     *   projected   true when the alliances shown depend on a favourite winning an earlier open match
     *   chance      a's chance of winning the match (the series, for the final)
     *   games       results used, from a's side; none when only the next match shows who won
     */
    function resolve({ alliances, results = [], picks = {}, winners = {}, isFtc = false, size = null }) {
        const structure = structureFor(alliances, isFtc, size);
        const bySeed = new Map(alliances.map((x) => [x.seed, x]));
        const pool = results.slice().sort(playOrder);
        const done = new Map();

        function entrant(source) {
            if (source.seed) return { alliance: bySeed.get(source.seed) || null, projected: false };
            const m = done.get(source.winnerOf || source.loserOf);
            const alliance = source.winnerOf ? m.winner : m.loser;
            return { alliance, projected: m.projected || (m.status === "open" && !m.bye) };
        }

        for (const spec of structure) {
            const ea = entrant(spec.a);
            const eb = entrant(spec.b);
            const m = {
                id: spec.id, side: spec.side, round: spec.round, sources: [spec.a, spec.b], a: ea.alliance, b: eb.alliance,
                projected: ea.projected || eb.projected, bye: false, status: "open", winner: null, loser: null, chance: null, games: []
            };
            done.set(spec.id, m);
            if (!m.a || !m.b) {
                m.bye = true;
                m.winner = m.a || m.b;
                continue;
            }
            const p = winChance(m.a, m.b);
            const needs = spec.side === "final" ? finalNeeds(isFtc, structure) : [1, 1];
            let [needA, needB] = needs;
            // A result only counts once both alliances really got here, not while one is a guess.
            while (!m.projected && needA > 0 && needB > 0) {
                const game = takeResult(pool, m.a, m.b);
                if (!game) break;
                m.games.push(game);
                if (game.lead > 0) needA--;
                else if (game.lead < 0) needB--;
            }
            if (!m.projected && needA > 0 && needB > 0) {
                if (winners[spec.id] === m.a.seed) needA = 0;
                else if (winners[spec.id] === m.b.seed) needB = 0;
            }
            m.chance = seriesChance(p, needA, needB);
            m.needs = [needA, needB];
            const picked = picks[spec.id];
            if (needA === 0 || needB === 0) {
                m.status = "played";
                m.winner = needA === 0 ? m.a : m.b;
            } else if (picked === m.a.seed || picked === m.b.seed) {
                m.status = "picked";
                m.winner = picked === m.a.seed ? m.a : m.b;
            } else {
                m.winner = m.chance >= 0.5 ? m.a : m.b;
            }
            m.loser = m.winner === m.a ? m.b : m.a;
        }
        return [...done.values()];
    }

    /**
     * Each alliance's chance of reaching the final and of winning, by adding up every way the open matches can go
     * (at most 2^13), so the numbers don't jump about between visits as a random simulation's would.
     */
    function odds({ alliances, results = [], picks = {}, winners: through = {}, isFtc = false, size = null }) {
        const totals = new Map(alliances.map((a) => [a.seed, { seed: a.seed, final: 0, title: 0 }]));
        if (alliances.length < 2) return [...totals.values()];
        const matches = resolve({ alliances, results, picks, winners: through, isFtc, size });
        const known = new Map(matches.filter((m) => m.status !== "open" && !m.projected).map((m) => [m.id, m]));
        const finalMatch = matches.find((m) => m.side === "final");
        const bySeed = new Map(alliances.map((x) => [x.seed, x]));
        const specs = structureFor(alliances, isFtc, size);
        const cache = new Map();
        const chanceOf = (a, b) => {
            const key = a.seed * 100 + b.seed;
            if (!cache.has(key)) cache.set(key, winChance(a, b));
            return cache.get(key);
        };
        const winners = {};
        const losers = {};
        const pick = (source) => source.seed ? bySeed.get(source.seed) || null : source.winnerOf ? winners[source.winnerOf] : losers[source.loserOf];

        function walk(i, weight) {
            const spec = specs[i];
            const a = pick(spec.a);
            const b = pick(spec.b);
            const final = spec.side === "final";
            if (final) {
                if (a) totals.get(a.seed).final += weight;
                if (b) totals.get(b.seed).final += weight;
            }
            const settle = (winner, loser, w) => {
                if (w <= 0) return;
                if (final) {
                    if (winner) totals.get(winner.seed).title += w;
                    return;
                }
                winners[spec.id] = winner;
                losers[spec.id] = loser;
                walk(i + 1, w);
            };
            if (!a || !b) return settle(a || b, null, weight);
            const fixed = known.get(spec.id);
            const chosen = fixed ? fixed.winner.seed : picks[spec.id];
            if (chosen === a.seed) return settle(a, b, weight);
            if (chosen === b.seed) return settle(b, a, weight);
            let p = chanceOf(a, b);
            if (final) {
                const underway = !finalMatch.projected && finalMatch.needs;
                p = underway ? finalMatch.chance : seriesChance(p, ...finalNeeds(isFtc, specs));
            }
            settle(a, b, weight * p);
            settle(b, a, weight * (1 - p));
        }
        walk(0, 1);
        return [...totals.values()].sort((x, y) => y.title - x.title || x.seed - y.seed);
    }

    const api = { resolve, odds, winChance, seriesChance, structureFor };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    root.PlayoffBracket = api;
})(typeof window !== "undefined" ? window : globalThis);
