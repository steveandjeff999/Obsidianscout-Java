/**
 * Page Access Module - ObsidianScout
 * Sends people away from pages they can't open, tells them why on the page they land on, and brings them back to where
 * they were after signing in. Its own file so http.js and auth.js can both use it.
 */

const ACCESS_NOTICE_KEY = "obsidianscout:access_notice";
const ACCESS_NOTICE_MS = 60 * 1000;

/** The sign-in page, which returns to the page that is open now. */
export function signInUrlForHere() {
    const here = window.location.pathname + (window.location.search || "") + (window.location.hash || "");
    return /^\/(login|index)?(\?|#|$)/.test(here) ? "/login" : `/login?next=${encodeURIComponent(here)}`;
}

/**
 * Leaves a page this account can't use for one it can, which then says why (see showAccessNotice). `reason` is "role"
 * (not on the role's page list), "admin", "superadmin" or "feature" (switched off for the team).
 */
export function denyAccess(reason, { fallback = "/dashboard" } = {}) {
    const page = document.body && document.body.getAttribute("data-page");
    try {
        const title = document.title.split("|").pop().trim();
        sessionStorage.setItem(ACCESS_NOTICE_KEY, JSON.stringify({ reason, page, title, at: Date.now() }));
    } catch (e) { /* storage is off: the redirect still happens */ }
    window.location.replace(fallback);
}

/** Shows, once, why the last page sent this account here. */
export function showAccessNotice(me) {
    let notice = null;
    try {
        notice = JSON.parse(sessionStorage.getItem(ACCESS_NOTICE_KEY) || "null");
        sessionStorage.removeItem(ACCESS_NOTICE_KEY);
    } catch (e) { return; }
    const main = document.querySelector(".main-content");
    if (!notice || !main || Date.now() - notice.at > ACCESS_NOTICE_MS) return;
    const t = (key, fallback) => window.Obsidianscout && typeof window.Obsidianscout.t === "function"
        ? window.Obsidianscout.t(key, fallback) : fallback;
    const link = document.querySelector(`.sidebar-link[data-page="${CSS.escape(notice.page || "")}"] .sidebar-link-text`);
    const name = (link && link.textContent.trim()) || notice.title || notice.page || "";
    const role = t(`access.role.${String(me.role).toLowerCase()}`, String(me.role).charAt(0) + String(me.role).slice(1).toLowerCase());
    const reasons = {
        role: t("access.reason_role", "Your account's role ({role}) doesn't include this page. A team admin can add it in Admin Settings, under Permissions."),
        admin: t("access.reason_admin", "Only team admins can use this page. Your role is {role}. Ask a team admin if you need something changed there."),
        superadmin: t("access.reason_superadmin", "This page is for the people who run this server, not for team accounts."),
        feature: t("access.reason_feature", "This feature is turned off for your team.")
    };

    const box = document.createElement("div");
    box.className = "access-notice";
    box.setAttribute("role", "alert");
    const text = document.createElement("div");
    const heading = document.createElement("strong");
    heading.textContent = t("access.title", "You can't open {page}").replace("{page}", name);
    const detail = document.createElement("p");
    detail.textContent = (reasons[notice.reason] || reasons.role).replace("{role}", role);
    text.append(heading, detail);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn ghost small";
    close.textContent = t("access.dismiss", "Dismiss");
    close.addEventListener("click", () => box.remove());
    box.append(text, close);
    main.prepend(box);
}
