/**
 * Team Avatars Service - ObsidianScout
 * Fetches and caches official FRC team avatars (40x40 PNG data URLs from FIRST / TBA)
 * per event so every page can render crisp team badges without duplicate network requests.
 */

import { safeGetItem, safeSetItem } from '../base/storage.js';
import { request } from '../base/http.js';

const STORAGE_PREFIX = "obsidianscout:team_avatars:";
const MEM_TTL_MS = 15 * 60 * 1000;

const memCache = new Map();
const inFlight = new Map();

function normalizeEventKey(eventKey) {
    return String(eventKey || "").trim().toLowerCase();
}

function normalizeTeamNum(teamNumber) {
    return String(teamNumber == null ? "" : teamNumber).replace(/^frc/i, "").trim();
}

function readStoredAvatars(ek) {
    try {
        const raw = safeGetItem(STORAGE_PREFIX + ek);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && parsed.avatars && typeof parsed.avatars === "object") {
            return parsed.avatars;
        }
    } catch (_) {}
    return null;
}

export function getCachedTeamAvatar(eventKey, teamNumber) {
    const ek = normalizeEventKey(eventKey);
    const num = normalizeTeamNum(teamNumber);
    if (!ek || !num) return "";
    const mem = memCache.get(ek);
    if (mem && mem.avatars[num]) return mem.avatars[num];
    const stored = readStoredAvatars(ek);
    if (stored && stored[num]) return stored[num];
    return "";
}

export async function loadEventAvatars(eventKey) {
    const ek = normalizeEventKey(eventKey);
    if (!ek) return {};

    const now = Date.now();
    const mem = memCache.get(ek);
    if (mem && now - mem.fetchedAt < MEM_TTL_MS) {
        return mem.avatars;
    }

    if (inFlight.has(ek)) return inFlight.get(ek);

    const promise = (async () => {
        try {
            const res = await request(`/api/teams/avatars?eventKey=${encodeURIComponent(ek)}`);
            const avatars = (res && res.avatars && typeof res.avatars === "object") ? res.avatars : {};
            memCache.set(ek, { avatars, fetchedAt: Date.now() });
            try {
                // Keep only the current event's avatars on disk: each event is ~100-200 KB, and
                // this prefix isn't purged by safeSetItem's quota cleanup, so old events would pile up.
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const k = localStorage.key(i);
                    if (k && k.startsWith(STORAGE_PREFIX) && k !== STORAGE_PREFIX + ek) localStorage.removeItem(k);
                }
                safeSetItem(STORAGE_PREFIX + ek, JSON.stringify({ avatars, savedAt: Date.now() }));
            } catch (_) {}
            return avatars;
        } catch (_) {
            const fallback = readStoredAvatars(ek) || {};
            memCache.set(ek, { avatars: fallback, fetchedAt: Date.now() });
            return fallback;
        } finally {
            inFlight.delete(ek);
        }
    })();

    inFlight.set(ek, promise);
    return promise;
}

const SAFE_AVATAR_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

function isSafeAvatarUrl(url) {
    return typeof url === "string" && SAFE_AVATAR_URL_RE.test(url.trim());
}

function escapeHtmlAttr(value) {
    return String(value == null ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export function teamAvatarImgHtml(avatarUrl, teamNumber, className = "team-avatar-inline") {
    if (!isSafeAvatarUrl(avatarUrl)) return "";
    const safeUrl = escapeHtmlAttr(avatarUrl.trim());
    const safeClass = escapeHtmlAttr(className);
    const safeNum = String(teamNumber || "").replace(/[^0-9]/g, "");
    return `<img class="${safeClass}" src="${safeUrl}" alt="" aria-hidden="true" loading="lazy" decoding="async" data-avatar-team="${safeNum}" />`;
}

/**
 * Populates inline avatars next to all matching team links inside `container`
 * (used by /teams and /rankings tables so avatars appear cleanly as soon as loaded).
 */
export async function applyAvatarsToContainer(container, eventKey, linkSelector = "a.team-profile-link") {
    if (!container || !eventKey) return;
    const avatars = await loadEventAvatars(eventKey);
    if (!avatars || !Object.keys(avatars).length) return;

    container.querySelectorAll(linkSelector).forEach((link) => {
        if (link.querySelector(".team-avatar-inline")) return;
        const href = link.getAttribute("href") || "";
        let num = link.dataset.teamNumber || "";
        if (!num && href) {
            try {
                const url = new URL(href, window.location.origin);
                num = url.searchParams.get("teamNumber") || url.searchParams.get("team") || "";
            } catch (_) {}
        }
        num = normalizeTeamNum(num);
        const url = avatars[num];
        if (!isSafeAvatarUrl(url)) return;

        // Only attach avatar to the numeric cell link (not duplicate nickname cell links)
        const text = (link.textContent || "").trim();
        if (!/^\d{1,6}$/.test(text.replace(/^frc/i, ""))) return;

        const img = document.createElement("img");
        img.className = "team-avatar-inline";
        img.src = url;
        img.alt = "";
        img.setAttribute("aria-hidden", "true");
        img.loading = "lazy";
        img.decoding = "async";
        link.classList.add("has-team-avatar");
        link.prepend(img);
    });
}
