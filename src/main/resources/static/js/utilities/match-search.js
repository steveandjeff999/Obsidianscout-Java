/**
 * Match search shared by the command palette, the dropdowns and the match lists.
 *
 * Reads what people type ("match 6", "q6", "sf 6-1", "254 match 6") as a level, numbers and teams, and compares
 * those with the match itself. Match keys and dates are never searched: "6" is inside every "2026".
 * No DOM here, so node can test it.
 */

const PLAYOFFS = new Set(["ef", "qf", "sf", "f", "playoff"]);

const ALIASES = {
    m: "any", match: "any", matches: "any", game: "any",
    q: "qm", qm: "qm", qual: "qm", quals: "qm",
    p: "practice", pm: "practice", pr: "practice", prac: "practice",
    ef: "ef", qf: "qf", quarter: "qf", quarters: "qf",
    s: "sf", sf: "sf", semi: "sf", semis: "sf",
    f: "f", final: "f", finals: "f", elim: "playoff", elims: "playoff"
};

/** Full words, also recognised while half typed or with one typo. */
const WORDS = [
    ["matches", "any"], ["match", "any"], ["qualifications", "qm"], ["quals", "qm"], ["quarterfinals", "qf"],
    ["semifinals", "sf"], ["finals", "f"], ["practice", "practice"], ["playoffs", "playoff"], ["eliminations", "playoff"]
];

const FILLER = new Set(["number", "num", "no", "set", "vs", "and", "the"]);
const TEAM_WORDS = new Set(["team", "teams", "frc", "ftc"]);

/** True when one insertion, deletion, substitution or swap of neighbours turns `a` into `b`. */
function oneTypoApart(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    const restA = a.slice(i);
    const restB = b.slice(i);
    return restA.slice(1) === restB.slice(1) || restA.slice(1) === restB || restA === restB.slice(1) ||
        (restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2));
}

function levelOf(word, allowTypo) {
    if (Object.hasOwn(ALIASES, word)) return ALIASES[word];
    if (word.length < 3) return null;
    const started = WORDS.find(([full]) => full.startsWith(word));
    if (started) return started[1];
    if (!allowTypo || word.length < 4) return null;
    const close = WORDS.find(([full]) => oneTypoApart(word, full) || oneTypoApart(word, full.replace(/s$/, "")));
    return close ? close[1] : null;
}

/** `{ level, numbers, teams, words }`; `words` holds whatever is not about a match. */
export function parseMatchQuery(query) {
    const tokens = String(query || "").toLowerCase()
        .replace(/\b\d{4}[a-z0-9]+_(?=[a-z])/g, "")
        .replace(/(\d)(?:'?s|st|nd|rd|th)\b/g, "$1")
        .replace(/([a-z])(?=\d)/g, "$1 ")
        .replace(/(\d)(?=[a-z])/g, "$1 ")
        .split(/[\s#_.,:|\-–—]+/)
        .filter(Boolean);
    const hasNumber = tokens.some((tok) => /^\d+$/.test(tok));
    const parsed = { level: null, numbers: [], teams: [], words: [] };
    let afterTeam = false;
    for (const tok of tokens) {
        if (/^\d+$/.test(tok)) {
            (afterTeam ? parsed.teams : parsed.numbers).push(Number(tok));
            continue;
        }
        if (TEAM_WORDS.has(tok)) {
            afterTeam = true;
            continue;
        }
        if (FILLER.has(tok)) continue;
        const level = levelOf(tok, hasNumber);
        if (!level) {
            parsed.words.push(tok);
            continue;
        }
        afterTeam = false;
        // "semifinal 6 match 1": the specific level wins over the word "match".
        if (!parsed.level || parsed.level === "any") parsed.level = level;
    }
    return parsed;
}

function normalizeLevel(raw) {
    const word = String(raw || "").toLowerCase().replace(/[\s_]/g, "");
    const level = levelOf(word, false);
    return level === "any" ? "qm" : level || word;
}

const LABEL = /^[^a-z0-9]*([a-z]+)\s*#?(\d+)(?:\s*(?:-|m|match)\s*(\d+))?(?![a-z0-9])/i;

/** Reads "QM 6", "SF 6-1" or "sf6m1" at the start of a text; null when it is not a match. */
export function parseMatchLabel(text) {
    const found = LABEL.exec(String(text || ""));
    if (!found) return null;
    const known = levelOf(found[1].toLowerCase(), false);
    if (!known) return null;
    const level = known === "any" ? "qm" : known;
    const first = Number(found[2]);
    const second = found[3] === undefined ? null : Number(found[3]);
    const playoff = PLAYOFFS.has(level);
    return {
        level,
        set: playoff && (second !== null || level !== "f") ? first : null,
        number: second !== null ? second : (playoff && level !== "f" ? null : first),
        teams: []
    };
}

/** A dropdown option such as "QM 6 Mar 6, 2026 10:00 AM | R: 1, 2, 3 | B: 4, 5, 6". */
export function describeMatchText(text) {
    const match = parseMatchLabel(text);
    if (!match) return null;
    const bar = String(text).indexOf("|");
    if (bar >= 0) match.teams = (String(text).slice(bar).match(/\d+/g) || []).map(Number);
    return match;
}

function teamList(teams) {
    return (Array.isArray(teams) ? teams : [])
        .map((team) => Number((/\d+/.exec(String((team && team.teamNumber) ?? team)) || [])[0]))
        .filter(Number.isFinite);
}

/** Works for every match shape the API sends; null when the item has no match. */
export function describeMatch(m) {
    const key = String(m.matchKey || "");
    const named = parseMatchLabel(m.label) || parseMatchLabel(key.slice(key.indexOf("_") + 1));
    const level = m.compLevel || m.comp_level;
    const number = m.matchNumber ?? m.match_number;
    if (!named && number == null) return null;
    return {
        level: level ? normalizeLevel(level) : (named ? named.level : "qm"),
        set: m.setNumber ?? m.set_number ?? (named ? named.set : null),
        number: number != null ? Number(number) : named.number,
        teams: [
            ...teamList(m.redTeams || m.red || (m.redAlliance && m.redAlliance.teams)),
            ...teamList(m.blueTeams || m.blue || (m.blueAlliance && m.blueAlliance.teams)),
            ...teamList(m.targetTeamNumber == null ? [] : [m.targetTeamNumber])
        ]
    };
}

/** The number people call a match by: double-elimination "SF 6-1" is playoff match 6. */
function mainNumber(d) {
    return PLAYOFFS.has(d.level) && d.level !== "f" ? d.set : d.number;
}

function levelFits(d, level) {
    if (!level) return true;
    if (level === "any") return Boolean(d.level);
    return level === "playoff" ? PLAYOFFS.has(d.level) : d.level === level;
}

/** One typed number names the match; each other one must be its set, its game or a team in it. */
function numbersFit(d, numbers, nameOf) {
    return numbers.some((n, i) => nameOf(d) === n && numbers.every((other, j) => {
        if (j === i || d.teams.includes(other)) return true;
        if (!PLAYOFFS.has(d.level)) return false;
        return d.level === "f" ? j < i && other === d.set : j > i && other === d.number;
    }));
}

const startsWithNumber = (value, n) => value != null && String(value).startsWith(String(n));

/** Whether every word is in the text. A number must start one there, so "26" does not find "2026". */
export function textHasWords(text, words) {
    const lower = String(text || "").toLocaleLowerCase();
    return words.every((word) => /^\d+$/.test(word)
        ? new RegExp(`(?<!\\d)${word}`).test(lower)
        : lower.includes(word));
}

const RANK = { qm: 0, ef: 1, qf: 1, sf: 1, playoff: 1, f: 2, practice: 3 };

/**
 * Items that fit the query. Exact numbers win; only when there are none does "6" also offer 60, 61 and so on.
 *
 * - `describe(item)` returns the match, or null when the item has none.
 * - `text(item)` is other searchable text, such as a scout's name.
 * - `teams: false` stops a bare number from also finding matches by team.
 * - `ranked` puts qualification matches first; otherwise the order is kept.
 */
export function searchMatches(items, query, { describe = describeMatch, text = null, teams = true, ranked = false } = {}) {
    const q = parseMatchQuery(query);
    if (!q.level && !q.numbers.length && !q.teams.length && !q.words.length) return items;
    if (q.words.length && !text) return [];

    const rawWords = String(query).toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const inText = (item) => q.words.length > 0 && textHasWords(text(item), rawWords);
    if (text && !q.numbers.length && !q.teams.length) {
        // Words alone may be a name that looks like a level: "eli" is a scout before it is "eliminations".
        const named = items.filter((item) => textHasWords(text(item), rawWords));
        if (named.length) return named;
    }
    const all = items.map((item) => ({ item, d: describe(item) }));
    const pool = all.filter(({ item, d }) => d && levelFits(d, q.level) &&
        (!q.words.length || textHasWords(text(item), q.words)));

    const { numbers } = q;
    const playing = (list) => pool.filter(({ d }) => list.every((n) => d.teams.includes(n)));
    const playingLike = (list) => pool.filter(({ d }) => list.every((n) => d.teams.some((team) => startsWithNumber(team, n))));

    let hits;
    if (!numbers.length) {
        hits = q.teams.length ? playing(q.teams) : (q.level ? pool : []);
        if (!hits.length && q.teams.length) hits = playingLike(q.teams);
    } else {
        const wanted = pool.filter(({ d }) => q.teams.every((n) => d.teams.includes(n)));
        const byNumber = wanted.filter(({ d }) => numbersFit(d, numbers, mainNumber));
        const byTeam = q.level || teams ? playing([...numbers, ...q.teams]) : [];
        const longNumber = numbers.length === 1 && numbers[0] > 99;
        // "match 6" means the match; a bare number may be either.
        if (q.level) hits = byNumber.length ? byNumber : byTeam;
        else hits = [...byNumber, ...byTeam, ...(teams && longNumber ? playingLike(numbers) : [])];
        if (!hits.length) hits = wanted.filter(({ d }) => numbersFit(d, numbers, (m) => m.number));
        if (!hits.length && numbers.length === 1) {
            hits = [
                ...wanted.filter(({ d }) => startsWithNumber(mainNumber(d), numbers[0])),
                ...(teams ? playingLike(numbers) : [])
            ];
        }
    }

    const keep = new Set(hits);
    const found = all.filter((entry) => keep.has(entry) || inText(entry.item));
    if (ranked) found.sort((a, b) => (RANK[a.d?.level] ?? 4) - (RANK[b.d?.level] ?? 4));
    return found.map((entry) => entry.item);
}
