/**
 * Next Match Toast Component - ObsidianScout
 * Shows a subtle floating toast pill when the signed-in scout has an upcoming assignment,
 * with a one-tap link into the pre-filled scouting form.
 *
 * Respects personal setting `obsidianscout:next_match_toast` ("enabled" | "disabled").
 * Never renders on any scouting form page or public/auth page.
 */

import { safeGetItem, safeSetItem } from '../base/storage.js';
import { request } from '../base/http.js';
import { isVisitorMode } from '../base/guest-mode.js';
import { resolveEventKey } from '../utilities/helpers.js';

export const NEXT_MATCH_TOAST_KEY = "obsidianscout:next_match_toast";
const DISMISSED_SESSION_KEY = "obsidianscout:next_match_toast_dismissed";
const LOCAL_DONE_KEY = "obsidianscout:assignments_local_done";

const EXCLUDED_PAGES = new Set([
    "scout",
    "pit-scout",
    "qual-scout",
    "prescout",
    "prescout-scout",
    "prescout-pit",
    "prescout-qual",
    "login",
    "index",
    "reset-password",
    "blocked",
    "404",
    "500",
    "503",
    "shared",
    "public-data",
    "contact"
]);

const COMP_LEVEL_RANK = {
    practice: 0, prac: 0, pr: 0, prc: 0, p: 0,
    qm: 1, q: 1, qual: 1, quals: 1, qualification: 1,
    qf: 2, quarterfinal: 2, quarterfinals: 2,
    sf: 3, semifinal: 3, semifinals: 3,
    f: 4, final: 4, finals: 4,
    ef: 5, einstein: 5,
    playoff: 6, playoffs: 6
};

let toastEl = null;
let currentAssignment = null;
let currentMatch = null;
let countdownTimer = null;
let initialized = false;

export function isNextMatchToastEnabled() {
    return safeGetItem(NEXT_MATCH_TOAST_KEY) !== "disabled";
}

export function setNextMatchToastEnabled(enabled) {
    safeSetItem(NEXT_MATCH_TOAST_KEY, enabled ? "enabled" : "disabled");
    if (!enabled) {
        removeToast();
    } else if (!isExcludedPage()) {
        refreshNextMatchToast();
    }
}

function getCurrentPage() {
    const bodyPage = (document.body && document.body.dataset && document.body.dataset.page) || "";
    if (bodyPage) return bodyPage.trim().toLowerCase();
    const path = (window.location && window.location.pathname) || "";
    return path.replace(/^\/+/, "").replace(/\.html$/i, "").toLowerCase();
}

function isExcludedPage() {
    if (isVisitorMode()) return true;
    const page = getCurrentPage();
    if (EXCLUDED_PAGES.has(page)) return true;
    if (/^(pit-|qual-|prescout)?scout\b/.test(page)) return true;
    if (page.startsWith("prescout")) return true;
    return false;
}

function readDismissedIds() {
    try {
        const parsed = JSON.parse(sessionStorage.getItem(DISMISSED_SESSION_KEY) || "[]");
        return new Set(Array.isArray(parsed) ? parsed : []);
    } catch (_) {
        return new Set();
    }
}

function dismissAssignmentId(id) {
    if (!id) return;
    try {
        const dismissed = readDismissedIds();
        dismissed.add(String(id));
        sessionStorage.setItem(DISMISSED_SESSION_KEY, JSON.stringify(Array.from(dismissed).slice(-50)));
    } catch (_) {}
}

function readLocalDone() {
    try {
        const parsed = JSON.parse(safeGetItem(LOCAL_DONE_KEY) || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
        return {};
    }
}

function norm(v) {
    return v == null ? "" : String(v).trim().toLowerCase();
}

function orderKey(item) {
    const key = norm(item.matchKey).split("_").pop() || "";
    const parsed = /^([a-z]+?)(\d+)(?:m(\d+))?$/.exec(key);
    const level = norm(item.compLevel || (parsed && parsed[1]) || "qm");
    const rank = COMP_LEVEL_RANK[level] ?? 7;
    const set = item.setNumber != null ? Number(item.setNumber) : (parsed && parsed[3] != null ? Number(parsed[2]) : 0);
    const match = item.matchNumber != null ? Number(item.matchNumber) : (parsed ? Number(parsed[3] != null ? parsed[3] : parsed[2]) : 0);
    return [rank, set || 0, match || 0];
}

function compareOrder(a, b) {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
}

function buildScoutUrl(a) {
    const params = new URLSearchParams();
    if (a.assignmentType === "MATCH") {
        if (a.matchKey) params.set("matchKey", a.matchKey);
        if (a.matchNumber) params.set("matchNumber", String(a.matchNumber));
        if (a.targetTeamNumber) params.set("targetTeamNumber", String(a.targetTeamNumber));
        return `/scout?${params.toString()}`;
    }
    if (a.assignmentType === "PIT") {
        if (a.targetTeamNumber) params.set("targetTeamNumber", String(a.targetTeamNumber));
        return `/pit-scout?${params.toString()}`;
    }
    if (a.assignmentType === "QUALITATIVE") {
        if (a.matchKey) params.set("matchKey", a.matchKey);
        if (a.matchNumber) params.set("matchNumber", String(a.matchNumber));
        if (a.targetAlliance) params.set("scope", a.targetAlliance);
        if (a.targetTeamNumber) params.set("targetTeamNumber", String(a.targetTeamNumber));
        return `/qual-scout?${params.toString()}`;
    }
    return "/scout";
}

function formatMatchLabel(a, match) {
    if (a.assignmentType === "PIT") {
        return a.targetTeamNumber ? `Pit · Team ${a.targetTeamNumber}` : "Pit Scout";
    }
    if (match && match.label) return String(match.label).trim();
    const key = norm(a.matchKey).split("_").pop() || "";
    const lvl = String(a.compLevel || (key.replace(/\d.*/, "")) || "qm").toLowerCase();
    const num = a.matchNumber || (match && match.matchNumber) || "";
    if (lvl === "qm" || lvl === "qual" || lvl === "q") return `Q${num}`;
    if (lvl === "sf") return `SF${num}`;
    if (lvl === "qf") return `QF${num}`;
    if (lvl === "f") return `F${num}`;
    return num ? `${lvl.toUpperCase()} ${num}` : "Next match";
}

function formatRelativeTime(match) {
    if (!match) return "";
    const epoch = match.predictedTime || match.scheduledTime || match.time || null;
    if (!epoch || typeof epoch !== "number") return "";
    const diffSec = Math.round(epoch - Date.now() / 1000);
    const absMin = Math.round(Math.abs(diffSec) / 60);
    if (Math.abs(diffSec) < 90) return "Starting soon";
    if (diffSec > 0) {
        if (absMin < 60) return `in ~${absMin}m`;
        const h = Math.floor(absMin / 60);
        const m = absMin % 60;
        return m ? `in ~${h}h ${m}m` : `in ~${h}h`;
    }
    if (absMin < 60) return `${absMin}m ago`;
    return "";
}

function escapeHtml(value) {
    return String(value == null ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function isMatchPlayed(m) {
    if (!m) return false;
    const scored = (s) => typeof s === "number" && s >= 0;
    return !!m.assumedPlayed || (m.actualTime != null && m.actualTime > 0) || (scored(m.redScore) && scored(m.blueScore));
}

function removeToast() {
    if (countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
    }
    if (toastEl) {
        toastEl.remove();
        toastEl = null;
    }
    currentAssignment = null;
    currentMatch = null;
}

function renderToast(a, match) {
    if (isExcludedPage() || !isNextMatchToastEnabled() || !a) {
        removeToast();
        return;
    }

    currentAssignment = a;
    currentMatch = match || null;

    if (!toastEl) {
        toastEl = document.createElement("aside");
        toastEl.className = "next-match-toast";
        toastEl.setAttribute("role", "status");
        toastEl.setAttribute("aria-live", "polite");
        document.body.appendChild(toastEl);
    }

    const allianceRaw = norm(a.allianceColor || a.targetAlliance);
    const allianceClass = allianceRaw === "red" ? "is-red" : (allianceRaw === "blue" ? "is-blue" : "");
    toastEl.className = `next-match-toast ${allianceClass}`.trim();

    const label = formatMatchLabel(a, match);
    const parts = [];
    if (a.assignmentType !== "PIT" && a.targetTeamNumber != null) parts.push(`Team ${a.targetTeamNumber}`);
    if (allianceRaw === "red" || allianceRaw === "blue") {
        parts.push(allianceRaw.charAt(0).toUpperCase() + allianceRaw.slice(1));
    }
    const detail = parts.join(" · ");
    const eta = formatRelativeTime(match);
    const scoutUrl = buildScoutUrl(a);
    const actionLabel = a.assignmentType === "PIT" ? "Pit Scout" : (a.assignmentType === "QUALITATIVE" ? "Qual Scout" : "Scout");

    toastEl.innerHTML = `
        <div class="nmt-indicator" aria-hidden="true"></div>
        <div class="nmt-body">
            <div class="nmt-kicker">
                <span>Up next</span>
                ${eta ? `<span class="nmt-eta" id="nmt-eta">${escapeHtml(eta)}</span>` : `<span class="nmt-eta" id="nmt-eta"></span>`}
            </div>
            <div class="nmt-title">${escapeHtml(label)}${detail ? ` <span class="nmt-detail">· ${escapeHtml(detail)}</span>` : ""}</div>
        </div>
        <div class="nmt-actions">
            <a class="nmt-btn-primary" href="${escapeHtml(scoutUrl)}">${escapeHtml(actionLabel)}</a>
            <button type="button" class="nmt-dismiss" title="Dismiss" aria-label="Dismiss next match reminder">
                <span class="material-symbols-outlined" aria-hidden="true">close</span>
            </button>
        </div>
    `;

    const dismissBtn = toastEl.querySelector(".nmt-dismiss");
    if (dismissBtn) {
        dismissBtn.addEventListener("click", () => {
            if (currentAssignment && currentAssignment.id != null) {
                dismissAssignmentId(currentAssignment.id);
            }
            removeToast();
        });
    }

    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = setInterval(() => {
        if (!toastEl || !currentMatch) return;
        const etaEl = toastEl.querySelector("#nmt-eta");
        if (etaEl) etaEl.textContent = formatRelativeTime(currentMatch);
    }, 30000);
}

export async function refreshNextMatchToast() {
    if (isExcludedPage() || !isNextMatchToastEnabled()) {
        removeToast();
        return;
    }

    try {
        // Only run when signed in
        const meRaw = safeGetItem("cache:/api/auth/me");
        if (!meRaw) return;

        let eventKey = "";
        try {
            const settingsRaw = safeGetItem("cache:/api/settings");
            if (settingsRaw) {
                const parsed = JSON.parse(settingsRaw);
                eventKey = resolveEventKey(parsed.settings || parsed);
            }
        } catch (_) {}

        if (!eventKey) {
            const settingsRes = await request("/api/settings").catch(() => null);
            const settings = settingsRes && (settingsRes.settings || settingsRes);
            eventKey = resolveEventKey(settings);
        }
        if (!eventKey) return;

        const [assignRes, matchesRes] = await Promise.all([
            request(`/api/assignments/my?eventKey=${encodeURIComponent(eventKey)}`, { background: true }).catch(() => []),
            request(`/api/matches?eventKey=${encodeURIComponent(eventKey)}`, { background: true }).catch(() => [])
        ]);

        const rawList = Array.isArray(assignRes) ? assignRes : ((assignRes && assignRes.assignments) || []);
        const matches = Array.isArray(matchesRes) ? matchesRes : ((matchesRes && matchesRes.matches) || []);
        const matchIndex = new Map();
        matches.forEach((m) => {
            if (m && m.matchKey) matchIndex.set(norm(m.matchKey), m);
        });

        const localDone = readLocalDone();
        const dismissed = readDismissedIds();

        const open = rawList.filter((a) => {
            if (!a) return false;
            if (norm(a.eventKey) && norm(a.eventKey) !== norm(eventKey)) return false;
            if (a.status === "COMPLETED" || a.status === "SKIPPED") return false;
            if (localDone[a.id]) return false;
            if (dismissed.has(String(a.id))) return false;
            return true;
        });

        if (!open.length) {
            removeToast();
            return;
        }

        // Prefer match & qualitative assignments over pit assignments
        const matchLike = open.filter((a) => a.assignmentType === "MATCH" || a.assignmentType === "QUALITATIVE");
        let chosen = null;
        let chosenMatch = null;

        if (matchLike.length) {
            matchLike.sort((x, y) => {
                const mx = x.matchKey ? matchIndex.get(norm(x.matchKey)) : null;
                const my = y.matchKey ? matchIndex.get(norm(y.matchKey)) : null;
                return compareOrder(orderKey(mx ? { ...x, ...mx } : x), orderKey(my ? { ...y, ...my } : y));
            });
            const unplayed = matchLike.find((a) => {
                const m = a.matchKey ? matchIndex.get(norm(a.matchKey)) : null;
                return !isMatchPlayed(m);
            });
            chosen = unplayed || matchLike[0];
            chosenMatch = chosen && chosen.matchKey ? matchIndex.get(norm(chosen.matchKey)) || null : null;
        } else {
            open.sort((x, y) => (Number(x.targetTeamNumber) || 0) - (Number(y.targetTeamNumber) || 0));
            chosen = open[0];
        }

        if (chosen) {
            renderToast(chosen, chosenMatch);
        } else {
            removeToast();
        }
    } catch (_) {
        // Silent failure: toast is a progressive enhancement
    }
}

export function initNextMatchToast() {
    if (initialized) return;
    initialized = true;

    // Expose these first so Settings can turn the toast back on even when it started disabled.
    if (typeof window !== "undefined") {
        window.Obsidianscout = window.Obsidianscout || {};
        window.Obsidianscout.refreshNextMatchToast = refreshNextMatchToast;
        window.Obsidianscout.isNextMatchToastEnabled = isNextMatchToastEnabled;
        window.Obsidianscout.setNextMatchToastEnabled = setNextMatchToastEnabled;
    }

    // Slight delay so main page rendering always comes first
    if (!isExcludedPage()) setTimeout(() => refreshNextMatchToast(), 1200);

    // Smooth navigation: the toast stays up, except on pages that don't show it.
    window.addEventListener("obsidianscout:pagechange", () => {
        if (isExcludedPage()) removeToast();
        else refreshNextMatchToast();
    });

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && isNextMatchToastEnabled() && !isExcludedPage()) {
            refreshNextMatchToast();
        }
    });
}
