/**
 * Local AI assistant tools + orchestration - ObsidianScout
 *
 * The model never computes statistics. Questions are answered by:
 *   1. on Lite, a deterministic rule router (handles most common questions instantly); on the Gemma tiers, the model;
 *   2. the model picking read-only tools from a per-question shortlist: Gemma 4 through its native function calling
 *      (declarations in the chat template, tool_call / tool_response turns), other models with {"calls":[...]} JSON
 *      (grammar-constrained on WebLLM, one schema branch per tool);
 *   3. every call checked against that tool's schema and the event (teams, metrics, matches); an invalid call gets one
 *      repair turn with the exact problem instead of running on wrong arguments;
 *   4. JavaScript executing the tools against ai-data.js (tables + charts are built by code);
 *   5. the model writing a short answer grounded in the tool results, told exactly what is drawn above it;
 *   6. a guardrail flagging any number in the answer that does not appear in the tool results.
 *
 * Split into modules under ./assistant/: router, tools, tools-extra, tool-calls, tool-schemas, gemma-format, display,
 * prompts, briefs, verify, docs-guide, eval, shared.
 */

import { ACTION_TOOL_KINDS as BASE_ACTION_KINDS } from "./assistant/tools-actions.js";
import { AGENT_TOOL_KINDS } from "./assistant/tools-agent.js";
import { UI_TOOL_KINDS } from "./assistant/tools-ui.js";

const ACTION_TOOL_KINDS = { ...BASE_ACTION_KINDS, ...AGENT_TOOL_KINDS, ...UI_TOOL_KINDS };
import AI from "./local-ai.js";
import { briefFor } from "./assistant/briefs.js";
import { editSpec, isEditRequest, lastVisualSpec } from "./assistant/builder.js";
import { digestFacts, displayManifest, historyDisplayNote, normalizeChart } from "./assistant/display.js";
import { gemmaThought } from "./assistant/gemma-format.js";
import { answerSystemPrompt, displayReminder } from "./assistant/prompts.js";
import { hasIntent, ruleRoute } from "./assistant/router.js";
import { evaluate, t } from "./assistant/shared.js";
import { coerceArgsDetailed, describeTool, eventDigest, findEventInText, metricList, parseJsonLoose, parseToolCalls, questionEntities, routerSystemPrompt, routerTools, stepSchema } from "./assistant/tool-calls.js";
import { toolDeclarations, toolSchema, validateCall } from "./assistant/tool-schemas.js";
import { groupedDeclarations, unfoldToolCall } from "./assistant/tool-groups.js";
import { TOOLS } from "./assistant/tools.js";
import { cleanGraphRefusalText, unverifiedNumbers, verifyAndCorrectAnswer } from "./assistant/verify.js";
import { statboticsOn } from "../base/statbotics.js";

export { briefFor } from "./assistant/briefs.js";
export { editSpec, isEditRequest, lastVisualSpec, resolveColumn, specFromDisplay, specFromQuestion } from "./assistant/builder.js";
export { getDocGuide } from "./assistant/docs-guide.js";
export { displayManifest, digestFacts, historyDisplayNote, normalizeChart, toolTitle } from "./assistant/display.js";
export { ruleRoute } from "./assistant/router.js";
export { evaluate } from "./assistant/shared.js";
export { coerceArgs, coerceArgsDetailed, parseJsonLoose, parseToolCalls, questionEntities, selectTools } from "./assistant/tool-calls.js";
export { toolSchema, validateCall } from "./assistant/tool-schemas.js";
export { TOOLS } from "./assistant/tools.js";
export { unverifiedNumbers, cleanGraphRefusalText, correctLeaderClaims, correctTableClaims, stripMarkdownTables, verifyAndCorrectAnswer } from "./assistant/verify.js";

// Tools that draw a chart when the question asks for one ("graph ...") even if the model forgot chart:true.
const CHARTABLE = ["top_teams", "epa_data", "opr_data", "xp_data", "compare_teams", "team_overview", "projected_rankings", "match_preview",
    "pick_candidates", "current_rankings", "compare_all_teams", "compare_metrics", "make_table"];
// Same subject = same answer for these, whatever the other arguments say.
const SUBJECT_TOOLS = ["compare_teams", "team_overview", "match_preview", "summarize_notes", "projected_rankings", "team_schedule", "team_percentiles"];

const KIND_DEFAULT_TOOL = {
    assignments: "propose_assignments",
    "assignments.shifts": "propose_shifts",
    pit_groups: "propose_pit_groups",
    "match_plan.notes": "propose_match_plan",
    "checklist.update": "propose_checklist",
    "battery.plan": "propose_battery_plan",
    "picklist.rank": "propose_pick_list",
    "picklist.comments": "propose_pick_comments",
    "double_scout.resolve": "propose_disagreement_decisions",
    "entries.correct": "propose_entry_fixes",
    "event_info.post": "propose_event_post",
    "chat.post": "propose_chat_message",
    "notify.push": "propose_notification",
    "notify.scouts": "propose_scout_reminders",
    "banner.create": "propose_banner",
    "slack.post": "propose_slack_post",
    "analytics.report": "propose_report",
    "share.create": "propose_share_link",
    "schedule.import": "propose_schedule_import"
};

function looksLikeProposalEdit(question) {
    return /\b(?:make it|also|add|include|change|update|edit|fix|revise|regenerate|redraft|re-draft|try again|redo|instead|remove|drop|replace|put|yes|yeah|yep|sure|please do|do it|go ahead)\b/i.test(String(question || ""));
}

function isShortFollowUp(question) {
    const q = String(question || "").trim();
    if (!q || hasIntent(q, "greeting") || /\b(?:thanks?|thank you|bye|goodbye|ok(?:ay)?|cool|nice|got it)\b/i.test(q)) return false;
    if (q.split(/\s+/).length > 5) return false;
    return /\b(?:now|check|again|it|them|that|those|refresh|reload|recheck|retry|still|yet|update|show)\b/i.test(q);
}

function recentHistoryTools(history) {
    const out = [];
    (Array.isArray(history) ? history : []).slice(-4).forEach((h) => {
        (Array.isArray(h && h.display) ? h.display : []).forEach((d) => {
            if (d && d.tool) out.push(d.tool);
        });
    });
    return Array.from(new Set(out));
}

function recentHistoryQuestion(history) {
    const list = Array.isArray(history) ? history : [];
    for (let i = list.length - 1; i >= Math.max(0, list.length - 6); i--) {
        const h = list[i];
        if (h && h.role === "user" && typeof h.content === "string") {
            const c = h.content.trim();
            if (c && !isShortFollowUp(c)) return c;
        }
    }
    return "";
}

const RELATED_TOOLS = {
    get_checklist: ["propose_checklist"],
    get_battery_plan: ["propose_battery_plan"],
    get_match_plan: ["propose_match_plan"],
    get_shifts: ["propose_shifts"],
    get_pit_groups: ["propose_pit_groups"],
    list_disagreements: ["propose_disagreement_decisions"],
    data_outliers: ["propose_entry_fixes"]
};

function isFollowUpReference(question) {
    return isShortFollowUp(question) || /\b(?:this one|that one|the one|change it|update it|fix it|edit it|remove it|do it|try again|apply that)\b/i.test(String(question || ""));
}

function needsDataFetch(question, ctx, history) {
    const q = String(question || "").trim();
    if (!q || hasIntent(q, "greeting")) return false;
    if (ctx && ctx.uiControl && typeof ctx.uiControl.isActive === "function" && ctx.uiControl.isActive()) return true;
    const lp = lastProposalInHistory(history);
    if (lp && lp.proposal && lp.proposal.status === "applied" && lp.proposal.result && lp.proposal.result.link &&
        /\b(?:where|link|url|saved)\b/i.test(q) && !/\b(?:create|make|draft|new|another|update|edit|change)\b/i.test(q)) {
        return false;
    }
    if (isShortFollowUp(q) && Array.isArray(history) && history.length > 0) return true;
    if (hasIntent(q, "ui_control")) return true;
    const routed = ruleRoute(q, ctx, history);
    if (routed && routed.tool && routed.tool !== "capabilities_help") return true;
    if (/\b(?:xp|opr|epa|statbotics|auto|teleop|endgame|points|score|qual|qualitative|pit|scouting|data|rank|ranking|rankings|pick\s*list|picklist|graph|chart|plot|table|compare|coverage|matches?|checklist|check\s*list|batter(?:y|ies|ys)|match\s*plan|analytics|report|dashboard|banner|share|link|shifts?|pit\s*groups?|event)\b/i.test(q)) {
        return true;
    }
    const ents = questionEntities(ctx, q);
    return !!(ents.teams.length || ents.match || ents.range || ents.metrics.length);
}

function lastProposalInHistory(history) {
    const recent = (Array.isArray(history) ? history : []).slice(-8);
    for (let i = recent.length - 1; i >= 0; i--) {
        const display = recent[i] && recent[i].display;
        if (!Array.isArray(display)) continue;
        for (let j = display.length - 1; j >= 0; j--) {
            const d = display[j];
            if (d && d.proposal) {
                const tool = d.tool || KIND_DEFAULT_TOOL[d.proposal.kind] || null;
                if (tool) return { proposal: d.proposal, tool };
            }
        }
    }
    return null;
}

const msgChars = (m) => (m.content ? m.content.length : 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);

/**
 * Fits messages in maxChars. The system prompt and everything from `protectFrom` on (the latest question and this
 * question's tool turns) are kept; the oldest history turns are dropped first, whole; then the DATA section of the
 * system prompt is shortened.
 */
export function enforceMessageBudget(messages, maxChars = 5000, protectFrom = messages.length - 1) {
    const result = [...messages];
    let total = result.reduce((sum, m) => sum + msgChars(m), 0);
    let protect = protectFrom;
    while (total > maxChars && protect > 1) {
        const removed = result.splice(1, 1)[0];
        total -= msgChars(removed);
        protect--;
    }
    if (total > maxChars && result[0] && result[0].content) {
        const excess = total - maxChars;
        const sys = result[0].content;
        const dataIdx = sys.lastIndexOf("DATA:");
        if (dataIdx > 0) {
            const head = sys.slice(0, dataIdx + 5);
            const dataBody = sys.slice(dataIdx + 5);
            const keepLen = Math.max(200, dataBody.length - excess - 50);
            result[0] = { ...result[0], content: `${head}${dataBody.slice(0, keepLen)}\n(more data left out for space; the table on screen is complete)` };
        } else {
            result[0] = { ...result[0], content: sys.slice(0, Math.max(500, sys.length - excess)) + "..." };
        }
    }
    return result;
}

/** A history turn for the model: earlier replies carry a note of the tables/charts they showed. */
function historyMessage(h, maxChars) {
    const note = h.role === "assistant" ? historyDisplayNote(h.display) : "";
    const text = String(h.content || "").replace(/<thought>[\s\S]*?<\/thought>/gi, "").trim().slice(0, maxChars);
    return { role: h.role, content: note ? `${note}\n${text}` : text };
}

const looksLikeAttempt = (raw) => /[{[]/.test(raw) && !/"calls"\s*:\s*\[\s*\]/.test(raw) && !/"action"\s*:\s*"answer"/.test(raw);

/**
 * The model picks and runs tools. Returns nothing; results land in `results` through runTool.
 * Native (Gemma) turns are real tool_call / tool_response messages; JSON turns are flattened to text by the worker.
 */
async function modelRoute({ question, history, ctx, profile, allowed, results, runTool, signal, onEvent, reviseProposal = null }) {
    // Native tool calls only when the loaded engine really takes declarations; otherwise the tools are listed in the
    // prompt and the model replies in JSON, so a model is never routed without seeing any tools.
    const engine = typeof AI.getEngineStatus === "function" ? AI.getEngineStatus() : {};
    const native = profile.toolFormat === "gemma" && engine.nativeTools !== false;
    const maxCalls = Math.min(profile.agentMode ? 25 : 15, Math.max(1, profile.maxToolCalls || 15));
    const compact = (profile.contextTokens || 2048) <= 2048;
    onEvent({ type: "status", text: t("ai.status.planning", "Working out what data is needed...") });

    const onScreen = lastVisualSpec(history, ctx);
    // Teams the question names (by number or name, resolved in code).
    const named = questionEntities(ctx, question).teams.map((x) => x.number);
    // The previous chart / table is something to edit only when the question asks for an edit or names no teams of its
    // own; a question about new teams is a new request, so the old tool is neither forced into the shortlist nor
    // suggested ("compare 757 and Wildcard" after a metric-vs-metric chart must not redraw that chart).
    const editing = isEditRequest(question);
    const followsScreen = !!(onScreen && onScreen.tool && (editing || !named.length));
    // An edit ("make that a scatter plot", "add 254", "use xP instead") is applied to the on-screen spec in code and
    // offered as the suggested call, and the teams on screen must stay in the call (no all-teams redraw).
    const draft = followsScreen && editing ? editSpec(onScreen, question, ctx) : null;
    const screenTeams = followsScreen && onScreen.args && Array.isArray(onScreen.args.teams) ? onScreen.args.teams : [];
    const required = named.length >= 2 ? named : (editing && screenTeams.length >= 2 && !named.length ? screenTeams : []);
    const activeProposal = reviseProposal && reviseProposal.proposal
        ? { proposal: reviseProposal.proposal, tool: reviseProposal.tool || KIND_DEFAULT_TOOL[reviseProposal.proposal.kind] || null, instructions: reviseProposal.instructions || "" }
        : lastProposalInHistory(history);
    const proposalTools = [];
    if (activeProposal && activeProposal.tool && allowed.includes(activeProposal.tool)) {
        proposalTools.push(activeProposal.tool);
        if (["propose_assignments", "propose_shifts", "propose_pit_groups", "propose_notification", "propose_scout_reminders"].includes(activeProposal.tool) && allowed.includes("list_scouts")) {
            proposalTools.push("list_scouts");
        }
    }
    const shortFollow = isShortFollowUp(question) && Array.isArray(history) && history.length > 0;
    const followRef = isFollowUpReference(question) && Array.isArray(history) && history.length > 0;
    const priorQuestion = shortFollow ? recentHistoryQuestion(history) : "";
    const effectiveQuestion = priorQuestion ? `${question} ${priorQuestion}` : question;
    const recentTools = followRef ? recentHistoryTools(history) : [];
    const historyTools = recentTools.flatMap((n) => [n, ...(RELATED_TOOLS[n] || [])]).filter((n) => allowed.includes(n));
    const evHit = findEventInText(ctx, question);
    const otherEvent = evHit && evHit.eventKey !== String((ctx && ctx.eventKey) || "").toLowerCase() ? evHit.eventKey : null;
    const include = Array.from(new Set([
        ...(followsScreen ? [onScreen.tool, ...(draft && draft.changed ? [draft.tool] : [])] : []),
        ...proposalTools,
        ...historyTools,
        ...(otherEvent && allowed.includes("load_event") ? ["load_event"] : []),
        ...(profile.agentMode && allowed.includes("scratchpad") ? ["scratchpad"] : []),
        ...(profile.agentMode && allowed.includes("ask_user") ? ["ask_user"] : []),
        ...(ctx && ctx.uiControl && ctx.uiControl.isActive()
            ? ["ui_snapshot", "ui_click", "ui_type", "ui_select", "ui_navigate", "ui_wait", "ask_user", "close_ui_control"].filter((n) => allowed.includes(n))
            : [])
    ]));
    const limit = compact ? 6 : (profile.routerToolCount || 10);
    const offered = routerTools(ctx, allowed, effectiveQuestion, include, limit);
    const system = routerSystemPrompt(ctx, allowed, maxCalls, { compact, question: effectiveQuestion, include, native, limit });
    const tools = native ? toolDeclarations(offered, describeTool) : null;
    const jsonSchema = native ? null : stepSchema(offered, maxCalls);
    // The declarations are rendered into the prompt by the chat template, so they count against the same budget.
    const routerBudget = Math.max(1500, (profile.routerChars || 4000) - (tools ? JSON.stringify(tools).length : 0));

    const messages = [{ role: "system", content: system }];
    history.slice(-profile.historyTurns * 2).forEach((h) => messages.push(historyMessage(h, 250)));
    const questionIdx = messages.length;
    const uiActive = !!(ctx && ctx.uiControl && typeof ctx.uiControl.isActive === "function" && ctx.uiControl.isActive());
    let pending = native ? question : `Question: ${question}`;
    if (uiActive) {
        let liveSnap = null;
        try { liveSnap = await ctx.uiControl.snapshot(); } catch (_) {}
        pending += `\n\nLIVE WEB UI CONTROL IS CURRENTLY ACTIVE${liveSnap ? ` on ${liveSnap.path} ("${liveSnap.title}")` : ""}.`
            + (liveSnap ? `\nVisible interactive elements: ${JSON.stringify((liveSnap.elements || []).slice(0, 45))}` : "")
            + `\nYou HAVE user permission to control this ObsidianScout page right now. Use ui_click, ui_type, ui_select, ui_navigate, ui_snapshot, or ask_user to carry out the user's requestÃ¢â‚¬â€do NOT say you cannot control the web UI.`;
    }
    if (followsScreen) pending += `\n\nOn screen from the previous reply (context only; to change it, call the same tool with the complete new spec): ${JSON.stringify(onScreen)}`;
    if (draft && draft.changed) pending += `\nSuggested call (the on-screen spec with this change applied; use it unless the question asks for something else): ${JSON.stringify({ tool: draft.tool, args: draft.args })}`;
    if (otherEvent) pending += `\nThe user mentioned event "${otherEvent}" (currently loaded: "${(ctx && ctx.eventKey) || "unknown"}"). Call load_event(event: "${otherEvent}") first if you need data from ${otherEvent}.`;
    const wantsProposalEdit = !!(activeProposal && proposalTools.length && (reviseProposal || looksLikeProposalEdit(question)));
    if (activeProposal && proposalTools.length) {
        const p = activeProposal.proposal;
        const payloadSnippet = p.payload ? JSON.stringify(p.payload).slice(0, 800) : "{}";
        const canUpdateInPlace = p.status === "draft" || p.status === "pending";
        if (wantsProposalEdit && canUpdateInPlace && ctx && ctx.agent) {
            ctx.agent.updateTarget = { id: p.id, kind: p.kind };
        }
        if (reviseProposal && reviseProposal.proposal) {
            pending += `\n\nINLINE REVISION REQUEST for draft "${p.title}" (tool: ${activeProposal.tool}, kind: ${p.kind}, status: ${p.status}${p.reviewNote ? `, reviewer note: "${p.reviewNote}"` : ""}):\n` +
                `Previous payload: ${payloadSnippet}\n` +
                `User's requested changes: ${activeProposal.instructions || question}\n` +
                `Call ${activeProposal.tool} now with the complete revised arguments to ${canUpdateInPlace ? "update this existing draft in place" : "generate a fresh updated draft"}.`;
        } else if (["draft", "rejected", "failed", "pending", "expired", "applied"].includes(p.status)) {
            pending += `\n\nRecent draft in this conversation (tool: ${activeProposal.tool}, kind: ${p.kind}, status: ${p.status}${p.reviewNote ? `, reviewer note: "${p.reviewNote}"` : ""}): payload=${payloadSnippet}. ` +
                `If the user is confirming, asking to regenerate, fix, add to, or edit this draft, call ${activeProposal.tool} now with the complete updated arguments to ${canUpdateInPlace ? "update the existing draft in place" : "create a fresh updated draft"}.`;
        }
    }
    messages.push({ role: "user", content: pending });

    const subject = (a) => JSON.stringify((a && (a.teams || a.team || a.match)) ?? null);
    let callsLeft = maxCalls;
    let repairsLeft = 1;
    // Agent mode: one self-check per question. When the server's preview of a draft finds problems, the model sees
    // them and may send a corrected draft, which replaces the first one.
    let selfChecks = profile.agentMode ? 1 : 0;
    let steps = profile.maxRouterSteps || 3;
    for (let step = 0; step < steps && callsLeft > 0; step++) {
        if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
        const raw = await AI.generate(enforceMessageBudget(messages, routerBudget, questionIdx), {
            maxTokens: profile.maxRouterTokens || 500, temperature: 0, signal, raw: true,
            tools, thinking: native && !!profile.routerThinking, jsonSchema
        });
        const { calls, rejected } = parseToolCalls(raw, allowed, { withRejected: true });

        if (!calls.length && !rejected.length) {
            if (step === 0 && wantsProposalEdit && repairsLeft > 0) {
                repairsLeft--;
                steps++;
                messages.push({ role: "assistant", content: raw });
                messages.push({
                    role: "user",
                    content: native
                        ? `You CAN update the draft directly by calling ${activeProposal.tool}. Call ${activeProposal.tool} now with the complete revised arguments.`
                        : `You CAN update the draft directly by calling ${activeProposal.tool}. Do not reply {"calls":[]}; call ${activeProposal.tool} now with the complete revised arguments.`
                });
                continue;
            }
            if (step === 0 && results.length === 0 && repairsLeft > 0 && needsDataFetch(question, ctx, history)) {
                const hint = ruleRoute(question, ctx, history);
                const hintText = hint && hint.tool && offered.includes(hint.tool)
                    ? ` (for example, ${hint.tool} with ${JSON.stringify(hint.args || {})})`
                    : "";
                repairsLeft--;
                steps++;
                messages.push({ role: "assistant", content: raw });
                messages.push({
                    role: "user",
                    content: uiActive
                        ? (native
                            ? "Live Web UI Control is active right now. Call ui_click, ui_type, ui_select, ui_navigate, ui_snapshot, or ask_user to complete the user's request."
                            : 'Live Web UI Control is active right now. Do not reply {"calls":[]}; call ui_click, ui_type, ui_select, ui_navigate, ui_snapshot, or ask_user to complete the user\'s request.')
                        : (native
                            ? `You do not have the live event numbers yet. Call the tool(s) from your available tools${hintText} to fetch the data now.`
                            : `You do not have the live event numbers yet. Do not reply {"calls":[]}; call the appropriate tool(s) from [${offered.join(", ")}]${hintText} now.`)
                });
                continue;
            }
            // No call: the model is done (native: it wrote a sentence). A garbled JSON attempt gets one retry.
            if (!native && repairsLeft > 0 && looksLikeAttempt(raw)) {
                repairsLeft--;
                steps++;
                messages.push({ role: "assistant", content: raw });
                messages.push({ role: "user", content: 'That reply could not be read. Reply with JSON only: {"calls":[{"tool":"<name>","args":{...}}]} or {"calls":[]}.' });
                continue;
            }
            break;
        }

        const toolCalls = [];
        const toolMsgs = [];
        let executed = 0;
        let invalid = 0;
        let runtimeErrors = 0;
        const respond = (name, args, content) => {
            const id = `call_${step}_${toolCalls.length}`;
            toolCalls.push({ id, type: "function", function: { name, arguments: args && typeof args === "object" ? args : {} } });
            toolMsgs.push({ role: "tool", tool_call_id: id, name, content });
        };
        rejected.forEach((r) => {
            invalid++;
            respond(r.tool, {}, `ERROR: ${r.tool} was not run because ${r.reason}. Tools you can call: ${offered.join(", ")}.`);
        });
        // Named-teams guard: when the question names two or more teams and no call in this step (nor any earlier
        // result) includes any of them, the model has picked an event-wide tool by mistake; it gets one repair.
        const teamsIn = (a) => {
            const out = new Set();
            if (!a) return out;
            [a.team, ...(Array.isArray(a.teams) ? a.teams : []), ...(Array.isArray(a.opponents) ? a.opponents : [])].forEach((x) => { if (Number.isFinite(x)) out.add(x); });
            return out;
        };
        const cleanedCalls = calls.slice(0, callsLeft).map((call) => ({ call, ...coerceArgsDetailed(ctx, call.args) }));
        const covered = new Set([...results.flatMap((r) => [...teamsIn(r.args)]), ...cleanedCalls.flatMap((c) => [...teamsIn(c.args)])]);
        const missesNamed = required.length >= 2 && !required.some((n) => covered.has(n)) && repairsLeft > 0;
        for (const { call, args: cleaned, unknownTeams } of cleanedCalls) {
            const { args, errors } = validateCall(ctx, call.tool, cleaned, { unknownTeams });
            if (missesNamed && !errors.length) {
                errors.push(draft && draft.changed && !named.length
                    ? `This changes the ${onScreen.tool === "make_table" ? "table" : "chart"} on screen (teams ${required.join(", ")}), but this call drops those teams. Call ${draft.tool} with ${JSON.stringify(draft.args)}.`
                    : `The question is about teams ${required.join(", ")}, but this call does not include them. Call a tool that takes teams (compare_teams, make_table or make_chart) with teams: [${required.join(", ")}].`);
            }
            if (errors.length) {
                invalid++;
                onEvent({ type: "tool_rejected", name: call.tool, args: call.args, errors });
                respond(call.tool, call.args, `ERROR: not run. ${errors.join(" ")} Call ${call.tool} again with corrected arguments.`);
                continue;
            }
            const dup = results.some((r) => r.tool === call.tool &&
                (JSON.stringify(r.args) === JSON.stringify(args) || (SUBJECT_TOOLS.includes(r.tool) && subject(r.args) === subject(args))));
            if (dup) {
                respond(call.tool, args, "Already retrieved above; use that result.");
                continue;
            }
            const entry = await runTool(call.tool, args, { coerced: true });
            executed++;
            callsLeft--;
            if (entry && entry.facts && entry.facts.error) {
                runtimeErrors++;
                const params = TOOLS[call.tool] && TOOLS[call.tool].params;
                const paramHint = params && Object.keys(params).length
                    ? `\nParameters for ${call.tool}: ${Object.entries(params).map(([k, v]) => `${k} (${String(v).slice(0, 100)})`).join("; ")}.`
                    : "";
                respond(call.tool, args, `ERROR: ${entry.facts.error}${paramHint}`);
            } else {
                const shown = displayManifest([entry], ctx);
                let content = `SUCCESS${shown ? ` (shown to the user: ${shown.replace(/^\d+\.\s*/gm, "")})` : ""}\n${digestFacts([entry], profile.agentMode ? 3500 : 1000)}`;
                const check = selfChecks > 0 ? selfCheckNote(entry, call.tool) : "";
                if (check) {
                    selfChecks--;
                    steps++;
                    if (ctx.agent) ctx.agent.revise = entry.proposal.kind;
                    onEvent({ type: "status", text: t("agent.status.self_check", "Checking the draft...") });
                    content += check;
                }
                respond(call.tool, args, content);
            }
        }
        const thought = native ? gemmaThought(raw) : "";
        messages.push({ role: "assistant", content: "", tool_calls: toolCalls, ...(thought ? { reasoning: thought } : {}) });
        messages.push(...toolMsgs);
        if (!native && toolMsgs.length) {
            const last = toolMsgs[toolMsgs.length - 1];
            last.content += (runtimeErrors > 0 || invalid > 0)
                ? '\n\nA tool returned an error above. If you can fix the arguments or call a helper tool first, call it now; otherwise reply {"calls":[]} and explain the issue.'
                : '\n\nCall another tool only if the question still needs different data; otherwise reply {"calls":[]}.';
        }
        if (invalid && repairsLeft > 0) {
            // The repair turn does not use up a step: the model gets one chance to fix what was wrong.
            repairsLeft--;
            steps++;
            continue;
        }
        if (executed === 0) break;
    }
}

/**
 * Answers one question. onEvent receives:
 *   {type:'status', text} | {type:'tool', name, args, result} | {type:'tool_rejected', name, args, errors}
 *   | {type:'token', full} | {type:'done', text, unverified, results}
 * history items are {role, content, display?}; display is what an earlier reply showed (tables, charts, documents).
 */
/**
 * The tools a model may call. Drafting tools are offered to External API tiers only, and only for kinds the user's own
 * role may change (ctx.agent.kinds from /api/agent/kinds); the server checks the role again on every draft.
 */
export function allowedTools(ctx, profile) {
    const agent = (ctx && ctx.agent) || {};
    const draftable = new Set((agent.kinds || []).filter((k) => k.canDraft).map((k) => k.id));
    const agentOn = !!profile.actions && agent.mode !== false;
    // An app that can't drive its own screens still answers ask_user.
    const uiOn = !(ctx && ctx.uiControl && ctx.uiControl.askOnly);
    return Object.keys(TOOLS)
        .filter((name) => name !== "calculate" || profile.calculate)
        .filter((name) => name !== "ask_user" || agentOn)
        .filter((name) => !(name in ACTION_TOOL_KINDS) || (agentOn && [].concat(ACTION_TOOL_KINDS[name]).some((k) => (k === "__ui__" ? uiOn : draftable.has(k)))));
}

/**
 * Agent mode: tiers that can draft changes (profile.actions) get more steps and tool calls, so one request can read
 * what it needs, draft, check the draft and fix it. The header toggle (ctx.agent.mode === false) turns it off.
 */
export function agentProfile(ctx, profile) {
    const on = !!profile.actions && !(ctx && ctx.agent && ctx.agent.mode === false);
    if (!on) return profile;
    const uiActive = !!(ctx && ctx.uiControl && typeof ctx.uiControl.isActive === "function" && ctx.uiControl.isActive());
    return {
        ...profile,
        agentMode: true,
        maxToolCalls: Math.max(profile.maxToolCalls || 0, uiActive ? 30 : 25),
        maxRouterSteps: Math.max(profile.maxRouterSteps || 0, uiActive ? 20 : 12)
    };
}

/** The self-check note added to a draft's tool response when its server preview found problems. */
function selfCheckNote(entry, toolName) {
    if (!entry || !entry.proposal) return "";
    const problems = ((entry.proposal.preview && entry.proposal.preview.warnings) || []).filter((w) => w.level === "error" || w.level === "warn");
    if (!problems.length) return "";
    return `\n\nSELF-CHECK: the preview of this draft found: ${problems.slice(0, 8).map((w) => w.text).join(" | ")}. ` +
        `If changing the arguments fixes this, call ${toolName} again now with corrected arguments (the new draft replaces this one). ` +
        "If it is expected or cannot be fixed, do not call it again; mention it in your answer.";
}

async function callServerAgentTurnStream(payload, signal, onEvent) {
    if (typeof fetch !== "function" || (typeof window !== "undefined" && window.Obsidianscout && window.Obsidianscout.request && window.Obsidianscout.request.isMock)) {
        return window.Obsidianscout.request("/api/agent/turn", { method: "POST", json: payload, noCache: true, signal });
    }
    try {
        const res = await fetch("/api/agent/turn/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
            credentials: "same-origin",
            body: JSON.stringify(payload),
            signal
        });
        const ct = (res.headers && res.headers.get && res.headers.get("content-type")) || "";
        if (!res.ok || !res.body || !ct.includes("text/event-stream")) {
            return window.Obsidianscout.request("/api/agent/turn", { method: "POST", json: payload, noCache: true, signal });
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let accThought = "";
        let accText = "";
        let finalResp = null;

        const handleBlock = (block) => {
            let evName = "message";
            const dataLines = [];
            block.split(/\r?\n/).forEach((line) => {
                if (line.startsWith("event:")) evName = line.slice(6).trim();
                else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            });
            if (!dataLines.length) return;
            const rawData = dataLines.join("\n");
            let parsed = null;
            try { parsed = JSON.parse(rawData); } catch (_) { parsed = null; }
            if (evName === "thought" && parsed && parsed.delta) {
                accThought += parsed.delta;
                onEvent({ type: "thought", full: accThought, delta: parsed.delta });
            } else if (evName === "text" && parsed && parsed.delta) {
                accText += parsed.delta;
                onEvent({ type: "token", full: accText, delta: parsed.delta });
            } else if (evName === "status" && parsed && parsed.text) {
                onEvent({ type: "status", text: parsed.text });
            } else if (evName === "done" && parsed) {
                finalResp = parsed;
            } else if (evName === "error" && parsed && parsed.error) {
                throw new Error(parsed.error);
            }
        };

        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() || "";
            parts.forEach(handleBlock);
        }
        if (buffer.trim()) handleBlock(buffer);
        if (finalResp) return finalResp;
    } catch (err) {
        if (err && err.name === "AbortError") throw err;
        // Fallback to non-streaming /api/agent/turn if SSE fails or in unit-test mocks
    }
    return window.Obsidianscout.request("/api/agent/turn", { method: "POST", json: payload, noCache: true, signal });
}

/**
 * Server-side native function-calling loop for External API tiers (Gemini, OpenAI, Anthropic).
 * On-device models (Lite, Gemma 4 E2B/E4B) never use this path and stay 100% client-side.
 */
async function serverAgentAnswer({ question, history, ctx, profile, allowed, results, runTool, signal, onEvent, reviseProposal, noTools, isZachary }) {
    const toolDecls = noTools ? [] : groupedDeclarations(allowed);
    const turnMessages = history.slice(-(profile.historyTurns || 12) * 2).map((h) => historyMessage(h, 500));
    const onScreen = lastVisualSpec(history, ctx);
    const activeProposal = reviseProposal && reviseProposal.proposal
        ? { proposal: reviseProposal.proposal, tool: reviseProposal.tool || KIND_DEFAULT_TOOL[reviseProposal.proposal.kind] || null, instructions: reviseProposal.instructions || "" }
        : lastProposalInHistory(history);

    let userPrompt = question;
    if (onScreen && onScreen.tool) {
        userPrompt += `\n\n[Previous visual on screen: ${JSON.stringify(onScreen)}]`;
    }
    if (activeProposal && activeProposal.proposal) {
        const p = activeProposal.proposal;
        const payloadSnippet = p.payload ? JSON.stringify(p.payload).slice(0, 800) : "{}";
        const canUpdateInPlace = p.status === "draft" || p.status === "pending";
        if ((reviseProposal || looksLikeProposalEdit(question)) && canUpdateInPlace && ctx && ctx.agent) {
            ctx.agent.updateTarget = { id: p.id, kind: p.kind };
        }
        if (reviseProposal && reviseProposal.proposal) {
            userPrompt += `\n\n[INLINE REVISION REQUEST for "${p.title}" (tool: ${activeProposal.tool}, status: ${p.status}${p.reviewNote ? `, note: "${p.reviewNote}"` : ""}): payload=${payloadSnippet}. Requested changes: ${activeProposal.instructions || question}]`;
        } else {
            userPrompt += `\n\n[Recent proposal in conversation: "${p.title}" (tool: ${activeProposal.tool}, status: ${p.status}${p.reviewNote ? `, note: "${p.reviewNote}"` : ""}${p.result && p.result.link ? `, link: ${p.result.link}` : ""}), payload=${payloadSnippet}]`;
        }
    }
    turnMessages.push({ role: "user", content: userPrompt });

    let zacharyActive = isZachary;
    if (zacharyActive === undefined) {
        try { zacharyActive = (typeof window !== "undefined" && window.localStorage && window.localStorage.getItem("obsidianscout:tutorial_mode") === "zachary"); } catch (_) {}
    }

    let selfChecks = profile.agentMode ? 1 : 0;
    let finalResp = null;

    for (let step = 0; step < 20; step++) {
        const uiActiveNow = !!(ctx && ctx.uiControl && typeof ctx.uiControl.isActive === "function" && ctx.uiControl.isActive());
        const stepLimit = uiActiveNow ? 20 : 14;
        if (step >= stepLimit) break;
        if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
        onEvent({ type: "status", text: step === 0 ? t("ai.status.planning", "Working out what data is needed...") : t("ai.status.writing", "Thinking...") });

        const uiActive = uiActiveNow;
        let liveSnap = null;
        if (uiActive) {
            try { liveSnap = await ctx.uiControl.snapshot(); } catch (_) {}
        }
        const matches = Array.isArray(ctx && ctx.matches) ? ctx.matches : [];
        const unplayed = matches.filter((m) => !((m.redScore !== null && m.redScore !== undefined && m.redScore >= 0) || !!m.assumedPlayed)).length;
        const payload = {
            eventKey: (ctx && ctx.eventKey) || "",
            ourTeam: (ctx && ctx.ourTeam) || null,
            knownEvents: (Array.isArray(ctx && ctx.events) ? ctx.events : []).slice(0, 20).map((e) => (e && e.name ? `${e.eventKey} (${e.name})` : (e && e.eventKey))).filter(Boolean),
            scheduleSummary: `Schedule: ${matches.length} matches (${unplayed} unplayed).`,
            teamsSummary: `Teams at event: ${(ctx && ctx.stats && ctx.stats.size) || (ctx && ctx.teams && ctx.teams.size) || 0}.`,
            metrics: metricList(ctx, 60).split(/,\s*/).filter(Boolean),
            isZachary: !!zacharyActive,
            statboticsOn: statboticsOn(),
            agentMode: !!profile.agentMode,
            noTools: !!noTools || step === stepLimit - 1,
            manifest: displayManifest(results, ctx),
            pageContext: (ctx && ctx.pageContext) || "",
            uiControlAvailable: !(ctx && ctx.uiControl && ctx.uiControl.askOnly),
            appScreens: !!(ctx && ctx.uiControl && ctx.uiControl.appScreens),
            uiState: uiActive ? {
                active: true,
                path: (liveSnap && liveSnap.path) || "",
                title: (liveSnap && liveSnap.title) || "",
                headings: (liveSnap && Array.isArray(liveSnap.headings)) ? liveSnap.headings : [],
                elementsText: (liveSnap && liveSnap.elementsText) || "",
                elements: (liveSnap && Array.isArray(liveSnap.elements)) ? liveSnap.elements.slice(0, 20) : []
            } : { active: false },
            messages: turnMessages,
            tools: toolDecls
        };

        const resp = await callServerAgentTurnStream(payload, signal, onEvent);
        finalResp = resp;
        if (!resp || resp.status !== "tool_calls" || !Array.isArray(resp.toolCalls) || !resp.toolCalls.length) {
            break;
        }

        turnMessages.push({
            role: "assistant",
            content: resp.text || "",
            toolCalls: resp.toolCalls,
            rawParts: resp.rawParts || null
        });

        const toolResults = [];
        for (const wireCall of resp.toolCalls) {
            const unfolded = unfoldToolCall(wireCall.name, wireCall.args);
            const tc = { id: wireCall.id, name: unfolded.name, args: unfolded.args };
            const wireName = wireCall.name;
            if (unfolded.error || !allowed.includes(tc.name)) {
                const errors = [unfolded.error || `Tool ${tc.name} is not available.`];
                onEvent({ type: "tool_rejected", name: tc.name, args: tc.args || {}, errors });
                toolResults.push({ id: wireCall.id, name: wireName, content: `ERROR: not run. ${errors.join(" ")}`, isError: true });
                continue;
            }
            const { args: cleaned, unknownTeams } = coerceArgsDetailed(ctx, tc.args || {});
            const { args, errors } = validateCall(ctx, tc.name, cleaned, { unknownTeams });
            if (errors.length) {
                onEvent({ type: "tool_rejected", name: tc.name, args: tc.args || {}, errors });
                toolResults.push({ id: wireCall.id, name: wireName, content: `ERROR: not run. ${errors.join(" ")}`, isError: true });
                continue;
            }
            const entry = await runTool(tc.name, args, { coerced: true });
            if (entry && entry.facts && entry.facts.error) {
                toolResults.push({ id: wireCall.id, name: wireName, content: `ERROR: ${entry.facts.error}`, isError: true });
            } else {
                const shown = displayManifest([entry], ctx);
                let content;
                if (entry && entry.facts && entry.facts.snapshot && entry.facts.snapshot.elementsText) {
                    const f = entry.facts;
                    const flags = ["granted", "navigated", "clicked", "selected", "value", "waited_ms", "skipped", "target", "note"]
                        .filter((k) => f[k] !== undefined)
                        .map((k) => `${k}=${JSON.stringify(f[k])}`)
                        .join(", ");
                    const snapText = String(f.snapshot.elementsText || "").slice(0, 7000);
                    content = `SUCCESS${flags ? ` (${flags})` : ""}\n${snapText}`;
                } else {
                    content = `SUCCESS${shown ? ` (shown to the user: ${shown.replace(/^\d+\.\s*/gm, "")})` : ""}\n${digestFacts([entry], 3500)}`;
                }
                const check = selfChecks > 0 ? selfCheckNote(entry, wireName === tc.name ? tc.name : `${wireName} with action "${tc.name}"`) : "";
                if (check) {
                    selfChecks--;
                    if (ctx && ctx.agent) ctx.agent.revise = entry.proposal.kind;
                    onEvent({ type: "status", text: t("agent.status.self_check", "Checking the draft...") });
                    content += check;
                }
                toolResults.push({ id: wireCall.id, name: wireName, content, isError: false });
            }
        }
        turnMessages.push({ role: "tool", toolResults });
    }

    const rawText = (finalResp && finalResp.text) || "";
    const verification = verifyAndCorrectAnswer(rawText, results.length ? results : [{ facts: eventDigest(ctx), args: {} }], question, ctx);
    const thought = (finalResp && finalResp.thought && profile.visibleReasoning)
        ? `<thought>${finalResp.thought}</thought>\n\n`
        : "";
    const text = `${thought}${verification.text}`.trim();
    const unverified = verification.unverified || [];
    onEvent({ type: "done", text, unverified, results });
    return { text, results, unverified };
}

export async function answerQuestion({ question, history = [], ctx, tier, signal, onEvent = () => {}, route = null, isZachary = undefined, routeOnly = false, reviseProposal = null, noTools = false }) {
    const profile = agentProfile(ctx, AI.tierProfile(tier));
    const allowed = allowedTools(ctx, profile);
    if (ctx && ctx.agent) {
        ctx.agent.revise = null;
        ctx.agent.updateTarget = null;
    }
    const results = [];
    const engineStatus = typeof AI.getEngineStatus === "function" ? AI.getEngineStatus() : {};
    const native = profile.toolFormat === "gemma" && engineStatus.nativeTools !== false;

    const wantsChart = hasIntent(question, "chart");
    const isCompact = (profile.contextChars <= 3000);
    const runTool = async (name, args, { coerced = false } = {}) => {
        const tool = TOOLS[name];
        if (!tool) return { facts: { error: `Tool ${name} does not exist.` } };
        const toolArgs = coerced ? { ...args } : coerceArgsDetailed(ctx, args).args;
        if (wantsChart && toolArgs.chart === undefined && CHARTABLE.includes(name)) toolArgs.chart = true;
        onEvent({ type: "status", text: t("ai.status.tool", "Looking up data ({tool})...").replace("{tool}", name.replace(/_/g, " ")) });
        onEvent({ type: "tool_start", name, args: toolArgs });
        try {
            const result = await tool.run(ctx, toolArgs, { signal });
            const entry = { tool: name, args: toolArgs, ...result, chart: normalizeChart(result.chart) };
            results.push(entry);
            onEvent({ type: "tool", name, args: toolArgs, result: entry });
            return entry;
        } catch (err) {
            if (err && err.name === "AbortError") throw err;
            const errEntry = { tool: name, args: toolArgs, facts: { error: err.message } };
            results.push(errEntry);
            onEvent({ type: "tool", name, args: toolArgs, result: errEntry });
            return errEntry;
        }
    };

    if (tier && tier.isExternal && !route && !routeOnly && typeof window !== "undefined" && window.Obsidianscout && typeof window.Obsidianscout.request === "function") {
        return serverAgentAnswer({ question, history, ctx, profile, allowed, results, runTool, signal, onEvent, reviseProposal, noTools, isZachary });
    }

    // 1. Explicit programmatic route (suggestion chips), or the deterministic rule router on "router" tiers (Lite).
    let routed = route;
    if (!routed && !noTools && profile.toolMode === "router") {
        routed = ruleRoute(question, ctx, history);
    }
    if (!noTools && routed && routed.tool) {
        await runTool(routed.tool, routed.args);
    } else if (!noTools && profile.maxToolCalls > 0) {
        // 2. Model routing.
        await modelRoute({ question, history, ctx, profile, allowed, results, runTool, signal, onEvent, reviseProposal });
        if (results.length === 0 && !routeOnly && !hasIntent(question, "greeting")) {
            let fallback = ruleRoute(question, ctx, history);
            if ((!fallback || !fallback.tool) && isShortFollowUp(question) && history.length > 0) {
                const prior = recentHistoryQuestion(history);
                if (prior) fallback = ruleRoute(prior, ctx, history);
            }
            if (fallback && fallback.tool && fallback.tool !== "capabilities_help" && allowed.includes(fallback.tool)) {
                await runTool(fallback.tool, fallback.args);
            }
        }
    }
    // Routing only (the evaluation harness): the tools that ran, no answer.
    if (routeOnly) return { text: "", results, unverified: [] };

    // Artifacts the model wrote itself get the same number check as answers; flagged numbers are marked in the viewer.
    results.forEach((r) => {
        if (r.artifact && r.artifact.modelAuthored) {
            const others = results.filter((x) => x !== r && !(x.facts && x.facts.error));
            r.artifact.unverified = unverifiedNumbers(r.artifact.markdown || "", others, question, ctx);
        }
    });

    // A notes summary is already a finished answer.
    const finalTool = results.find((r) => r.final);
    if (finalTool && results.length === 1) {
        onEvent({ type: "done", text: finalTool.markdown, unverified: [], results });
        return { text: finalTool.markdown, results };
    }

    // 3a. Lite: answer with the code-built briefs (accurate by construction) rather than small-model prose.
    const briefs = results.map(briefFor).filter(Boolean);
    if (profile.codeAnswers && briefs.length) {
        const text = briefs.join("\n\n");
        onEvent({ type: "done", text, unverified: [], results });
        return { text, results, unverified: [] };
    }

    // 3b. Grounded answer. The facts get whatever room is left after the instructions, history and question.
    onEvent({ type: "status", text: t("ai.status.writing", "Writing answer...") });
    const budget = profile.contextChars || 4000;
    const manifest = displayManifest(results, ctx);
    const historyMsgs = history.slice(-profile.historyTurns * 2).map((h) => historyMessage(h, 300));
    let zacharyActive = isZachary;
    if (zacharyActive === undefined) {
        try { zacharyActive = (typeof window !== "undefined" && window.localStorage && window.localStorage.getItem("obsidianscout:tutorial_mode") === "zachary"); } catch (_) {}
    }
    // Gemma thinks in its own channel (shown as <thought>); other models are asked for a <thought> block in the prompt.
    const nativeThinking = native && !!profile.visibleReasoning && !!profile.answerThinking;
    const promptArgs = { ctx, profile, results, manifest, compact: isCompact, isZachary: !!zacharyActive, nativeThinking };
    const userTurn = question + displayReminder(results);
    const fixedChars = answerSystemPrompt({ ...promptArgs, facts: "" }).length
        + historyMsgs.reduce((sum, m) => sum + m.content.length, 0) + userTurn.length;
    const factsBudget = Math.max(700, budget - fixedChars - 60);
    let factsText;
    if (results.length) {
        const keyPoints = briefs.length ? `KEY POINTS (computed by code, exact):\n${briefs.join("\n")}`.slice(0, Math.floor(factsBudget * 0.4)) : "";
        factsText = [keyPoints, digestFacts(results, factsBudget - keyPoints.length - 2)].filter(Boolean).join("\n\n");
    } else {
        factsText = JSON.stringify(eventDigest(ctx));
    }
    const system = answerSystemPrompt({ ...promptArgs, facts: factsText });

    const messages = [{ role: "system", content: system }, ...historyMsgs, { role: "user", content: userTurn }];
    const hasVisual = results.some((r) => r.chart || r.table || r.artifact);
    const hasTable = results.some((r) => r.table && r.table.rows && r.table.rows.length);
    const rawText = await AI.generate(enforceMessageBudget(messages, budget), {
        maxTokens: profile.maxAnswerTokens,
        temperature: 0,
        signal,
        thinking: nativeThinking,
        onToken: (_d, full) => onEvent({ type: "token", full: cleanGraphRefusalText(full, hasVisual, hasTable) })
    });

    const verification = verifyAndCorrectAnswer(rawText, results.length ? results : [{ facts: eventDigest(ctx), args: {} }], question, ctx);
    const text = verification.text;
    const unverified = verification.unverified;

    onEvent({ type: "done", text, unverified, results });
    return { text, results, unverified };
}

const tools = { TOOLS, ruleRoute, answerQuestion, allowedTools, agentProfile, unverifiedNumbers, cleanGraphRefusalText, verifyAndCorrectAnswer, evaluate, parseJsonLoose, parseToolCalls };
export default tools;
