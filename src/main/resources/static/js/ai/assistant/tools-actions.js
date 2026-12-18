/**
 * Action tools (AGENT_ASSISTANT_PLAN). These never change data. Each one turns the model's request into a precise
 * draft IN CODE (names -> user ids, "Q12" -> match keys, "fill quals 20-45" -> one assignment per open seat) and sends
 * it to /api/agent/proposals as a draft. The server checks it against the signed-in user's own role: the assistant can
 * only draft what that user could change on the page. The user then submits it for review or applies it.
 *
 * Offered only to External API tiers (profile.actions) and only for kinds the user may draft (ctx.agent.kinds).
 */
import Data from "../ai-data.js";
import { t } from "./shared.js";

// No import from tools.js / tool-schemas.js: tools.js imports this file, and a cycle would leave ACTION_TOOLS
// uninitialised when tools.js merges it.
const RANGE = /^\s*(?:qm|q|quals?|matches?)?\s*(\d{1,3})\s*(?:-|to|–)\s*(?:qm|q|quals?|matches?)?\s*(\d{1,3})\s*$/i;
const MAX_ASSIGNMENT_OPS = 300;

/** Every match a list of references names ("12", "Q12", "QM 12", "10-20", "all", "remaining", "quals"). */
export function resolveMatchRefs(ctx, refs) {
    const out = [];
    const matches = Array.isArray(ctx && ctx.matches) ? ctx.matches : [];
    (Array.isArray(refs) ? refs : [refs]).forEach((ref) => {
        const s = String(ref || "").trim();
        if (!s) return;
        if (/^(?:all|all\s+matches|every|everything|event|whole\s+event|full\s+schedule)$/i.test(s)) {
            matches.forEach((m) => out.push(m));
            return;
        }
        if (/^(?:remaining|upcoming|unplayed|left|rest|all\s+(?:remaining|upcoming|unplayed)(?:\s+matches)?)$/i.test(s)) {
            matches.filter((m) => !isPlayed(m)).forEach((m) => out.push(m));
            return;
        }
        if (/^(?:quals?|qualifications?|all\s+quals?|qm)$/i.test(s)) {
            matches.filter((m) => m.compLevel === "qm").forEach((m) => out.push(m));
            return;
        }
        if (/^(?:(?:remaining|upcoming|unplayed)\s+quals?)$/i.test(s)) {
            matches.filter((m) => m.compLevel === "qm" && !isPlayed(m)).forEach((m) => out.push(m));
            return;
        }
        if (/^(?:playoffs?|elims?|eliminations?)$/i.test(s)) {
            matches.filter((m) => m.compLevel !== "qm").forEach((m) => out.push(m));
            return;
        }
        const range = RANGE.exec(s);
        if (range) {
            const [a, b] = [Number(range[1]), Number(range[2])].sort((x, y) => x - y);
            matches.filter((m) => m.compLevel === "qm" && m.matchNumber >= a && m.matchNumber <= b).forEach((m) => out.push(m));
            return;
        }
        const m = Data.findMatch(ctx, s.replace(/^\s*q(?=\d)/i, ""));
        if (m) out.push(m);
    });
    return Array.from(new Set(out));
}

/** Tool name -> proposal kind it drafts (null: read-only helper that needs the same access). */
export const ACTION_TOOL_KINDS = {
    list_scouts: "assignments",
    propose_assignments: "assignments",
    propose_pick_list: "picklist.rank"
};

export const isPlayed = (m) => (m.redScore !== null && m.redScore !== undefined && m.redScore >= 0) || !!m.assumedPlayed;
export const teamsOf = (m) => ({
    red: (m.redTeams || []).map(Data.teamNumberFromKey).filter(Boolean),
    blue: (m.blueTeams || []).map(Data.teamNumberFromKey).filter(Boolean)
});
export const keyOf = (m) => String(m.matchKey || m.key || "").toLowerCase();

export const NO_MEMBERS = "Could not load the team's members. Assignments can only be drafted by someone who can manage assignments.";

export async function api(path, options) {
    return window.Obsidianscout.request(path, { noCache: true, ...(options || {}) });
}

export async function loadMembers(ctx) {
    if (!ctx.agent) ctx.agent = {};
    if (!ctx.agent.members) {
        const res = await api("/api/agent/members");
        if (Array.isArray(res) && res.length) ctx.agent.members = res;
    }
    return ctx.agent.members || [];
}

export async function loadAssignments(ctx) {
    const res = await api(`/api/assignments?eventKey=${encodeURIComponent(ctx.eventKey)}`).catch(() => []);
    return (Array.isArray(res) ? res : (res && res.assignments) || [])
        .filter((a) => !["CANCELLED", "SKIPPED"].includes(String(a.status || "").toUpperCase()));
}

/** Finds a team member by name: exact, then starts-with, then contains (case-insensitive). */
export function findMember(members, raw) {
    const q = String(raw || "").trim().toLowerCase();
    if (!q) return null;
    if (/^(me|myself|i)$/.test(q) && window.__agentMe) return members.find((m) => m.id === window.__agentMe) || null;
    return members.find((m) => m.name.toLowerCase() === q) ||
        members.find((m) => m.name.toLowerCase().startsWith(q)) ||
        members.find((m) => m.name.toLowerCase().includes(q)) || null;
}

export function matchByRef(ctx, ref) {
    const list = resolveMatchRefs(ctx, [ref]);
    return list.length === 1 ? list[0] : null;
}

/** Qualification-number streaks, to keep anyone from scouting too many matches in a row. */
export function longestRun(numbers) {
    const sorted = Array.from(new Set(numbers)).sort((a, b) => a - b);
    let best = sorted.length ? 1 : 0;
    let run = 1;
    for (let i = 1; i < sorted.length; i++) {
        run = sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
        best = Math.max(best, run);
    }
    return best;
}

async function createProposal(ctx, kind, payload, reason) {
    const model = ctx.agent && ctx.agent.model ? ctx.agent.model : "";
    const threadId = ctx.agent && ctx.agent.threadId ? ctx.agent.threadId : null;
    return api("/api/agent/proposals", { method: "POST", json: { kind, payload, rationale: reason || "", model, submit: false, threadId } });
}

async function updateProposal(id, payload, reason) {
    return api(`/api/agent/proposals/${encodeURIComponent(id)}`, {
        method: "PUT",
        json: { payload, ...(reason ? { rationale: reason } : {}) }
    });
}

/**
 * Sends the draft (or updates an open draft/pending proposal when ctx.agent.updateTarget is set); the server's
 * refusal (role, validation) goes back to the model as an error it can explain.
 * After a self-check (ctx.agent.revise), a new draft of the same kind replaces the one it corrects: the old draft is
 * discarded and the result says which card it replaces.
 */
export async function submitDraft(ctx, kind, payload, reason, notes = []) {
    const agent = ctx.agent || (ctx.agent = {});
    const target = agent.updateTarget;
    if (target && target.kind === kind && target.id) {
        agent.updateTarget = null;
        try {
            const updated = await updateProposal(target.id, payload, reason);
            if (updated && updated.id) {
                agent.lastDraft = agent.lastDraft || {};
                agent.lastDraft[kind] = updated.id;
                return {
                    facts: {
                        ...proposalFacts(updated, notes),
                        updated_existing: true,
                        next_step: "The existing draft has been updated and is shown to the user as a card. Nothing has been sent or applied yet: they review it and press Submit for review or Apply now."
                    },
                    proposal: updated,
                    updatedId: updated.id
                };
            }
        } catch (err) {
            if (!err || err.status !== 409) {
                return { facts: { error: `The draft could not be updated: ${err.message || err}` } };
            }
            // 409 conflict (e.g. proposal was decided/expired in the meantime): fall through and create a fresh draft.
        }
    }
    let proposal;
    try {
        proposal = await createProposal(ctx, kind, payload, reason);
    } catch (err) {
        return { facts: { error: `The draft was not saved: ${err.message || err}` } };
    }
    if (!proposal || !proposal.id) return { facts: { error: "The draft was not saved (no answer from the server)." } };
    agent.lastDraft = agent.lastDraft || {};
    let replaces = null;
    if (agent.revise === kind && agent.lastDraft[kind] && agent.lastDraft[kind] !== proposal.id) {
        replaces = agent.lastDraft[kind];
        agent.revise = null;
        await api(`/api/agent/proposals/${encodeURIComponent(replaces)}/withdraw`, { method: "POST", json: {} }).catch(() => {});
    }
    agent.lastDraft[kind] = proposal.id;
    return { facts: { ...proposalFacts(proposal, notes), ...(replaces ? { replaces_earlier_draft: true } : {}) }, proposal, ...(replaces ? { replaces } : {}) };
}

function proposalFacts(p, notes = []) {
    const pv = p.preview || {};
    return {
        drafted: true,
        status: "draft",
        title: p.title,
        summary: pv.summary || "",
        counts: pv.counts || {},
        warnings: (pv.warnings || []).map((w) => w.text),
        notes,
        next_step: "The draft is shown to the user as a card. Nothing has changed yet: they review it and press Submit for review or Apply now. Tell them what the draft does and mention any warnings; do not claim it is done."
    };
}

export const ACTION_TOOLS = {
    list_scouts: {
        description: "The team's scouts and their current assignments at this event: match count, pit count, longest run of matches in a row, next assignment. Use before drafting assignments when you need names or workload.",
        params: {},
        async run(ctx) {
            const [members, assignments] = await Promise.all([loadMembers(ctx), loadAssignments(ctx)]);
            if (!members.length) return { facts: { error: NO_MEMBERS } };
            const matchByKey = new Map(ctx.matches.map((m) => [keyOf(m), m]));
            const rows = members.map((m) => {
                const mine = assignments.filter((a) => a.assignedUserId === m.id);
                const matchAs = mine.filter((a) => a.assignmentType === "MATCH");
                const quals = matchAs.map((a) => matchByKey.get(String(a.matchKey || "").toLowerCase())).filter((x) => x && x.compLevel === "qm").map((x) => x.matchNumber);
                const next = matchAs.map((a) => matchByKey.get(String(a.matchKey || "").toLowerCase())).filter((x) => x && !isPlayed(x))
                    .sort((a, b) => ctx.matches.indexOf(a) - ctx.matches.indexOf(b))[0];
                return [m.name, m.role, matchAs.length, mine.filter((a) => a.assignmentType === "PIT").length, longestRun(quals), next ? Data.matchLabel(next) : "-"];
            }).sort((a, b) => b[2] - a[2]);
            return {
                facts: { title: t("ai.tool.scouts", "Scouts and workload"), scouts: rows.map((r) => ({ name: r[0], role: r[1], match_assignments: r[2], pit: r[3], longest_streak: r[4], next: r[5] })) },
                table: { columns: ["Scout", "Role", "Matches", "Pit", "Longest run", "Next"], rows }
            };
        }
    },

    propose_assignments: {
        description: "DRAFT scouting assignment changes for review (nothing changes until a person approves). fill_matches fills every robot with no scout in those matches, spreading work evenly; add = specific assignments; reassign = move someone's assignments to another scout (e.g. someone is absent); remove = drop assignments. Always give a short reason.",
        params: {
            fill_matches: "matches to fill: \"all\", \"remaining\", \"quals\", a range like \"20-45\", or \"Q12, Q13\" (only seats with no scout are filled; played matches are skipped; capped at 300 assignments per draft)",
            scouts: "names of the scouts to use for fill_matches (omit for every scout on the team)",
            max_in_a_row: "most qualification matches in a row for one scout when filling (default 4)",
            add: "list of {scout, match, team} specific match assignments, or {scout, team, type:\"PIT\"} for pit scouting",
            reassign: "list of {from, to, matches?}: move from's assignments (in matches, or all unplayed ones) to scout 'to'; to:\"anyone\" spreads them over the least busy scouts",
            remove: "list of {scout, matches?}: remove that scout's assignments (in matches, or all unplayed ones)",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            const [members, assignments] = await Promise.all([loadMembers(ctx), loadAssignments(ctx)]);
            if (!members.length) return { facts: { error: NO_MEMBERS } };
            const notes = [];
            const errors = [];
            const add = [];
            const change = [];
            const remove = [];
            const matchByKey = new Map(ctx.matches.map((m) => [keyOf(m), m]));
            const qualNo = (key) => { const m = matchByKey.get(key); return m && m.compLevel === "qm" ? m.matchNumber : null; };
            const member = (name, field) => {
                const m = findMember(members, name);
                if (!m) errors.push(`${field}: no scout called "${name}". Scouts: ${members.map((x) => x.name).join(", ")}.`);
                return m;
            };
            const matchesFor = (refs, fallbackAll) => {
                if (refs === undefined || refs === null || refs === "" || (Array.isArray(refs) && !refs.length)) return fallbackAll ? null : [];
                const list = Array.isArray(refs) ? refs : String(refs).split(/\s*[,;]\s*/);
                const out = resolveMatchRefs(ctx, list);
                if (!out.length) errors.push(`Matches not in the schedule: ${list.join(", ")}. Schedule has ${ctx.matches.length} matches; use "all", "remaining", "quals", or a range like "1-50".`);
                return out.map(keyOf);
            };

            // Working state: who sits where after the draft, for load, double-booking and streaks.
            const slots = assignments.filter((a) => a.assignmentType === "MATCH").map((a) => ({ id: a.id, user: a.assignedUserId, key: String(a.matchKey || "").toLowerCase(), team: a.targetTeamNumber }));
            const loadOf = (uid) => slots.filter((s) => s.user === uid).length;
            const busyIn = (uid, key) => slots.some((s) => s.user === uid && s.key === key);
            const runIfAdded = (uid, key) => {
                const q = qualNo(key);
                if (q == null) return 0;
                return longestRun([...slots.filter((s) => s.user === uid).map((s) => qualNo(s.key)).filter((x) => x != null), q]);
            };
            const maxRun = Number.isInteger(args.max_in_a_row) && args.max_in_a_row > 0 ? args.max_in_a_row : 4;
            const pickScout = (pool, key) => pool
                .filter((m) => !busyIn(m.id, key) && runIfAdded(m.id, key) <= maxRun)
                .sort((a, b) => loadOf(a.id) - loadOf(b.id) || a.name.localeCompare(b.name))[0] || null;

            // remove
            (Array.isArray(args.remove) ? args.remove : []).forEach((r) => {
                const m = member(r && r.scout, "remove");
                if (!m) return;
                const keys = matchesFor(r.matches, true);
                assignments.filter((a) => a.assignedUserId === m.id && String(a.status || "").toUpperCase() === "PENDING")
                    .filter((a) => keys ? keys.includes(String(a.matchKey || "").toLowerCase()) : !(a.matchKey && matchByKey.get(String(a.matchKey).toLowerCase()) && isPlayed(matchByKey.get(String(a.matchKey).toLowerCase()))))
                    .forEach((a) => {
                        if (remove.includes(a.id)) return;
                        remove.push(a.id);
                        const i = slots.findIndex((s) => s.id === a.id);
                        if (i >= 0) slots.splice(i, 1);
                    });
            });

            // reassign
            (Array.isArray(args.reassign) ? args.reassign : []).forEach((r) => {
                const from = member(r && r.from, "reassign.from");
                if (!from) return;
                const spread = !r.to || /^(anyone|any|others|balance|spread)$/i.test(String(r.to));
                const to = spread ? null : member(r.to, "reassign.to");
                if (!spread && !to) return;
                const keys = matchesFor(r.matches, true);
                const pool = members.filter((m) => m.id !== from.id);
                assignments.filter((a) => a.assignedUserId === from.id && String(a.status || "").toUpperCase() === "PENDING" && !remove.includes(a.id))
                    .filter((a) => {
                        const k = String(a.matchKey || "").toLowerCase();
                        if (keys) return keys.includes(k);
                        const m = matchByKey.get(k);
                        return !(m && isPlayed(m));
                    })
                    .forEach((a) => {
                        const k = String(a.matchKey || "").toLowerCase();
                        const target = to || (a.assignmentType === "MATCH" ? pickScout(pool, k) : pool.sort((x, y) => loadOf(x.id) - loadOf(y.id))[0]);
                        if (!target) { notes.push(`No free scout for ${a.matchKey || "pit team " + a.targetTeamNumber}; left with ${from.name}.`); return; }
                        if (a.assignmentType === "MATCH" && busyIn(target.id, k)) notes.push(`${target.name} already scouts another robot in ${k.split("_").pop().toUpperCase()}.`);
                        change.push({ assignmentId: a.id, assignedUserId: target.id });
                        const s = slots.find((x) => x.id === a.id);
                        if (s) s.user = target.id;
                    });
            });

            // specific adds
            (Array.isArray(args.add) ? args.add : []).forEach((a) => {
                const m = member(a && a.scout, "add");
                if (!m) return;
                const type = String(a.type || "MATCH").toUpperCase();
                const team = parseInt(String(a.team ?? "").replace(/^\D+/, ""), 10);
                if (type === "PIT") {
                    if (!Number.isFinite(team)) { errors.push("add: a pit assignment needs a team number."); return; }
                    add.push({ assignedUserId: m.id, assignmentType: "PIT", targetTeamNumber: team });
                    return;
                }
                const match = matchByRef(ctx, a.match);
                if (!match) { errors.push(`add: match "${a.match}" is not in the schedule.`); return; }
                const k = keyOf(match);
                const { red, blue } = teamsOf(match);
                if (!Number.isFinite(team) || ![...red, ...blue].includes(team)) { errors.push(`add: team ${a.team} is not in ${Data.matchLabel(match)} (${[...red, ...blue].join(", ")}).`); return; }
                add.push({ assignedUserId: m.id, assignmentType: "MATCH", matchKey: k, targetTeamNumber: team });
                slots.push({ id: null, user: m.id, key: k, team });
            });

            // fill open seats
            if (args.fill_matches) {
                const keys = matchesFor(args.fill_matches, false);
                let pool = members;
                if (Array.isArray(args.scouts) && args.scouts.length) {
                    pool = args.scouts.map((n) => member(n, "scouts")).filter(Boolean);
                } else {
                    const scoutsOnly = members.filter((m) => m.role === "SCOUT" || m.role === "CUSTOM");
                    if (scoutsOnly.length >= 3) pool = scoutsOnly;
                }
                let skippedPlayed = 0;
                let open = 0;
                let cappedAt = null;
                let deferredUnplayed = 0;
                let nextDeferred = null;
                const fillMatches = keys.map((k) => matchByKey.get(k)).filter(Boolean);
                for (let idx = 0; idx < fillMatches.length; idx++) {
                    const match = fillMatches[idx];
                    if (isPlayed(match)) { skippedPlayed++; continue; }
                    const k = keyOf(match);
                    const { red, blue } = teamsOf(match);
                    const openTeams = [...red, ...blue].filter((team) => !slots.some((s) => s.key === k && s.team === team));
                    const opsSoFar = add.length + change.length + remove.length;
                    if (opsSoFar + openTeams.length > MAX_ASSIGNMENT_OPS && add.length > 0) {
                        cappedAt = idx > 0 ? Data.matchLabel(fillMatches[idx - 1]) : null;
                        nextDeferred = Data.matchLabel(match);
                        deferredUnplayed = fillMatches.slice(idx).filter((m) => !isPlayed(m)).length;
                        break;
                    }
                    for (const team of openTeams) {
                        if (add.length + change.length + remove.length >= MAX_ASSIGNMENT_OPS) {
                            cappedAt = Data.matchLabel(match);
                            deferredUnplayed = fillMatches.slice(idx + 1).filter((m) => !isPlayed(m)).length;
                            break;
                        }
                        const scout = pickScout(pool, k);
                        if (!scout) { open++; continue; }
                        add.push({ assignedUserId: scout.id, assignmentType: "MATCH", matchKey: k, targetTeamNumber: team });
                        slots.push({ id: null, user: scout.id, key: k, team });
                    }
                    if (cappedAt) break;
                }
                if (skippedPlayed) notes.push(`${skippedPlayed} match(es) already played were skipped.`);
                if (open) notes.push(`${open} seat(s) left without a scout: not enough scouts free without going over ${maxRun} in a row.`);
                if (cappedAt && deferredUnplayed > 0) {
                    notes.push(`Filled up to the ${MAX_ASSIGNMENT_OPS}-assignment draft limit (covered through ${cappedAt}; ${deferredUnplayed} more unplayed match(es) remain${nextDeferred ? ` — ask to continue from ${nextDeferred}` : ""}).`);
                }
            }

            if (errors.length) return { facts: { error: errors.join(" ") } };
            if (!add.length && !change.length && !remove.length) {
                return { facts: { error: notes.length ? `Nothing to change. ${notes.join(" ")}` : "Nothing to change: every seat asked about already has a scout." } };
            }
            return submitDraft(ctx, "assignments", { eventKey: ctx.eventKey, add, change, remove }, args.reason, notes);
        }
    },

    propose_pick_list: {
        description: "DRAFT a new order for the ranked pick list, and Do Not Pick changes, for review (nothing changes until a person approves). Give the full ranking best first, and a one-line reason for each team you move.",
        params: {
            ranking: "team numbers in the new order, best pick first (the complete list you want)",
            dnp_add: "team numbers to put on Do Not Pick",
            dnp_remove: "team numbers to take off Do Not Pick",
            reasons: "object of team number -> one-line reason, e.g. {\"254\": \"most consistent climber\"}",
            reason: "one or two sentences on the overall approach, shown to the reviewer"
        },
        async run(ctx, args) {
            const nums = (v) => (Array.isArray(v) ? v : (v ? String(v).split(/[\s,]+/) : []))
                .map((x) => parseInt(String(x).replace(/^\D+/, ""), 10)).filter((n) => Number.isFinite(n) && n > 0);
            const ranking = Array.from(new Set(nums(args.ranking)));
            const dnpAdd = nums(args.dnp_add);
            const dnpRemove = nums(args.dnp_remove);
            const hasKnownTeams = (ctx.stats && ctx.stats.size > 0) || (ctx.teams && ctx.teams.size > 0);
            const unknown = hasKnownTeams
                ? [...ranking, ...dnpAdd].filter((n) => !((ctx.stats && ctx.stats.has(n)) || (ctx.teams && ctx.teams.has(n))))
                : [];
            if (unknown.length) return { facts: { error: `Teams not at this event: ${unknown.join(", ")}.` } };
            if (!ranking.length && !dnpAdd.length && !dnpRemove.length) return { facts: { error: "Give a ranking or Do Not Pick changes." } };
            const reasons = {};
            if (args.reasons && typeof args.reasons === "object") {
                Object.entries(args.reasons).forEach(([k, v]) => { const n = parseInt(k, 10); if (n > 0 && v) reasons[String(n)] = String(v).slice(0, 300); });
            }
            return submitDraft(ctx, "picklist.rank", { eventKey: ctx.eventKey, ranking, dnpAdd, dnpRemove, reasons }, args.reason);
        }
    }
};

/** Router guide entries for the action tools (merged into TOOL_GUIDE). */
export const ACTION_GUIDE = {
    list_scouts: { use: "the team's scouts, their assignments and workload at this event", shows: "table", tags: "scouts scouters who assigned assignments workload busy streak roster people", example: ["who has the most assignments?", {}] },
    propose_assignments: {
        use: "DRAFT scouting assignment changes for review: fill matches, assign people, cover for someone absent, remove or rebalance assignments",
        shows: "a draft card the user submits or applies",
        tags: "assign assignment assignments schedule scouts scouter cover sick absent fill gaps rebalance swap reassign shift put move asignar atama ata שבץ",
        example: ["assign quals 20 to 45, at most 4 in a row", { fill_matches: "20-45", max_in_a_row: 4, reason: "Covers every robot in quals 20-45 with even workload." }],
        examples: [
            ["Alex is sick, cover their matches", { reassign: [{ from: "Alex", to: "anyone" }], reason: "Alex is out; their remaining matches are spread over the least busy scouts." }],
            ["put Sam on 254 in match 12", { add: [{ scout: "Sam", match: "12", team: 254 }], reason: "Requested by the user." }]
        ]
    },
    propose_pick_list: {
        use: "DRAFT a new ranked pick list order and Do Not Pick changes for review",
        shows: "a draft card the user submits or applies",
        tags: "pick list picklist rank ranking order reorder do not pick dnp draft alliance selection",
        example: ["draft our pick list favouring consistent climbers", { ranking: [118, 1678, 148], reasons: { "118": "climbed in 11 of 12 matches" }, reason: "Ranked by endgame consistency, then average points." }]
    }
};
