/**
 * Base Auth Module - ObsidianScout
 * Session verification, user info fetching, route authentication gating, role checks, and logout.
 */

import { denyAccess, showAccessNotice, signInUrlForHere } from './access.js';
import { safeGetItem, safeSetItem, safeRemoveItem } from './storage.js';
import { request, getCachedData } from './http.js';
import { clearAllHttpCaches } from './idb-cache.js';
import { isPublicMode, makePublicUser } from './public-mode.js';
import { isGuestMode, isVisitorMode, makeGuestUser } from './guest-mode.js';
import { refreshStatboticsVisibility } from './statbotics.js';

const STATUS_TTL_MS = 5000;
let _statusPromise = null;
let _statusCache = { loggedIn: null, expiresAt: 0 };

export function markLoginStatus(loggedIn) {
    if (loggedIn === null || loggedIn === undefined) {
        _statusCache = { loggedIn: null, expiresAt: 0 };
        return;
    }
    _statusCache = { loggedIn: !!loggedIn, expiresAt: Date.now() + STATUS_TTL_MS };
}

export const ROLE_HIERARCHY = ["SUPERADMIN", "ADMIN", "ANALYTICS", "CUSTOM", "SCOUT"];

/** Pages gated by a server feature flag (#84, config/FeatureFlags.kt). */
export const PAGE_FEATURE_FLAGS = {
    "assistant": "local_ai",
    "agent-review": "agent_proposals",
    "automations": "agent_proposals",
    "assistant-features": "agent_proposals",
    "my-stats": "my_stats",
    "chat": "team_chat",
    "alliances": "scouting_alliances",
    "alliance-edit": "scouting_alliances",
    "custom-analytics": "custom_analytics",
    "match-predictions": "match_predictions",
    "prediction-leaderboard": "match_predictions",
    "battery-tracker": "battery_tracker",
    "match-checklist": "match_checklist"
};

/** Roles whose pages come from the team settings: a role page list, or for CUSTOM the user's own picks. */
export const PAGE_LIST_ROLES = ["SCOUT", "CUSTOM", "ANALYTICS", "ADMIN"];

export function allowedPagesForRole(role, settings) {
    if (!settings) return null;
    if (role === "SCOUT") return settings.scoutPages;
    if (role === "CUSTOM") return settings.customPages || ["dashboard", "my-assignments"];
    if (role === "ANALYTICS") return settings.analyticsPages;
    return settings.adminPages;
}

export async function checkLoginStatus() {
    if (isVisitorMode()) return true;
    // Server already known to be unreachable: don't hold the page for a check that can only time out. The cached
    // sign-in stands until the server answers again.
    try {
        const knownOffline = window.Obsidianscout && typeof window.Obsidianscout.isServerOnline === 'function' &&
            !window.Obsidianscout.isServerOnline();
        if (knownOffline && safeGetItem("cache:/api/auth/me")) return true;
    } catch (e) { /* fall through to the real check */ }

    if (_statusCache.loggedIn !== null && _statusCache.expiresAt > Date.now()) {
        return _statusCache.loggedIn;
    }
    if (_statusPromise) {
        return _statusPromise;
    }

    _statusPromise = (async () => {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 5000);
            const response = await fetch("/api/auth/status", {
                method: "GET",
                credentials: "same-origin",
                headers: { "Accept": "application/json" },
                signal: controller.signal
            }).finally(() => clearTimeout(timeoutId));

            if (response.status === 401) {
                markLoginStatus(false);
                return false;
            }
            if (!response.ok) {
                const cachedMe = safeGetItem("cache:/api/auth/me");
                if (cachedMe) {
                    console.warn("[Offline Cache] Server status check failed (not 401). Assuming logged in from cache.");
                    markLoginStatus(true);
                    return true;
                }
                markLoginStatus(false);
                return false;
            }
            const data = await response.json();
            const loggedIn = !!(data && data.loggedIn);
            markLoginStatus(loggedIn);
            return loggedIn;
        } catch (error) {
            const cachedMe = safeGetItem("cache:/api/auth/me");
            if (cachedMe) {
                console.warn("[Offline Cache] Network check failed. Assuming logged in from cache.", error);
                markLoginStatus(true);
                return true;
            }
            return false;
        } finally {
            _statusPromise = null;
        }
    })();

    return _statusPromise;
}

export async function getMe(options = {}) {
    if (isPublicMode()) return makePublicUser();
    if (isGuestMode()) return makeGuestUser();
    try {
        const result = await request("/api/auth/me", options);
        const user = result ? (result.user || result) : null;
        if (user) {
            markLoginStatus(true);
            refreshStatboticsVisibility();
        }
        return user;
    } catch (error) {
        if (error && error.status === 401) {
            markLoginStatus(false);
        }
        return null;
    }
}

/**
 * Checks if the user's role is at least the required level.
 * E.g. hasRole("ADMIN", "ADMIN") = true
 *      hasRole("SUPERADMIN", "ADMIN") = true
 *      hasRole("SCOUT", "ADMIN") = false
 */
export function hasRole(userRole, requiredRole) {
    const userIdx = ROLE_HIERARCHY.indexOf(userRole);
    const reqIdx = ROLE_HIERARCHY.indexOf(requiredRole);
    if (userIdx === -1 || reqIdx === -1) return false;
    return userIdx <= reqIdx;
}

export function isAdmin(role) {
    return hasRole(role, "ADMIN");
}

/** Team admin pages a CUSTOM user can be given (matches CUSTOM_ROLE_ADMIN_PAGES on the server). */
export const CUSTOM_ADMIN_PAGES = ["assignments", "admin-settings", "users", "scouter-report", "banners"];

/** The cached team settings, or null. */
function cachedSettings() {
    try {
        const text = safeGetItem("cache:/api/settings");
        if (!text) return null;
        const parsed = JSON.parse(text);
        return parsed.settings || parsed;
    } catch (e) {
        return null;
    }
}

/** Whether [role] may use the team admin page [page]: admins always, a CUSTOM user when it was picked for them. */
export function canUseAdminPage(role, page) {
    if (isAdmin(role)) return true;
    if (role !== "CUSTOM" || !CUSTOM_ADMIN_PAGES.includes(page)) return false;
    const settings = cachedSettings();
    return Boolean(settings && Array.isArray(settings.customPages) && settings.customPages.includes(page));
}

export function isSuperAdmin(role) {
    return role === "SUPERADMIN";
}

export function canAccessAnalytics(role) {
    return hasRole(role, "ANALYTICS");
}

/**
 * Whether a server feature flag (#84, config/FeatureFlags.kt) is on for this user's team, from the cached
 * /api/auth/me response. Unknown or missing flags count as off.
 */
export function hasFeature(key) {
    try {
        const parsed = getCachedData("/api/auth/me");
        return Boolean(parsed) && Array.isArray(parsed.features) && parsed.features.includes(key);
    } catch (e) {
        return false;
    }
}

/**
 * Smooth navigation's flag, or null while the account isn't in the cache (the client drops it now and then, and
 * fetches it again). Unlike a feature that is hidden, "not known right now" must not switch how pages are opened.
 */
export function softNavigationFlag() {
    const cached = getCachedData("/api/auth/me");
    return cached && Array.isArray(cached.features) ? cached.features.includes("soft_navigation") : null;
}

export async function requireAuth() {
    // Public data views need no sign-in: pages run as a read-only stand-in for the owner team.
    if (isPublicMode()) return makePublicUser();
    // Nor do guests: the link they opened decides what they can do.
    if (isGuestMode()) return makeGuestUser();

    // Fetch user profile and team settings in parallel instead of serially checking /status -> /me -> /settings.
    const [me, settingsResponse] = await Promise.all([
        getMe(),
        request("/api/settings").catch((e) => {
            console.warn("Failed to pre-fetch settings for role adjustments:", e);
            return null;
        })
    ]);

    if (!me) {
        window.location.replace(signInUrlForHere());
        return null;
    }

    let settings = settingsResponse ? (settingsResponse.settings || settingsResponse) : null;
    if (!settings) {
        try {
            const cachedText = safeGetItem("cache:/api/settings");
            if (cachedText) {
                const parsed = JSON.parse(cachedText);
                settings = parsed.settings || parsed;
            }
        } catch (err) {}
    }

    // Verify page-level access permissions
    const currentPage = typeof document !== 'undefined' && document.body && document.body.getAttribute("data-page");
    const superAdminPages = ["cluster-management", "feature-flags", "storage-manager", "error-reports", "load-profiler", "server-insights", "fcm-settings", "migration", "redis-status", "blob-storage"];

    if (currentPage && me) {
        if (superAdminPages.includes(currentPage) && !isSuperAdmin(me.role)) {
            denyAccess("superadmin");
            return null;
        }
        const requiredFlag = PAGE_FEATURE_FLAGS[currentPage];
        if (requiredFlag && !hasFeature(requiredFlag)) {
            denyAccess("feature");
            return null;
        }
    }

    if (currentPage && settings && PAGE_LIST_ROLES.includes(me.role)) {
        const allowedPages = allowedPagesForRole(me.role, settings);
        if (allowedPages && Array.isArray(allowedPages)) {
            const bypassPages = ["settings", "controller-settings", "login", "index", "dashboard", "theme-editor", "team", "reset-password", "config-migration", "schema-history", "tutorials", "my-assignments", "assistant", "match-checklist", "battery-tracker", "match-predictions", "prediction-leaderboard", "my-stats", "agent-review", "automations", "assistant-features"];
            if (isAdmin(me.role) || isSuperAdmin(me.role)) {
                bypassPages.push("assignments");
            }
            const isAllowed = bypassPages.includes(currentPage) || allowedPages.includes(currentPage) ||
                (currentPage === "cache-manager" && (allowedPages.includes("cache-manager") || allowedPages.includes("scout-history") || allowedPages.includes("history")));
            if (!superAdminPages.includes(currentPage) && !isAllowed) {
                denyAccess("role", { fallback: allowedPages.includes("dashboard") ? "/dashboard" : "/config" });
                return null;
            }
        }
    }
    if (getCachedData("/api/auth/me")?.termsAccepted === false) {
        import("/js/components/terms-gate.js").then((gate) => gate.showTermsGate())
            .catch((e) => console.warn("[Terms] Could not show the terms:", e));
    }

    try {
        showAccessNotice(me);
    } catch (e) {
        console.warn("[Auth] Could not explain the last redirect:", e);
    }

    try {
        if (window.Obsidianscout && typeof window.Obsidianscout.initTour === 'function') {
            window.Obsidianscout.initTour(me);
        }
    } catch (e) {
        console.warn("Failed to initialize ObsidianScout Tour:", e);
    }

    // Setup Wizard Auto Trigger
    // Re-sync localStorage with the server's authoritative flag. If the server already
    // knows setup is complete, write the dismiss key now so a cleared cache (or a new
    // device/browser) never causes the wizard to re-appear spuriously.
    if (settings && settings.setupWizardCompleted) {
        safeSetItem("obsidianscout:setup-wizard-dismissed", "true");
    }
    const wizardDismissedLocally = safeGetItem("obsidianscout:setup-wizard-dismissed") === "true";
    if (settings && isAdmin(me.role) && !settings.setupWizardCompleted && !wizardDismissedLocally) {
        const bypassPages = ["login", "index", "reset-password", "migration"];
        if (currentPage && !bypassPages.includes(currentPage)) {
            setTimeout(() => {
                if (!document.getElementById("setup-wizard-backdrop")) {
                    if (window.Obsidianscout && typeof window.Obsidianscout.showSetupWizardModal === 'function') {
                        window.Obsidianscout.showSetupWizardModal(me, settings);
                    }
                }
            }, 400);
        }
    }

    return me;
}

/**
 * Call after a successful sign-in with the response from the login endpoint. If a different
 * account than the last cached one signed in, cached API responses from the previous account
 * are cleared so they can't be shown offline. The same account keeps its offline cache.
 */
export async function resetCachesForUser(loginResponse) {
    markLoginStatus(null);
    try {
        const newUserId = loginResponse?.user?.userId;
        const previousUserId = getCachedData("/api/auth/me")?.user?.userId;
        if (!newUserId || newUserId !== previousUserId) {
            await clearAllHttpCaches(false);
        }
    } catch (e) {
        console.warn("[Auth] Failed to reset caches after sign-in:", e);
    }
}

/** Signs out on the server and clears this account's cached data. */
export async function signOut() {
    try {
        await request("/api/auth/logout", { method: "POST" });
        // Shared tablets: don't leave this account's cached data for the next person.
        // Offline submission queues and form drafts are stored separately and are kept.
        markLoginStatus(false);
        safeRemoveItem("obsidianscout:push_sub_meta");
        await clearAllHttpCaches(false);
        safeRemoveItem("cache:/api/auth/me");
        window.location.href = "/";
    } catch (error) {
        if (window.Obsidianscout && typeof window.Obsidianscout.showToast === 'function') {
            window.Obsidianscout.showToast(error.message || "Failed to sign out", "error");
        }
    }
}

export function wireLogout() {
    const button = document.querySelector("[data-action='logout']");
    // The shell and the page both call this, and the sidebar outlives a page with smooth navigation.
    if (!button || button.dataset.logoutWired === "true") {
        return;
    }
    button.dataset.logoutWired = "true";
    button.addEventListener("click", async () => {
        // Entries still on this device stay queued after signing out; say so before the scout walks away.
        try {
            const summary = window.Obsidianscout && typeof window.Obsidianscout.getPendingSummary === 'function'
                ? window.Obsidianscout.getPendingSummary() : null;
            const waiting = summary ? summary.total - (summary.otherTeam || 0) : 0;
            if (waiting > 0) {
                const message = `${waiting} ${waiting === 1 ? "entry saved on this device hasn't" : "entries saved on this device haven't"} uploaded yet.\n\n` +
                    `If you sign out now, ${waiting === 1 ? "it stays" : "they stay"} on this device and ${waiting === 1 ? "uploads" : "upload"} the next time someone from your team signs in here. ` +
                    `To upload ${waiting === 1 ? "it" : "them"} now, cancel and press Sync while connected.\n\nSign out anyway?`;
                if (!await window.Obsidianscout.confirmDialog(message)) return;
            }
        } catch (e) { /* never block signing out */ }
        await signOut();
    });
}
