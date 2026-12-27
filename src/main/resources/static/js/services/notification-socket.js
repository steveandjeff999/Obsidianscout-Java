/**
 * Service Notification Socket Module - ObsidianScout
 * Listens on /api/ws/notifications for Slack banners.
 *
 * Only one tab holds the socket (a Web Lock); it shares every message with the other tabs over a
 * BroadcastChannel. A banner shows in the focused tab. When no tab is focused it waits in a short queue in
 * localStorage and shows when the user comes back (if it is still under five minutes old). After a reconnect the
 * socket owner asks the server for anything it missed.
 */

import { getActiveEventKey, request } from '../base/http.js';
import { checkLoginStatus } from '../base/auth.js';
import { isVisitorMode } from '../base/guest-mode.js';
import { showSlackBanner } from '../components/slack-banner.js';

const LOCK_NAME = "obsidianscout-notification-socket";
const CHANNEL_NAME = "obsidianscout-notifications";
const PENDING_KEY = "obsidianscout.slack.pending";
const SEEN_KEY = "obsidianscout.slack.seen";
const LAST_AT_KEY = "obsidianscout.slack.lastAt";
const MAX_AGE_MS = 5 * 60 * 1000;
const INVALIDATE_EVENT = "obsidianscout:invalidate";
const RECONNECTED_EVENT = "obsidianscout:socket-reconnected";
/** Export my data (#87): the background export finished (detail: status, jobId, downloadUrl, title, body). */
const USER_EXPORT_EVENT = "obsidianscout:user-export";

let channel = null;
let started = false;

/**
 * Runs [handler] when the server says data under any of [topics] changed (e.g. "chat", "assignments",
 * "alliance-selection", "banners", "access", "scouting", "pit-scouting", "qual-scouting", "rankings"). Calls arriving
 * close together are combined into one. A change to shared event data names its event and is dropped here unless it's
 * the one the page is on: [getEventKey] when given, otherwise the team's active event. Returns an unsubscribe function.
 */
export function onInvalidate(topics, handler, debounceMs = 300, getEventKey = getActiveEventKey) {
    const wanted = new Set(topics);
    const gathered = new Set();
    let timer = null;
    const listener = (event) => {
        const changed = (event.detail && event.detail.topics) || [];
        if (!changed.some((t) => wanted.has(t))) return;
        const changedEvent = event.detail.eventKey;
        const shownEvent = changedEvent ? (getEventKey() || "") : "";
        if (shownEvent && shownEvent.toLowerCase() !== changedEvent.toLowerCase()) return;
        changed.forEach((t) => gathered.add(t));
        // The wait starts at the first change and isn't restarted, so a steady stream of changes can't hold it off.
        if (timer !== null) return;
        timer = setTimeout(() => {
            timer = null;
            const topicsChanged = Array.from(gathered);
            gathered.clear();
            handler(topicsChanged);
        }, debounceMs);
    };
    window.addEventListener(INVALIDATE_EVENT, listener);
    return () => {
        clearTimeout(timer);
        window.removeEventListener(INVALIDATE_EVENT, listener);
    };
}

function readJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
        return fallback;
    }
}

function writeJson(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {}
}

function isFresh(n) {
    const at = Date.parse(n.createdAt || "");
    return !Number.isNaN(at) && Date.now() - at < MAX_AGE_MS;
}

/** Shows queued banners in this tab if it has focus. */
function flush() {
    if (document.visibilityState !== "visible" || !document.hasFocus()) return;
    const pending = readJson(PENDING_KEY, []);
    if (!pending.length) return;
    writeJson(PENDING_KEY, []);
    const seen = new Set(readJson(SEEN_KEY, []));
    pending.filter((n) => !seen.has(n.id) && isFresh(n)).forEach((n) => {
        seen.add(n.id);
        showSlackBanner(n);
    });
    writeJson(SEEN_KEY, Array.from(seen).slice(-200));
}

function receive(n) {
    if (n && n.type === "invalidate" && Array.isArray(n.topics)) {
        window.dispatchEvent(new CustomEvent(INVALIDATE_EVENT, { detail: { topics: n.topics, eventKey: n.eventKey } }));
        return;
    }
    if (n && n.type === "reconnected") {
        window.dispatchEvent(new CustomEvent(RECONNECTED_EVENT));
        return;
    }
    if (n && n.type === "user_export") {
        window.dispatchEvent(new CustomEvent(USER_EXPORT_EVENT, { detail: n }));
        // Every tab gets the message; only a visible one shows the note.
        if (n.status === "ready" && n.downloadUrl && document.visibilityState === "visible") showExportReady(n);
        return;
    }
    if (!n || n.type !== "slack_notification" || !n.id) return;
    const seen = readJson(SEEN_KEY, []);
    if (seen.includes(n.id)) return;
    const pending = readJson(PENDING_KEY, []).filter((p) => p.id !== n.id && isFresh(p));
    pending.push(n);
    writeJson(PENDING_KEY, pending.slice(-20));
    flush();
}

/** A note with a download link that stays until it is used or closed. */
function showExportReady(n) {
    const id = `export-ready-${n.jobId}`;
    if (document.getElementById(id)) return;
    let root = document.getElementById("toast-root");
    if (!root) {
        root = document.createElement("div");
        root.id = "toast-root";
        document.body.appendChild(root);
    }
    const note = document.createElement("div");
    note.id = id;
    note.className = "toast success export-ready-toast";
    note.setAttribute("role", "status");
    const text = document.createElement("span");
    text.textContent = `${n.title || "Your data export is ready"}. ${n.body || ""}`.trim();
    const link = document.createElement("a");
    link.href = n.downloadUrl;
    link.className = "btn btn-sm";
    link.setAttribute("download", "");
    link.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">download</span>';
    link.appendChild(document.createTextNode(" " + ((window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t("export.download", "Download") : "Download")));
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn btn-sm btn-ghost";
    close.setAttribute("aria-label", "Close");
    close.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">close</span>';
    link.addEventListener("click", () => setTimeout(() => note.remove(), 500));
    close.addEventListener("click", () => note.remove());
    note.append(text, link, close);
    root.appendChild(note);
}

/** Called in the socket-owning tab for every message: handle here and pass to the other tabs. */
function dispatch(n) {
    if (n && n.createdAt) {
        const last = readJson(LAST_AT_KEY, null);
        if (!last || n.createdAt > last) writeJson(LAST_AT_KEY, n.createdAt);
    }
    if (channel) channel.postMessage(n);
    receive(n);
}

async function catchUp() {
    const since = readJson(LAST_AT_KEY, null) || new Date(Date.now() - MAX_AGE_MS).toISOString();
    try {
        const missed = await request(`/api/slack/notifications?since=${encodeURIComponent(since)}`, { noCache: true, timeoutMs: 5000 });
        if (Array.isArray(missed)) missed.forEach(dispatch);
    } catch (e) {}
}

/** Keeps a socket open until the user is signed out. Resolves only when it gives up. */
function runSocket() {
    return new Promise((resolve) => {
        let backoff = 5000;
        let stopped = false;
        let everConnected = false;
        const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws/notifications`;

        const connect = () => {
            if (stopped) return;
            let socket;
            try {
                socket = new WebSocket(url);
            } catch (e) {
                setTimeout(connect, backoff);
                return;
            }
            socket.addEventListener("open", () => {
                backoff = 5000;
                catchUp();
                // Changes made while the socket was down were never announced.
                if (everConnected) dispatch({ type: "reconnected" });
                everConnected = true;
            });
            socket.addEventListener("message", (event) => {
                try {
                    dispatch(JSON.parse(event.data));
                } catch (e) {}
            });
            socket.addEventListener("close", async (event) => {
                // 1008 = policy violation: the server closes the socket when there is no session.
                if (event.code === 1008 && !(await checkLoginStatus().catch(() => true))) {
                    stopped = true;
                    resolve();
                    return;
                }
                // Randomised so that everyone dropped by a server restart doesn't reconnect in step.
                setTimeout(connect, backoff * (0.5 + Math.random()));
                backoff = Math.min(backoff * 2, 60000);
            });
        };
        connect();
    });
}

export async function initNotificationSocket() {
    if (started || typeof WebSocket === "undefined") return;
    const page = document.body && document.body.dataset.page;
    if (["login", "reset-password", "landing", "docs", "contact"].includes(page)) return;
    if (isVisitorMode() || location.pathname.startsWith("/shared/") || location.pathname.startsWith("/public")) return;
    if (!(await checkLoginStatus().catch(() => false)) || started) return;
    started = true;

    if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(CHANNEL_NAME);
        channel.addEventListener("message", (event) => receive(event.data));
    }
    window.addEventListener("focus", flush);
    document.addEventListener("visibilitychange", flush);

    if (navigator.locks && typeof navigator.locks.request === "function") {
        navigator.locks.request(LOCK_NAME, () => runSocket()).catch(() => {});
    } else {
        runSocket();
    }
}

/** Lets other modules (the admin "Send test banner" button) show a banner without the socket. */
export { showSlackBanner };
