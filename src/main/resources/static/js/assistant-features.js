/**
 * What the Assistant Can Do (AGENT_ASSISTANT_PLAN, "Assistant Features page").
 * Drafting features come from /api/agent/kinds, so the page only lists what's on for the team and says whether the
 * signed-in user's role lets the assistant draft it for them. Answer-only features are the assistant's read tools.
 */
import { renderProposalPreview } from "./components/proposal-preview.js";

const t = (key, fallback) => (window.Obsidianscout && typeof Obsidianscout.t === "function" ? Obsidianscout.t(key, fallback) : fallback);
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ms = (name) => `<span class="agent-ms" aria-hidden="true">${name}</span>`;

const GROUPS = [
    { id: "ops", icon: "assignment_ind", label: () => t("af.group.ops", "Scouting operations") },
    { id: "picks", icon: "format_list_numbered", label: () => t("af.group.picks", "Alliance selection") },
    { id: "strategy", icon: "strategy", label: () => t("af.group.strategy", "Match strategy") },
    { id: "quality", icon: "verified", label: () => t("af.group.quality", "Data quality") },
    { id: "comms", icon: "campaign", label: () => t("af.group.comms", "Communication") },
    { id: "reports", icon: "summarize", label: () => t("af.group.reports", "Reports and setup") },
    { id: "teams", icon: "groups", label: () => t("af.group.teams", "Team analysis") },
    { id: "visual", icon: "monitoring", label: () => t("af.group.visual", "Charts, tables and documents") },
    { id: "notes", icon: "sticky_note_2", label: () => t("af.group.notes", "Notes and pit data") },
    { id: "help", icon: "help", label: () => t("af.group.help", "Help") }
];

/** Fallback group when a kind does not specify one. */
const KIND_GROUP = { assignments: "ops", "picklist.rank": "picks" };

/** Answer-only features: what the existing read tools do, in plain words. */
const READ_FEATURES = [
    { group: "ops", icon: "fact_check", name: () => t("af.f.coverage", "Scouting coverage"), body: () => t("af.f.coverage_b", "Which matches and robots have no scouting data yet, and how many entries each team has."),
        examples: ["Which matches are missing scouting data?", "How complete is our coverage today?"] },
    { group: "ops", icon: "groups_3", name: () => t("af.f.scouts", "Scout workload"), body: () => t("af.f.scouts_b", "Who is assigned to what, and who has the most matches in a row (with an External API model)."),
        examples: ["Who has the most assignments today?", "Does anyone have a long streak of matches?"] },
    { group: "ops", icon: "battery_alert", name: () => t("af.f.devices", "Scout devices"), body: () => t("af.f.devices_b", "Battery level, free storage and entries waiting to upload on scouts' devices."),
        examples: ["Whose tablet is low on battery?", "Any scouts with entries waiting to upload?"] },
    { group: "picks", icon: "star", name: () => t("af.f.pick", "Pick candidates"), body: () => t("af.f.pick_b", "The best picks for your alliance, with the numbers behind each one."),
        examples: ["Who should we pick second?", "Best defensive robots still available"] },
    { group: "picks", icon: "handshake", name: () => t("af.f.alliance", "Alliance builder"), body: () => t("af.f.alliance_b", "How a set of teams would do together, and against an opposing alliance."),
        examples: ["How would 254, 1678 and our team do together?"] },
    { group: "picks", icon: "live_help", name: () => t("af.f.selection", "Live selection advisor"), body: () => t("af.f.selection_b", "Tracks who has already been picked during alliance selection and recommends the best teams still available."),
        examples: ["They took 254, who should we pick now?"] },
    { group: "picks", icon: "alt_route", name: () => t("af.f.scenarios", "Pick scenarios"), body: () => t("af.f.scenarios_b", "First and second pick pairings with expected alliance points."),
        examples: ["What are our pick scenarios?"] },
    { group: "quality", icon: "troubleshoot", name: () => t("af.f.outliers", "Suspicious entries"), body: () => t("af.f.outliers_b", "Finds outlier scores and entries whose alliance total disagrees with the official match score."),
        examples: ["Find suspicious entries", "Which matches don't match the official score?"] },
    { group: "quality", icon: "compare", name: () => t("af.f.disagreements", "Double-scout disagreements"), body: () => t("af.f.disagreements_b", "Lists double-scouted matches where two scouts recorded different numbers."),
        examples: ["Which double-scouted entries disagree?"] },
    { group: "quality", icon: "photo_camera", name: () => t("af.f.pit_gaps", "Pit scouting gaps"), body: () => t("af.f.pit_gaps_b", "Finds teams at the event with no pit entry yet, or missing a specific pit field like a photo."),
        examples: ["Which teams have no pit photo?", "Who still needs pit scouting?"] },
    { group: "reports", icon: "checklist_rtl", name: () => t("af.f.readiness", "Event readiness"), body: () => t("af.f.readiness_b", "Pre-event check of your scouting form, schedule, assignments, devices and sync status."),
        examples: ["Are we ready for the event?"] },
    { group: "reports", icon: "wb_sunny", name: () => t("af.f.morning", "Morning brief"), body: () => t("af.f.morning_b", "A printable brief of our upcoming matches, partners, opponents, expected scores and scouts."),
        examples: ["Give me the morning brief"] },
    { group: "reports", icon: "history_edu", name: () => t("af.f.retro", "Event retrospective"), body: () => t("af.f.retro_b", "Reviews how accurately our scouted averages predicted match winners and compares against OPR."),
        examples: ["How accurate was our scouting this event?"] },
    { group: "reports", icon: "event", name: () => t("af.f.events", "Other events"), body: () => t("af.f.events_b", "Lists all events with saved data for the season and switches to past or other events on demand."),
        examples: ["What events do we have data for?", "Load event 2026moks and rank teams by xP"] },
    { group: "ops", icon: "web", name: () => t("af.f.ui_control", "Live Web UI Control"), body: () => t("af.f.ui_control_b", "Requests your permission to open ObsidianScout pages in a live side-by-side view, highlighting actions and pausing to ask questions."),
        examples: ["Use the web interface to inspect our match checklist", "Open the pick list page in the live UI"] },
    { group: "strategy", icon: "sports_score", name: () => t("af.f.preview", "Match preview"), body: () => t("af.f.preview_b", "Both alliances for a match, predicted score and what to watch for."),
        examples: ["Preview our next match", "Who wins qual 32?"] },
    { group: "strategy", icon: "description", name: () => t("af.f.brief", "Strategy brief"), body: () => t("af.f.brief_b", "A written plan for a match against named opponents, as a document you can copy."),
        examples: ["Write a strategy brief for our next match"] },
    { group: "teams", icon: "person_search", name: () => t("af.f.overview", "Team overview"), body: () => t("af.f.overview_b", "One team's averages, trend, consistency and notes."),
        examples: ["Tell me about 254", "How consistent is 1678?"] },
    { group: "teams", icon: "compare_arrows", name: () => t("af.f.compare", "Compare teams"), body: () => t("af.f.compare_b", "Side by side numbers for two to six teams, and head to head results."),
        examples: ["Compare 254 and 1678", "Who scores more in auto, 118 or 148?"] },
    { group: "teams", icon: "trending_up", name: () => t("af.f.form", "Rankings and form"), body: () => t("af.f.form_b", "Projected rankings, top teams by any metric, and who is improving."),
        examples: ["Top 10 teams by teleop points", "Who is on a hot streak?"] },
    { group: "visual", icon: "bar_chart", name: () => t("af.f.charts", "Charts"), body: () => t("af.f.charts_b", "Bar, line, scatter, radar and box charts of any metric."),
        examples: ["Chart auto points for the top 8 teams", "Scatter auto vs teleop"] },
    { group: "visual", icon: "table", name: () => t("af.f.tables", "Custom tables"), body: () => t("af.f.tables_b", "A table of the teams, matches and metrics you name, which you can then edit by asking."),
        examples: ["Table of climb rate and endgame points for all teams"] },
    { group: "visual", icon: "article", name: () => t("af.f.docs", "Documents"), body: () => t("af.f.docs_b", "Team dossiers, alliance sheets and reports you can copy or download."),
        examples: ["Make a dossier for 254", "Alliance sheet for our playoff alliance"] },
    { group: "notes", icon: "search", name: () => t("af.f.notes", "Search notes"), body: () => t("af.f.notes_b", "Find what scouts wrote about a team or a topic, and summaries of the notes."),
        examples: ["What did scouts say about 254's intake?", "Which robots broke down?"] },
    { group: "notes", icon: "build", name: () => t("af.f.pit", "Pit data"), body: () => t("af.f.pit_b", "Drivetrains, mechanisms and anything else from pit scouting."),
        examples: ["Which teams have swerve?", "Pit notes for 1678"] },
    { group: "help", icon: "menu_book", name: () => t("af.f.help", "How-to help"), body: () => t("af.f.help_b", "How to use ObsidianScout pages and features, from the built-in docs."),
        examples: ["How do I set up double scouting?", "What can you do?"] }
];

/** Static example drafts for "See an example" (no real data). */
const SAMPLES = {
    assignments: {
        summary: "Adds 4 assignments, reassigns 1 across 2 matches",
        counts: { added: 4, changed: 1 },
        warnings: [{ level: "warn", text: "Q13 Blue 1 (team 3310) would have 2 scouts: Jordan and Riley.", ref: "demo_qm13" }],
        view: "assignment_grid",
        data: {
            matches: [
                { matchKey: "demo_qm12", label: "Q12", played: false, cells: [
                    { seat: "R1", team: 254, alliance: "RED", scouts: [{ name: "Avery", change: "add" }] },
                    { seat: "R2", team: 1678, alliance: "RED", scouts: [{ name: "Sam", change: "change", from: "Alex" }] },
                    { seat: "R3", team: 118, alliance: "RED", scouts: [{ name: "Casey", change: "same" }] },
                    { seat: "B1", team: 3310, alliance: "BLUE", scouts: [{ name: "Jordan", change: "add" }] },
                    { seat: "B2", team: 148, alliance: "BLUE", scouts: [{ name: "Morgan", change: "same" }] },
                    { seat: "B3", team: 2056, alliance: "BLUE", scouts: [] }
                ] },
                { matchKey: "demo_qm13", label: "Q13", played: false, cells: [
                    { seat: "R1", team: 971, alliance: "RED", scouts: [{ name: "Avery", change: "add" }] },
                    { seat: "R2", team: 4414, alliance: "RED", scouts: [{ name: "Casey", change: "same" }] },
                    { seat: "R3", team: 1323, alliance: "RED", scouts: [{ name: "Sam", change: "same" }] },
                    { seat: "B1", team: 3310, alliance: "BLUE", scouts: [{ name: "Jordan", change: "same" }, { name: "Riley", change: "add" }] },
                    { seat: "B2", team: 6328, alliance: "BLUE", scouts: [{ name: "Morgan", change: "same" }] },
                    { seat: "B3", team: 195, alliance: "BLUE", scouts: [{ name: "Alex", change: "remove" }] }
                ] }
            ],
            others: [],
            load: [
                { name: "Avery", before: 6, after: 8, streak: 4 },
                { name: "Sam", before: 9, after: 10, streak: 3 },
                { name: "Alex", before: 11, after: 9, streak: 2 }
            ]
        }
    },
    "picklist.rank": {
        summary: "Moves 3 teams, puts 1 on Do Not Pick",
        counts: { changed: 3, added: 1 },
        warnings: [],
        view: "ranked_list_diff",
        data: {
            current: [{ team: 1678, rank: 1 }, { team: 118, rank: 2 }, { team: 3310, rank: 3 }, { team: 148, rank: 4 }],
            proposed: [
                { team: 118, rank: 1, from: 2, reason: "Most consistent endgame: climbed in 11 of 12 matches." },
                { team: 1678, rank: 2, from: 1, reason: "Higher average, but two breakdowns in the last four matches." },
                { team: 148, rank: 3, from: 4, reason: "Strong defense against our likely playoff opponents." },
                { team: 3310, rank: 4, from: 3 }
            ],
            dnpAdd: [{ team: 9999, reason: "Lost communication in 4 matches." }],
            dnpRemove: [],
            dropped: []
        }
    },
    "assignments.shifts": {
        summary: "Adds 2 shifts across 1 day",
        counts: { added: 2 },
        warnings: [],
        view: "schedule_timeline",
        data: {
            days: [
                {
                    day: "2026-03-14",
                    blocks: [
                        {
                            title: "Morning",
                            start: "08:30",
                            end: "12:00",
                            change: "add",
                            rows: [
                                { label: "Red 1", value: "Avery" },
                                { label: "Red 2", value: "Sam" },
                                { label: "Blue 1", value: "Jordan" }
                            ]
                        },
                        {
                            title: "Afternoon",
                            start: "13:00",
                            end: "17:00",
                            change: "add",
                            rows: [
                                { label: "Red 1", value: "Casey" },
                                { label: "Red 2", value: "Morgan" },
                                { label: "Blue 1", value: "Riley" }
                            ]
                        }
                    ]
                }
            ]
        }
    },
    "match_plan.notes": {
        summary: "Updates written plan for Q14",
        counts: { changed: 1 },
        warnings: [],
        view: "document",
        data: {
            docs: [
                {
                    target: "Match Planning",
                    heading: "Q14",
                    format: "markdown",
                    meta: [{ label: "Match", value: "Q14" }],
                    before: "## Roles\n- Focus on mid-field cycling.\n- Watch 1678 in auto.",
                    after: "## Roles\n- **254**: primary cycle scorer on the far side.\n- **1678**: clear auto path, then feed.\n\n## Defense\n- Slow down 118 during teleop.\n\n## Endgame\n- Early climb at 20s remaining."
                }
            ]
        }
    },
    "checklist.update": {
        summary: "Adds 1 checklist item, edits 1, removes 1 and updates match notes for Q14",
        counts: { added: 1, changed: 2, removed: 1 },
        warnings: [],
        view: "checklist_diff",
        data: {
            lists: [
                {
                    title: "Pre-Match",
                    items: [
                        { text: "Verify radio status LED", priority: "critical", change: "add" },
                        { text: "Check intake roller tension", from: "Check intake", priority: "high", fromPriority: "normal", change: "change" },
                        { text: "Old bumper tape check", priority: "low", change: "remove" },
                        { text: "Wipe bumpers", priority: "normal", change: "same" }
                    ]
                }
            ],
            notes: {
                label: "Q14",
                before: "Standard pre-match check.",
                after: "Check intake roller tension and radio LED before queuing for Q14."
            }
        }
    },
    "battery.plan": {
        summary: "Pins 2 batteries for upcoming matches",
        counts: { changed: 2 },
        warnings: [],
        view: "checklist_diff",
        data: {
            batteries: [
                { match: "Q14", before: "Automatic rotation", after: "Battery 7 (100%)", change: "change" },
                { match: "Q18", before: "Battery 4", after: "Battery 9 (98%)", change: "change" }
            ]
        }
    },
    "double_scout.resolve": {
        summary: "Resolves 2 double-scout disagreements",
        counts: { changed: 2 },
        warnings: [],
        view: "field_table",
        data: {
            rows: [
                { group: "Q12 · Team 254", field: "Resolution", before: "Sam: 18 pts / Alex: 22 pts", after: "Average (20 pts)", reason: "Both counts plausible; average matches official alliance score.", change: "change" },
                { group: "Q15 · Team 1678", field: "Resolution", before: "Casey: 12 pts / Riley: 32 pts", after: "Keep Casey (12 pts)", reason: "Riley had an extra 20 pts from an adjacent robot.", change: "change" }
            ]
        }
    },
    "entries.correct": {
        summary: "Corrects 1 field on Q14 Team 254",
        counts: { changed: 1 },
        warnings: [],
        view: "field_table",
        data: {
            rows: [
                { group: "Q14 · Team 254 (Sam)", field: "Auto game pieces", before: "40", after: "4", reason: "Typo: 40 exceeds the match total.", change: "change" }
            ]
        }
    },
    "event_info.post": {
        summary: "Creates an Event Info post",
        counts: { added: 1 },
        warnings: [],
        view: "document",
        data: {
            docs: [
                {
                    target: "Event Info",
                    heading: "Lunch moved to 12:30",
                    format: "markdown",
                    meta: [{ label: "Pinned", value: "Yes" }],
                    after: "Qualification matches are running 15 minutes behind.\n\n- **Lunch**: 12:30 in the team pit area.\n- **Afternoon shift**: starts at 13:15."
                }
            ]
        }
    },
    "notify.push": {
        summary: "Sends a push notification to 6 scouts",
        counts: { added: 6 },
        warnings: [],
        view: "notification",
        data: {
            channel: "ObsidianScout Push",
            title: "Playoff scouting starts in 15 min",
            body: "All scouts please head to the stands for playoff assignments.",
            url: "/assignments",
            count: 6,
            recipients: [
                { name: "Avery", detail: "SCOUT" },
                { name: "Sam", detail: "SCOUT" },
                { name: "Casey", detail: "SCOUT" },
                { name: "Jordan", detail: "SCOUT" },
                { name: "Morgan", detail: "SCOUT" },
                { name: "Riley", detail: "SCOUT" }
            ]
        }
    },
    pit_groups: {
        summary: "Adds 2 pit scouting groups",
        counts: { added: 2 },
        warnings: [],
        view: "field_table",
        data: {
            rows: [
                { group: "Pit Group A", label: "3 members", field: "Members", after: "Avery, Jordan, Sam", change: "add" },
                { group: "Pit Group B", label: "3 members", field: "Members", after: "Casey, Morgan, Riley", change: "add" }
            ]
        }
    },
    "picklist.comments": {
        summary: "Adds 3 comments on 2 teams",
        counts: { added: 3 },
        warnings: [],
        view: "field_table",
        data: {
            rows: [
                { group: "Team 254 The Cheesy Poofs", field: "Pro", after: "Fastest 4-note auto and consistent deep climb.", change: "add" },
                { group: "Team 254 The Cheesy Poofs", field: "Note", after: "4 qual reports: Driver Rating 4.8.", change: "add" },
                { group: "Team 1678 Citrus Circuits", field: "Con", after: "Lost comms briefly in Q18.", change: "add" }
            ]
        }
    },
    "chat.post": {
        summary: "Posts a message to #scouting",
        counts: { added: 1 },
        warnings: [],
        view: "document",
        data: {
            docs: [
                {
                    target: "Team chat",
                    heading: "#scouting",
                    format: "markdown",
                    meta: [{ label: "From", value: "Drive Lead" }],
                    after: "Afternoon assignments are up. Please check your next match before heading to the stands."
                }
            ]
        }
    },
    "notify.scouts": {
        summary: "Reminds 2 scouts about their next assignment",
        counts: { added: 2 },
        warnings: [],
        view: "notification",
        data: {
            channel: "Push notification",
            title: "Scouting reminder",
            body: "You are scouting {next}. Please open the app before Q24.",
            count: 2,
            recipients: [
                { name: "Avery", detail: "Q24 · team 254" },
                { name: "Sam", detail: "Q24 · team 1678" }
            ]
        }
    },
    "banner.create": {
        summary: "Shows a info banner to team 5454",
        counts: { added: 1 },
        warnings: [],
        view: "document",
        data: {
            banner: "info",
            docs: [
                {
                    target: "Team banner",
                    heading: "Scouting form updated this morning",
                    format: "text",
                    meta: [{ label: "Type", value: "info" }, { label: "Can be dismissed", value: "Yes" }],
                    after: "Added a climb-speed field. Please sync your tablets before Q15."
                }
            ]
        }
    },
    "slack.post": {
        summary: "Posts a message to #scouting in Slack",
        counts: { added: 1 },
        warnings: [],
        view: "notification",
        data: {
            channel: "Slack #scouting",
            title: "ObsidianScout",
            body: "Qualification schedule is running 20 minutes behind; afternoon shift starts at 13:20.",
            count: 0,
            recipients: []
        }
    },
    "analytics.report": {
        summary: "Saves the report \"Scoring Overview\" with 2 charts",
        counts: { added: 2 },
        warnings: [],
        view: "field_table",
        data: {
            rows: [
                { group: "Scoring Overview", label: "bar", field: "Total points", after: "avg of total score by team, top 12", change: "add" },
                { group: "Scoring Overview", label: "scatter", field: "Auto vs Teleop", after: "avg of auto score with teleop score by team", change: "add" }
            ]
        }
    },
    "share.create": {
        summary: "Creates a link to your pit scouting data for 2026moks",
        counts: { added: 1 },
        warnings: [],
        view: "field_table",
        data: {
            rows: [
                { group: "Pit data for partners", field: "Data", after: "Pit scouting data", change: "add" },
                { group: "Pit data for partners", field: "Who can open it", after: "Your scouting alliance", change: "add" },
                { group: "Pit data for partners", field: "Expires", after: "After 3 days", change: "add" },
                { group: "Pit data for partners", field: "Private notes", after: "Hidden", change: "add" }
            ]
        }
    },
    "schedule.import": {
        summary: "Imports 2 matches: 1 new, 1 changed",
        counts: { added: 1, changed: 1 },
        warnings: [],
        view: "field_table",
        data: {
            rows: [
                { group: "P1", field: "Alliances", before: "Red 254, 1678, 118 · Blue 148, 971, 6328", after: "Red 254, 1678, 118 · Blue 148, 971, 2056", change: "change" },
                { group: "P2", field: "Alliances", after: "Red 3310, 4414, 1323 · Blue 195, 2486, 5454", change: "add" }
            ]
        }
    }
};

function waitForCommon() {
    return new Promise((resolve) => {
        if (window.Obsidianscout && window.Obsidianscout.requireAuth) return resolve();
        const timer = setInterval(() => {
            if (window.Obsidianscout && window.Obsidianscout.requireAuth) { clearInterval(timer); resolve(); }
        }, 30);
    });
}

const state = { filter: "all", query: "", kinds: [], external: null };

document.addEventListener("DOMContentLoaded", async () => {
    await waitForCommon();
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) return;
    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();

    const [kinds, ext] = await Promise.allSettled([
        Obsidianscout.request("/api/agent/kinds", { noCache: true }),
        Obsidianscout.request("/api/local-ai/external", { noCache: true })
    ]);
    state.kinds = kinds.status === "fulfilled" ? kinds.value : [];
    state.external = ext.status === "fulfilled" ? ext.value : null;

    const note = document.getElementById("af-model-note");
    if (state.external && state.external.configured) {
        note.innerHTML = `${ms("check_circle")} ${esc(t("af.model.ready", "Your External API ({provider}, {model}) is set up, so the assistant can draft changes for you.").replace("{provider}", state.external.providerLabel || state.external.provider).replace("{model}", state.external.model))}`;
    } else {
        note.innerHTML = `${ms("info")} ${esc(t("af.model.none", "Drafting changes needs an External API model (Gemini, OpenAI, Claude and others). Set one up in the assistant's model picker. Answer-only features work with the on-device models too."))}`;
    }

    document.getElementById("af-search").addEventListener("input", (e) => { state.query = e.target.value.trim().toLowerCase(); render(); });
    document.querySelectorAll(".af-chip[data-filter]").forEach((chip) => chip.addEventListener("click", () => {
        state.filter = chip.dataset.filter;
        document.querySelectorAll(".af-chip[data-filter]").forEach((c) => c.setAttribute("aria-pressed", String(c === chip)));
        render();
    }));
    const modal = document.getElementById("af-sample-modal");
    const close = () => Obsidianscout.hideModal(modal);
    document.getElementById("af-sample-close").addEventListener("click", close);
    modal.addEventListener("click", (e) => { if (e.target === modal) close(); }); // the dimmed area around the dialog
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && modal.classList.contains("show")) close(); });
    render();
});

function features() {
    const drafts = state.kinds.map((k) => ({
        type: "drafts", group: k.group || KIND_GROUP[k.id] || "ops", icon: k.icon, name: k.label, body: k.description,
        examples: k.examples || [], access: k.access, canDraft: k.canDraft, kind: k.id
    }));
    const reads = READ_FEATURES.map((f) => ({ type: "reads", group: f.group, icon: f.icon, name: f.name(), body: f.body(), examples: f.examples }));
    return [...drafts, ...reads];
}

function render() {
    const root = document.getElementById("af-catalog");
    const list = features()
        .filter((f) => state.filter === "all" || f.type === state.filter)
        .filter((f) => !state.query || `${f.name} ${f.body} ${f.examples.join(" ")}`.toLowerCase().includes(state.query));
    if (!list.length) {
        root.innerHTML = `<div class="agent-empty">${ms("search_off")}<p>${esc(t("af.none", "No features match."))}</p></div>`;
        return;
    }
    root.innerHTML = "";
    GROUPS.forEach((g) => {
        const items = list.filter((f) => f.group === g.id);
        if (!items.length) return;
        const section = document.createElement("section");
        section.className = "af-group";
        section.innerHTML = `<h2>${ms(g.icon)}${esc(g.label())}</h2><div class="af-grid"></div>`;
        const grid = section.querySelector(".af-grid");
        items.forEach((f) => grid.appendChild(card(f)));
        root.appendChild(section);
    });
}

function card(f) {
    const el = document.createElement("article");
    el.className = "af-card";
    const tags = [
        f.type === "drafts"
            ? `<span class="af-tag" data-type="drafts">${ms("edit_note")}${esc(t("af.tag.drafts", "Drafts for review"))}</span>`
            : `<span class="af-tag" data-type="reads">${ms("visibility")}${esc(t("af.tag.reads", "Answers only"))}</span>`,
        f.type === "drafts" ? `<span class="af-tag">${ms("cloud")}${esc(t("af.tag.external", "External API model"))}</span>` : "",
        f.type === "drafts" ? `<span class="af-tag">${ms("verified_user")}${esc(f.access)}</span>` : "",
        f.type === "drafts" && !f.canDraft ? `<span class="af-tag" data-type="locked">${ms("lock")}${esc(t("af.tag.locked", "Not available to your role"))}</span>` : ""
    ].join("");
    el.innerHTML = `
        <div class="af-card-head">${ms(esc(f.icon))}<div><h3>${esc(f.name)}</h3></div></div>
        <p>${esc(f.body)}</p>
        <div class="af-tags">${tags}</div>
        ${f.type === "drafts" && !f.canDraft ? `<p>${esc(t("af.locked_body", "The assistant acts with your access, so it can only draft this for people who can make the change themselves."))}</p>` : ""}
        <ul class="af-examples">${f.examples.map((ex) => `<li>${ms("chat_bubble_outline")}<span>${esc(ex)}</span></li>`).join("")}</ul>
        <div class="af-card-foot"></div>`;
    const foot = el.querySelector(".af-card-foot");
    if (f.kind && SAMPLES[f.kind]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn ghost btn-sm";
        b.innerHTML = `${ms("preview")}${esc(t("af.sample", "See an example"))}`;
        b.addEventListener("click", () => {
            document.getElementById("af-sample-title").textContent = f.name;
            const body = document.getElementById("af-sample-body");
            body.innerHTML = "";
            body.appendChild(renderProposalPreview(SAMPLES[f.kind], { compact: false }));
            Obsidianscout.showModal("af-sample-modal");
        });
        foot.appendChild(b);
    }
    return el;
}
