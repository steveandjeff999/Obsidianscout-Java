/**
 * Global Command Palette (Ctrl+K / Cmd+K) - ObsidianScout
 * Fast keyboard-driven modal for jumping to pages, teams, matches, and quick actions.
 * Works across both sidebar and top-bar layouts, even when the sidebar is collapsed.
 */

import { safeGetItem, safeSetItem } from '../base/storage.js';
import { request } from '../base/http.js';
import { isPublicMode } from '../base/public-mode.js';
import { PAGE_SEARCH_KEYWORDS } from '../layout/navigation.js';
import { toggleThemeMode, isPosterUi } from '../layout/theme.js';
import { resolveEventKey } from '../utilities/helpers.js';
import { loadEventAvatars, getCachedTeamAvatar } from '../services/team-avatars.js';

const RECENT_KEY = "obsidianscout:recent_pages";
const MAX_RECENT = 5;

let backdropEl = null;
let dialogEl = null;
let inputEl = null;
let listEl = null;
let footerHintEl = null;

let activeItems = [];
let selectedIndex = 0;
let isOpen = false;
let initialized = false;
let lastPointerX = null;
let lastPointerY = null;
let keyboardNavActive = false;

let cachedEventKey = null;
let cachedTeams = null;
let cachedMatches = null;
let dataFetchPromise = null;
let lastDataFetchAt = 0;

function escapeHtml(value) {
    return String(value == null ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function readRecentPages() {
    try {
        const parsed = JSON.parse(safeGetItem(RECENT_KEY) || "[]");
        return Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string").slice(0, MAX_RECENT) : [];
    } catch (_) {
        return [];
    }
}

export function recordRecentPage() {
    if (isPublicMode()) return;
    const page = document.body && document.body.dataset ? document.body.dataset.page : "";
    if (!page || page === "login" || page === "index" || page === "404" || page === "500" || page === "503") return;
    const recent = readRecentPages().filter((p) => p !== page);
    recent.unshift(page);
    safeSetItem(RECENT_KEY, JSON.stringify(recent.slice(0, MAX_RECENT)));
}

function readCachedPins() {
    try {
        const parsed = JSON.parse(safeGetItem("obsidianscout:pinned_pages") || "[]");
        return Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string") : [];
    } catch (_) {
        return [];
    }
}

function readEventKeySync() {
    try {
        const settingsRaw = safeGetItem("cache:/api/settings");
        if (settingsRaw) {
            const parsed = JSON.parse(settingsRaw);
            const settings = parsed.settings || parsed;
            return resolveEventKey(settings);
        }
    } catch (_) {}
    return "";
}

async function ensureEventData() {
    const now = Date.now();
    if (dataFetchPromise && now - lastDataFetchAt < 60000) return dataFetchPromise;
    if (cachedTeams && cachedMatches && now - lastDataFetchAt < 120000) return;

    lastDataFetchAt = now;
    dataFetchPromise = (async () => {
        try {
            let ek = readEventKeySync();
            if (!ek) {
                const settingsRes = await request("/api/settings").catch(() => null);
                const settings = settingsRes && (settingsRes.settings || settingsRes);
                ek = resolveEventKey(settings);
            }
            cachedEventKey = ek || "";
            if (!cachedEventKey) return;

            const [teamsRes, matchesRes] = await Promise.all([
                request(`/api/teams?eventKey=${encodeURIComponent(cachedEventKey)}`).catch(() => []),
                request(`/api/matches?eventKey=${encodeURIComponent(cachedEventKey)}`).catch(() => [])
            ]);
            loadEventAvatars(cachedEventKey).catch(() => {});

            cachedTeams = Array.isArray(teamsRes) ? teamsRes : ((teamsRes && teamsRes.teams) || []);
            cachedMatches = Array.isArray(matchesRes) ? matchesRes : ((matchesRes && matchesRes.matches) || []);
        } catch (_) {
            // Keep existing cache or empty lists when offline
        } finally {
            dataFetchPromise = null;
            if (isOpen) renderResults();
        }
    })();

    return dataFetchPromise;
}

function collectPages() {
    const seen = new Set();
    const pages = [];
    const navLinks = document.querySelectorAll(".sidebar-link[data-page]:not(.pinned-link)");
    navLinks.forEach((link) => {
        const page = link.dataset.page;
        if (!page || seen.has(page)) return;
        if (link.dataset.roleHidden === "true") return;
        if (link.style.display === "none") return;
        seen.add(page);

        const textSpan = link.querySelector(".sidebar-link-text");
        const label = (textSpan ? textSpan.textContent : link.textContent || page).trim();
        const sectionEl = (() => {
            let prev = link.previousElementSibling;
            while (prev) {
                if (prev.classList && prev.classList.contains("sidebar-section-title")) {
                    return prev.textContent.trim();
                }
                prev = prev.previousElementSibling;
            }
            return "Navigation";
        })();

        pages.push({
            id: `page:${page}`,
            page,
            type: "page",
            group: "Pages",
            title: label,
            subtitle: sectionEl || "Page",
            icon: "arrow_forward",
            href: link.getAttribute("href") || `/${page}`,
            keywords: (PAGE_SEARCH_KEYWORDS[page] || []).join(" ").toLowerCase(),
            action: () => {
                window.location.href = link.getAttribute("href") || `/${page}`;
            }
        });
    });

    // Fallback when running on a page without a sidebar DOM
    if (!pages.length) {
        [
            ["dashboard", "Dashboard", "/dashboard"],
            ["my-assignments", "My Assignments", "/my-assignments"],
            ["scout", "Scout", "/scout"],
            ["pit-scout", "Pit Scout", "/pit-scout"],
            ["qual-scout", "Qual Scout", "/qual-scout"],
            ["qr-scanner", "QR Scanner", "/qr-scanner"],
            ["teams", "Teams", "/teams"],
            ["matches", "Matches", "/matches"],
            ["rankings", "Rankings", "/rankings"],
            ["pick-list", "Pick List", "/pick-list"],
            ["predictor", "Predictor", "/predictor"],
            ["config", "Settings", "/config"]
        ].forEach(([page, title, href]) => {
            pages.push({
                id: `page:${page}`,
                page,
                type: "page",
                group: "Pages",
                title,
                subtitle: "Page",
                icon: "arrow_forward",
                href,
                keywords: (PAGE_SEARCH_KEYWORDS[page] || []).join(" ").toLowerCase(),
                action: () => { window.location.href = href; }
            });
        });
    }

    return pages;
}

function collectActions() {
    const actions = [];
    if (!isPosterUi()) {
        actions.push({
            id: "action:toggle-theme",
            type: "action",
            group: "Actions",
            title: "Cycle Color Theme",
            subtitle: "Switch between Default, Dark, and Light mode",
            icon: "contrast",
            keywords: "theme dark light default mode appearance color",
            action: () => {
                toggleThemeMode();
            }
        });
    }
    actions.push(
        {
            id: "action:scout-match",
            type: "action",
            group: "Actions",
            title: "Scout a Match",
            subtitle: "Open match scouting form",
            icon: "edit_note",
            keywords: "new scout match form record",
            action: () => { window.location.href = "/scout"; }
        },
        {
            id: "action:qr-scan",
            type: "action",
            group: "Actions",
            title: "Scan QR / JAB Code",
            subtitle: "Import offline scouting entries",
            icon: "qr_code_scanner",
            keywords: "qr jab scanner import offline sync",
            action: () => { window.location.href = "/qr-scanner"; }
        },
        {
            id: "action:settings",
            type: "action",
            group: "Actions",
            title: "Personal Settings",
            subtitle: "Theme, scouting preferences, notifications",
            icon: "settings",
            keywords: "preferences config account profile next match toast",
            action: () => { window.location.href = "/config"; }
        }
    );

    if (window.Obsidianscout && typeof window.Obsidianscout.syncOfflineEntries === "function") {
        actions.push({
            id: "action:sync-offline",
            type: "action",
            group: "Actions",
            title: "Sync Offline Queue Now",
            subtitle: "Upload any pending offline scouting entries",
            icon: "sync",
            keywords: "upload queue offline retry sync",
            action: () => {
                window.Obsidianscout.syncOfflineEntries();
            }
        });
    }

    if (cachedEventKey) {
        actions.push({
            id: "action:event-predictor",
            type: "action",
            group: "Actions",
            title: "Open Event Predictor",
            subtitle: `Predict remaining matches for ${cachedEventKey.toUpperCase()}`,
            icon: "query_stats",
            keywords: "predict schedule winner epa opr",
            action: () => { window.location.href = "/event-predictor"; }
        });
    }

    return actions;
}

function scoreMatch(text, tokens, exactStartBonus = false) {
    const lower = (text || "").toLowerCase();
    if (!tokens.every((tok) => lower.includes(tok))) return -1;
    let score = 0;
    const joined = tokens.join(" ");
    if (lower === joined) score += 100;
    else if (exactStartBonus && lower.startsWith(joined)) score += 60;
    else if (lower.startsWith(joined)) score += 40;
    else score += 10;
    return score;
}

function matchShortLabel(m) {
    if (!m) return "";
    if (m.label) return String(m.label).trim();
    const lvl = String(m.compLevel || m.comp_level || "qm").toLowerCase();
    const num = m.matchNumber || m.match_number || "";
    const set = m.setNumber || m.set_number || 0;
    if (lvl === "qm" || lvl === "qual" || lvl === "q") return `Q${num}`;
    if (lvl === "sf" && set) return `SF${set}-${num}`;
    if (lvl === "qf" && set) return `QF${set}-${num}`;
    if (lvl === "f") return `F${num}`;
    return `${lvl.toUpperCase()} ${num}`.trim();
}

function formatAllianceLine(m) {
    const red = Array.isArray(m.redTeams) ? m.redTeams : (Array.isArray(m.red) ? m.red : []);
    const blue = Array.isArray(m.blueTeams) ? m.blueTeams : (Array.isArray(m.blue) ? m.blue : []);
    const clean = (arr) => arr.map((t) => String(t).replace(/^frc/i, "")).filter(Boolean).join(", ");
    const r = clean(red);
    const b = clean(blue);
    if (r || b) return `Red: ${r || "—"}  vs  Blue: ${b || "—"}`;
    return m.eventKey || cachedEventKey || "";
}

function buildResults(rawQuery) {
    const query = (rawQuery || "").trim().toLowerCase();
    const tokens = query.split(/\s+/).filter(Boolean);
    const pages = collectPages();
    const actions = collectActions();
    const pins = readCachedPins();
    const recent = readRecentPages();

    if (!tokens.length) {
        const items = [];
        const byPage = new Map(pages.map((p) => [p.page, p]));

        // Pinned first
        const pinnedItems = [];
        pins.forEach((p) => {
            const hit = byPage.get(p);
            if (hit) pinnedItems.push({ ...hit, group: "Pinned", icon: "push_pin" });
        });
        items.push(...pinnedItems.slice(0, 6));

        // Recent (excluding already shown pinned)
        const shownIds = new Set(items.map((i) => i.page));
        const recentItems = [];
        recent.forEach((p) => {
            if (shownIds.has(p)) return;
            const hit = byPage.get(p);
            if (hit) {
                recentItems.push({ ...hit, group: "Recent", icon: "history" });
                shownIds.add(p);
            }
        });
        items.push(...recentItems.slice(0, 5));

        // Quick actions
        items.push(...actions.slice(0, 5));

        // Popular pages fallback
        if (items.length < 8) {
            pages.forEach((p) => {
                if (items.length >= 12 || shownIds.has(p.page)) return;
                items.push(p);
                shownIds.add(p.page);
            });
        }
        return items;
    }

    const scored = [];

    // 1. Pages
    pages.forEach((p) => {
        const haystack = `${p.title} ${p.page} ${p.subtitle} ${p.keywords}`;
        let s = scoreMatch(p.title, tokens, true);
        if (s < 0) s = scoreMatch(haystack, tokens, false);
        if (s >= 0) {
            if (pins.includes(p.page)) s += 15;
            if (recent.includes(p.page)) s += 8;
            scored.push({ ...p, score: s + 20 });
        }
    });

    // 2. Actions
    actions.forEach((a) => {
        const haystack = `${a.title} ${a.subtitle} ${a.keywords}`;
        const s = scoreMatch(haystack, tokens, true);
        if (s >= 0) {
            scored.push({ ...a, score: s + 15 });
        }
    });

    // 3. Teams
    if (Array.isArray(cachedTeams) && cachedTeams.length) {
        const ek = cachedEventKey || readEventKeySync();
        const ekParam = ek ? `&eventKey=${encodeURIComponent(ek)}` : "";
        let teamHits = 0;
        const teamCandidates = [];
        for (const t of cachedTeams) {
            const num = t.teamNumber != null ? String(t.teamNumber) : String(t.teamKey || "").replace(/^frc/i, "");
            const nick = t.nickname || t.name || "";
            const haystack = `${num} team ${num} ${nick}`;
            const numMatch = tokens.length === 1 && /^\d+$/.test(tokens[0]) && num.startsWith(tokens[0]);
            if (numMatch || tokens.every((tok) => haystack.toLowerCase().includes(tok))) {
                let s = 30;
                if (tokens.length === 1 && num === tokens[0]) s = 150;
                else if (numMatch) s = 95;
                else if (nick.toLowerCase().startsWith(query)) s = 70;
                teamCandidates.push({
                    id: `team:${num}`,
                    type: "team",
                    group: "Teams",
                    title: `Team ${num}${nick ? ` — ${nick}` : ""}`,
                    subtitle: [t.city, t.stateProv].filter(Boolean).join(", ") || "Open team profile",
                    icon: "groups",
                    avatar: getCachedTeamAvatar(ek, num),
                    score: s,
                    action: () => {
                        window.location.href = `/team?teamNumber=${encodeURIComponent(num)}${ekParam}`;
                    }
                });
            }
        }
        teamCandidates.sort((a, b) => b.score - a.score);
        for (const tc of teamCandidates) {
            if (teamHits >= 6) break;
            scored.push(tc);
            teamHits++;
        }
    }

    // 4. Matches (e.g. "q12", "qm12", "sf1", "12")
    if (Array.isArray(cachedMatches) && cachedMatches.length) {
        const matchQuery = query.replace(/^match\s+/i, "").trim();
        const isMatchLike = /^(q|qm|qual|sf|qf|f|p|pr|prac)?\s*\d+/i.test(matchQuery);
        if (isMatchLike || matchQuery.length >= 2) {
            const matchCandidates = [];
            for (const m of cachedMatches) {
                const label = matchShortLabel(m);
                const key = String(m.matchKey || "");
                const num = m.matchNumber != null ? String(m.matchNumber) : "";
                const qmAlias = `qm${num} q${num} match ${num}`;
                const haystack = `${label} ${key} ${qmAlias}`.toLowerCase();
                if (!tokens.every((tok) => haystack.includes(tok))) continue;
                let s = 20;
                if (label.toLowerCase() === matchQuery || `qm${num}` === matchQuery || `q${num}` === matchQuery) {
                    s = 120;
                } else if (label.toLowerCase().startsWith(matchQuery)) {
                    s = 80;
                }
                matchCandidates.push({
                    id: `match:${key || label}`,
                    type: "match",
                    group: "Matches",
                    title: `${label}`,
                    subtitle: formatAllianceLine(m) || "Open in Predictor",
                    icon: "sports_score",
                    score: s,
                    action: () => {
                        const params = new URLSearchParams();
                        if (key) params.set("matchKey", key);
                        if (cachedEventKey) params.set("eventKey", cachedEventKey);
                        window.location.href = `/predictor?${params.toString()}`;
                    }
                });
            }
            matchCandidates.sort((a, b) => b.score - a.score);
            scored.push(...matchCandidates.slice(0, 5));
        }
    }

    // Group in a friendly order while preserving top score overall
    const groupOrder = { "Teams": 0, "Matches": 1, "Pages": 2, "Actions": 3 };
    scored.sort((a, b) => {
        if (Math.abs(b.score - a.score) > 20) return b.score - a.score;
        const ga = groupOrder[a.group] ?? 9;
        const gb = groupOrder[b.group] ?? 9;
        if (ga !== gb) return ga - gb;
        return b.score - a.score;
    });

    return scored.slice(0, 18);
}

function renderResults() {
    if (!listEl || !inputEl) return;
    activeItems = buildResults(inputEl.value);
    if (selectedIndex >= activeItems.length) selectedIndex = Math.max(0, activeItems.length - 1);
    if (selectedIndex < 0 && activeItems.length > 0) selectedIndex = 0;

    if (!activeItems.length) {
        listEl.innerHTML = `<div class="cmdk-empty">
            <span class="material-symbols-outlined" aria-hidden="true">search_off</span>
            <div>No matching pages, teams, matches, or actions.</div>
        </div>`;
        return;
    }

    // Group visually while keeping flat index aligned with activeItems
    let lastGroup = null;
    const html = [];
    activeItems.forEach((item, idx) => {
        if (item.group !== lastGroup) {
            lastGroup = item.group;
            html.push(`<div class="cmdk-group-label">${escapeHtml(item.group)}</div>`);
        }
        const selected = idx === selectedIndex ? " is-selected" : "";
        html.push(`
            <button type="button" class="cmdk-item${selected}" role="option" aria-selected="${idx === selectedIndex}" data-cmdk-idx="${idx}">
                ${item.avatar
                    ? `<img class="cmdk-item-avatar" src="${escapeHtml(item.avatar)}" alt="" aria-hidden="true" />`
                    : `<span class="material-symbols-outlined cmdk-item-icon" aria-hidden="true">${escapeHtml(item.icon || "arrow_forward")}</span>`}
                <span class="cmdk-item-text">
                    <span class="cmdk-item-title">${escapeHtml(item.title)}</span>
                    ${item.subtitle ? `<span class="cmdk-item-sub">${escapeHtml(item.subtitle)}</span>` : ""}
                </span>
                <span class="cmdk-item-badge">${escapeHtml(item.type)}</span>
            </button>
        `);
    });
    listEl.innerHTML = html.join("");

    const selectedEl = listEl.querySelector(".cmdk-item.is-selected");
    if (selectedEl) {
        selectedEl.scrollIntoView({ block: "nearest" });
    }
}

function runSelected(idx) {
    const item = activeItems[idx];
    if (!item || typeof item.action !== "function") return;
    closeCommandPalette();
    try {
        item.action();
    } catch (err) {
        console.error("[CommandPalette] Action failed:", err);
    }
}

function ensureDom() {
    if (backdropEl) return;

    backdropEl = document.createElement("div");
    backdropEl.className = "cmdk-backdrop";
    backdropEl.setAttribute("aria-hidden", "true");

    const isMac = typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/.test(navigator.platform || "");
    backdropEl.innerHTML = `
        <div class="cmdk-dialog" role="dialog" aria-modal="true" aria-label="Quick command palette">
            <div class="cmdk-input-row">
                <span class="material-symbols-outlined cmdk-search-icon" aria-hidden="true">search</span>
                <input type="text" class="cmdk-input" placeholder="Search pages, teams (e.g. 254), matches (e.g. q12), or actions..." autocomplete="off" spellcheck="false" aria-label="Command palette search" />
                <kbd class="cmdk-esc">Esc</kbd>
            </div>
            <div class="cmdk-list" role="listbox" aria-label="Command results"></div>
            <div class="cmdk-footer">
                <span class="cmdk-hint"><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
                <span class="cmdk-hint"><kbd>↵</kbd> open</span>
                <span class="cmdk-hint"><kbd>${isMac ? "⌘K" : "Ctrl+K"}</kbd> toggle</span>
            </div>
        </div>
    `;

    document.body.appendChild(backdropEl);

    dialogEl = backdropEl.querySelector(".cmdk-dialog");
    inputEl = backdropEl.querySelector(".cmdk-input");
    listEl = backdropEl.querySelector(".cmdk-list");
    footerHintEl = backdropEl.querySelector(".cmdk-footer");

    backdropEl.addEventListener("mousedown", (e) => {
        if (e.target === backdropEl) closeCommandPalette();
    });

    inputEl.addEventListener("input", () => {
        selectedIndex = 0;
        renderResults();
    });

    inputEl.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") {
            e.preventDefault();
            if (activeItems.length) {
                keyboardNavActive = true;
                listEl.classList.add("is-kbd-nav");
                selectedIndex = (selectedIndex + 1) % activeItems.length;
                renderResults();
            }
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (activeItems.length) {
                keyboardNavActive = true;
                listEl.classList.add("is-kbd-nav");
                selectedIndex = selectedIndex <= 0 ? activeItems.length - 1 : selectedIndex - 1;
                renderResults();
            }
        } else if (e.key === "Enter") {
            e.preventDefault();
            if (activeItems.length) runSelected(selectedIndex);
        } else if (e.key === "Escape") {
            e.preventDefault();
            closeCommandPalette();
        }
    });

    listEl.addEventListener("mousemove", (e) => {
        // Ignore synthetic events triggered when ArrowUp/ArrowDown scrolls the list under a stationary cursor.
        if (lastPointerX === e.clientX && lastPointerY === e.clientY) return;
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        if (keyboardNavActive) {
            keyboardNavActive = false;
            listEl.classList.remove("is-kbd-nav");
        }
        const btn = e.target.closest(".cmdk-item");
        if (!btn) return;
        const idx = Number(btn.dataset.cmdkIdx);
        if (!Number.isNaN(idx) && idx !== selectedIndex) {
            selectedIndex = idx;
            listEl.querySelectorAll(".cmdk-item").forEach((el, i) => {
                const isSel = i === selectedIndex;
                el.classList.toggle("is-selected", isSel);
                el.setAttribute("aria-selected", isSel ? "true" : "false");
            });
        }
    });

    listEl.addEventListener("click", (e) => {
        const btn = e.target.closest(".cmdk-item");
        if (!btn) return;
        const idx = Number(btn.dataset.cmdkIdx);
        if (!Number.isNaN(idx)) runSelected(idx);
    });
}

export function openCommandPalette(initialQuery = "") {
    if (isPublicMode()) return;
    ensureDom();
    isOpen = true;
    selectedIndex = 0;
    backdropEl.classList.add("is-open");
    backdropEl.setAttribute("aria-hidden", "false");
    document.body.classList.add("cmdk-open");
    inputEl.value = initialQuery;
    renderResults();
    requestAnimationFrame(() => {
        inputEl.focus();
        inputEl.select();
    });
    ensureEventData();
}

export function closeCommandPalette() {
    if (!backdropEl) return;
    isOpen = false;
    backdropEl.classList.remove("is-open");
    backdropEl.setAttribute("aria-hidden", "true");
    document.body.classList.remove("cmdk-open");
}

export function toggleCommandPalette() {
    if (isOpen) closeCommandPalette();
    else openCommandPalette();
}

export function initCommandPalette() {
    if (initialized || isPublicMode()) return;
    initialized = true;
    recordRecentPage();

    document.addEventListener("keydown", (e) => {
        const isCmdK = (e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K");
        if (isCmdK) {
            e.preventDefault();
            e.stopPropagation();
            toggleCommandPalette();
        } else if (e.key === "Escape" && isOpen) {
            e.preventDefault();
            closeCommandPalette();
        }
    }, true);

    // Expose on window so sidebar/topbar buttons can trigger it easily
    if (typeof window !== "undefined") {
        window.Obsidianscout = window.Obsidianscout || {};
        window.Obsidianscout.openCommandPalette = openCommandPalette;
        window.Obsidianscout.closeCommandPalette = closeCommandPalette;
    }
}
