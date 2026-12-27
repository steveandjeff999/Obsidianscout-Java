/**
 * Age Block - ObsidianScout
 * Shown to someone the age check has blocked: a link to contact us, and a box for the one-time reactivation code a
 * superadmin can send them. Used by the sign-up form and the terms gate.
 */

import { request } from '../base/http.js';
import { clearAgeBlock } from '../base/age-check.js';

function t(key, fallback) {
    const app = window.Obsidianscout;
    return app && typeof app.t === "function" ? app.t(key, fallback) : fallback;
}

/** Builds the panel for [scope] (see age-check.js). [onCleared] runs once a code has lifted the block. */
export function ageBlockHelp(scope, onCleared) {
    const panel = document.createElement("div");
    panel.className = "age-block-help";

    const help = document.createElement("p");
    const contact = document.createElement("a");
    contact.href = "/contact";
    contact.target = "_blank";
    contact.rel = "noopener";
    contact.textContent = t("login.contact_us", "Contact Us");
    help.append(t("age_block.help", "Think this is a mistake? Contact us and ask for a reactivation code."), " ", contact);

    // Nothing here asks who they are or tells the team.
    const meanwhile = document.createElement("p");
    const publicData = document.createElement("a");
    publicData.href = "/public-data";
    publicData.textContent = t("age_block.public_data", "Look at public data");
    meanwhile.append(t("age_block.meanwhile", "You can still look at public data. If your team gave you a guest link, open it."), " ", publicData);

    const label = document.createElement("label");
    label.htmlFor = `age-block-code-${scope}`;
    label.textContent = t("age_block.code", "Reactivation code");
    const input = document.createElement("input");
    input.id = label.htmlFor;
    input.type = "text";
    input.autocomplete = "off";
    input.setAttribute("autocapitalize", "characters");
    input.spellcheck = false;
    input.maxLength = 40;
    const button = document.createElement("button");
    button.type = "button"; // the panel sits inside another form
    button.className = "btn secondary";
    button.textContent = t("age_block.use", "Reactivate");
    const row = document.createElement("div");
    row.className = "age-block-row";
    row.append(input, button);
    const error = document.createElement("p");
    error.className = "age-block-error";
    error.setAttribute("role", "alert");
    panel.append(help, meanwhile, label, row, error);

    const use = async () => {
        const code = input.value.trim();
        if (!code || button.disabled) return;
        button.disabled = true;
        error.textContent = "";
        try {
            await request("/api/auth/reactivate", { method: "POST", json: { code } });
            clearAgeBlock(scope);
            input.value = "";
            onCleared();
        } catch (e) {
            error.textContent = (e && e.message) || t("terms.accept_failed", "That didn't save. Check your connection and try again.");
        } finally {
            button.disabled = false;
        }
    };
    button.addEventListener("click", use);
    input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        use();
    });
    return panel;
}
