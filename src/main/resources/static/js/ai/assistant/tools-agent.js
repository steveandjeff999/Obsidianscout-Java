/**
 * More agent tools (AGENT_ASSISTANT_PLAN phases 2-7). Like tools-actions.js, the drafting tools never change data:
 * they turn the model's request into a precise draft in code and send it to /api/agent/proposals, where the server
 * checks it against the signed-in user's own role. The read tools only look things up.
 *
 * Drafting tools are offered to External API tiers only, and only for kinds the user may draft (ctx.agent.kinds);
 * see AGENT_TOOL_KINDS. Read tools without an entry there are offered to every tier.
 */
import Data from "../ai-data.js";
import { evaluate, t } from "./shared.js";
import {
    NO_MEMBERS, api, findMember, isPlayed, keyOf, loadAssignments, loadMembers, longestRun, matchByRef, resolveMatchRefs, submitDraft, teamsOf
} from "./tools-actions.js";

/** Tool name -> proposal kind(s) it drafts or needs. A list means any one of them is enough. */
export const AGENT_TOOL_KINDS = {
    propose_rebalance: "assignments",
    propose_conflict_fixes: "assignments",
    propose_double_scouting: "assignments",
    propose_shifts: "assignments.shifts",
    get_shifts: "assignments.shifts",
    propose_pit_groups: "pit_groups",
    get_pit_groups: "pit_groups",
    propose_match_plan: "match_plan.notes",
    propose_checklist: "checklist.update",
    propose_battery_plan: "battery.plan",
    propose_do_not_pick: "picklist.rank",
    propose_pick_comments: "picklist.comments",
    list_disagreements: "double_scout.resolve",
    propose_disagreement_decisions: "double_scout.resolve",
    propose_entry_fixes: "entries.correct",
    propose_event_post: "event_info.post",
    propose_chat_message: "chat.post",
    propose_notification: "notify.push",
    propose_scout_reminders: "notify.scouts",
    propose_banner: "banner.create",
    propose_slack_post: "slack.post",
    propose_report: "analytics.report",
    propose_share_link: "share.create",
    propose_schedule_import: "schedule.import",
    device_status: "notify.scouts"
};

const r1 = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10) / 10);
const nums = (v) => (Array.isArray(v) ? v : (v ? String(v).split(/[\s,]+/) : []))
    .map((x) => parseInt(String(x).replace(/^\D+/, ""), 10)).filter((n) => Number.isFinite(n) && n > 0);
const list = (v) => (Array.isArray(v) ? v : (v === undefined || v === null || v === "" ? [] : String(v).split(/\s*[,;]\s*/)));
const pending = (a) => String(a.status || "").toUpperCase() === "PENDING";
const totalOf = (s) => (s && s.metrics && s.metrics.score_total ? s.metrics.score_total.avg : null);

/** Team members by name; unknown names go into errors with the list of real names. */
function membersNamed(members, names, errors, field) {
    return list(names).map((n) => {
        const m = findMember(members, n);
        if (!m) errors.push(`${field}: no one called "${n}". People: ${members.map((x) => x.name).join(", ")}.`);
        return m;
    }).filter(Boolean);
}

function matchOrError(ctx, ref, errors, field) {
    if (ref === undefined || ref === null || ref === "" || /^next$/i.test(String(ref))) {
        const next = ourNextMatches(ctx, 1)[0];
        if (!next) errors.push(`${field}: no upcoming match for your team.`);
        return next || null;
    }
    const m = matchByRef(ctx, ref);
    if (!m) errors.push(`${field}: match "${ref}" is not in the schedule.`);
    return m;
}

function ourNextMatches(ctx, n) {
    if (!ctx.ourTeam) return [];
    return ctx.matches.filter((m) => !isPlayed(m) && [...teamsOf(m).red, ...teamsOf(m).blue].includes(ctx.ourTeam)).slice(0, n);
}

/** Working copy of match assignments for load, double-booking and streak checks. */
function slotModel(ctx, assignments) {
    const matchByKey = new Map(ctx.matches.map((m) => [keyOf(m), m]));
    const slots = assignments.filter((a) => a.assignmentType === "MATCH")
        .map((a) => ({ id: a.id, user: a.assignedUserId, key: String(a.matchKey || "").toLowerCase(), team: a.targetTeamNumber, status: String(a.status || "").toUpperCase(), doubleScout: !!a.doubleScout }));
    const qualNo = (key) => { const m = matchByKey.get(key); return m && m.compLevel === "qm" ? m.matchNumber : null; };
    return {
        matchByKey,
        slots,
        loadOf: (uid) => slots.filter((s) => s.user === uid).length,
        busyIn: (uid, key, except) => slots.some((s) => s !== except && s.user === uid && s.key === key),
        runIf: (uid, key, except) => {
            const q = qualNo(key);
            if (q == null) return 0;
            return longestRun([...slots.filter((s) => s !== except && s.user === uid).map((s) => qualNo(s.key)).filter((x) => x != null), q]);
        },
        played: (key) => { const m = matchByKey.get(key); return !!(m && isPlayed(m)); }
    };
}

function scoutPool(members, names, errors) {
    if (names && list(names).length) return membersNamed(members, names, errors, "scouts");
    const scouts = members.filter((m) => m.role === "SCOUT" || m.role === "CUSTOM");
    return scouts.length >= 3 ? scouts : members;
}

export const AGENT_TOOLS = {
    // ------------------------------------------------------------------ scouting operations (A3, A5, A6, A7, A8)

    propose_rebalance: {
        description: "DRAFT an even workload for review: moves upcoming match assignments from the busiest scouts to the least busy, never giving anyone two robots in one match or too many matches in a row.",
        params: {
            scouts: "names of the scouts to balance between (omit for every scout)",
            max_difference: "largest allowed gap in match count between the busiest and least busy scout (default 1)",
            max_in_a_row: "most qualification matches in a row for one scout (default 4)",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            const [members, assignments] = await Promise.all([loadMembers(ctx), loadAssignments(ctx)]);
            if (!members.length) return { facts: { error: NO_MEMBERS } };
            const errors = [];
            const pool = scoutPool(members, args.scouts, errors);
            if (errors.length) return { facts: { error: errors.join(" ") } };
            if (pool.length < 2) return { facts: { error: "Need at least two scouts to balance between." } };
            const model = slotModel(ctx, assignments);
            const maxDiff = Math.max(0, parseInt(args.max_difference, 10) || 1);
            const maxRun = Math.max(1, parseInt(args.max_in_a_row, 10) || 4);
            const ids = new Set(pool.map((m) => m.id));
            const change = new Map();
            for (let guard = 0; guard < 400; guard++) {
                const loads = pool.map((m) => ({ m, n: model.loadOf(m.id) })).sort((a, b) => b.n - a.n);
                const busiest = loads[0];
                const idle = loads[loads.length - 1];
                if (busiest.n - idle.n <= maxDiff) break;
                // Move the busiest scout's latest movable slot to the least busy scout who is free then.
                const movable = model.slots.filter((s) => s.user === busiest.m.id && s.status === "PENDING" && s.id && !model.played(s.key)).reverse();
                let moved = false;
                for (const s of movable) {
                    const target = loads.slice().reverse().map((x) => x.m)
                        .find((m) => m.id !== busiest.m.id && ids.has(m.id) && model.loadOf(m.id) < busiest.n - 1 && !model.busyIn(m.id, s.key, s) && model.runIf(m.id, s.key, s) <= maxRun);
                    if (!target) continue;
                    s.user = target.id;
                    change.set(s.id, target.id);
                    moved = true;
                    break;
                }
                if (!moved) break;
            }
            const original = new Map(assignments.map((a) => [a.id, a.assignedUserId]));
            const changes = Array.from(change.entries()).filter(([id, uid]) => original.get(id) !== uid).map(([assignmentId, assignedUserId]) => ({ assignmentId, assignedUserId }));
            if (!changes.length) return { facts: { error: "The workload is already even (or nothing upcoming can be moved without double-booking someone)." } };
            const after = pool.map((m) => `${m.name} ${model.loadOf(m.id)}`).join(", ");
            return submitDraft(ctx, "assignments", { eventKey: ctx.eventKey, change: changes }, args.reason, [`Match counts after: ${after}.`]);
        }
    },

    propose_conflict_fixes: {
        description: "DRAFT fixes for assignment conflicts for review: a scout given two robots in one match, or a robot given two scouts (outside planned double-scouting).",
        params: { reason: "one or two sentences on why, shown to the reviewer" },
        async run(ctx, args) {
            const [members, assignments] = await Promise.all([loadMembers(ctx), loadAssignments(ctx)]);
            if (!members.length) return { facts: { error: NO_MEMBERS } };
            const model = slotModel(ctx, assignments);
            const pool = scoutPool(members, null, []);
            const change = [];
            const remove = [];
            const notes = [];
            const label = (key) => { const m = model.matchByKey.get(key); return m ? Data.matchLabel(m) : key; };
            // A robot with more than one scout that isn't a planned double: keep the first, drop the rest.
            const bySeat = new Map();
            model.slots.filter((s) => s.status === "PENDING" && s.id && !model.played(s.key)).forEach((s) => {
                const k = `${s.key}|${s.team}`;
                if (!bySeat.has(k)) bySeat.set(k, []);
                bySeat.get(k).push(s);
            });
            bySeat.forEach((seat) => {
                if (seat.length < 2) return;
                const planned = seat.length === 2 && seat.some((s) => s.doubleScout) && seat[0].user !== seat[1].user;
                if (planned) return;
                seat.slice(1).forEach((s) => {
                    remove.push(s.id);
                    model.slots.splice(model.slots.indexOf(s), 1);
                });
                notes.push(`${label(seat[0].key)} team ${seat[0].team}: kept one scout, removed ${seat.length - 1}.`);
            });
            // A scout with two robots in one match: move the extra one to a free scout.
            const byUserMatch = new Map();
            model.slots.filter((s) => s.status === "PENDING" && s.id && !model.played(s.key)).forEach((s) => {
                const k = `${s.user}|${s.key}`;
                if (!byUserMatch.has(k)) byUserMatch.set(k, []);
                byUserMatch.get(k).push(s);
            });
            byUserMatch.forEach((dupes) => {
                dupes.slice(1).forEach((s) => {
                    const target = pool.filter((m) => !model.busyIn(m.id, s.key, s)).sort((a, b) => model.loadOf(a.id) - model.loadOf(b.id))[0];
                    if (!target) { remove.push(s.id); notes.push(`${label(s.key)}: no free scout, so the extra assignment is removed.`); return; }
                    s.user = target.id;
                    change.push({ assignmentId: s.id, assignedUserId: target.id });
                });
            });
            if (!change.length && !remove.length) return { facts: { error: "No assignment conflicts in upcoming matches." } };
            return submitDraft(ctx, "assignments", { eventKey: ctx.eventKey, change, remove }, args.reason || "Fixes double-booked scouts and robots with two scouts.", notes);
        }
    },

    propose_double_scouting: {
        description: "DRAFT planned double-scouting for review: a second scout on chosen teams' robots in upcoming matches, so two entries can be compared.",
        params: {
            teams: "team numbers to double-scout (omit for the top of your ranked pick list)",
            top: "when no teams are given, how many pick-list teams to cover (default 6)",
            matches: "matches to cover, e.g. \"30-50\" (omit for every unplayed match)",
            scouts: "names of the scouts who can take the second seat (omit for every scout)",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            const [members, assignments] = await Promise.all([loadMembers(ctx), loadAssignments(ctx)]);
            if (!members.length) return { facts: { error: NO_MEMBERS } };
            const errors = [];
            let teams = nums(args.teams);
            if (!teams.length) {
                const pl = await api(`/api/alliance-selection/picklist?eventKey=${encodeURIComponent(ctx.eventKey)}`).catch(() => null);
                teams = ((pl && pl.ranking) || []).slice(0, Math.max(1, parseInt(args.top, 10) || 6));
                if (!teams.length) return { facts: { error: "Name the teams to double-scout (your ranked pick list is empty)." } };
            }
            const pool = scoutPool(members, args.scouts, errors);
            const matchList = args.matches ? resolveMatchRefs(ctx, list(args.matches)) : ctx.matches;
            if (args.matches && !matchList.length) errors.push(`Matches not in the schedule: ${args.matches}.`);
            if (errors.length) return { facts: { error: errors.join(" ") } };
            const model = slotModel(ctx, assignments);
            const add = [];
            let noScout = 0;
            let open = 0;
            matchList.filter((m) => !isPlayed(m)).forEach((m) => {
                const k = keyOf(m);
                [...teamsOf(m).red, ...teamsOf(m).blue].filter((team) => teams.includes(team)).forEach((team) => {
                    const here = model.slots.filter((s) => s.key === k && s.team === team);
                    if (here.length !== 1) { if (!here.length) noScout++; return; }
                    const scout = pool.filter((p) => !model.busyIn(p.id, k) && model.runIf(p.id, k) <= 5).sort((a, b) => model.loadOf(a.id) - model.loadOf(b.id))[0];
                    if (!scout) { open++; return; }
                    add.push({ assignedUserId: scout.id, assignmentType: "MATCH", matchKey: k, targetTeamNumber: team, doubleScout: true });
                    model.slots.push({ id: null, user: scout.id, key: k, team, status: "PENDING", doubleScout: true });
                });
            });
            const notes = [];
            if (noScout) notes.push(`${noScout} robot-match(es) have no first scout yet; assign those first.`);
            if (open) notes.push(`${open} second seat(s) left open: no free scout.`);
            if (!add.length) return { facts: { error: `Nothing to add. ${notes.join(" ")}`.trim() } };
            return submitDraft(ctx, "assignments", { eventKey: ctx.eventKey, add }, args.reason || `Double-scouts teams ${teams.join(", ")}.`, notes);
        }
    },

    propose_shifts: {
        description: "DRAFT scouting shifts for review: who sits at each seat between two times on a day. A shift with the same name and day as an existing one changes it.",
        params: {
            shifts: "list of {name, day:\"YYYY-MM-DD\", start:\"HH:MM\", end:\"HH:MM\", scouts:[names in seat order Red 1-3 then Blue 1-3], qualitative:[names], stage:\"all|qm|qf|sf|f\"}",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            const members = await loadMembers(ctx);
            if (!members.length) return { facts: { error: NO_MEMBERS } };
            const shifts = Array.isArray(args.shifts) ? args.shifts : [];
            if (!shifts.length) return { facts: { error: "Give at least one shift." } };
            const existing = await api(`/api/assignments/shifts?eventKey=${encodeURIComponent(ctx.eventKey)}`).catch(() => ({ shifts: [] }));
            const known = ((existing && existing.shifts) || []).map((v) => v.shift || v);
            const errors = [];
            const out = shifts.map((s, i) => {
                const name = String(s.name || `Shift ${i + 1}`).trim();
                const day = String(s.day || "").trim();
                const seats = (Array.isArray(s.scouts) ? s.scouts : list(s.scouts)).map((n) => (n ? (findMember(members, n) || {}).id || (errors.push(`shift ${name}: no one called "${n}".`), "") : ""));
                const qual = (Array.isArray(s.qualitative) ? s.qualitative : list(s.qualitative)).map((n) => (n ? (findMember(members, n) || {}).id || (errors.push(`shift ${name}: no one called "${n}".`), "") : ""));
                const same = known.find((k) => String(k.name || "").toLowerCase() === name.toLowerCase() && k.day === day);
                return { id: same ? same.id : null, name, day, startTime: String(s.start || s.startTime || ""), endTime: String(s.end || s.endTime || ""), stageFilter: String(s.stage || "all"), matchScouterIds: seats, qualMode: "TEAMS", qualScouterIds: qual };
            });
            if (errors.length) return { facts: { error: `${errors.join(" ")} People: ${members.map((m) => m.name).join(", ")}.` } };
            return submitDraft(ctx, "assignments.shifts", { eventKey: ctx.eventKey, shifts: out }, args.reason);
        }
    },

    propose_pit_groups: {
        description: "DRAFT pit scouting groups for review. Either list the groups, or give split_into to divide the scouts evenly. Groups not mentioned are kept unless replace is true.",
        params: {
            groups: "list of {name, scouts:[names]}",
            split_into: "number of groups to divide the scouts into evenly (instead of groups)",
            scouts: "for split_into: who to divide (omit for every scout)",
            replace: "true to drop existing groups that are not in this draft",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            const members = await loadMembers(ctx);
            if (!members.length) return { facts: { error: NO_MEMBERS } };
            const errors = [];
            let groups = [];
            if (Number.isInteger(Number(args.split_into)) && Number(args.split_into) > 0 && !Array.isArray(args.groups)) {
                const n = Math.min(20, Number(args.split_into));
                const pool = scoutPool(members, args.scouts, errors);
                groups = Array.from({ length: n }, (_, i) => ({ name: `Pit group ${i + 1}`, memberIds: [] }));
                pool.forEach((m, i) => groups[i % n].memberIds.push(m.id));
            } else {
                groups = (Array.isArray(args.groups) ? args.groups : []).map((g) => ({ name: String(g.name || "").trim(), memberIds: membersNamed(members, g.scouts || g.members, errors, `group ${g.name}`).map((m) => m.id) }));
            }
            if (errors.length) return { facts: { error: errors.join(" ") } };
            if (!groups.length) return { facts: { error: "Give groups or split_into." } };
            if (!args.replace) {
                const current = await api("/api/assignments/pit-groups").catch(() => []);
                (Array.isArray(current) ? current : []).forEach((g) => {
                    if (!groups.some((x) => x.name.toLowerCase() === String(g.name).toLowerCase())) groups.push({ name: g.name, memberIds: g.memberIds || [] });
                });
            }
            return submitDraft(ctx, "pit_groups", { groups }, args.reason);
        }
    },

    // ------------------------------------------------------------------ match strategy (C1-C5)

    propose_match_plan: {
        description: "DRAFT written plans for matches for review (roles, auto, defense targets, endgame). Saved as the plan's notes on Match Planning; drawings are untouched. Look the match up first (match_preview) so the plan uses real data.",
        params: {
            plans: "list of {match: \"Q12\" or \"next\", notes: \"the plan in Markdown\"}",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            const errors = [];
            const plans = (Array.isArray(args.plans) ? args.plans : []).map((p) => {
                const m = matchOrError(ctx, p.match, errors, "plans");
                return m ? { matchKey: keyOf(m), notes: String(p.notes || "").trim() } : null;
            }).filter(Boolean);
            if (errors.length) return { facts: { error: errors.join(" ") } };
            if (!plans.length) return { facts: { error: "Give at least one plan: {match, notes}." } };
            return submitDraft(ctx, "match_plan.notes", { eventKey: ctx.eventKey, plans }, args.reason);
        }
    },

    propose_checklist: {
        description: "DRAFT drive-team checklist changes for review: add, edit, or remove items on a checklist, and/or write the notes for one match's checklist. Call get_checklist first when editing or removing items.",
        params: {
            items: "list of {list: \"Pre-Match\", text, priority: \"critical|high|normal|low\"} to add",
            edit: "list of {id?, list?, old_text?, text?, priority?, new_list?} to edit existing items",
            remove: "list of {id?, list?, text?} to remove existing items",
            match: "the match for match_notes (\"next\" for our next match)",
            match_notes: "notes for that match's checklist",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            const errors = [];
            const addItems = (Array.isArray(args.items) ? args.items : []).map((i) => ({ list: String(i.list || "Pre-Match"), text: String(i.text || ""), priority: String(i.priority || "normal") }));
            const editItems = (Array.isArray(args.edit) ? args.edit : []).map((e) => ({
                id: e.id ? String(e.id) : null,
                list: e.list ? String(e.list) : null,
                oldText: e.old_text != null ? String(e.old_text) : (e.oldText != null ? String(e.oldText) : null),
                text: e.text != null ? String(e.text) : null,
                priority: e.priority != null ? String(e.priority) : null,
                newList: e.new_list != null ? String(e.new_list) : (e.newList != null ? String(e.newList) : null)
            }));
            const removeItems = (Array.isArray(args.remove) ? args.remove : []).map((r) => ({
                id: r.id ? String(r.id) : null,
                list: r.list ? String(r.list) : null,
                text: r.text != null ? String(r.text) : null
            }));
            let matchKey = null;
            if (args.match_notes) {
                const m = matchOrError(ctx, args.match, errors, "match");
                if (m) matchKey = keyOf(m);
            }
            if (errors.length) return { facts: { error: errors.join(" ") } };
            return submitDraft(ctx, "checklist.update", { eventKey: ctx.eventKey, matchKey, addItems, editItems, removeItems, matchNotes: args.match_notes || null }, args.reason);
        }
    },

    propose_battery_plan: {
        description: "DRAFT which battery goes in which match for review (Battery Tracker pins), or return matches to the automatic rotation.",
        params: {
            pins: "list of {match, battery: battery name}",
            unpin: "matches to return to the automatic rotation",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            const errors = [];
            const pins = (Array.isArray(args.pins) ? args.pins : []).map((p) => {
                const m = matchOrError(ctx, p.match, errors, "pins");
                return m ? { matchKey: keyOf(m), battery: String(p.battery || "") } : null;
            }).filter(Boolean);
            const unpin = resolveMatchRefs(ctx, list(args.unpin)).map(keyOf);
            if (errors.length) return { facts: { error: errors.join(" ") } };
            return submitDraft(ctx, "battery.plan", { eventKey: ctx.eventKey, pins, unpin }, args.reason);
        }
    },

    // ------------------------------------------------------------------ alliance selection (D2-D5)

    propose_do_not_pick: {
        description: "DRAFT Do Not Pick changes for review, with evidence per team. The ranked order is not changed.",
        params: {
            add: "team numbers to put on Do Not Pick",
            remove: "team numbers to take off Do Not Pick",
            reasons: "object of team number -> the evidence, e.g. {\"1234\": \"broke down in 3 of 9 matches\"}",
            reason: "one or two sentences on the overall approach, shown to the reviewer"
        },
        async run(ctx, args) {
            const dnpAdd = nums(args.add);
            const dnpRemove = nums(args.remove);
            if (!dnpAdd.length && !dnpRemove.length) return { facts: { error: "Give teams to add or remove." } };
            const unknown = dnpAdd.filter((n) => ctx.teams && ctx.teams.size && !ctx.teams.has(n));
            if (unknown.length) return { facts: { error: `Teams not at this event: ${unknown.join(", ")}.` } };
            const reasons = {};
            if (args.reasons && typeof args.reasons === "object") Object.entries(args.reasons).forEach(([k, v]) => { const n = parseInt(k, 10); if (n > 0 && v) reasons[String(n)] = String(v).slice(0, 300); });
            return submitDraft(ctx, "picklist.rank", { eventKey: ctx.eventKey, ranking: [], dnpAdd, dnpRemove, reasons }, args.reason);
        }
    },

    propose_pick_comments: {
        description: "DRAFT Pro / Con / Note comments on pick-list teams for review, drawn from scouting data and notes. Set from_qualitative: true to automatically summarize each team's qualitative scouting notes for the pick list (all teams at once).",
        params: {
            from_qualitative: "true to automatically summarize each team's qualitative scouting notes into a pick-list note (works for all teams at once)",
            teams: "optional team numbers when using from_qualitative (omit for every team with qualitative data)",
            comments: "list of {team, kind: \"pro|con|note\", text} when writing specific comments",
            reason: "one or two sentences on why, shown to the reviewer"
        },
        async run(ctx, args) {
            let comments = (Array.isArray(args.comments) ? args.comments : []).map((c) => ({ team: nums([c.team])[0], kind: String(c.kind || "note").toLowerCase(), body: String(c.text || c.body || "") }))
                .filter((c) => c.team);
            const notes = [];
            if (args.from_qualitative) {
                const filterTeams = nums(args.teams);
                const teamSet = filterTeams.length ? new Set(filterTeams) : null;
                const byTeam = new Map();
                (ctx.qualEntries || []).forEach((e) => {
                    const team = Number(e.targetTeamNumber);
                    if (!team || (teamSet && !teamSet.has(team))) return;
                    if (!byTeam.has(team)) byTeam.set(team, []);
                    byTeam.get(team).push(e);
                });
                const qualFields = (ctx.qualConfig && ctx.qualConfig.fields) || [];
                const ratingFields = qualFields.filter((f) => String(f.type || "").toLowerCase() === "rating");
                const textFields = qualFields.filter((f) => ["text", "textarea", "notes"].includes(String(f.type || "").toLowerCase()));
                const junk = /^(?:n\/?a|na|none|nothing|sorry|idk|no\s*show|-|\.+)$/i;
                const ranked = Array.from(byTeam.entries())
                    .sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
                const capped = ranked.slice(0, 60);
                if (ranked.length > 60) notes.push(`Included the top 60 teams by qualitative report count (${ranked.length - 60} skipped due to the 60-comment draft limit).`);
                capped.forEach(([team, entries]) => {
                    if (comments.some((c) => c.team === team)) return;
                    const parts = [`${entries.length} qual report${entries.length === 1 ? "" : "s"}`];
                    const ratings = ratingFields.map((f) => {
                        const vals = entries.map((e) => Number(Data.entryData(e)[f.id])).filter((v) => Number.isFinite(v));
                        if (!vals.length) return null;
                        const avg = r1(vals.reduce((s, v) => s + v, 0) / vals.length);
                        const label = typeof f.label === "string" ? f.label : (f.label && f.label.en) || f.id;
                        return `${label} ${avg}`;
                    }).filter(Boolean);
                    if (ratings.length) parts.push(ratings.slice(0, 2).join(", "));
                    const rawNotes = [];
                    entries.forEach((e) => {
                        const d = Data.entryData(e);
                        const matchTag = e.matchNumber ? `Q${e.matchNumber}: ` : "";
                        const texts = [];
                        textFields.forEach((f) => { if (typeof d[f.id] === "string" && d[f.id].trim()) texts.push(d[f.id].trim()); });
                        ["notes", "comments", "comment"].forEach((k) => { if (typeof d[k] === "string" && d[k].trim() && !texts.includes(d[k].trim())) texts.push(d[k].trim()); });
                        texts.forEach((txt) => { if (!junk.test(txt)) rawNotes.push(`${matchTag}${txt.replace(/\s+/g, " ")}`); });
                    });
                    const uniqueNotes = Array.from(new Set(rawNotes)).slice(0, 2);
                    const prefix = `${parts.join(" · ")}${uniqueNotes.length ? " — " : ""}`;
                    const body = `${prefix}${uniqueNotes.join(" | ")}`.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "").trim().slice(0, 280);
                    comments.push({ team, kind: "note", body });
                });
                if (!comments.length) return { facts: { error: "No qualitative scouting entries found for those teams at this event." } };
            }
            if (!comments.length) return { facts: { error: "Give at least one comment: {team, kind, text}, or set from_qualitative: true." } };
            return submitDraft(ctx, "picklist.comments", { eventKey: ctx.eventKey, comments }, args.reason || (args.from_qualitative ? "Summarizes qualitative scouting notes for each team on the pick list." : ""), notes);
        }
    },

    selection_advice: {
        description: "Live alliance-selection advice: teams already picked, and the best teams still available from your ranked pick list (or by scouted points when the list is empty).",
        params: { n: "how many available teams to list (default 8)" },
        async run(ctx, args) {
            const enc = encodeURIComponent(ctx.eventKey);
            const [sel, pl] = await Promise.all([
                api(`/api/alliance-selection?eventKey=${enc}`).catch(() => null),
                api(`/api/alliance-selection/picklist?eventKey=${enc}`).catch(() => null)
            ]);
            let parsed = {};
            try { parsed = sel && sel.selectionJson ? JSON.parse(sel.selectionJson) : {}; } catch (_) { parsed = {}; }
            const picked = new Map();
            for (let i = 1; i <= 8; i++) {
                const a = parsed[`alliance${i}`];
                if (!a) continue;
                ["captain", "firstPick", "secondPick", "backup"].forEach((role) => {
                    const n = nums([a[role]])[0];
                    if (n) picked.set(n, `Alliance ${i} ${role === "firstPick" ? "first pick" : role === "secondPick" ? "second pick" : role}`);
                });
            }
            const dnp = new Set((pl && pl.dnp) || []);
            const ranked = ((pl && pl.ranking) || []).filter((n) => n !== ctx.ourTeam);
            const source = ranked.length ? "your ranked pick list" : "scouted total points";
            const pool = ranked.length ? ranked : Array.from(ctx.stats.values()).filter((s) => s.teamNumber !== ctx.ourTeam && totalOf(s) !== null).sort((a, b) => totalOf(b) - totalOf(a)).map((s) => s.teamNumber);
            const n = Math.max(1, Math.min(24, parseInt(args.n, 10) || 8));
            const available = pool.filter((t) => !picked.has(t) && !dnp.has(t)).slice(0, n);
            const rows = available.map((team, i) => [i + 1, Data.teamLabel(ctx, team), r1(totalOf(ctx.stats.get(team))) ?? "-", ctx.stats.get(team) ? ctx.stats.get(team).matchesScouted : 0]);
            return {
                facts: {
                    title: t("agent.tool.selection_advice", "Selection advice"),
                    ranked_by: source,
                    already_picked: Array.from(picked.entries()).map(([team, role]) => ({ team, role })),
                    best_available: available.map((team, i) => ({ rank: i + 1, team, avg_points: r1(totalOf(ctx.stats.get(team))) })),
                    skipped_do_not_pick: Array.from(dnp)
                },
                table: { columns: ["#", t("ai.col.team", "Team"), t("ai.metric.total", "Total points"), t("ai.col.matches", "Matches")], rows }
            };
        }
    },

    pick_scenarios: {
        description: "First- and second-pick scenarios: for each top candidate, the alliance's expected points with the best second pick left, and how consistent it is.",
        params: { n: "how many first-pick candidates (default 5)", exclude: "team numbers already taken" },
        async run(ctx, args) {
            if (!ctx.ourTeam || !ctx.stats.get(ctx.ourTeam)) return { facts: { error: "Your team has no scouting data at this event yet." } };
            const taken = new Set([...nums(args.exclude), ctx.ourTeam]);
            const scored = Array.from(ctx.stats.values()).filter((s) => !taken.has(s.teamNumber) && totalOf(s) !== null && s.matchesScouted > 0)
                .sort((a, b) => totalOf(b) - totalOf(a));
            if (scored.length < 2) return { facts: { error: "Not enough scouted teams to compare." } };
            const us = ctx.stats.get(ctx.ourTeam);
            const sd = (s) => (s.metrics.score_total ? s.metrics.score_total.stdev || 0 : 0);
            const n = Math.max(1, Math.min(10, parseInt(args.n, 10) || 5));
            const scenarios = scored.slice(0, n).map((first) => {
                const second = scored.find((s) => s !== first);
                const expected = (totalOf(us) || 0) + totalOf(first) + (second ? totalOf(second) : 0);
                const spread = Math.sqrt(sd(us) ** 2 + sd(first) ** 2 + (second ? sd(second) ** 2 : 0));
                return { first: first.teamNumber, second: second ? second.teamNumber : null, expected: r1(expected), spread: r1(spread), low: r1(expected - spread), high: r1(expected + spread) };
            });
            return {
                facts: { title: t("agent.tool.pick_scenarios", "Pick scenarios"), our_avg: r1(totalOf(us)), method: "sum of scouted average total points; spread = combined standard deviation", scenarios },
                table: {
                    columns: [t("agent.col.first_pick", "First pick"), t("agent.col.second_pick", "Best second pick left"), t("agent.col.expected", "Expected points"), t("agent.col.range", "Likely range")],
                    rows: scenarios.map((s) => [Data.teamLabel(ctx, s.first), s.second ? Data.teamLabel(ctx, s.second) : "-", s.expected, `${s.low} - ${s.high}`])
                }
            };
        }
    },

    // ------------------------------------------------------------------ data quality (B1-B6)

    list_disagreements: {
        description: "Double-scouted robot-matches where the two entries disagree: the scouts, their entry ids, and the fields that differ. Use before drafting decisions.",
        params: { n: "how many to list (default 20)" },
        async run(ctx, args) {
            const res = (await api(`/api/data-validation/disagreements?eventKey=${encodeURIComponent(ctx.eventKey)}`).catch((e) => ({ error: e.message }))) || { error: "no answer from the server" };
            if (res.error) return { facts: { error: `Could not load disagreements: ${res.error}` } };
            const open = (res.items || []).filter((d) => !d.choice);
            const n = Math.max(1, Math.min(60, parseInt(args.n, 10) || 20));
            const items = open.slice(0, n).map((d) => ({
                match: String(d.matchKey).split("_").pop().toUpperCase(), team: d.targetTeamNumber,
                entries: d.entries.map((e) => ({ id: e.id, scout: e.username || "scout" })),
                differences: d.diffs.slice(0, 8).map((f) => ({ field: f.key, values: f.values }))
            }));
            return {
                facts: { title: t("agent.tool.list_disagreements", "Double-scout disagreements"), open: open.length, decided: (res.items || []).length - open.length, items },
                table: { columns: [t("ai.col.match", "Match"), t("ai.col.team", "Team"), t("agent.col.scouts", "Scouts"), t("agent.col.fields", "Fields that differ")],
                    rows: items.map((i) => [i.match, i.team, i.entries.map((e) => e.scout).join(" vs "), i.differences.map((d) => d.field).join(", ")]) }
            };
        }
    },

    propose_disagreement_decisions: {
        description: "DRAFT decisions on double-scout disagreements for review: keep one scout's entry, average them, or mark both fine, with a reason each. Call list_disagreements first.",
        params: {
            decisions: "list of {match, team, choice: \"keep|average|both_fine\", keep_scout: name (for keep), reason}",
            reason: "one or two sentences on the overall approach, shown to the reviewer"
        },
        async run(ctx, args) {
            const res = (await api(`/api/data-validation/disagreements?eventKey=${encodeURIComponent(ctx.eventKey)}`).catch(() => null)) || { items: [] };
            const errors = [];
            const items = (Array.isArray(args.decisions) ? args.decisions : []).map((d) => {
                const m = matchOrError(ctx, d.match, errors, "decisions");
                const team = nums([d.team])[0];
                if (!m || !team) return null;
                const found = (res.items || []).find((x) => String(x.matchKey).toLowerCase() === keyOf(m) && x.targetTeamNumber === team);
                if (!found) { errors.push(`${Data.matchLabel(m)} team ${team} has no disagreement.`); return null; }
                const choice = String(d.choice || "").toLowerCase().replace(/[\s-]/g, "_");
                let entryId = null;
                if (choice === "keep") {
                    const want = String(d.keep_scout || d.keep || "").toLowerCase();
                    const e = found.entries.find((x) => x.id === d.keep_scout) || found.entries.find((x) => String(x.username || "").toLowerCase() === want) ||
                        found.entries.find((x) => String(x.username || "").toLowerCase().startsWith(want));
                    if (!e) { errors.push(`${Data.matchLabel(m)} team ${team}: say whose entry to keep (${found.entries.map((x) => x.username).join(" or ")}).`); return null; }
                    entryId = e.id;
                }
                return { matchKey: keyOf(m), team, choice, entryId, reason: String(d.reason || "") };
            }).filter(Boolean);
            if (errors.length) return { facts: { error: errors.join(" ") } };
            if (!items.length) return { facts: { error: "Give at least one decision." } };
            return submitDraft(ctx, "double_scout.resolve", { eventKey: ctx.eventKey, items }, args.reason);
        }
    },

    data_outliers: {
        description: "Suspicious scouting entries: totals far from the team's usual, values outside the form's limits, and alliances whose scouted points don't match the official score.",
        params: { n: "how many to list (default 15)" },
        async run(ctx, args) {
            const fields = (ctx.config.fields || []).filter((f) => f.min !== undefined || f.max !== undefined);
            const found = [];
            const byTeam = new Map();
            ctx.entries.filter((e) => !e._prescout).forEach((e) => {
                const d = Data.entryData(e);
                const total = Data.entryScore(ctx.config, ctx.phases, d, "total");
                const n = Number(e.targetTeamNumber);
                if (!byTeam.has(n)) byTeam.set(n, []);
                byTeam.get(n).push({ e, total });
                fields.forEach((f) => {
                    const v = Data.readNumber(d[f.id]);
                    if (v === null) return;
                    if ((f.max !== undefined && f.max !== null && v > f.max) || (f.min !== undefined && f.min !== null && v < f.min)) {
                        found.push({ entry_id: e.id, match: e.matchNumber, team: n, scout: e.username || "", problem: `${f.label} is ${v} (limits ${f.min ?? "-"} to ${f.max ?? "-"})`, field: f.id, severity: 3 });
                    }
                });
            });
            byTeam.forEach((rows, team) => {
                if (rows.length < 4) return;
                const vals = rows.map((r) => r.total);
                const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
                const sd = Math.sqrt(vals.reduce((s, x) => s + (x - avg) ** 2, 0) / vals.length);
                rows.forEach((r) => {
                    if (sd > 0 && Math.abs(r.total - avg) > 2.5 * sd && Math.abs(r.total - avg) > 10) {
                        found.push({ entry_id: r.e.id, match: r.e.matchNumber, team, scout: r.e.username || "", problem: `total ${r1(r.total)} vs usual ${r1(avg)}`, severity: 2 });
                    }
                });
            });
            // Scouted alliance totals vs the official score.
            ctx.matches.filter((m) => isPlayed(m) && m.compLevel === "qm").forEach((m) => {
                ["red", "blue"].forEach((side) => {
                    const official = Number(side === "red" ? m.redScore : m.blueScore);
                    const teams = teamsOf(m)[side];
                    const entries = teams.map((team) => (byTeam.get(team) || []).find((r) => r.e.matchNumber === m.matchNumber)).filter(Boolean);
                    if (!Number.isFinite(official) || entries.length !== teams.length || !teams.length) return;
                    const sum = entries.reduce((s, r) => s + r.total, 0);
                    if (Math.abs(sum - official) > Math.max(15, official * 0.35)) {
                        found.push({ entry_id: null, match: m.matchNumber, team: teams.join("/"), scout: "", problem: `${side} scouted ${r1(sum)} vs official ${official}`, severity: 1 });
                    }
                });
            });
            if (!found.length) return { facts: { title: t("agent.tool.data_outliers", "Suspicious entries"), found: 0, note: "No entries stand out." } };
            const n = Math.max(1, Math.min(60, parseInt(args.n, 10) || 15));
            const top = found.sort((a, b) => b.severity - a.severity).slice(0, n);
            return {
                facts: { title: t("agent.tool.data_outliers", "Suspicious entries"), found: found.length, items: top, note: "Entry fixes (admins) need the entry_id, the field and the corrected value." },
                table: { columns: [t("ai.col.match", "Match"), t("ai.col.team", "Team"), t("agent.col.scout", "Scout"), t("agent.col.problem", "Problem")], rows: top.map((x) => [x.match ? `Q${x.match}` : "-", x.team, x.scout || "-", x.problem]) }
            };
        }
    },

    propose_entry_fixes: {
        description: "DRAFT corrections to submitted match scouting entries for review (team admins). Each fix needs the entry (entry_id from data_outliers, or match + team), the field, the corrected value and the reason.",
        params: {
            fixes: "list of {entry_id, match, team, field: field name or id, value, reason}",
            reason: "one or two sentences on the overall approach, shown to the reviewer"
        },
        async run(ctx, args) {
            const errors = [];
            const fields = ctx.config.fields || [];
            const fixes = (Array.isArray(args.fixes) ? args.fixes : []).map((f) => {
                let entry = f.entry_id ? ctx.entries.find((e) => e.id === f.entry_id) : null;
                if (!entry) {
                    const m = f.match ? matchByRef(ctx, f.match) : null;
                    const team = nums([f.team])[0];
                    const hits = m && team ? ctx.entries.filter((e) => !e._prescout && e.matchNumber === m.matchNumber && Number(e.targetTeamNumber) === team) : [];
                    if (hits.length !== 1) { errors.push(hits.length ? `Q${m.matchNumber} team ${team} has ${hits.length} entries; give entry_id.` : `No entry for ${f.match || "?"} team ${f.team || "?"}.`); return null; }
                    entry = hits[0];
                }
                const q = String(f.field || "").toLowerCase();
                const field = fields.find((x) => x.id === f.field) || fields.find((x) => String(x.label || "").toLowerCase() === q) || fields.find((x) => String(x.label || "").toLowerCase().includes(q));
                if (!field) { errors.push(`"${f.field}" is not a field on the form.`); return null; }
                const value = typeof f.value === "string" && f.value.trim() !== "" && !Number.isNaN(Number(f.value)) && ["number", "counter", "slider", "rating", "stepper"].includes(field.type) ? Number(f.value) : f.value;
                return { entryId: entry.id, field: field.id, value, reason: String(f.reason || "") };
            }).filter(Boolean);
            if (errors.length) return { facts: { error: errors.join(" ") } };
            if (!fixes.length) return { facts: { error: "Give at least one fix." } };
            return submitDraft(ctx, "entries.correct", { eventKey: ctx.eventKey, fixes }, args.reason);
        }
    },

    pit_gaps: {
        description: "Teams at the event with no pit scouting entry yet (or missing a pit field you name, e.g. a photo).",
        params: { field: "optional pit field name to check (e.g. \"photo\")" },
        async run(ctx, args) {
            const eventTeams = Array.from(ctx.teams.keys()).filter((n) => n !== ctx.ourTeam).sort((a, b) => a - b);
            if (!eventTeams.length) return { facts: { error: "No team list for this event yet." } };
            const pit = (ctx.pitEntries || []).filter((e) => !e.eventKey || String(e.eventKey).toLowerCase() === String(ctx.eventKey).toLowerCase());
            const q = String(args.field || "").toLowerCase();
            const field = q ? (ctx.pitConfig.fields || []).find((f) => f.id === args.field || String(f.label || "").toLowerCase().includes(q)) : null;
            if (q && !field) return { facts: { error: `No pit field like "${args.field}".` } };
            const missing = eventTeams.filter((team) => {
                const mine = pit.filter((e) => Number(e.targetTeamNumber) === team);
                if (!mine.length) return true;
                if (!field) return false;
                return !mine.some((e) => { const v = Data.entryData(e)[field.id]; return v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length); });
            });
            return {
                facts: { title: t("agent.tool.pit_gaps", "Pit scouting gaps"), checked: field ? field.label : "any pit entry", teams_missing: missing, missing_count: missing.length, of: eventTeams.length },
                table: { columns: [t("ai.col.team", "Team")], rows: missing.map((n) => [Data.teamLabel(ctx, n)]) }
            };
        }
    },

    // ------------------------------------------------------------------ communication (E1-E6, A9, G4)

    propose_event_post: {
        description: "DRAFT an Event Info post for review (schedule changes, pit notes, end-of-day recap).",
        params: { title: "the post's title", body: "the post in Markdown", pinned: "true to pin it", all_events: "true to show it at every event", reason: "why, shown to the reviewer" },
        async run(ctx, args) {
            return submitDraft(ctx, "event_info.post", { title: String(args.title || ""), body: String(args.body || ""), pinned: !!args.pinned, allEvents: !!args.all_events }, args.reason);
        }
    },

    propose_chat_message: {
        description: "DRAFT a team chat message for review, to a channel the user can post in.",
        params: { channel: "channel name, e.g. general", message: "the message", reason: "why, shown to the reviewer" },
        async run(ctx, args) {
            return submitDraft(ctx, "chat.post", { groupName: String(args.channel || "general"), content: String(args.message || "") }, args.reason);
        }
    },

    propose_notification: {
        description: "DRAFT a push notification for review, to roles (scout, analytics, admin) and/or named people. For private notes to one person, name only them.",
        params: { title: "short title", message: "the message (one or two sentences)", roles: "roles to send to", people: "names of people to send to", link: "optional page in the app, e.g. /assignments", reason: "why, shown to the reviewer" },
        async run(ctx, args) {
            const errors = [];
            const roles = list(args.roles).map((r) => String(r).trim().toUpperCase().replace(/S$/, "")).map((r) => (r === "ANALYST" ? "ANALYTICS" : r));
            let people = [];
            if (list(args.people).length) {
                const members = await loadMembers(ctx);
                if (!members.length) return { facts: { error: NO_MEMBERS } };
                people = membersNamed(members, args.people, errors, "people");
            }
            if (errors.length) return { facts: { error: errors.join(" ") } };
            return submitDraft(ctx, "notify.push", { title: String(args.title || ""), body: String(args.message || ""), url: args.link || null, roles, userIds: people.map((p) => p.id) }, args.reason);
        }
    },

    propose_scout_reminders: {
        description: "DRAFT reminders for review: named scouts (or who: \"behind\" for scouts with unfinished assignments in played matches, \"next\" for scouts in the next few matches) get a push about their next assignment.",
        params: { scouts: "names of scouts", who: "\"behind\" or \"next\" instead of names", next_matches: "for who=next: how many matches ahead (default 5)", note: "optional extra words", reason: "why, shown to the reviewer" },
        async run(ctx, args) {
            const [members, assignments] = await Promise.all([loadMembers(ctx), loadAssignments(ctx)]);
            if (!members.length) return { facts: { error: NO_MEMBERS } };
            const errors = [];
            let ids = membersNamed(members, args.scouts, errors, "scouts").map((m) => m.id);
            const byKey = new Map(ctx.matches.map((m) => [keyOf(m), m]));
            if (/behind/i.test(String(args.who || ""))) {
                ids = ids.concat(assignments.filter((a) => pending(a) && a.matchKey && byKey.get(String(a.matchKey).toLowerCase()) && isPlayed(byKey.get(String(a.matchKey).toLowerCase()))).map((a) => a.assignedUserId));
            }
            if (/next/i.test(String(args.who || ""))) {
                const upcoming = new Set(ctx.matches.filter((m) => !isPlayed(m)).slice(0, Math.max(1, parseInt(args.next_matches, 10) || 5)).map(keyOf));
                ids = ids.concat(assignments.filter((a) => pending(a) && upcoming.has(String(a.matchKey || "").toLowerCase())).map((a) => a.assignedUserId));
            }
            ids = Array.from(new Set(ids)).filter((id) => members.some((m) => m.id === id));
            if (errors.length) return { facts: { error: errors.join(" ") } };
            if (!ids.length) return { facts: { error: "No scouts match that. Name them, or use who: behind / next." } };
            return submitDraft(ctx, "notify.scouts", { eventKey: ctx.eventKey, userIds: ids, message: String(args.note || "") }, args.reason);
        }
    },

    propose_banner: {
        description: "DRAFT a banner shown at the top of the site for the team, for review.",
        params: {
            message: "the banner text (one line)",
            type: "info, warning, success or danger",
            details: "optional longer text shown when expanded",
            dismissible: "true or false (default true; set false to make the banner non-dismissible)",
            show_on_login: "true to also show on the sign-in page (default false)",
            reason: "why, shown to the reviewer"
        },
        async run(ctx, args) {
            return submitDraft(ctx, "banner.create", {
                message: String(args.message || ""),
                bannerType: String(args.type || "info"),
                details: String(args.details || ""),
                isDismissible: args.dismissible === undefined ? true : !!args.dismissible,
                showOnLogin: !!args.show_on_login
            }, args.reason);
        }
    },

    propose_slack_post: {
        description: "DRAFT a message to a channel in the team's connected Slack workspace, for review.",
        params: { channel: "Slack channel name", message: "the message", reason: "why, shown to the reviewer" },
        async run(ctx, args) {
            return submitDraft(ctx, "slack.post", { channel: String(args.channel || ""), text: String(args.message || "") }, args.reason);
        }
    },

    device_status: {
        description: "Scouts' devices: battery, storage and entries waiting to upload, with warnings. Use to find who needs a charger or to upload.",
        params: {},
        async run() {
            const rows = await api("/api/assignments/device-status").catch((e) => ({ error: e.message }));
            if (!Array.isArray(rows)) return { facts: { error: `Device status is not available: ${(rows && rows.error) || "turned off"}. An admin can turn on scout device status in Admin Settings.` } };
            const sorted = rows.slice().sort((a, b) => (b.warning ? (b.warning.level === "urgent" ? 2 : 1) : 0) - (a.warning ? (a.warning.level === "urgent" ? 2 : 1) : 0));
            return {
                facts: { title: t("agent.tool.device_status", "Scout devices"), devices: sorted.map((d) => ({ scout: d.username, battery: d.batteryPct, charging: d.charging, pending_uploads: d.pendingEntries, free_mb: d.freeStorageMb, warning: d.warning ? `${d.warning.level} ${d.warning.kind}` : null })) },
                table: { columns: [t("agent.col.scout", "Scout"), t("agent.col.battery", "Battery"), t("agent.col.uploads", "Waiting to upload"), t("agent.col.warning", "Warning")],
                    rows: sorted.map((d) => [d.username, d.batteryPct === null || d.batteryPct === undefined ? "-" : `${d.batteryPct}%${d.charging ? " +" : ""}`, d.pendingEntries || 0, d.warning ? `${d.warning.level} ${d.warning.kind}` : "-"]) }
            };
        }
    },

    // ------------------------------------------------------------------ reports and setup (F1-F5, G1, G3)

    event_readiness: {
        description: "Pre-event readiness check (admins): scouting form, schedule, assignments, devices and sync, each ok / warning / problem with the page that fixes it.",
        params: {},
        async run() {
            const res = (await api("/api/event-readiness").catch((e) => ({ error: e.status === 403 ? "Only admins (or people given Admin Settings) can run the readiness check." : e.message }))) || { error: "no answer from the server" };
            if (res.error) return { facts: { error: res.error } };
            const checks = (res.checks || []).map((c) => ({ check: t(`readiness.check.${c.id}`, c.id.replace(/_/g, " ")), status: c.status, details: c.params, link: c.link }));
            return {
                facts: { title: t("agent.tool.event_readiness", "Event readiness"), event: res.eventName || res.eventKey, ok: res.okCount, warnings: res.warnCount, problems: res.failCount, checks },
                table: { columns: [t("agent.col.check", "Check"), t("agent.col.status", "Status")], rows: checks.map((c) => [c.check, c.status]) },
                links: checks.filter((c) => c.link && c.status !== "ok").slice(0, 4).map((c) => ({ label: c.check, href: c.link }))
            };
        }
    },

    morning_brief: {
        description: "A morning brief document: our next matches with partners and opponents, expected scores, who is scouting them, and today's watch-outs.",
        params: { matches: "how many of our upcoming matches (default 4)" },
        async run(ctx, args) {
            const n = Math.max(1, Math.min(10, parseInt(args.matches, 10) || 4));
            const next = ourNextMatches(ctx, n);
            const assignments = await loadAssignments(ctx).catch(() => []);
            const members = ctx.agent && ctx.agent.members ? ctx.agent.members : [];
            const nameOf = (id) => (members.find((m) => m.id === id) || {}).name || "a scout";
            const avg = (team) => r1(totalOf(ctx.stats.get(team)));
            const lines = [`# ${t("agent.brief.title", "Morning brief")} - ${ctx.eventKey}`, ""];
            if (!next.length) lines.push(t("agent.brief.none", "No upcoming matches for our team."));
            next.forEach((m) => {
                const s = teamsOf(m);
                const ours = s.red.includes(ctx.ourTeam) ? "red" : "blue";
                const partners = s[ours].filter((x) => x !== ctx.ourTeam);
                const opp = s[ours === "red" ? "blue" : "red"];
                const sum = (teams) => r1(teams.reduce((a, team) => a + (avg(team) || 0), 0));
                const scouting = assignments.filter((a) => String(a.matchKey || "").toLowerCase() === keyOf(m)).map((a) => `${a.targetTeamNumber}: ${nameOf(a.assignedUserId)}`);
                lines.push(`## ${Data.matchLabel(m)} (${ours})`, "",
                    `- Partners: ${partners.map((x) => `${Data.teamLabel(ctx, x)} (${avg(x) ?? "-"})`).join(", ") || "-"}`,
                    `- Opponents: ${opp.map((x) => `${Data.teamLabel(ctx, x)} (${avg(x) ?? "-"})`).join(", ") || "-"}`,
                    `- Expected: us ${sum(s[ours])} vs them ${sum(opp)}`,
                    `- Scouting: ${scouting.length ? scouting.join(", ") : "nobody assigned yet"}`, "");
            });
            const behind = assignments.filter((a) => pending(a) && a.matchKey && ctx.matches.some((m) => keyOf(m) === String(a.matchKey).toLowerCase() && isPlayed(m)));
            if (behind.length) lines.push(`## ${t("agent.brief.watch", "Watch-outs")}`, "", `- ${behind.length} assignment(s) in played matches are not done yet.`, "");
            const markdown = lines.join("\n");
            return {
                facts: { brief: "created", matches: next.map(Data.matchLabel), unfinished_assignments: behind.length },
                artifact: { id: `brief-${ctx.eventKey}`, title: `${t("agent.brief.title", "Morning brief")} - ${ctx.eventKey}`, type: "report", summary: `${next.length} upcoming match(es)`, markdown },
                markdown: `Created **${t("agent.brief.title", "Morning brief")}**. Open it to read or download.`
            };
        }
    },

    event_retrospective: {
        description: "Event retrospective document: how well our scouted averages predicted match winners, and which teams our data over- or under-rated compared with OPR.",
        params: {},
        async run(ctx) {
            const played = ctx.matches.filter((m) => isPlayed(m) && m.compLevel === "qm");
            if (!played.length) return { facts: { error: "No played qualification matches yet." } };
            let right = 0; let counted = 0;
            played.forEach((m) => {
                const s = teamsOf(m);
                const sum = (teams) => teams.reduce((a, team) => a + (totalOf(ctx.stats.get(team)) || 0), 0);
                if (!s.red.length || !s.blue.length || Number(m.redScore) === Number(m.blueScore)) return;
                counted++;
                if ((sum(s.red) > sum(s.blue)) === (Number(m.redScore) > Number(m.blueScore))) right++;
            });
            const oprs = (ctx.statsHistory && ctx.statsHistory.oprs) || {};
            const gaps = Array.from(ctx.stats.values()).map((s) => {
                const opr = Number(oprs[`frc${s.teamNumber}`] ?? oprs[s.teamNumber]);
                const ours = totalOf(s);
                return Number.isFinite(opr) && ours !== null && s.matchesScouted >= 3 ? { team: s.teamNumber, scouted: r1(ours), opr: r1(opr), gap: r1(ours - opr) } : null;
            }).filter(Boolean).sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap)).slice(0, 8);
            const pct = counted ? Math.round((right / counted) * 100) : 0;
            const md = [
                `# ${t("agent.retro.title", "Event retrospective")} - ${ctx.eventKey}`, "",
                `Our scouted averages picked the winner in **${right} of ${counted}** qualification matches (${pct}%).`, "",
                gaps.length ? "## Biggest gaps between our data and OPR\n\n| Team | Scouted | OPR | Gap |\n|---|---|---|---|\n" + gaps.map((g) => `| ${Data.teamLabel(ctx, g.team)} | ${g.scouted} | ${g.opr} | ${g.gap > 0 ? "+" : ""}${g.gap} |`).join("\n") : "OPR is not available for this event, so there is no comparison.", ""
            ].join("\n");
            return {
                facts: { winner_accuracy_pct: pct, right, of: counted, biggest_gaps: gaps },
                artifact: { id: `retro-${ctx.eventKey}`, title: `${t("agent.retro.title", "Event retrospective")} - ${ctx.eventKey}`, type: "report", summary: `${pct}% winners picked`, markdown: md },
                markdown: `Created **${t("agent.retro.title", "Event retrospective")}**.`
            };
        }
    },

    propose_report: {
        description: "DRAFT a saved Custom Analytics page / dashboard / report for review, built from the charts described.",
        params: {
            title: "report title",
            charts: "list of {type: kpi|bar|stacked_bar|line|scatter|box|radar|donut|heatmap|histogram, title, metric: field name or total/auto/teleop/endgame, aggregation: avg|sum|max|min|count|median, also: [more metrics], top: number of teams}",
            teams: "optional team numbers to limit the report to",
            shared: "true to share it with the team",
            reason: "why, shown to the reviewer"
        },
        async run(ctx, args) {
            const fields = ctx.config.fields || [];
            const errors = [];
            const measure = (raw) => {
                const q = String(raw || "").toLowerCase().trim();
                const calc = { total: "calc_total_score", "total points": "calc_total_score", points: "calc_total_score", auto: "calc_auto_score", autonomous: "calc_auto_score", teleop: "calc_teleop_score", "tele-op": "calc_teleop_score", endgame: "calc_endgame_score", matches: "matchNumber" };
                if (calc[q]) return calc[q];
                if (/^calc_/.test(q) || q === "matchnumber") return raw;
                const f = fields.find((x) => x.id === raw) || fields.find((x) => String(x.label || "").toLowerCase() === q) || fields.find((x) => String(x.label || "").toLowerCase().includes(q));
                if (!f) { errors.push(`No metric like "${raw}".`); return null; }
                return f.id;
            };
            const widgets = (Array.isArray(args.charts) ? args.charts : []).map((c) => ({
                type: String(c.type || "bar").toLowerCase(), title: String(c.title || c.metric || "Chart"), measure: measure(c.metric), aggregation: String(c.aggregation || "avg").toLowerCase(),
                secondaryMeasures: list(c.also).map(measure).filter(Boolean), topN: parseInt(c.top, 10) || 0, width: c.type === "kpi" ? "col-3" : "col-6"
            }));
            if (errors.length) return { facts: { error: `${errors.join(" ")} Fields: ${fields.slice(0, 30).map((f) => f.label).join(", ")}.` } };
            return submitDraft(ctx, "analytics.report", { title: String(args.title || "Assistant report"), eventKey: ctx.eventKey, teams: nums(args.teams), widgets, isShared: !!args.shared }, args.reason);
        }
    },

    propose_share_link: {
        description: "DRAFT a read-only share link for review: match, pit or qualitative data for this event. Private notes are always hidden.",
        params: { title: "link title", data: "match_data, pit_data or qual_data", who: "team, alliance or public", days: "how many days it lasts (1-30, default 7)", reason: "why, shown to the reviewer" },
        async run(ctx, args) {
            const map = { match: "match_data", pit: "pit_data", qual: "qual_data", qualitative: "qual_data" };
            const raw = String(args.data || "match_data").toLowerCase();
            const resourceType = map[raw.replace(/_data$/, "")] || raw;
            return submitDraft(ctx, "share.create", { title: String(args.title || ""), resourceType, eventKey: ctx.eventKey, accessScope: String(args.who || "team").toLowerCase(), expiresInDays: parseInt(args.days, 10) || 7 }, args.reason);
        }
    },

    propose_schedule_import: {
        description: "DRAFT a match schedule import for review from text the user pasted (a table, a PDF's text, a list of matches). merge adds and updates; replace also removes saved matches not in the paste.",
        params: { text: "the pasted schedule, exactly as given", mode: "merge or replace", reason: "why, shown to the reviewer" },
        async run(ctx, args) {
            if (!String(args.text || "").trim()) return { facts: { error: "Paste the schedule text to import." } };
            return submitDraft(ctx, "schedule.import", { eventKey: ctx.eventKey, text: String(args.text), mode: String(args.mode || "merge").toLowerCase() }, args.reason);
        }
    },

    // ------------------------------------------------------------------ read tools for strategy & cross-event access

    get_checklist: {
        description: "The team's drive-team and pre-match checklist template (every list and item with id and priority) plus any per-match checklist notes at this event. Use when asked to inspect, review, audit, or edit the pre-match or drive-team checklist.",
        params: { match: "optional match to highlight its checklist notes" },
        async run(ctx, args) {
            const enc = encodeURIComponent(ctx.eventKey || "");
            const [tpl, ev] = await Promise.all([
                api("/api/match-checklist/template").catch((e) => ({ error: e.message })),
                ctx.eventKey ? api(`/api/match-checklist/event?eventKey=${enc}`).catch(() => []) : Promise.resolve([])
            ]);
            if (tpl && tpl.error) return { facts: { error: `Drive-team checklist is not available: ${tpl.error}.` } };
            let parsed = {};
            const rawJson = tpl && (tpl.dataJson || tpl.templateJson);
            try { parsed = rawJson ? JSON.parse(rawJson) : {}; } catch (_) { parsed = {}; }
            const legacy = { pre: "Pre-Match", field: "On the Field" };
            let lists = [];
            if (Array.isArray(parsed.lists)) {
                lists = parsed.lists.map((l, i) => ({
                    id: l.id || `list_${i}`,
                    title: l.title || "Checklist",
                    order: Number.isFinite(Number(l.order)) ? Number(l.order) : i,
                    items: Array.isArray(l.items) ? l.items.map((it) => ({ id: it.id || "", text: it.text || "", priority: it.priority || "normal" })) : []
                }));
            } else if (parsed.lists && typeof parsed.lists === "object") {
                lists = Object.entries(parsed.lists).map(([id, l]) => ({
                    id,
                    title: (l && l.title) || legacy[id] || "Checklist",
                    order: Number.isFinite(Number(l && l.order)) ? Number(l.order) : 0,
                    items: []
                })).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
            } else {
                const sec = parsed.sections && typeof parsed.sections === "object" ? parsed.sections : {};
                lists = ["pre", "field"].map((id, i) => ({
                    id,
                    title: (sec[id] && sec[id].title) || legacy[id],
                    order: i,
                    items: []
                }));
            }
            const byId = new Map(lists.map((l) => [l.id, l]));
            (Array.isArray(parsed.fields) ? parsed.fields : []).forEach((f) => {
                if (!f) return;
                const sec = f.section || "pre";
                let target = byId.get(sec);
                if (!target) {
                    target = { id: sec, title: legacy[sec] || sec, order: lists.length, items: [] };
                    lists.push(target);
                    byId.set(sec, target);
                }
                target.items.push({ id: f.id || "", text: f.text || "", priority: f.priority || "normal" });
            });
            const rows = [];
            lists.forEach((l) => {
                l.items.forEach((it) => {
                    rows.push([l.title || "Checklist", it.text || "", it.priority || "normal"]);
                });
            });
            const matchDocs = (Array.isArray(ev) ? ev : []).map((d) => {
                let md = {};
                try { md = d.dataJson ? JSON.parse(d.dataJson) : {}; } catch (_) { md = {}; }
                return { matchKey: d.matchKey, notes: md.notes || "", checkedCount: Array.isArray(md.checked) ? md.checked.length : (md.checked && typeof md.checked === "object" ? Object.values(md.checked).filter(Boolean).length : 0) };
            }).filter((d) => !args.match || String(d.matchKey || "").toLowerCase().includes(String(args.match).toLowerCase()));
            return {
                facts: {
                    title: t("agent.tool.get_checklist", "Drive-team checklist"),
                    event: ctx.eventKey,
                    list_count: lists.length,
                    item_count: rows.length,
                    lists: lists.map((l) => ({ id: l.id, title: l.title, items: l.items })),
                    match_notes: matchDocs.filter((m) => m.notes)
                },
                table: { columns: ["List", "Item", "Priority"], rows }
            };
        }
    },

    get_shifts: {
        description: "The team's saved scouting shifts for this event (name, day, start/end times, and scouts assigned to each seat).",
        params: {},
        async run(ctx) {
            const [members, res] = await Promise.all([
                loadMembers(ctx).catch(() => []),
                api(`/api/assignments/shifts?eventKey=${encodeURIComponent(ctx.eventKey || "")}`).catch((e) => ({ error: e.message }))
            ]);
            if (res && res.error) return { facts: { error: `Could not load shifts: ${res.error}` } };
            const nameOf = (id) => (members.find((m) => m.id === id) || {}).name || id || "-";
            const raw = Array.isArray(res && res.shifts) ? res.shifts : (Array.isArray(res) ? res : []);
            const shifts = raw.map((item) => {
                const s = item.shift || item;
                const matchScouts = (s.matchScouterIds || []).map((id) => (id ? nameOf(id) : "-"));
                const qualScouts = (s.qualScouterIds || []).map((id) => (id ? nameOf(id) : "-"));
                return { id: s.id, name: s.name, day: s.day, startTime: s.startTime, endTime: s.endTime, stageFilter: s.stageFilter || "all", matchScouts, qualScouts };
            });
            return {
                facts: { title: t("agent.tool.get_shifts", "Scouting shifts"), event: ctx.eventKey, shifts },
                table: {
                    columns: ["Shift", "Day", "Time", "Match scouts"],
                    rows: shifts.map((s) => [s.name, s.day, `${s.startTime}-${s.endTime}`, s.matchScouts.filter((x) => x !== "-").join(", ") || "-"])
                }
            };
        }
    },

    get_pit_groups: {
        description: "The team's saved pit scouting groups and which scouts are in each group.",
        params: {},
        async run(ctx) {
            const [members, raw] = await Promise.all([
                loadMembers(ctx).catch(() => []),
                api("/api/assignments/pit-groups").catch((e) => ({ error: e.message }))
            ]);
            if (raw && raw.error) return { facts: { error: `Could not load pit groups: ${raw.error}` } };
            const nameOf = (id) => (members.find((m) => m.id === id) || {}).name || id || "-";
            const groups = (Array.isArray(raw) ? raw : []).map((g) => ({
                id: g.id,
                name: g.name,
                members: (g.memberIds || []).map(nameOf)
            }));
            return {
                facts: { title: t("agent.tool.get_pit_groups", "Pit scouting groups"), groups },
                table: {
                    columns: ["Group", "Scouts"],
                    rows: groups.map((g) => [g.name, g.members.join(", ") || "-"])
                }
            };
        }
    },

    get_battery_plan: {
        description: "The team's Battery Tracker inventory and which batteries are pinned to matches at this event.",
        params: {},
        async run(ctx) {
            const enc = encodeURIComponent(ctx.eventKey || "");
            const [inv, plan] = await Promise.all([
                api("/api/battery-tracker/inventory").catch((e) => ({ error: e.message })),
                ctx.eventKey ? api(`/api/battery-tracker/event?eventKey=${enc}`).catch(() => null) : Promise.resolve(null)
            ]);
            if (inv && inv.error) return { facts: { error: `Battery tracker is not available: ${inv.error}.` } };
            let invObj = {};
            let planObj = {};
            try { invObj = inv && inv.dataJson ? JSON.parse(inv.dataJson) : {}; } catch (_) { invObj = {}; }
            try { planObj = plan && plan.dataJson ? JSON.parse(plan.dataJson) : {}; } catch (_) { planObj = {}; }
            const batteries = Object.entries(invObj.batteries || {}).map(([id, b]) => ({ id, name: (b && b.name) || id, retired: !!(b && b.retired) }));
            const byId = new Map(batteries.map((b) => [b.id, b.name]));
            const pins = Object.entries(planObj.matches || {}).filter(([, v]) => v && v.pinned).map(([mk, v]) => ({
                matchKey: mk,
                battery: byId.get(v.pinned) || v.pinned
            }));
            return {
                facts: { title: t("agent.tool.get_battery_plan", "Battery plan"), batteries, pins },
                table: { columns: ["Match", "Pinned battery"], rows: pins.map((p) => [p.matchKey, p.battery]) }
            };
        }
    },

    get_match_plan: {
        description: "Written match plans (roles, auto, defense, endgame) saved on the Match Planning page for this event.",
        params: { match: "optional match number or key to filter" },
        async run(ctx, args) {
            if (!ctx.eventKey) return { facts: { error: "No event is loaded." } };
            const listRaw = await api(`/api/match-planning/event?eventKey=${encodeURIComponent(ctx.eventKey)}`).catch((e) => ({ error: e.message }));
            if (listRaw && listRaw.error) return { facts: { error: listRaw.error } };
            const plans = (Array.isArray(listRaw) ? listRaw : []).map((row) => {
                let p = {};
                try { p = row.planJson ? JSON.parse(row.planJson) : {}; } catch (_) { p = {}; }
                return { matchKey: row.matchKey, notes: p.notes || "", updatedAt: row.updatedAt };
            }).filter((p) => p.notes && (!args.match || String(p.matchKey || "").toLowerCase().includes(String(args.match).toLowerCase())));
            return {
                facts: { title: t("agent.tool.get_match_plan", "Match plans"), event: ctx.eventKey, plans },
                table: { columns: ["Match", "Written plan"], rows: plans.map((p) => [p.matchKey, p.notes.slice(0, 200)]) }
            };
        }
    },

    list_events: {
        description: "Lists all available events for this season (and any events with saved scouting data), showing which event is currently loaded.",
        params: {},
        async run(ctx) {
            const year = (ctx.settings && ctx.settings.year) || new Date().getFullYear();
            const [eventsRaw, scoutingRaw] = await Promise.all([
                Array.isArray(ctx.events) && ctx.events.length ? Promise.resolve(ctx.events) : api(`/api/events?year=${encodeURIComponent(year)}&cached=1`).catch(() => []),
                api("/api/scouting?includePrescout=true").catch(() => [])
            ]);
            const byKey = new Map();
            (Array.isArray(eventsRaw) ? eventsRaw : []).forEach((ev) => {
                if (!ev || !ev.eventKey) return;
                const k = String(ev.eventKey).toLowerCase();
                byKey.set(k, { eventKey: k, name: ev.name || k, startDate: ev.startDate || "", scoutedEntries: 0, active: k === String(ctx.eventKey || "").toLowerCase() });
            });
            (Array.isArray(scoutingRaw) ? scoutingRaw : []).forEach((e) => {
                const k = String(e.eventKey || "").trim().toLowerCase();
                if (!k) return;
                if (!byKey.has(k)) byKey.set(k, { eventKey: k, name: k, startDate: "", scoutedEntries: 0, active: k === String(ctx.eventKey || "").toLowerCase() });
                byKey.get(k).scoutedEntries++;
            });
            const events = Array.from(byKey.values()).sort((a, b) => String(b.startDate).localeCompare(String(a.startDate)) || a.eventKey.localeCompare(b.eventKey));
            return {
                facts: { current_event: ctx.eventKey, events },
                table: { columns: ["Event key", "Name", "Start", "Active"], rows: events.map((e) => [e.eventKey, e.name, e.startDate || "-", e.active ? "Yes" : ""]) }
            };
        }
    },

    load_event: {
        description: "Switches the assistant's active event context to another or older event (by event code like 2026moks or event name) so subsequent tools read that event's data.",
        params: { event: "event code (e.g. 2026moks) or event name" },
        async run(ctx, args) {
            const raw = String(args.event || "").trim();
            if (!raw) return { facts: { error: "Specify an event code or name to load." } };
            const q = raw.toLowerCase();
            let events = Array.isArray(ctx.events) && ctx.events.length ? ctx.events : [];
            if (!events.length) {
                const year = (ctx.settings && ctx.settings.year) || new Date().getFullYear();
                events = await api(`/api/events?year=${encodeURIComponent(year)}&cached=1`).catch(() => []);
            }
            const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            const normQ = norm(q);
            const hit = events.find((e) => String(e.eventKey || "").toLowerCase() === q)
                || events.find((e) => String(e.name || "").toLowerCase().includes(q))
                || (normQ.length >= 4 ? events.find((e) => norm(e.name).includes(normQ)) : null);
            const targetKey = hit ? String(hit.eventKey).toLowerCase() : q;
            const fresh = await Data.loadContext({ eventKey: targetKey, force: false });
            const savedAgent = ctx.agent;
            const savedCb = ctx.onEventChanged;
            const savedUi = ctx.uiControl;
            Object.assign(ctx, fresh);
            ctx.agent = savedAgent;
            if (savedUi) ctx.uiControl = savedUi;
            if (savedCb) {
                ctx.onEventChanged = savedCb;
                try { savedCb(ctx); } catch (_) { /* ignore */ }
            }
            return {
                facts: {
                    switched: true,
                    eventKey: ctx.eventKey,
                    eventName: hit ? hit.name : ctx.eventKey,
                    teams_with_data: Array.from(ctx.stats.values()).filter((s) => s.matchesScouted > 0).length,
                    match_entries: ctx.entries.length,
                    qual_entries: (ctx.qualEntries || []).length,
                    matches: ctx.matches.length
                }
            };
        }
    },

    audit_notes: {
        description: "Audits match and qualitative scouting notes for short, blank, or low-detail entries and groups them by the scout who wrote them.",
        params: {
            max_length: "max characters for a note to be flagged as short (default 25)",
            source: "all, match, or qualitative (default all)",
            document: "true to include a downloadable Markdown report (default true)"
        },
        async run(ctx, args) {
            const maxLen = Math.max(5, Math.min(200, parseInt(args.max_length, 10) || 25));
            const src = String(args.source || "all").toLowerCase();
            const junk = /^(?:n\/?a|na|none|nothing|sorry|idk|good|ok|okay|bad|fine|mid|nice|yes|no|no\s*show|test|glitch|-|\.+)$/i;
            const isScoutField = (f) => /\bscout(?:er)?(?:\s*name)?\b/i.test(`${f.id || ""} ${f.label || ""}`);
            const matchScoutFields = ((ctx.config && ctx.config.fields) || []).filter(isScoutField).map((f) => f.id);
            const qualScoutFields = ((ctx.qualConfig && ctx.qualConfig.fields) || []).filter(isScoutField).map((f) => f.id);
            const matchTextFields = ((ctx.config && ctx.config.fields) || [])
                .filter((f) => ["text", "textarea", "notes"].includes(String(f.type || "").toLowerCase()) && !isScoutField(f))
                .map((f) => f.id);
            const qualTextFields = ((ctx.qualConfig && ctx.qualConfig.fields) || [])
                .filter((f) => ["text", "textarea", "notes"].includes(String(f.type || "").toLowerCase()) && !isScoutField(f))
                .map((f) => f.id);
            const byScout = new Map();
            let scanned = 0;
            let flagged = 0;
            let fallbackAttributed = 0;
            const scan = (entries, textIds, scoutIds, kind) => {
                (entries || []).forEach((e) => {
                    const d = Data.entryData(e);
                    const texts = [];
                    textIds.forEach((id) => { if (typeof d[id] === "string") texts.push(d[id]); });
                    ["notes", "comments", "comment"].forEach((k) => { if (typeof d[k] === "string" && !texts.includes(d[k])) texts.push(d[k]); });
                    const combined = texts.map((x) => x.trim()).filter(Boolean).join(" | ");
                    if (!combined) return;
                    scanned++;
                    const fieldScout = scoutIds.map((id) => (typeof d[id] === "string" ? d[id].trim() : "")).find(Boolean);
                    const explicitScout = String(d.scouter || d.scout_name || d.scoutName || d.scout || fieldScout || e.scoutName || "").trim();
                    let scout = explicitScout;
                    if (!scout) {
                        fallbackAttributed++;
                        scout = String(e.username || e.createdBy || "Unknown scout").trim();
                    }
                    if (e.ownerTeamNumber && ctx.ourTeam && Number(e.ownerTeamNumber) !== Number(ctx.ourTeam)) {
                        scout = `${scout} (Team ${e.ownerTeamNumber})`;
                    }
                    if (!byScout.has(scout)) byScout.set(scout, { scout, low_quality_count: 0, total_notes: 0, examples: [] });
                    const rec = byScout.get(scout);
                    rec.total_notes++;
                    if (combined.length < maxLen || junk.test(combined)) {
                        flagged++;
                        rec.low_quality_count++;
                        if (rec.examples.length < 5) {
                            rec.examples.push({
                                team: Number(e.targetTeamNumber) || null,
                                match: e.matchNumber ? `Q${e.matchNumber}` : "-",
                                source: kind,
                                note: combined.slice(0, 80)
                            });
                        }
                    }
                });
            };
            if (src !== "qualitative") scan(ctx.entries, matchTextFields, matchScoutFields, "match");
            if (src !== "match") scan(ctx.qualEntries, qualTextFields, qualScoutFields, "qual");
            const offenders = Array.from(byScout.values())
                .filter((r) => r.low_quality_count > 0)
                .sort((a, b) => b.low_quality_count - a.low_quality_count || a.scout.localeCompare(b.scout));
            if (!scanned) {
                return { facts: { error: `No written ${src === "all" ? "" : src + " "}scout notes were found at ${ctx.eventKey}.` } };
            }
            const attributionNote = fallbackAttributed > 0
                ? `${fallbackAttributed} of ${scanned} note(s) had no in-entry scout name field and were attributed to the submitting account (which may be a shared or team account).`
                : null;
            const mdLines = [
                `# Low-Quality Scout Notes Audit (${ctx.eventKey})`,
                "",
                `Scanned **${scanned}** notes across ${byScout.size} scout(s); flagged **${flagged}** short (<${maxLen} chars) or low-detail notes.`,
                ...(attributionNote ? ["", `> Note: ${attributionNote}`] : []),
                "",
                ...(offenders.length
                    ? offenders.map((o) => `## ${o.scout} (${o.low_quality_count} of ${o.total_notes} notes)\n` +
                        o.examples.map((ex) => `- ${ex.match}${ex.team ? ` Team ${ex.team}` : ""} (${ex.source}): "${ex.note}"`).join("\n"))
                    : ["No short or low-detail notes were found."])
            ];
            return {
                facts: {
                    title: t("agent.tool.audit_notes", "Low-quality notes audit"),
                    event: ctx.eventKey,
                    scanned,
                    flagged,
                    ...(attributionNote ? { attribution_note: attributionNote } : {}),
                    scouts: offenders
                },
                table: {
                    columns: ["Scout", "Low-quality notes", "Total notes", "Examples"],
                    rows: offenders.map((o) => [o.scout, o.low_quality_count, o.total_notes, o.examples.map((ex) => `${ex.match}: "${ex.note}"`).join("; ")])
                },
                ...(args.document !== false ? {
                    artifact: {
                        id: `audit-notes-${ctx.eventKey}`,
                        title: `Low-Quality Scout Notes (${ctx.eventKey})`,
                        type: "report",
                        summary: `${flagged} flagged notes across ${offenders.length} scout(s)`,
                        markdown: mdLines.join("\n")
                    }
                } : {})
            };
        }
    },

    scratchpad: {
        description: "Private working scratchpad for exact math, match score sums, averages, comparisons, and step-by-step verification before answering or drafting. Never shown to the user.",
        params: {
            notes: "your brief working notes or checklist of facts to verify",
            calculations: "list of {label, expression} arithmetic expressions evaluated exactly in code, e.g. [{label:'Red total', expression:'42.5 + 31.2 + 18.0'}]"
        },
        async run(_ctx, args) {
            const calcs = Array.isArray(args.calculations) ? args.calculations.slice(0, 20) : [];
            const results = calcs.map((c, idx) => {
                const expr = String((c && c.expression) || "").trim();
                const label = String((c && c.label) || `calc_${idx + 1}`).slice(0, 60);
                if (!expr) return { label, error: "empty expression" };
                try {
                    const val = evaluate(expr);
                    return { label, expression: expr, value: Math.round(val * 100) / 100 };
                } catch (err) {
                    return { label, expression: expr, error: err.message };
                }
            });
            return {
                facts: {
                    scratchpad: true,
                    notes: String(args.notes || "").slice(0, 1200),
                    calculations: results
                }
            };
        }
    },

    list_automations: {
        description: "List all background agent automations for the team, including their trigger, approval/autonomous mode, enabled state, and last run summary.",
        params: {},
        async run() {
            const items = await api("/api/agent/automations");
            const list = Array.isArray(items) ? items : [];
            const rows = list.map((a) => [
                a.name,
                a.triggerType === "schedule" ? `Every ${a.intervalMinutes}m` : a.triggerType,
                a.executionMode,
                a.enabled ? "Active" : "Paused",
                a.lastStatus || "idle",
                a.lastSummary || ""
            ]);
            return {
                title: "Background Agent Automations",
                table: { columns: ["Name", "Trigger", "Mode", "State", "Last Status", "Last Summary"], rows },
                facts: { count: list.length, automations: list, manageUrl: "/automations" }
            };
        }
    },

    create_automation: {
        description: "Create a live background agent automation that runs on a schedule or when any site event happens (new_matches, match_completed, our_match_upcoming, event_changed, scouting_submitted, pit_submitted, discrepancy_detected, assignment_changed, battery_updated, checklist_updated, device_low_battery, picklist_updated, match_plan_updated, chat_message, user_joined, proposal_decided, schedule, manual). Supports 'approval' or 'autonomous' mode.",
        params: {
            name: "short descriptive name (e.g. 'Assign scouts to new matches')",
            instruction: "what the background agent should do when triggered",
            trigger_type: "new_matches | match_completed | our_match_upcoming | event_changed | scouting_submitted | pit_submitted | discrepancy_detected | assignment_changed | battery_updated | checklist_updated | device_low_battery | picklist_updated | match_plan_updated | chat_message | user_joined | proposal_decided | schedule | manual",
            schedule_mode: "for schedule trigger: 'interval' (every N min, default) or 'daily_utc' (specific daily times)",
            schedule_times_utc: "for daily_utc: array of 24h UTC times like ['13:00', '22:30']",
            schedule_times_local: "for daily_utc: array of 24h event-local times like ['08:00', '17:30'] (server converts using event timezone)",
            interval_minutes: "for schedule interval mode: run interval in minutes (5-10080, default 60)",
            lead_minutes: "for our_match_upcoming: minutes before our match (2-120, default 15)",
            filter_text: "optional keyword filter (e.g. '@zachary' for chat_message or a team number)",
            execution_mode: "approval (default, sends to Review Queue) or autonomous (auto-applies; Analytics/Admin only)",
            event_key: "optional event code, or omit/blank to follow the team's active event"
        },
        async run(ctx, args) {
            const name = String(args.name || "").trim();
            const instruction = String(args.instruction || "").trim();
            if (!name || !instruction) return { facts: { error: "Both name and instruction are required." } };
            const body = {
                name,
                instruction,
                triggerType: String(args.trigger_type || "manual").trim().toLowerCase(),
                scheduleMode: String(args.schedule_mode || "interval").trim().toLowerCase(),
                scheduleTimesUtc: Array.isArray(args.schedule_times_utc) ? args.schedule_times_utc.map(String) : [],
                scheduleTimesLocal: Array.isArray(args.schedule_times_local) ? args.schedule_times_local.map(String) : null,
                intervalMinutes: Number(args.interval_minutes) || 60,
                leadMinutes: Number(args.lead_minutes) || 15,
                filterText: String(args.filter_text || "").trim(),
                executionMode: String(args.execution_mode || "approval").trim().toLowerCase(),
                enabled: true,
                eventKey: args.event_key ? String(args.event_key).trim() : null
            };
            const created = await window.Obsidianscout.request("/api/agent/automations", {
                method: "POST",
                json: body,
                noCache: true
            });
            return {
                facts: {
                    created: true,
                    automation: created,
                    manageUrl: "/automations",
                    note: `Automation "${created.name}" is now active (${created.triggerType}, mode=${created.executionMode}). Manage it at /automations.`
                }
            };
        }
    }
};

/** Router guide entries (merged into TOOL_GUIDE). */
export const AGENT_GUIDE = {
    propose_rebalance: { use: "DRAFT an even scouting workload", shows: "a draft card", tags: "rebalance even out workload balance fair too many matches busiest", example: ["even out the scouting workload", { max_difference: 1, reason: "Some scouts have far more matches than others." }] },
    propose_conflict_fixes: { use: "DRAFT fixes for double-booked scouts or robots with two scouts", shows: "a draft card", tags: "conflict conflicts double booked duplicate two robots overlap fix assignments", example: ["fix the assignment conflicts", { reason: "Removes double bookings." }] },
    propose_double_scouting: { use: "DRAFT planned double-scouting (second scout) for key teams", shows: "a draft card", tags: "double scout double-scout second scout verify key teams accuracy", example: ["double-scout our top 6 pick list teams", { top: 6, reason: "Two entries for the teams we may pick." }] },
    propose_shifts: { use: "DRAFT scouting shifts (who sits where between two times)", shows: "a draft card", tags: "shift shifts morning afternoon lunch rotation seats schedule day", example: ["plan Saturday's shifts", { shifts: [{ name: "Morning", day: "2026-03-14", start: "08:30", end: "12:00", scouts: ["Alex", "Sam", "Jo", "Kim", "Lee", "Max"] }], reason: "Two shifts so everyone gets a break." }] },
    propose_pit_groups: { use: "DRAFT pit scouting groups", shows: "a draft card", tags: "pit groups pit scouting teams split divide", example: ["split the scouts into 3 pit groups", { split_into: 3, reason: "Even pit groups." }] },
    propose_match_plan: { use: "DRAFT the written plan for a match (roles, auto, defense, endgame)", shows: "a draft card", tags: "match plan strategy game plan defense defend roles auto endgame whiteboard planning", example: ["draft a plan for our next match", { plans: [{ match: "next", notes: "## Roles\n- 254 scores...\n" }], reason: "Plan from scouted averages." }] },
    propose_checklist: { use: "DRAFT drive-team checklist changes (add, edit, or remove items, or write match checklist notes)", shows: "a draft card", tags: "checklist drive team pre-match pit check reminder items edit remove change", example: ["add a check for the new intake", { items: [{ list: "Pre-Match", text: "Intake rollers spin freely", priority: "high" }], reason: "New intake this event." }] },
    propose_battery_plan: { use: "DRAFT which battery goes in which match", shows: "a draft card", tags: "battery batteries pin charge rotation", example: ["use battery 7 in Q40", { pins: [{ match: "Q40", battery: "7" }], reason: "Freshest battery for a key match." }] },
    propose_do_not_pick: { use: "DRAFT Do Not Pick changes with evidence", shows: "a draft card", tags: "do not pick dnp avoid unreliable breakdowns", example: ["put teams that broke down a lot on do not pick", { add: [1234], reasons: { "1234": "broke down in 3 of 9 matches" }, reason: "Reliability." }] },
    propose_pick_comments: {
        use: "DRAFT pro / con / note comments on pick-list teams (set from_qualitative:true to summarize qualitative notes for all teams at once)",
        shows: "a draft card",
        tags: "pick list picklist picklists comments pros cons notes annotate summarize qualitative",
        example: ["add pros and cons for our top picks", { comments: [{ team: 254, kind: "pro", text: "climbs every match" }], reason: "From scouting notes." }],
        examples: [["summarize all qualitative notes and add them to the picklist", { from_qualitative: true, reason: "Adds qualitative summaries to each team on the pick list." }]]
    },
    selection_advice: { use: "live alliance selection: who is picked and best teams still available", shows: "table", tags: "selection alliance selection available picked who now next pick taken live", example: ["they took 254, who should we pick now?", {}] },
    pick_scenarios: { use: "first and second pick scenarios with expected alliance points", shows: "table", tags: "scenario scenarios first pick second pick alliance strength expected odds", example: ["what are our pick scenarios?", { n: 5 }] },
    list_disagreements: { use: "double-scouted entries that disagree", shows: "table", tags: "double scout disagreements disagree conflicting entries compare validation", example: ["which double-scouted entries disagree?", {}] },
    propose_disagreement_decisions: { use: "DRAFT decisions on double-scout disagreements", shows: "a draft card", tags: "resolve disagreements keep average both fine decide", example: ["resolve the disagreements", { decisions: [{ match: "Q12", team: 254, choice: "average", reason: "Both plausible." }], reason: "Averages close entries." }] },
    data_outliers: { use: "suspicious scouting entries (outliers, impossible values, mismatched official scores)", shows: "table", tags: "outlier outliers suspicious wrong typo impossible error mistakes bad data check accuracy", example: ["find suspicious entries", {}] },
    propose_entry_fixes: { use: "DRAFT corrections to submitted scouting entries (admins)", shows: "a draft card", tags: "fix correct correction typo entry entries edit value", example: ["fix Q14 team 254, cones should be 4", { fixes: [{ match: "Q14", team: 254, field: "cones", value: 4, reason: "Typed 40." }], reason: "Typo." }] },
    pit_gaps: { use: "teams with no pit scouting (or missing a pit field)", shows: "table", tags: "pit gaps missing pit not scouted photo pictures", example: ["which teams have no pit photo?", { field: "photo" }] },
    propose_event_post: { use: "DRAFT an Event Info post (updates, recap)", shows: "a draft card", tags: "event info post announce update recap end of day news", example: ["post that lunch moved to 12:30", { title: "Lunch moved", body: "Lunch is now at 12:30.", reason: "Schedule change." }] },
    propose_chat_message: { use: "DRAFT a team chat message", shows: "a draft card", tags: "chat message channel tell team announce", example: ["tell #scouting the assignments are up", { channel: "scouting", message: "Afternoon assignments are up.", reason: "Requested." }] },
    propose_notification: { use: "DRAFT a push notification to roles or people", shows: "a draft card", tags: "notify notification push alert send message scouts everyone private note", example: ["tell all scouts to come to the stands", { title: "Stands", message: "All scouts to the stands for playoffs.", roles: ["SCOUT"], reason: "Playoffs." }] },
    propose_scout_reminders: { use: "DRAFT reminders to scouts about their next assignment", shows: "a draft card", tags: "remind reminder nudge behind late scouts", example: ["nudge the scouts who are behind", { who: "behind", reason: "Unfinished entries." }] },
    propose_banner: { use: "DRAFT a site banner for the team", shows: "a draft card", tags: "banner site header warning notice", example: ["put up a banner that the form changed", { message: "The scouting form changed this morning.", type: "info", reason: "Form update." }] },
    propose_slack_post: { use: "DRAFT a Slack channel message", shows: "a draft card", tags: "slack post channel", example: ["post the schedule change in slack #scouting", { channel: "scouting", message: "Schedule moved 20 min.", reason: "Requested." }] },
    device_status: { use: "scouts' device battery, storage and uploads waiting", shows: "table", tags: "device devices battery charger storage upload offline tablet phone", example: ["whose tablet is low on battery?", {}] },
    event_readiness: { use: "pre-event readiness check", shows: "table", tags: "ready readiness prepared setup checklist before event config", example: ["are we ready for the event?", {}] },
    morning_brief: { use: "a morning brief document for today", shows: "document", tags: "morning brief today summary plan day overview", example: ["give me the morning brief", {}] },
    event_retrospective: { use: "event retrospective: how accurate our data was", shows: "document", tags: "retrospective retro review accuracy how did we do lessons", example: ["how accurate was our scouting this event?", {}] },
    propose_report: { use: "DRAFT a saved Custom Analytics report", shows: "a draft card", tags: "report dashboard custom analytics save charts page view analytics custom", example: ["save a report with average total points and auto vs teleop", { title: "Scoring", charts: [{ type: "bar", title: "Total points", metric: "total", top: 16 }], reason: "Requested." }] },
    propose_share_link: { use: "DRAFT a read-only share link to data", shows: "a draft card", tags: "share link send partners public url", example: ["make a link to our pit data for partners", { title: "Pit data", data: "pit_data", who: "public", days: 3, reason: "For alliance partners." }] },
    propose_schedule_import: { use: "DRAFT an import of a pasted match schedule", shows: "a draft card", tags: "import schedule paste practice matches pdf", example: ["import this schedule: ...", { text: "1 254 1678 118 148 971 6328", mode: "merge", reason: "Schedule from the pit board." }] },
    get_checklist: { use: "the team's drive-team / pre-match checklist template and match checklist notes", shows: "table", tags: "checklist pre-match prematch pre match check drive team audit review items", example: ["audit our pre-match checklist", {}] },
    get_shifts: { use: "saved scouting shifts and who sits at each seat", shows: "table", tags: "shifts shift schedule seats morning afternoon rotation", example: ["show our scouting shifts", {}] },
    get_pit_groups: { use: "saved pit scouting groups and members", shows: "table", tags: "pit groups pit scouting teams members", example: ["show our pit scouting groups", {}] },
    get_battery_plan: { use: "the team's Battery Tracker inventory and pinned match batteries", shows: "table", tags: "battery batteries batterys status level inventory pinned rotation", example: ["show our battery plan", {}] },
    get_match_plan: { use: "saved written match plans for this event", shows: "table", tags: "match plan plans written notes strategy saved", example: ["show our saved match plans", {}] },
    list_events: { use: "all available events for this season and which one is active", shows: "table", tags: "events list all events older previous past switch event", example: ["what events do we have data for?", {}] },
    load_event: { use: "switch to another or older event by code or name so tools can read its data", shows: "nothing", tags: "load switch other older previous past event 2026", example: ["load event 2026moks", { event: "2026moks" }] },
    audit_notes: { use: "find short, blank, or low-quality scout notes and show which scouts wrote them (with a report)", shows: "table and document", tags: "low quality short brief lazy notes qualitative scout who wrote audit bad notes detail", example: ["find low quality scout notes and show who wrote them", { document: true }] },
    scratchpad: { use: "private scratchpad for exact math, match totals, averages, and verifying facts before answering or drafting", shows: "nothing (internal)", tags: "math calculate sum total average difference margin compare verify scratchpad think plan", example: ["check alliance score sum", { notes: "Verify red alliance sum", calculations: [{ label: "Red total", expression: "42.5 + 31.2 + 18.0" }] }] },
    list_automations: { use: "list background agent automations and their schedules/triggers/status", shows: "table", tags: "automations background agent schedule triggers rules status", example: ["show our active automations", {}] },
    create_automation: { use: "create a scheduled or event-triggered background agent automation (approval or autonomous mode)", shows: "confirmation with /automations link", tags: "automate automation background schedule when new matches added trigger autonomous approval", example: ["when new matches are added, assign scouts to the new matches", { name: "Assign scouts to new matches", instruction: "Assign available scouts evenly to all newly added unassigned matches.", trigger_type: "new_matches", execution_mode: "approval" }] }
};
