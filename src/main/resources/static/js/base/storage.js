/**
 * Base Storage Module - ObsidianScout
 * LocalStorage wrappers, cache clearance, and scroll position persistence.
 */

export {
    getDb,
    getHttpCache,
    getHttpCacheSync,
    setHttpCache,
    removeHttpCache,
    clearAllHttpCaches,
    purgeScoutingHttpCache,
    pruneHttpCaches,
    migrateLocalStorageToIdb,
    isScoutingDataPath
} from './idb-cache.js';

import { clearAllHttpCaches } from './idb-cache.js';
import { guestStorageScope } from './guest-mode.js';

/** How this device looks, which stays the same for everyone using it. */
const SHARED_KEYS = ["obsidian-", "obsidianscout:lang", "obsidianscout:nav_layout", "obsidianscout:enable_page_colors",
    "obsidianscout:qr_max_chunk_size", "obsidianscout:server_version"];

/** On guest pages everything else is kept under the link, so a guest never reads or changes an account's data. */
function scoped(key) {
    const scope = guestStorageScope();
    return !scope || SHARED_KEYS.some((shared) => String(key).startsWith(shared)) ? key : scope + key;
}

export function safeGetItem(key) {
    try {
        return localStorage.getItem(scoped(key));
    } catch (e) {
        console.warn("[Storage] Failed to read from localStorage:", e);
        return null;
    }
}

export function safeSetItem(key, value) {
    key = scoped(key);
    try {
        localStorage.setItem(key, value);
        return true;
    } catch (e) {
        const isQuota = e && (e.name === "QuotaExceededError" || e.code === 22 || e.code === 1014);
        if (isQuota) {
            console.warn("[Storage] QuotaExceededError detected on localStorage. Purging stale cache keys to reclaim space...");
            try {
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const k = localStorage.key(i);
                    if (k && (k.startsWith("cache:") || k.startsWith("etag:")) && k !== "cache:/api/auth/me" && k !== "cache:/api/settings") {
                        localStorage.removeItem(k);
                    }
                }
                localStorage.setItem(key, value);
                return true;
            } catch (retryErr) {
                console.error("[Storage] Failed to write even after emergency cleanup:", retryErr);
                return false;
            }
        }
        console.warn("[Storage] Failed to write to localStorage:", e);
        return false;
    }
}

export function safeRemoveItem(key) {
    try {
        localStorage.removeItem(scoped(key));
        if (key && key.startsWith("cache:")) {
            localStorage.removeItem(scoped("etag:" + key.substring(6)));
        }
    } catch (e) {
        console.warn("[Storage] Failed to remove from localStorage:", e);
    }
}

export function clearAllCaches() {
    try {
        clearAllHttpCaches().catch(err => console.warn("[Storage] Failed to clear IDB caches:", err));
    } catch (_) {}

    try {
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && (key.startsWith("cache:") || key.startsWith("etag:")) && key !== "cache:/api/auth/me" && key !== "etag:/api/auth/me") {
                keysToRemove.push(key);
            }
        }
        keysToRemove.forEach(k => safeRemoveItem(k));
    } catch (e) {
        console.warn("[Storage] Failed to clear caches:", e);
    }
}

export function saveScrollPositions() {
    try {
        const scrolls = {
            windowX: window.scrollX || window.pageXOffset,
            windowY: window.scrollY || window.pageYOffset,
            elements: []
        };
        document.querySelectorAll('.table-scroll, .main-content, .sidebar').forEach((el, index) => {
            if (el.scrollTop > 0 || el.scrollLeft > 0) {
                scrolls.elements.push({
                    index: index,
                    class: el.className,
                    id: el.id,
                    top: el.scrollTop,
                    left: el.scrollLeft
                });
            }
        });
        safeSetItem("obsidianscout:scroll_positions", JSON.stringify(scrolls));
    } catch (e) {
        console.warn("Failed to save scroll positions:", e);
    }
}

export function restoreScrollPositions() {
    try {
        const saved = safeGetItem("obsidianscout:scroll_positions");
        if (!saved) return;
        safeRemoveItem("obsidianscout:scroll_positions");
        const scrolls = JSON.parse(saved);
        if (!scrolls) return;

        setTimeout(() => {
            window.scrollTo(scrolls.windowX || 0, scrolls.windowY || 0);
            
            scrolls.elements.forEach(item => {
                let el = null;
                if (item.id) {
                    el = document.getElementById(item.id);
                } else {
                    const candidates = document.querySelectorAll('.table-scroll, .main-content, .sidebar');
                    if (candidates[item.index]) {
                        el = candidates[item.index];
                    }
                }
                if (el) {
                    el.scrollTop = item.top;
                    el.scrollLeft = item.left;
                }
            });
        }, 100);
    } catch (e) {
        console.warn("Failed to restore scroll positions:", e);
    }
}
