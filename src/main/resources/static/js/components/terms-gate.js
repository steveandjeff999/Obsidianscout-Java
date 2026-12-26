/**
 * Terms Gate - ObsidianScout
 * Asks a signed-in user to accept the current Terms of Service and Privacy Policy before they carry on. Shown when
 * /api/auth/me says they haven't (existing accounts, accounts made by an admin, and after the terms change).
 */

import { request } from '../base/http.js';
import { removeHttpCache } from '../base/idb-cache.js';
import { signOut } from '../base/auth.js';
import { isAgeBlocked, passesAgeCheck } from '../base/age-check.js';
import { ageBlockHelp } from './age-block.js';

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

/** The same choices as the sign-up form. The age stays in this browser. */
function ageField() {
    const field = element("div", "field");
    const label = element("label", "", t("register.age", "Your age"));
    label.htmlFor = "terms-gate-age";
    const select = document.createElement("select");
    select.id = "terms-gate-age";
    select.required = true;
    select.add(new Option(t("register.age_select", "Select your age"), ""));
    for (let age = 9; age <= 18; age++) {
        const text = age === 9 ? t("register.age_youngest", "9 or younger") : age === 18 ? t("register.age_adult", "18 or older") : String(age);
        select.add(new Option(text, String(age)));
    }
    field.append(label, select, element("p", "notice mt-6", t("register.age_note", "Your age stays on this device. It is not sent to or stored on our servers, and is only used to follow children's privacy laws.")));
    return { field, select };
}

export async function showTermsGate(userId) {
    // Someone the age check blocked has to be able to reach the contact form.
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

    const age = ageField();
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
    const scope = userId || "account";
    const help = ageBlockHelp(scope, () => {
        help.hidden = true;
        age.select.value = "";
        error.textContent = "";
        window.Obsidianscout?.showToast?.(t("age_block.done", "Reactivated. Choose your age and try again."), "success");
    });
    help.hidden = true;
    form.append(title, intro, links, age.field, label, error, help, actions);
    dialog.append(form);

    const blockedText = () => t("terms.age_blocked", "You can't use this account because it would violate our Terms of Service. A parent or guardian can contact us to have it deleted.");
    const showBlocked = () => {
        error.textContent = blockedText();
        help.hidden = false;
    };
    if (isAgeBlocked(scope)) showBlocked();

    // Pages listen for clicks and keys on the document; the dialog's own must not reach them.
    ["click", "keydown", "submit"].forEach((type) => dialog.addEventListener(type, (event) => event.stopPropagation()));
    let accepted = false;
    dialog.addEventListener("cancel", (event) => event.preventDefault());
    // Browsers let a second Escape close a dialog regardless.
    dialog.addEventListener("close", () => { if (!accepted && dialog.isConnected) dialog.showModal(); });
    leave.addEventListener("click", () => signOut());
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!passesAgeCheck(scope, parseInt(age.select.value, 10))) {
            showBlocked();
            return;
        }
        accept.disabled = true;
        error.textContent = "";
        try {
            await request("/api/auth/terms/accept", { method: "POST", json: { version: status.version } });
            await removeHttpCache("/api/auth/me").catch(() => {});
            accepted = true;
            dialog.close();
            dialog.remove();
            open = false;
        } catch (e) {
            error.textContent = (e && e.message) || t("terms.accept_failed", "That didn't save. Check your connection and try again.");
            accept.disabled = false;
        }
    });

    document.body.append(dialog);
    dialog.showModal();
}
