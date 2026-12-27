/**
 * Terms Gate - ObsidianScout
 * Asks a signed-in user to accept the current Terms of Service and Privacy Policy before they carry on. Shown when
 * /api/auth/me says they haven't (existing accounts, accounts made by an admin, and after the terms change).
 */

import { request } from '../base/http.js';
import { removeHttpCache } from '../base/idb-cache.js';
import { signOut } from '../base/auth.js';

let open = false;

function t(key, fallback) {
    const app = window.Obsidianscout;
    return app && typeof app.t === "function" ? app.t(key, fallback) : fallback;
}

function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
}

function pageLink(href, text) {
    const link = element("a", "", text);
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
    return link;
}

/** The same question as on the sign-up form. */
function birthDateField() {
    const field = element("div", "field");
    const label = element("label", "", t("register.birth_date", "Birth date"));
    label.htmlFor = "terms-gate-birth-date";
    const input = document.createElement("input");
    input.id = label.htmlFor;
    input.type = "date";
    input.autocomplete = "off";
    input.required = true;
    field.append(label, input, element("p", "notice mt-6", t("register.birth_date_note", "Your birth date is sent to our server to check your age, then discarded. We don't store it, and it's only used to follow privacy laws.")));
    return { field, input };
}

/**
 * Reads the date back before it is sent, as one under 13 locks the account at once. Everyone is asked the same, whatever
 * the date: a question only for young dates would tell a child to pick another.
 */
function confirmBirthDate(value) {
    const [year, month, day] = value.split("-").map(Number);
    let shown = value;
    try {
        shown = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString(document.documentElement.lang || undefined, { dateStyle: "long", timeZone: "UTC" });
    } catch (e) { /* the date as it was entered */ }
    return window.Obsidianscout.confirmDialog(t("terms.confirm_birth_date", "Your birth date is {date}. Is that right?").replace("{date}", shown), {
        confirmText: t("terms.birth_date_right", "Yes, that's right"),
        cancelText: t("terms.birth_date_change", "Change it")
    });
}

export async function showTermsGate() {
    // Reading and asking about the terms has to be possible before accepting them.
    if (open || /^\/contact\/?$/.test(window.location.pathname)) return;
    open = true;
    let status;
    try {
        // The cached account may be older than the acceptance, and offline nobody could accept: ask the server first.
        status = await request("/api/auth/terms", { noCache: true });
    } catch (e) {
        open = false;
        return;
    }
    if (!status || status.accepted !== false) {
        open = false;
        return;
    }

    const dialog = element("dialog", "app-dialog terms-gate");
    dialog.id = "terms-gate";
    dialog.setAttribute("aria-labelledby", "terms-gate-title");
    const form = document.createElement("form");
    form.method = "dialog";
    const title = element("h2", "app-dialog-title", t("terms.gate_title", "Please accept our terms"));
    title.id = "terms-gate-title";
    const intro = element("p", "app-dialog-message", t("terms.gate_intro", "To keep using ObsidianScout, read and accept the Terms of Service and Privacy Policy. In short: you use it at your own risk, and to the fullest extent the law allows, the people who run it aren't responsible for anything that happens because of it."));
    const links = element("p", "terms-gate-links");
    links.append(pageLink("/terms", t("terms.terms_link", "Terms of Service")), pageLink("/privacy", t("terms.privacy_link", "Privacy Policy")));

    const birthDate = birthDateField();
    const label = element("label", "terms-gate-agree");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.required = true;
    box.id = "terms-gate-agree";
    label.append(box, element("span", "", t("terms.agree", "I agree to the Terms of Service and Privacy Policy. If I'm under 18, my parent or guardian agrees too.")));

    const error = element("p", "terms-gate-error");
    error.setAttribute("role", "alert");
    const actions = element("div", "app-dialog-actions");
    const leave = element("button", "btn secondary", t("terms.sign_out", "Sign out"));
    leave.type = "button";
    const accept = element("button", "btn", t("terms.accept", "Accept and continue"));
    accept.type = "submit";
    accept.id = "terms-gate-accept";
    actions.append(leave, accept);
    form.append(title, intro, links, birthDate.field, label, error, actions);
    dialog.append(form);

    const blockedText = () => t("terms.age_blocked", "You can't use this account because it would violate our Terms of Service. A parent or guardian can contact us to have it deleted.");
    // The server has locked the account and signed it out, so there is nothing left to try here.
    const showBlocked = () => {
        error.replaceChildren(blockedText(), " ", pageLink("/contact", t("login.contact_us", "Contact Us")));
        intro.remove();
        links.remove();
        birthDate.field.remove();
        label.remove();
        accept.remove();
    };

    // Pages listen for clicks and keys on the document; the dialog's own must not reach them.
    ["click", "keydown", "submit"].forEach((type) => dialog.addEventListener(type, (event) => event.stopPropagation()));
    let accepted = false;
    dialog.addEventListener("cancel", (event) => event.preventDefault());
    // Browsers let a second Escape close a dialog regardless.
    dialog.addEventListener("close", () => { if (!accepted && dialog.isConnected) dialog.showModal(); });
    leave.addEventListener("click", () => signOut());
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        accept.disabled = true;
        error.textContent = "";
        try {
            if (!await confirmBirthDate(birthDate.input.value)) {
                accept.disabled = false;
                birthDate.input.focus();
                return;
            }
            await request("/api/auth/terms/accept", { method: "POST", json: { version: status.version, birthDate: birthDate.input.value } });
            await removeHttpCache("/api/auth/me").catch(() => {});
            accepted = true;
            dialog.close();
            dialog.remove();
            open = false;
        } catch (e) {
            if (e?.data?.errorCode === "AGE_REFUSED") {
                showBlocked();
                return;
            }
            error.textContent = (e && e.message) || t("terms.accept_failed", "That didn't save. Check your connection and try again.");
            accept.disabled = false;
        }
    });

    document.body.append(dialog);
    dialog.showModal();
}
