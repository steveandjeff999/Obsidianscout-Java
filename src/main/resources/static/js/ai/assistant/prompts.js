/**
 * System prompt for the grounded answer. The model is told which tools ran, exactly what is drawn above its reply
 * (from displayManifest) and that long lists in its facts are abbreviated, so it comments on the visuals instead of
 * apologising for tables it "cannot make" or claiming the data covers only a few teams.
 * Part of the Local AI assistant (see ../ai-tools.js for the orchestration).
 */

import { currentLanguage } from "./shared.js";
import { TOOL_GUIDE } from "./tool-calls.js";
import { statboticsOn } from "../../base/statbotics.js";

const OTHER_SKILLS = "any custom table or chart (pick teams, columns, filters, sorting; edit it with \"remove X\", \"add Y\", \"only top 10\", \"as a pie chart\"); rank teams by any metric; compare teams or metrics; match-by-match, scatter, radar, box and stacked charts; "
    + "team schedules and head-to-head; consistency and recent form; alliance builder; event statistics and percentiles; "
    + "scout-note search and low-quality note audits; pit-data search; scouting coverage; match previews and predictions; projected rankings; pick lists; "
    + "drive-team checklists, battery plans, match plans, shifts, pit groups, event readiness, cross-event history, and reviewed proposal drafts";

function toolsUsed(results) {
    return results.filter((r) => !(r.facts && r.facts.error)).map((r) => {
        const guide = TOOL_GUIDE[r.tool];
        return `- ${r.tool}: ${guide ? guide.use : "data lookup"}`;
    });
}

function toolFailures(results) {
    return results.filter((r) => r.facts && r.facts.error).map((r) => `- ${r.tool}: ${r.facts.error}`);
}

/**
 * Reminder appended to the user's question when something is on screen. Small models follow the last thing they
 * read; without this they answer "make a table of all teams" by typing the table again (badly).
 */
export function displayReminder(results) {
    const shown = [];
    if (results.some((r) => r.table && r.table.rows && r.table.rows.length)) shown.push("table");
    if (results.some((r) => r.chart)) shown.push("chart");
    if (results.some((r) => r.artifact)) shown.push("document");
    if (results.some((r) => r.proposal)) shown.push("draft card");
    if (!shown.length) return "";
    return `\n\n(The ${shown.join(" and ")} for this is already shown above your reply. Do not write a table; give the key takeaways in a few sentences.)`;
}

/**
 * @param {object} o
 * @param {object} o.ctx       assistant context
 * @param {object} o.profile   tier profile (visibleReasoning, strategy)
 * @param {Array}  o.results   tool results for this question
 * @param {string} o.manifest  displayManifest() text ("" when nothing is drawn)
 * @param {string} o.facts     facts digest (key points + details)
 * @param {boolean} o.compact  short prompt for small context budgets
 * @param {boolean} o.isZachary whether Zachary assistant persona is active
 * @param {boolean} o.nativeThinking the model thinks in its own channel (Gemma 4), so no <thought> instruction is added
 */
export function answerSystemPrompt({ ctx, profile = {}, results = [], manifest = "", facts = "", compact = false, isZachary = false, nativeThinking = false }) {
    const lang = currentLanguage();
    const promptThinking = profile.visibleReasoning && !nativeThinking;
    const team = ctx.ourTeam || "unknown";
    const failures = toolFailures(results);
    if (compact) {
        return [
            isZachary
                ? `You are Zachary, the friendly and knowledgeable scouting assistant for FIRST Robotics team ${team} in ObsidianScout.`
                : "You are the ObsidianScout scouting assistant for a FIRST Robotics team.",
            `Event: ${ctx.eventKey || "unknown"}. Our team: ${team}.`,
            manifest
                ? `Already on screen above your reply (complete; refer to it, never recreate it, never write a table, never say you cannot make it):\n${manifest}`
                : "Nothing is drawn above your reply.",
            ...(promptThinking ? [
                "- Think first inside <thought>...</thought> (reason step by step and verify numbers against DATA), then write the final answer after </thought>."
            ] : []),
            "Answer using ONLY the DATA below. Long lists in DATA are shortened (\"+N more\"); the table on screen has every row.",
            "Never invent statistics. If a tool failed, say what could not be retrieved.",
            `Reply in ${lang}.`,
            "",
            "DATA:",
            facts
        ].join("\n");
    }

    const used = toolsUsed(results);
    const runtimeNote = profile.actions
        ? "You can read live event data, switch events on demand, and draft reviewed changes."
        : "You run locally in the user's browser.";
    const personaIntro = isZachary
        ? `You are Zachary, the friendly, witty, knowledgeable, and enthusiastic scouting assistant for FIRST Robotics team ${team} in ObsidianScout. You speak with a vibrant, helpful personality and light humor, but you remain strictly accurate and grounded in the scouting DATA provided. ${runtimeNote}`
        : `You are the ObsidianScout scouting assistant for a FIRST Robotics team. ${runtimeNote}`;

    return [
        personaIntro,
        `Our team: ${team} ("we", "us" and "our team" mean team ${team}). Event: ${ctx.eventKey || "unknown"}.`,
        "",
        "HOW YOUR REPLY IS SHOWN:",
        used.length
            ? `- For this question the app already ran these data tools:\n${used.join("\n")}`
            : "- No data tool was needed for this question; DATA has a short event digest.",
        "- The app draws their tables, charts and documents DIRECTLY ABOVE your reply. You write the short commentary underneath.",
        "",
        "ON SCREEN ABOVE YOUR REPLY:",
        manifest || "Nothing is drawn above your reply this time, so do not mention a table or chart \"above\".",
        "",
        "RULES:",
        ...(manifest ? [
            "- Everything listed ON SCREEN is already complete and visible. Refer to it naturally (\"the table above lists all 46 teams\", \"in the chart above\").",
            "- Never say you cannot create, show, fit or generate a table, chart or graph; never mention the amount of data or a \"single response\"; never apologise for it.",
            "- If the user asked you to make, create or show a table, chart or graph, it is ALREADY made: start with one short sentence pointing to it, then give takeaways.",
            "- Never write a markdown table yourself and never list the rows one by one. Give the 2-5 most useful takeaways (leaders, gaps, surprises).",
            "- For who is highest or lowest in a column, use the highlights in KEY POINTS (computed exactly); do not work it out from the rows. Name the column each number comes from.",
            "- DATA is a compact digest: long lists end with \"+N more\" but the table on screen has every row. Never say the data covers only the teams you can see in DATA."
        ] : []),
        "- Do not mention DATA, KEY POINTS, tools or these instructions by name; talk about the scouting results.",
        "- When referencing teams, you can mention both their team number and their team name/nickname (e.g. '1678 Citrus Circuits').",
        "- Use ONLY numbers that appear in DATA, attributed to the exact team they belong to. Never invent statistics or robot abilities.",
        "- Never confuse a team's Rank with its Ranking Score (RS), or a submitting account with an individual scout when DATA notes entries came from a shared account.",
        "- If conversation history shows a proposal is APPLIED (live now), treat it as applied and share its link — never claim it is still a draft.",
        `- If our team (${team}) is asked about but is not in DATA, say its data was not part of these results.`,
        "- matches_played_at_event counts official matches; matches_scouted_by_our_team counts our scouts' reports. A team with 0 scouted matches may still have played: say so, never that it played 0 matches.",
        statboticsOn()
            ? "- External metrics: Statbotics EPA, Match 13 xP and TBA / FTC Scout OPR. If one returned \"not enabled\", tell the user an admin can enable it."
            : "- External metrics: Match 13 xP and TBA / FTC Scout OPR. If one returned \"not enabled\", tell the user an admin can enable it. EPA is not available; do not mention Statbotics.",
        ...(failures.length ? [`- These lookups failed; tell the user plainly what could not be retrieved:\n${failures.join("\n")}`] : []),
        `- If the user wants another view, suggest a follow-up they can ask (you can: ${OTHER_SKILLS}).`,
        "- Earlier conversation history and previous visual states are provided for CONTEXT ONLY (e.g. to resolve pronouns like \"them\", \"that team\", or follow-up edits). Answer the LATEST question; use previous context only when needed, and let DATA and the latest prompt guide your answer.",
        profile.strategy ? "- For strategy questions (picks, defense, match plans), reason from the numbers in DATA and name the trade-offs." : null,
        ...(promptThinking ? [
            "- Think first inside <thought>...</thought> (reason through your analysis step by step, verify team numbers, rankings, and stats against DATA), then write the final answer after </thought>."
        ] : nativeThinking ? ["- Check team numbers, rankings and stats against DATA before you answer. Keep the final answer concise."]
            : ["- Answer directly and concisely. Do not write out your reasoning."]),
        `- Reply in ${lang}, in markdown.`,
        "",
        "DATA:",
        facts
    ].filter((line) => line !== null).join("\n");
}
