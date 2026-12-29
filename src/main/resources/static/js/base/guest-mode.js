/**
 * Guest Mode - ObsidianScout
 * Runs the scouting forms, and the analysis pages a link includes, at /guest/{page} for someone without an account.
 * Every /api/... call goes to /api/guest/..., which the server answers as the link's team for as long as it works.
 *
 * Everything a guest leaves on the device (waiting entries, drafts, copies of the forms) is kept under the link's own
 * id, apart from any account and from other links. See docs/dev/GUEST_LINKS_PLAN.md.
 */

import { isPublicMode } from './public-mode.js';

/** Form pages, and the form name the server uses for each. */
export const GUEST_FORM_PAGES = { "scout": "match", "pit-scout": "pit", "qual-scout": "qual" };

/** Entries still on this device. Every link has it, since every link makes entries. */
export const GUEST_LOCAL_PAGE = "cache-manager";

/** Analysis pages a link can include; must match GuestPages on the server. */
export const GUEST_ANALYSIS_PAGES = [
    "match-data", "pit-data", "qual-data", "all-data", "team", "graphs", "analytics", "compare", "custom-analytics",
    "rankings", "projected-rankings", "predictor", "event-predictor"
];

/** What the forms load. Kept on the device, so scouting goes on without a connection. */
const FORM_READS = new Set(["settings", "config", "pit-config", "qual-config", "events", "teams", "matches", "field-images"]);
const ENTRY_READS = new Set(["scouting", "pit-scouting", "qual-scouting"]);
const ANALYSIS_READS = new Set([
    ...ENTRY_READS, "stats/history", "analytics", "analytics/compare", "custom-analytics/dataset",
    "matches/predict", "matches/predict-all", "matches/projected-rankings"
]);
const UPLOADS = new Set(["scouting", "pit-scouting", "qual-scouting", "qual-scouting/batch"]);
const CONFIG_READS = new Set(["config", "pit-config", "qual-config"]);

/** Parts of a form nobody answers, so there is nothing to grey out. The forms show "text" as plain text too. */
const DECORATION = new Set(["section", "header", "divider", "static_text", "label", "info", "text"]);

const BLOCKED_NOTE = {
    en: "Not available to guests.",
    es: "No disponible para invitados.",
    he: "לא זמין לאורחים.",
    tr: "Misafirler kullanamaz."
};

const REGISTRY_KEY = "obsidianscout:guest_links";
const REQUEST_TIMEOUT_MS = 20000;
/** Fired on window when the link's state changes: "ok", "pin" (open it again), "gone", "full" or "event". */
export const GUEST_STATUS_EVENT = "obsidianscout:guest-status";

let cachedContext;
let status = "ok";
let reopening = null;

function t(key, fallback) {
    return (typeof window !== "undefined" && window.Obsidianscout && typeof window.Obsidianscout.t === "function")
        ? window.Obsidianscout.t(key, fallback) : fallback;
}

// ---- Links opened on this device ------------------------------------------------------------------------------

/** { current, links: { [linkId]: { token, info } } } */
export function readGuestLinks() {
    try {
        const parsed = JSON.parse(localStorage.getItem(REGISTRY_KEY) || "{}");
        return { current: parsed.current || null, links: parsed.links && typeof parsed.links === "object" ? parsed.links : {} };
    } catch (e) {
        return { current: null, links: {} };
    }
}

function writeGuestLinks(registry) {
    try {
        if (Object.keys(registry.links).length) localStorage.setItem(REGISTRY_KEY, JSON.stringify(registry));
        else localStorage.removeItem(REGISTRY_KEY);
        return true;
    } catch (e) {
        return false;
    }
}

/** Remembers an opened link and makes it the one the guest pages use. False when this browser can't store it. */
export function rememberGuestLink(token, info) {
    const registry = readGuestLinks();
    registry.links[info.linkId] = { token, info };
    registry.current = info.linkId;
    return writeGuestLinks(registry);
}

/** Forgets a link and everything it left on this device, including entries that were never sent. */
export async function forgetGuestLink(linkId) {
    const registry = readGuestLinks();
    delete registry.links[linkId];
    if (registry.current === linkId) registry.current = Object.keys(registry.links)[0] || null;
    writeGuestLinks(registry);
    try {
        const prefix = scopeFor(linkId);
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (key && key.startsWith(prefix)) localStorage.removeItem(key);
        }
    } catch (e) { /* nothing stored */ }
    try { if (typeof caches !== "undefined") await caches.delete(cacheName(linkId)); } catch (e) { /* ignore */ }
    await new Promise((resolve) => {
        try {
            const req = indexedDB.deleteDatabase(guestQueueDbName(linkId));
            req.onsuccess = req.onerror = req.onblocked = () => resolve();
        } catch (e) { resolve(); }
    });
    try {
        await fetch("/api/guest/close", { method: "POST", credentials: "same-origin", headers: { "X-Requested-With": "XMLHttpRequest" } });
    } catch (e) { /* the session ends by itself */ }
}

// ---- This page --------------------------------------------------------------------------------------------------

/** { page, linkId, info } on a guest page, otherwise null. `info` is null until a link has been opened here. */
export function getGuestContext() {
    if (cachedContext !== undefined) return cachedContext;
    cachedContext = null;
    try {
        const match = window.location.pathname.match(/^\/guest\/([a-z0-9-]+)\/?$/);
        if (match && (GUEST_FORM_PAGES[match[1]] || match[1] === GUEST_LOCAL_PAGE || GUEST_ANALYSIS_PAGES.includes(match[1]))) {
            const registry = readGuestLinks();
            const link = registry.current ? registry.links[registry.current] : null;
            cachedContext = { page: match[1], linkId: link ? registry.current : null, token: link ? link.token : null, info: link ? link.info : null };
        }
    } catch (e) {
        cachedContext = null;
    }
    return cachedContext;
}

export function isGuestMode() {
    return getGuestContext() !== null;
}

/** Someone who isn't signed in as a team member: a guest, or a visitor looking at public data. */
export function isVisitorMode() {
    return isPublicMode() || isGuestMode();
}

function scopeFor(linkId) {
    return `guest:${linkId || "none"}:`;
}

/** Put before localStorage keys on guest pages, "" elsewhere. Never shared with an account's data. */
export function guestStorageScope() {
    const ctx = getGuestContext();
    return ctx ? scopeFor(ctx.linkId) : "";
}

export function guestQueueDbName(linkId) {
    return `obsidianscout_guest_queue_${linkId || "none"}`;
}

function cacheName(linkId) {
    return `obsidianscout-guest-${linkId}`;
}

/** Pages this link opens: forms first, then analysis, then the entries on this device. */
export function guestPages(info) {
    if (!info) return [];
    const forms = Object.keys(GUEST_FORM_PAGES).filter((page) => (info.forms || []).includes(GUEST_FORM_PAGES[page]));
    const pages = [...forms, ...GUEST_ANALYSIS_PAGES.filter((page) => (info.pages || []).includes(page))];
    return pages.length ? [...pages, GUEST_LOCAL_PAGE] : [];
}

export function isGuestFormPage(page) {
    return Boolean(GUEST_FORM_PAGES[page]);
}

/** Stand-in for a signed-in user, so pages written for one run unchanged. */
export function makeGuestUser(ctx = getGuestContext()) {
    const info = ctx.info;
    if (!info) return null;
    return {
        userId: "guest",
        username: t("guest.name", "Guest"),
        teamNumber: info.teamNumber,
        role: info.role === "SCOUT" ? "SCOUT" : "ANALYTICS",
        program: info.program,
        publicView: true,
        guest: true
    };
}

/** Sends the visitor to the start page when no link is open here, or this page isn't part of it. True if it did. */
export function leaveIfNotAllowed() {
    const ctx = getGuestContext();
    if (!ctx) return false;
    const pages = guestPages(ctx.info);
    if (pages.includes(ctx.page)) return false;
    window.location.replace(pages.length ? `/guest/${pages[0]}` : "/guest");
    return true;
}

// ---- Status -------------------------------------------------------------------------------------------------------

export function getGuestStatus() {
    return status;
}

function setStatus(next) {
    if (status === next) return;
    status = next;
    window.dispatchEvent(new CustomEvent(GUEST_STATUS_EVENT, { detail: { status: next } }));
}

/** Entries refused for these reasons stay on the device: the link can be opened again, or a member scans their QR code. */
const KEEP_CODES = {
    GUEST_SESSION_ENDED: "pin",
    GUEST_LINK_GONE: "gone",
    GUEST_LINK_FULL: "full",
    GUEST_EVENT_CHANGED: "event",
    GUEST_QR_ONLY: null
};

// ---- Requests -------------------------------------------------------------------------------------------------------

async function call(ctx, path, init = {}, signal = undefined) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const abort = () => controller.abort();
    if (signal) {
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
    }
    try {
        const response = await fetch(`/api/guest/${path}`, {
            credentials: "same-origin",
            cache: "no-store",
            ...init,
            signal: controller.signal,
            headers: { "Accept": "application/json", "X-Requested-With": "XMLHttpRequest", "X-Guest-Link": ctx.linkId || "", ...(init.headers || {}) }
        });
        const text = await response.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        // A venue's Wi-Fi sign-in page answers everything with its own HTML.
        if (response.ok && data === null) throw new TypeError("Not an answer from the server");
        return { response, data };
    } catch (e) {
        if (signal && signal.aborted) throw e;
        const err = new Error(t("guest.network_error", "Couldn't reach the server."));
        err.network = true;
        throw err;
    } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", abort);
    }
}

function failure({ response, data }) {
    const err = new Error((data && data.error) || t("guest.request_failed", "That didn't work. Try again."));
    err.status = response.status;
    err.data = data;
    err.code = data && data.errorCode;
    if (response.status >= 502 && response.status <= 504) err.network = true;
    if (err.code && err.code in KEEP_CODES) {
        err.keepOnDevice = true;
        if (KEEP_CODES[err.code]) setStatus(KEEP_CODES[err.code]);
    }
    return err;
}

/** Opens the link again with the stored token after its session ended. False when it needs the PIN. */
function reopen(ctx) {
    if (status === "pin" || !ctx.token) return Promise.resolve(false);
    reopening = reopening || (async () => {
        try {
            const result = await openGuestLink(ctx.token);
            return Boolean(result.info);
        } catch (e) {
            if (e.code === "GUEST_LINK_GONE") setStatus("gone");
            return false;
        } finally {
            reopening = null;
        }
    })();
    return reopening;
}

async function callWithSession(ctx, path, init, signal) {
    let result = await call(ctx, path, init, signal);
    if (result.response.status === 401 && await reopen(ctx)) result = await call(ctx, path, init, signal);
    if (!result.response.ok) throw failure(result);
    // Only a saved entry shows that a full link takes entries again.
    if (status === "pin" || status === "gone" || (status === "full" && init && init.method === "POST")) setStatus("ok");
    return result.data;
}

/** Trades a link's token (and PIN) for a session cookie. Answers { requiresPin } or { info }. */
export async function openGuestLink(token, pin = null) {
    const result = await call({ linkId: "" }, "open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pin ? { token, pin } : { token })
    });
    if (!result.response.ok) {
        const err = new Error((result.data && result.data.error) || t("guest.request_failed", "That didn't work. Try again."));
        err.status = result.response.status;
        err.code = result.data && result.data.errorCode;
        throw err;
    }
    return result.data;
}

/** Checks the link and picks up what the team changed about it. Leaves things as they are when offline. */
export async function refreshGuestInfo() {
    const ctx = getGuestContext();
    if (!ctx || !ctx.linkId) return null;
    try {
        const info = await callWithSession(ctx, "info");
        const registry = readGuestLinks();
        if (info && info.linkId === ctx.linkId && registry.links[ctx.linkId]) {
            registry.links[ctx.linkId].info = info;
            writeGuestLinks(registry);
            ctx.info = info;
        }
        return info;
    } catch (e) {
        return null;
    }
}

async function keepCopy(linkId, key, data) {
    try {
        if (typeof caches === "undefined") return;
        const cache = await caches.open(cacheName(linkId));
        await cache.put(`/api/guest/${key}`, new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } }));
    } catch (e) { /* no room, or not allowed here: the forms then need a connection */ }
}

async function readCopy(linkId, key) {
    try {
        if (typeof caches === "undefined") return undefined;
        const hit = await (await caches.open(cacheName(linkId))).match(`/api/guest/${key}`);
        return hit ? await hit.json() : undefined;
    } catch (e) {
        return undefined;
    }
}

/**
 * Turns fields a guest can't answer into a note saying so. They then have no input, so nothing (a draft, a canvas
 * button, a controller) can fill them in, and a required one doesn't hold up the form.
 */
export function closeBlockedFields(config) {
    if (!config || !Array.isArray(config.fields)) return config;
    return {
        ...config,
        fields: config.fields.map((field) => {
            if (!field || field.guestAllowed !== false || DECORATION.has(String(field.type || "").toLowerCase())) return field;
            return {
                id: field.id,
                label: field.label,
                phase: field.phase,
                type: "static_text",
                // By language, not by key: the form can be drawn before the translations are in.
                placeholder: BLOCKED_NOTE,
                required: false,
                options: [],
                guestBlocked: true
            };
        })
    };
}

/** request() for guest pages. */
export async function guestRequest(path, options = {}) {
    const ctx = getGuestContext();
    const method = (options.method || "GET").toUpperCase();
    const [base, query = ""] = String(path).split("#")[0].split("?");
    const rel = base.startsWith("/api/") ? base.slice("/api/".length).replace(/\/+$/, "") : "";

    if (method === "POST" && UPLOADS.has(rel)) {
        return callWithSession(ctx, rel, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(options.json === undefined ? {} : options.json)
        }, options.signal);
    }
    if (method === "GET" && ENTRY_READS.has(rel) && isGuestFormPage(ctx.page)) return [];
    if (method !== "GET" || !(FORM_READS.has(rel) || ANALYSIS_READS.has(rel))) {
        // The sign-in, chat, banners and the like: the pages take null as "nothing there".
        if (method === "GET" && /^(auth|push|banners|chat|notifications|version)(\/|$)/.test(rel)) return null;
        const err = new Error(t("guest.not_available", "Not available to guests"));
        err.status = 404;
        throw err;
    }

    const key = rel + (query ? `?${query}` : "");
    let data;
    if (FORM_READS.has(rel)) {
        try {
            data = await callWithSession(ctx, key, {}, options.signal);
            keepCopy(ctx.linkId, key, data);
        } catch (error) {
            // Offline, busy, or the link stopped working: the forms still make entries to keep or to show as a QR code.
            if (error.status === 404 || error.status === 400 || (options.signal && options.signal.aborted)) throw error;
            data = await readCopy(ctx.linkId, key);
            if (data === undefined) throw error;
        }
    } else {
        data = await callWithSession(ctx, key, {}, options.signal);
    }
    window.dispatchEvent(new CustomEvent("obsidianscout:data-fetched", { detail: { path } }));
    return CONFIG_READS.has(rel) ? closeBlockedFields(data) : data;
}

/** Marks what goes into a QR code, so the server cleans it and credits the link when a member scans it. */
export function markForQr(payload) {
    const ctx = getGuestContext();
    if (!ctx || !payload || typeof payload !== "object") return payload;
    const mark = { guest: true, guestLinkId: ctx.linkId };
    const marked = { ...payload, ...mark };
    if (Array.isArray(payload.entries)) {
        marked.entries = payload.entries.map((entry) => {
            if (!entry || typeof entry !== "object") return entry;
            // A stack of entries has each one's answers under "data", and only those reach the server.
            if (entry.data && typeof entry.data === "object") return { ...entry, data: { ...entry.data, ...mark } };
            return { ...entry, ...mark };
        });
    }
    return marked;
}

/** The token in a pasted link, or in just the part after the #. Null when it isn't a guest link of this site. */
export function tokenFromLink(text, origin = window.location.origin) {
    const raw = String(text || "").trim();
    if (/^[A-Za-z0-9_-]{20,64}$/.test(raw)) return raw;
    try {
        const url = new URL(raw);
        const token = url.hash.replace(/^#/, "");
        if (url.origin === origin && /^\/guest\/?$/.test(url.pathname) && /^[A-Za-z0-9_-]{20,64}$/.test(token)) return token;
    } catch (e) { /* not a link */ }
    return null;
}
