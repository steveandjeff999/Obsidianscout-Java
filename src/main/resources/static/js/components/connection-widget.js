/**
 * Component Connection Widget Module - ObsidianScout
 * Online/offline status widget, pending offline entry badge, and server version indicator.
 * Accurately probes and tracks server reachability (not just browser navigator.onLine).
 */

import { safeGetItem, safeSetItem } from '../base/storage.js';
import { t } from '../base/i18n.js';
import { CACHE_CONFIGS, readPendingQueue, isOfflineSyncInProgress } from '../services/offline-sync.js';
import { isLowBandwidth } from '../base/net-quality.js';

/** A slow event link can take longer than this for one round trip; give the probe room before calling it down. */
const PROBE_TIMEOUT_MS = 3500;
const LOW_BW_PROBE_TIMEOUT_MS = 12000;
/** Probe less often on a slow link: each one competes with real uploads. */
const PROBE_INTERVAL_MS = 6000;
const LOW_BW_PROBE_INTERVAL_MS = 20000;
const HIDDEN_PROBE_INTERVAL_MS = 20000;
/** An online page goes offline only after this many probes in a row fail (one lost packet isn't an outage). */
const PROBE_FAILURES_TO_OFFLINE = 2;
let _probeFailures = 0;

/** When the server was last found unreachable, kept for the tab so the next page starts out knowing it. */
const OFFLINE_SINCE_KEY = "obsidianscout:server_offline_since";
const REMEMBER_OFFLINE_MS = 2 * 60 * 1000;

function rememberedOffline() {
    try {
        const since = Number(sessionStorage.getItem(OFFLINE_SINCE_KEY) || 0);
        return since > 0 && Date.now() - since < REMEMBER_OFFLINE_MS;
    } catch (e) {
        return false;
    }
}

let _serverOnline = typeof navigator !== 'undefined' ? (navigator.onLine && !rememberedOffline()) : true;
let _isProbing = false;
let _probePromise = null;
let _probeTimer = null;
let _monitoringStarted = false;

/** Called on every page and every check: writing the same text again would repaint it. */
function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
}

export function isServerOnline() {
    return _serverOnline && (typeof navigator === 'undefined' || navigator.onLine);
}

/**
 * Leaving a page cancels its requests, which look just like a lost connection. Without this the next page would start
 * out offline. A download link also announces leaving but stays on the page, so it only counts for a moment.
 */
const LEAVING_MS = 5000;
let _leavingAt = 0;
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    ["beforeunload", "pagehide"].forEach((name) => window.addEventListener(name, () => { _leavingAt = Date.now(); }));
    window.addEventListener("pageshow", () => { _leavingAt = 0; });
}

export function setServerOnline(status) {
    const nextStatus = !!status;
    if (!nextStatus && Date.now() - _leavingAt < LEAVING_MS) return;
    const changed = _serverOnline !== nextStatus;
    _serverOnline = nextStatus;
    try {
        if (nextStatus) sessionStorage.removeItem(OFFLINE_SINCE_KEY);
        else sessionStorage.setItem(OFFLINE_SINCE_KEY, String(Date.now()));
    } catch (e) { /* ignore */ }
    updateConnectionStatus(isServerOnline());
    if (changed && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent("obsidianscout:connection-changed", {
            detail: { online: isServerOnline() }
        }));
    }
}

export async function checkServerConnection({ force = false } = {}) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setServerOnline(false);
        return false;
    }

    if (_probePromise) {
        return _probePromise;
    }

    if (_isProbing && !force) {
        return isServerOnline();
    }

    _isProbing = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), isLowBandwidth() ? LOW_BW_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS);
    const probeFailed = () => {
        _probeFailures++;
        if (!_serverOnline || _probeFailures >= PROBE_FAILURES_TO_OFFLINE) {
            setServerOnline(false);
            return false;
        }
        // Still shown online; check again shortly instead of waiting a full interval.
        setTimeout(() => checkServerConnection(), 2000);
        return false;
    };

    _probePromise = (async () => {
        try {
            const res = await fetch("/api/version", {
                method: "GET",
                cache: "no-store",
                credentials: "same-origin",
                headers: {
                    "Accept": "application/json",
                    "X-Requested-With": "XMLHttpRequest",
                    "Cache-Control": "no-cache"
                },
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            // Venue Wi-Fi sign-in pages answer every address with 200 and an HTML page. Only this server's own JSON
            // reply counts as reachable.
            let data = null;
            if (res.ok) {
                try {
                    data = await res.json();
                } catch (jsonErr) {
                    data = null;
                }
            }
            if (res.ok && data && data.version) {
                try {
                    if (data && data.version) {
                        safeSetItem("obsidianscout:server_version", data.version);
                        const versionEl = document.getElementById("server-version") || document.querySelector(".sidebar #server-version");
                        if (versionEl) {
                            const displayVer = data.version.startsWith("v") ? data.version : `v${data.version}`;
                            setText(versionEl, `Server ${displayVer}`);
                        }
                    }
                } catch (displayErr) {
                    // Showing the version is cosmetic.
                }
                _probeFailures = 0;
                setServerOnline(true);
                return true;
            } else {
                // 502/503/504, a server error, or a captive portal page
                return probeFailed();
            }
        } catch (e) {
            clearTimeout(timeoutId);
            return probeFailed();
        } finally {
            _isProbing = false;
            _probePromise = null;
        }
    })();

    return _probePromise;
}

export function startConnectionMonitoring() {
    if (_monitoringStarted || typeof window === 'undefined') return;
    _monitoringStarted = true;

    const scheduleNextProbe = () => {
        if (_probeTimer) clearTimeout(_probeTimer);
        const interval = document.hidden ? HIDDEN_PROBE_INTERVAL_MS : (isLowBandwidth() ? LOW_BW_PROBE_INTERVAL_MS : PROBE_INTERVAL_MS);
        _probeTimer = setTimeout(async () => {
            await checkServerConnection();
            scheduleNextProbe();
        }, interval);
    };

    window.addEventListener("online", () => {
        checkServerConnection({ force: true });
    });

    window.addEventListener("offline", () => {
        setServerOnline(false);
    });

    window.addEventListener("focus", () => {
        checkServerConnection({ force: true });
    });

    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
            checkServerConnection({ force: true });
        }
        scheduleNextProbe();
    });

    scheduleNextProbe();
}

export function injectConnectionWidget(sidebar) {
    const brand = sidebar.querySelector(".sidebar-brand");
    if (!brand) return;

    let widget = sidebar.querySelector("#connection-status-widget") || document.getElementById("connection-status-widget");
    if (!widget) {
        widget = document.createElement("div");
        widget.id = "connection-status-widget";
        widget.className = `connection-widget ${isServerOnline() ? "online" : "offline"}`;
        widget.innerHTML = `
            <span class="status-dot"></span>
            <span class="status-text">${isServerOnline() ? "Online" : "Offline"}</span>
            <button id="btn-sync-offline" class="btn-sync-offline hidden">Sync (0)</button>
        `;

        const anchor = sidebar.querySelector(".sidebar-header") || brand;
        anchor.after(widget);

        const syncBtn = widget.querySelector("#btn-sync-offline");
        if (syncBtn) {
            syncBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                if (window.Obsidianscout && typeof window.Obsidianscout.syncOfflineEntries === 'function') {
                    window.Obsidianscout.syncOfflineEntries();
                }
            });
        }
    }

    startConnectionMonitoring();
    updateConnectionStatus();
    checkServerConnection();
}

let _lastPendingCount = null;

export function updateConnectionStatus(forcedStatus = null) {
    let count = 0;
    for (const type in CACHE_CONFIGS) {
        const config = CACHE_CONFIGS[type];
        count += readPendingQueue(config.key).length;
    }
    // Pages call this after saving offline; let the scouting-page sync banner know the queue changed.
    if (_lastPendingCount !== count && typeof window !== 'undefined') {
        _lastPendingCount = count;
        window.dispatchEvent(new CustomEvent("obsidianscout:pending-entries-changed"));
    }

    const widget = document.getElementById("connection-status-widget");
    if (!widget) return;

    const dot = widget.querySelector(".status-dot");
    const text = widget.querySelector(".status-text");
    const syncBtn = widget.querySelector("#btn-sync-offline");

    const isOnline = (forcedStatus !== null) ? !!forcedStatus : isServerOnline();

    if (isOnline) {
        widget.classList.remove("offline");
        widget.classList.add("online");
        if (text) {
            setText(text, (typeof t === 'function') ? t('connection.online', 'Online') : 'Online');
        }
        if (syncBtn) {
            if (count > 0 && isOfflineSyncInProgress()) {
                syncBtn.classList.remove("hidden");
                syncBtn.textContent = (typeof t === 'function' ? t('connection.syncing', 'Syncing...') : 'Syncing...');
                syncBtn.disabled = true;
            } else if (count > 0) {
                syncBtn.classList.remove("hidden");
                syncBtn.textContent = `${(typeof t === 'function' ? t('connection.sync','Sync') : 'Sync')} (${count})`;
                syncBtn.disabled = false;
            } else {
                syncBtn.classList.add("hidden");
            }
        }
    } else {
        widget.classList.remove("online");
        widget.classList.add("offline");
        if (text) {
            setText(text, (typeof t === 'function') ? t('connection.offline','Offline') : 'Offline');
        }
        if (syncBtn) {
            if (count > 0) {
                syncBtn.classList.remove("hidden");
                syncBtn.textContent = `${(typeof t === 'function' ? t('connection.pending','Pending') : 'Pending')} (${count})`;
                syncBtn.disabled = true;
            } else {
                syncBtn.classList.add("hidden");
            }
        }
    }
}

export async function renderServerVersion(sidebar) {
    try {
        const sb = sidebar || document.querySelector(".sidebar");
        if (!sb) return;
        const versionEl = sb.querySelector("#server-version") || document.getElementById("server-version");
        if (!versionEl) return;

        const cachedVersion = safeGetItem("obsidianscout:server_version");
        if (cachedVersion) {
            const displayVer = cachedVersion.startsWith("v") ? cachedVersion : `v${cachedVersion}`;
            setText(versionEl, `Server ${displayVer}`);
        }

        checkServerConnection();
    } catch (e) {
        console.warn("Failed to fetch server version:", e);
    }
}

