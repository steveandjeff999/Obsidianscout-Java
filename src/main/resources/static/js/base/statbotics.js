/**
 * Statbotics feature flag (#84 flags, key "statbotics"). When it is off, the server sends no EPA, and every page hides
 * what would show it: markup marked `needs-statbotics` (and shows `without-statbotics` stand-ins instead), plus
 * whatever scripts leave out by asking statboticsOn().
 *
 * Signed in: the flag for the user's team, from the cached /api/auth/me. Otherwise (landing page, public data): whether
 * the flag is on for everyone, from /api/auth/status.
 */
import { getCachedData } from './http.js';
import { isVisitorMode } from './guest-mode.js';

let anonymousOn = null;

function fromMe() {
    if (isVisitorMode()) return null;
    try {
        const me = getCachedData("/api/auth/me");
        if (me && Array.isArray(me.features)) return me.features.includes("statbotics");
    } catch (e) { /* fall through */ }
    return null;
}

/** Whether Statbotics EPA may be shown. Unknown counts as off. */
export function statboticsOn() {
    const signedIn = fromMe();
    if (signedIn !== null) return signedIn;
    return anonymousOn === true;
}

function apply() {
    const on = statboticsOn();
    document.documentElement.classList.toggle("statbotics-on", on);
    const known = fromMe() !== null || anonymousOn !== null;
    if (!on && known) {
        // Hidden <option>s still show in some browsers' pickers, so take them out once the flag is known to be off.
        document.querySelectorAll("option.needs-statbotics").forEach((o) => o.remove());
    }
    return on;
}

/** Re-reads the flag and updates the page; call after /api/auth/me has been fetched. */
export function refreshStatboticsVisibility() {
    return apply();
}

/** Applies the flag now from what is cached, then asks the server when nothing about the user is cached. */
export async function initStatboticsVisibility() {
    if (apply() || fromMe() !== null) return;
    try {
        const response = await fetch("/api/auth/status", { credentials: "same-origin", cache: "no-store", headers: { "Accept": "application/json" } });
        if (!response.ok) return;
        const data = await response.json();
        // A signed-in user's /api/auth/me arrives through requireAuth, which refreshes this again.
        anonymousOn = Boolean(data && data.statbotics);
        apply();
    } catch (e) { /* stays hidden */ }
}
