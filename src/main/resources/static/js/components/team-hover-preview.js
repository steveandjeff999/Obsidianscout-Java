/**
 * Team Hover Preview Cards - ObsidianScout
 * Lightweight popover preview when hovering over team profile links across tables,
 * rankings, pick list, predictor, and data views. Uses cached API data so previews
 * stay instant and work offline.
 */

import { safeGetItem } from '../base/storage.js';
import { request } from '../base/http.js';
import { resolveEventKey } from '../utilities/helpers.js';
import { loadEventAvatars, getCachedTeamAvatar } from '../services/team-avatars.js';

const HOVER_DELAY_MS = 240;
const HIDE_DELAY_MS = 180;
const DATA_TTL_MS = 120000;

let cardEl = null;
let showTimer = null;
let hideTimer = null;
let activeTarget = null;
let activeTeamNum = null;
let initialized = false;

let cacheEventKey = "";
let cacheFetchedAt = 0;
let fetchPromise = null;
let fetchingKey = "";
let teamsByNum = new Map();
let pitByNum = new Map();
let scoutEntriesByNum = new Map();
let matchConfig = null;
let cachedSettings = null;

function escapeHtml(value) {
    return String(value == null ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function canHover() {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}

function extractTeamFromElement(el) {
    if (!el || !(el instanceof Element)) return null;
    const anchor = el.closest('a[href*="/team"], [data-team-number], [data-hover-team]');
    if (!anchor) return null;

    // Skip links inside the preview card itself
    if (cardEl && cardEl.contains(anchor)) return null;

    let teamNumber = anchor.dataset.teamNumber || anchor.dataset.hoverTeam || "";
    let eventKey = anchor.dataset.eventKey || "";
    let href = anchor.getAttribute("href") || "";

    if (!teamNumber && href) {
        try {
            const url = new URL(href, window.location.origin);
            if (url.pathname.endsWith("/team") || url.pathname.endsWith("/team.html")) {
                teamNumber = url.searchParams.get("teamNumber") || url.searchParams.get("team") || "";
                if (!eventKey) eventKey = url.searchParams.get("eventKey") || "";
            }
        } catch (_) {}
    }

    const cleaned = String(teamNumber || "").replace(/^frc/i, "").trim();
    if (!cleaned || !/^\d{1,6}$/.test(cleaned)) return null;

    return {
        element: anchor,
        teamNumber: cleaned,
        eventKey: eventKey.trim(),
        href: href || `/team?teamNumber=${encodeURIComponent(cleaned)}${eventKey ? `&eventKey=${encodeURIComponent(eventKey)}` : ""}`
    };
}

function readEventKeySync() {
    try {
        const settingsRaw = safeGetItem("cache:/api/settings");
        if (settingsRaw) {
            const parsed = JSON.parse(settingsRaw);
            return resolveEventKey(parsed.settings || parsed);
        }
    } catch (_) {}
    return "";
}

/** Loads what the cards show about [preferredEventKey], or the current event. Exported for tests. */
export async function ensureEventCaches(preferredEventKey) {
    const ek = preferredEventKey || readEventKeySync();
    while (fetchPromise) {
        if (fetchingKey === ek) return fetchPromise;
        // Another event is loading; its answer is no use here.
        await fetchPromise;
    }
    const now = Date.now();
    if (cacheEventKey === ek && now - cacheFetchedAt < DATA_TTL_MS && teamsByNum.size > 0) {
        return;
    }
    fetchingKey = ek;
    fetchPromise = (async () => {
        try {
            let resolved = ek;
            if (!resolved) {
                const sRes = await request("/api/settings").catch(() => null);
                resolved = resolveEventKey(sRes && (sRes.settings || sRes));
            }
            const requests = [
                resolved ? request(`/api/teams?eventKey=${encodeURIComponent(resolved)}`).catch(() => []) : Promise.resolve([]),
                request(`/api/pit-scouting?includePrescout=true`).catch(() => []),
                // Only this event's matches: "matches scouted" and the averages are about the event on screen.
                request(resolved ? `/api/scouting?eventKey=${encodeURIComponent(resolved)}` : `/api/scouting`).catch(() => []),
                request(`/api/config`).catch(() => null),
                request(`/api/settings`).catch(() => null)
            ];
            const [teamsRes, pitRes, scoutRes, configRes, settingsRes] = await Promise.all(requests);
            if (resolved) loadEventAvatars(resolved).catch(() => {});
            matchConfig = configRes && (configRes.config || configRes);
            cachedSettings = settingsRes && (settingsRes.settings || settingsRes);

            const nextTeams = new Map();
            const teams = Array.isArray(teamsRes) ? teamsRes : ((teamsRes && teamsRes.teams) || []);
            teams.forEach((t) => {
                const num = String(t.teamNumber != null ? t.teamNumber : (t.teamKey || "")).replace(/^frc/i, "").trim();
                if (num) nextTeams.set(num, t);
            });
            teamsByNum = nextTeams;

            const nextPit = new Map();
            const pits = Array.isArray(pitRes) ? pitRes : ((pitRes && (pitRes.entries || pitRes.data)) || []);
            pits.forEach((p) => {
                const num = String(p.targetTeamNumber != null ? p.targetTeamNumber : (p.teamNumber || "")).replace(/^frc/i, "").trim();
                if (!num) return;
                // Prefer current event entry when multiple exist
                const existing = nextPit.get(num);
                const matchesEvent = resolved && String(p.eventKey || "").toLowerCase() === resolved.toLowerCase();
                if (!existing || matchesEvent) nextPit.set(num, p);
            });
            pitByNum = nextPit;

            const nextEntries = new Map();
            const scouts = Array.isArray(scoutRes) ? scoutRes : ((scoutRes && (scoutRes.entries || scoutRes.data)) || []);
            scouts.forEach((s) => {
                const num = String(s.targetTeamNumber != null ? s.targetTeamNumber : (s.teamNumber || "")).replace(/^frc/i, "").trim();
                if (!num) return;
                if (!nextEntries.has(num)) nextEntries.set(num, []);
                nextEntries.get(num).push(s);
            });
            scoutEntriesByNum = nextEntries;
            cacheEventKey = resolved || "";
            cacheFetchedAt = Date.now();
        } catch (_) {
            // Silent fallback when offline
        } finally {
            fetchPromise = null;
        }
    })();

    return fetchPromise;
}

/** The loaded entries of a team at the cached event. Exported for tests. */
export function cachedScoutEntries(teamNumber) {
    return scoutEntriesByNum.get(String(teamNumber)) || [];
}

function findPitPhoto(pitEntry) {
    if (!pitEntry) return "";
    const data = pitEntry.data && typeof pitEntry.data === "object" ? pitEntry.data : pitEntry;
    for (const val of Object.values(data)) {
        if (typeof val === "string" && (val.startsWith("data:image/") || val.startsWith("/api/uploads/") || val.startsWith("/api/media/") || val.startsWith("/api/blobs/"))) {
            return val;
        }
        if (Array.isArray(val)) {
            const first = val.find((v) => typeof v === "string" && (v.startsWith("data:image/") || v.startsWith("/api/uploads/") || v.startsWith("/api/media/") || v.startsWith("/api/blobs/")));
            if (first) return first;
        }
    }
    return "";
}

function findPitSummaryFields(pitEntry) {
    if (!pitEntry) return [];
    const data = pitEntry.data && typeof pitEntry.data === "object" ? pitEntry.data : pitEntry;
    const interesting = [];
    const skip = new Set(["eventKey", "teamKey", "teamNumber", "targetTeamNumber", "scouter", "timestamp", "notes", "comments"]);
    for (const [k, v] of Object.entries(data)) {
        if (skip.has(k)) continue;
        if (interesting.length >= 3) break;
        if (typeof v === "string" && v.length > 0 && v.length <= 28 && !v.startsWith("data:") && !v.startsWith("/api/")) {
            const label = k.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
            interesting.push({ label, value: v });
        } else if (typeof v === "number") {
            const label = k.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
            interesting.push({ label, value: String(v) });
        }
    }
    return interesting;
}

function ensureCard() {
    if (cardEl) return cardEl;
    cardEl = document.createElement("div");
    cardEl.className = "team-hover-card";
    cardEl.setAttribute("role", "tooltip");
    cardEl.setAttribute("aria-hidden", "true");
    document.body.appendChild(cardEl);

    cardEl.addEventListener("mouseenter", () => {
        if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
    });
    cardEl.addEventListener("mouseleave", () => {
        scheduleHide();
    });

    return cardEl;
}

function positionCard(targetEl) {
    if (!cardEl || !targetEl) return;
    const rect = targetEl.getBoundingClientRect();
    const cardRect = cardEl.getBoundingClientRect();
    const pad = 10;

    let top = rect.bottom + 8;
    let left = rect.left;

    // Flip above if not enough space below
    if (top + cardRect.height > window.innerHeight - pad && rect.top - cardRect.height - 8 > pad) {
        top = rect.top - cardRect.height - 8;
    }

    // Clamp horizontally
    if (left + cardRect.width > window.innerWidth - pad) {
        left = Math.max(pad, window.innerWidth - cardRect.width - pad);
    }
    if (left < pad) left = pad;

    cardEl.style.top = `${Math.round(top)}px`;
    cardEl.style.left = `${Math.round(left)}px`;
}

function hasRoomForStats() {
    return typeof window !== "undefined" && window.innerWidth >= 900 && window.innerHeight >= 560;
}

const RESERVED_FIELDS = new Set(["eventKey", "matchKey", "matchNumber", "targetTeamNumber"]);

function computeTeamStats(entries, config) {
    if (!Array.isArray(entries) || !entries.length) return null;
    if (!config || !Array.isArray(config.fields) || !config.fields.length) return null;

    let hasScoredFields = false;
    config.fields.forEach((f) => {
        if (f && f.type !== "section" && !RESERVED_FIELDS.has(f.id) && (f.pointsPer || 0) !== 0) {
            hasScoredFields = true;
        }
    });
    if (!hasScoredFields) return null;

    const sorted = entries.slice().sort((a, b) => (Number(a.matchNumber) || 0) - (Number(b.matchNumber) || 0));
    let autoSum = 0;
    let teleopSum = 0;
    let endgameSum = 0;
    let totalSum = 0;
    let maxScore = -Infinity;
    const totals = [];

    sorted.forEach((entry) => {
        const d = entry && entry.data && typeof entry.data === "object" ? entry.data : (entry || {});
        let mAuto = 0;
        let mTeleop = 0;
        let mEndgame = 0;

        config.fields.forEach((f) => {
            if (!f || RESERVED_FIELDS.has(f.id) || f.type === "section") return;
            const val = d[f.id];
            if (val === undefined || val === null) return;
            let pts = 0;
            if (["counter", "number", "slider", "rating", "timer"].includes(f.type)) {
                pts = (parseFloat(val) || 0) * (f.pointsPer || 0);
            } else if (["checkbox", "toggle", "boolean"].includes(f.type)) {
                const isTrue = val === true || val === "true" || val === 1 || val === "1";
                if (isTrue) pts = f.pointsPer || 0;
            }
            const phase = (f.phase || "").toLowerCase();
            if (phase.includes("auto")) mAuto += pts;
            else if (phase.includes("end")) mEndgame += pts;
            else mTeleop += pts;
        });

        const total = mAuto + mTeleop + mEndgame;
        autoSum += mAuto;
        teleopSum += mTeleop;
        endgameSum += mEndgame;
        totalSum += total;
        if (total > maxScore) maxScore = total;
        totals.push(total);
    });

    const n = sorted.length;
    return {
        count: n,
        avgTotal: totalSum / n,
        avgAuto: autoSum / n,
        avgTeleop: teleopSum / n,
        avgEndgame: endgameSum / n,
        maxScore: maxScore === -Infinity ? 0 : maxScore,
        recentTotals: totals.slice(-6)
    };
}

function buildSparklineHtml(values) {
    if (!Array.isArray(values) || values.length < 2) return "";
    const max = Math.max(...values, 1);
    const bars = values.map((v) => {
        const pct = Math.max(12, Math.round((Math.max(0, v) / max) * 100));
        return `<span class="thc-spark-bar" style="height:${pct}%" title="${v.toFixed(1)} pts"></span>`;
    }).join("");
    return `<div class="thc-spark" aria-label="Recent match scores">${bars}</div>`;
}

async function showPreview(info) {
    const card = ensureCard();
    activeTarget = info.element;
    activeTeamNum = info.teamNumber;

    // Immediate skeleton/basic card while cache loads
    const isCached = teamsByNum.size > 0 && cacheEventKey === (info.eventKey || readEventKeySync());
    if (isCached) renderCardContent(info, teamsByNum.get(info.teamNumber), pitByNum.get(info.teamNumber), cachedScoutEntries(info.teamNumber), false);
    else renderCardContent(info, null, null, [], true);
    card.classList.add("is-visible");
    card.setAttribute("aria-hidden", "false");
    positionCard(info.element);

    await ensureEventCaches(info.eventKey);
    if (activeTarget !== info.element || activeTeamNum !== info.teamNumber || !card.classList.contains("is-visible")) return;

    renderCardContent(info, teamsByNum.get(info.teamNumber), pitByNum.get(info.teamNumber), cachedScoutEntries(info.teamNumber), false);
    positionCard(info.element);
}

function renderCardContent(info, team, pit, scoutEntries, loading) {
    if (!cardEl) return;
    const num = info.teamNumber;
    const nick = team ? (team.nickname || team.name || "") : "";
    const location = team ? [team.city, team.stateProv || team.state_prov, team.country].filter(Boolean).join(", ") : "";
    const photo = findPitPhoto(pit);
    const avatarUrl = getCachedTeamAvatar(info.eventKey || cacheEventKey, num);
    const pitFields = findPitSummaryFields(pit);
    const scoutCount = Array.isArray(scoutEntries) ? scoutEntries.length : 0;

    const epaVal = team && (team.epa ?? (team.statbotics && team.statbotics.epa));
    const oprVal = team && team.opr;
    const xpVal = team && (team.xP ?? team.exp);
    const showStatsGrid = hasRoomForStats();
    const computed = showStatsGrid ? computeTeamStats(scoutEntries, matchConfig) : null;

    cardEl.classList.toggle("is-wide", showStatsGrid && (computed !== null || oprVal != null || xpVal != null || epaVal != null));

    const stats = [];
    stats.push(`<span class="thc-stat"><strong>${scoutCount}</strong> ${scoutCount === 1 ? "match" : "matches"} scouted</span>`);
    if (pit) {
        stats.push(`<span class="thc-stat thc-stat-ok">Pit scouted</span>`);
    }
    if (!showStatsGrid && epaVal != null && !Number.isNaN(Number(epaVal))) {
        stats.push(`<span class="thc-stat">EPA <strong>${Number(epaVal).toFixed(1)}</strong></span>`);
    }

    // Build basic stats grid when there is room on the screen
    let basicStatsHtml = "";
    if (showStatsGrid) {
        const tiles = [];
        if (computed) {
            tiles.push(`<div class="thc-tile"><span class="thc-tile-label">Avg Pts</span><strong class="thc-tile-val">${computed.avgTotal.toFixed(1)}</strong></div>`);
            tiles.push(`<div class="thc-tile"><span class="thc-tile-label">Auto</span><strong class="thc-tile-val">${computed.avgAuto.toFixed(1)}</strong></div>`);
            tiles.push(`<div class="thc-tile"><span class="thc-tile-label">Teleop</span><strong class="thc-tile-val">${computed.avgTeleop.toFixed(1)}</strong></div>`);
            tiles.push(`<div class="thc-tile"><span class="thc-tile-label">Endgame</span><strong class="thc-tile-val">${computed.avgEndgame.toFixed(1)}</strong></div>`);
        }
        if (epaVal != null && !Number.isNaN(Number(epaVal))) {
            tiles.push(`<div class="thc-tile"><span class="thc-tile-label">EPA</span><strong class="thc-tile-val">${Number(epaVal).toFixed(1)}</strong></div>`);
        }
        if (oprVal != null && !Number.isNaN(Number(oprVal))) {
            tiles.push(`<div class="thc-tile"><span class="thc-tile-label">OPR</span><strong class="thc-tile-val">${Number(oprVal).toFixed(1)}</strong></div>`);
        }
        if (xpVal != null && !Number.isNaN(Number(xpVal))) {
            tiles.push(`<div class="thc-tile"><span class="thc-tile-label">xP</span><strong class="thc-tile-val">${Number(xpVal).toFixed(1)}</strong></div>`);
        }
        if (computed) {
            tiles.push(`<div class="thc-tile"><span class="thc-tile-label">High</span><strong class="thc-tile-val">${computed.maxScore.toFixed(1)}</strong></div>`);
        }

        if (tiles.length) {
            const spark = computed ? buildSparklineHtml(computed.recentTotals) : "";
            basicStatsHtml = `
                <div class="thc-metrics">
                    <div class="thc-tiles">${tiles.slice(0, 8).join("")}</div>
                    ${spark ? `<div class="thc-spark-row"><span class="thc-spark-label">Last ${computed.recentTotals.length} matches</span>${spark}</div>` : ""}
                </div>
            `;
        }
    }

    cardEl.innerHTML = `
        <div class="thc-header">
            ${photo
                ? `<img class="thc-photo" src="${escapeHtml(photo)}" alt="Team ${escapeHtml(num)} robot" />`
                : (avatarUrl
                    ? `<img class="thc-photo" style="object-fit:contain;padding:4px;" src="${escapeHtml(avatarUrl)}" alt="Team ${escapeHtml(num)} avatar" />`
                    : `<div class="thc-badge">${escapeHtml(num)}</div>`)}
            <div class="thc-title-wrap">
                <div class="thc-num">${photo && avatarUrl ? `<img class="thc-avatar-mini" src="${escapeHtml(avatarUrl)}" alt="" aria-hidden="true" />` : ""}Team ${escapeHtml(num)}</div>
                <div class="thc-name">${escapeHtml(nick || (loading ? "Loading..." : "View team profile"))}</div>
                ${location ? `<div class="thc-loc">${escapeHtml(location)}</div>` : ""}
            </div>
        </div>
        <div class="thc-stats">${stats.join("")}</div>
        ${basicStatsHtml}
        ${pitFields.length ? `
            <div class="thc-fields">
                ${pitFields.map((f) => `<div class="thc-field"><span>${escapeHtml(f.label)}</span><strong>${escapeHtml(f.value)}</strong></div>`).join("")}
            </div>
        ` : ""}
        <div class="thc-footer">
            <a href="${escapeHtml(info.href)}" class="thc-open-link">Open full profile →</a>
        </div>
    `;
}

function hidePreview() {
    if (showTimer) {
        clearTimeout(showTimer);
        showTimer = null;
    }
    if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
    }
    activeTarget = null;
    activeTeamNum = null;
    if (cardEl) {
        cardEl.classList.remove("is-visible");
        cardEl.setAttribute("aria-hidden", "true");
    }
}

function scheduleHide() {
    if (showTimer) {
        clearTimeout(showTimer);
        showTimer = null;
    }
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(hidePreview, HIDE_DELAY_MS);
}

export function initTeamHoverPreview() {
    if (initialized || !canHover()) return;
    initialized = true;

    document.addEventListener("mouseover", (e) => {
        const info = extractTeamFromElement(e.target);
        if (!info) return;
        if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
        if (activeTarget === info.element && cardEl && cardEl.classList.contains("is-visible")) return;
        if (showTimer) clearTimeout(showTimer);
        showTimer = setTimeout(() => showPreview(info), HOVER_DELAY_MS);
    });

    document.addEventListener("mouseout", (e) => {
        const info = extractTeamFromElement(e.target);
        if (!info) return;
        if (e.relatedTarget && info.element.contains(e.relatedTarget)) return;
        if (e.relatedTarget && cardEl && cardEl.contains(e.relatedTarget)) return;
        scheduleHide();
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") hidePreview();
    });

    window.addEventListener("scroll", () => {
        if (activeTarget && cardEl && cardEl.classList.contains("is-visible")) hidePreview();
    }, { passive: true });
}
