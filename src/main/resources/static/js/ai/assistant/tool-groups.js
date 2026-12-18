/**
 * Wire-level tool grouping. The assistant has ~100 internal tools, but providers (and the server) cap how many
 * function declarations one request may carry. Related tools are folded into one declaration with an `action`
 * enum naming the underlying tool; the tool call is unfolded back to the real tool before validation and execution,
 * so permissions, validation and runners never see group names.
 */
import { describeTool } from "./tool-calls.js";
import { toolSchema } from "./tool-schemas.js";
import { TOOLS } from "./tools.js";

export const MAX_TOOL_DECLARATIONS = 64;

/** group name -> [description, member tools]. Tools not listed here stay standalone declarations. */
export const TOOL_GROUPS = {
    ui_action: ["Drive the live web UI (after request_ui_control was granted).", ["ui_navigate", "ui_snapshot", "ui_click", "ui_type", "ui_select", "ui_wait"]],
    external_stats: ["Fetch EPA, OPR or XP statistics.", ["epa_data", "opr_data", "xp_data"]],
    event_lists: ["List whole-event data: matches, teams, rankings, projected rankings, match predictions.", ["all_matches", "all_teams", "current_rankings", "projected_rankings", "match_predictions"]],
    metric_chart: ["Metric comparisons and charts: compare, trend, scatter, stacked breakdown, radar, distribution.", ["compare_metrics", "metric_trend", "scatter", "stacked_breakdown", "team_radar", "score_distribution"]],
    metric_stats: ["Metric statistics: summaries, percentiles, metric list, consistency, recent form, outliers.", ["metric_summary", "team_percentiles", "list_metrics", "consistency", "recent_form", "data_outliers"]],
    team_analysis: ["Team analysis: all-team comparison, match by match, schedule, head to head, alliance builder, pick candidates.", ["compare_all_teams", "match_by_match", "team_schedule", "head_to_head", "alliance_builder", "pick_candidates"]],
    create_document: ["Create a document: strategy brief, alliance sheet, team dossier, retrospective, morning brief.", ["create_strategy_brief", "create_alliance_sheet", "create_team_dossier", "event_retrospective", "morning_brief"]],
    notes_reports: ["Notes and report analysis: summarize/audit notes, qualitative and pit overviews, match reports, pit gaps.", ["summarize_notes", "qualitative_overview", "pit_overview", "match_reports", "audit_notes", "pit_gaps"]],
    alliance_selection: ["Alliance selection helpers: advice, pick scenarios, scout disagreements.", ["selection_advice", "pick_scenarios", "list_disagreements"]],
    event_status: ["Event status: scouting coverage, device status, readiness.", ["scouting_coverage", "device_status", "event_readiness"]],
    get_plan: ["Read an existing plan: checklist, shifts, pit groups, battery plan, match plan.", ["get_checklist", "get_shifts", "get_pit_groups", "get_battery_plan", "get_match_plan"]],
    automations: ["List or create automations.", ["list_automations", "create_automation"]],
    propose_scouting: ["Draft scouting changes for review: assignments, rebalance, conflict fixes, double scouting, shifts, pit groups, scout reminders.", ["propose_assignments", "propose_rebalance", "propose_conflict_fixes", "propose_double_scouting", "propose_shifts", "propose_pit_groups", "propose_scout_reminders"]],
    propose_event_plan: ["Draft event plans for review: match plan, checklist, battery plan, schedule import.", ["propose_match_plan", "propose_checklist", "propose_battery_plan", "propose_schedule_import"]],
    propose_picks: ["Draft alliance-selection changes for review: pick list, do-not-pick, pick comments, disagreement decisions.", ["propose_pick_list", "propose_do_not_pick", "propose_pick_comments", "propose_disagreement_decisions"]],
    propose_comms: ["Draft communications for review: event post, chat message, notification, banner, Slack post.", ["propose_event_post", "propose_chat_message", "propose_notification", "propose_banner", "propose_slack_post"]],
    propose_data: ["Draft data changes for review: entry fixes, reports, share links.", ["propose_entry_fixes", "propose_report", "propose_share_link"]]
};

const MEMBER_TO_GROUP = new Map();
Object.entries(TOOL_GROUPS).forEach(([group, [, members]]) => members.forEach((m) => MEMBER_TO_GROUP.set(m, group)));

function groupDeclaration(group, members) {
    const properties = {};
    const lines = [];
    members.forEach((name) => {
        lines.push(`- ${name}: ${describeTool(name) || name}`);
        const schema = toolSchema(name) || {};
        Object.entries(schema.properties || {}).forEach(([p, s]) => { if (!properties[p]) properties[p] = s; });
    });
    delete properties.action;
    return {
        name: group,
        description: `${TOOL_GROUPS[group][0]} Set "action" to one of the tools below and pass that tool's own arguments.\n${lines.join("\n")}`,
        parameters: {
            type: "object",
            properties: { action: { type: "string", enum: members, description: "Which tool to run." }, ...properties },
            required: ["action"]
        }
    };
}

/** Function declarations for the allowed tools, folded so the count stays within the provider limit. */
export function groupedDeclarations(allowed, limit = MAX_TOOL_DECLARATIONS) {
    const names = allowed.filter((n) => TOOLS[n]);
    const present = new Map();
    names.forEach((n) => {
        const g = MEMBER_TO_GROUP.get(n);
        if (g) { if (!present.has(g)) present.set(g, []); present.get(g).push(n); }
    });
    const decls = [];
    const emitted = new Set();
    names.forEach((n) => {
        const g = MEMBER_TO_GROUP.get(n);
        const members = g ? present.get(g) : null;
        if (!g || members.length < 2) {
            decls.push({ name: n, description: describeTool(n), parameters: toolSchema(n) });
        } else if (!emitted.has(g)) {
            emitted.add(g);
            decls.push(groupDeclaration(g, members));
        }
    });
    return decls.slice(0, limit);
}

/** Unfolds a group call ({name: group, args: {action, ...}}) to the real tool call; other calls pass through. */
export function unfoldToolCall(name, args) {
    const group = TOOL_GROUPS[name];
    if (!group) return { name, args: args || {}, error: null };
    const { action, ...rest } = args || {};
    if (!action || !group[1].includes(action)) {
        return { name, args: rest, error: `Set "action" to one of: ${group[1].join(", ")}.` };
    }
    return { name: action, args: rest, error: null };
}
