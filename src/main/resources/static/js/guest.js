/**
 * Guest start page: opens a guest link (/guest#<token>), asks for its PIN when it has one, and lists the links already
 * opened on this device. The token is taken out of the address bar before anything else happens.
 */

import { t, applyTranslations, injectLanguageSelector, loadLocale, setLanguage } from './base/i18n.js';
import { safeGetItem } from './base/storage.js';
import { guestPages, openGuestLink, readGuestLinks, rememberGuestLink, tokenFromLink } from './base/guest-mode.js';

const hash = window.location.hash.replace(/^#/, "");
if (hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);

const $ = (id) => document.getElementById(id);
const show = (id, on) => $(id).classList.toggle("hidden", !on);
let token = null;

function say(message) {
    $("guest-message").textContent = message || "";
    $("guest-message").classList.toggle("hidden", !message);
}

function showStart(message = "") {
    token = null;
    show("guest-pin-form", false);
    show("guest-paste-form", true);
    const { links } = readGuestLinks();
    const ids = Object.keys(links);
    show("guest-known", ids.length > 0);
    $("guest-known-list").replaceChildren(...ids.map((id) => {
        const { info } = links[id];
        const item = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = `${t("guest.team", "Team {team}").replace("{team}", `${info.program === "FTC" ? "FTC " : ""}${info.teamNumber}`)} · ${info.title}`;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn secondary";
        button.textContent = t("guest.continue", "Continue");
        // Without asking the server, so it works offline too. The page asks for the PIN again if it has to.
        button.addEventListener("click", () => enter(links[id].token, info));
        item.append(label, button);
        return item;
    }));
    say(message);
}

function enter(linkToken, info) {
    // The app opens analysis pages here with ?page=, since it only has the forms itself.
    const pages = guestPages(info);
    const asked = new URLSearchParams(window.location.search).get("page");
    const first = pages.includes(asked) ? asked : pages[0];
    if (!first) return showStart(t("guest.nothing_included", "This guest link doesn't include any pages. Ask the team for a new one."));
    if (!rememberGuestLink(linkToken, info)) {
        return showStart(t("guest.no_storage", "This browser doesn't let the site store anything, so guest links can't work here. Try another browser."));
    }
    window.location.replace(`/guest/${first}`);
}

async function open(pin = null) {
    say(t("guest.opening", "Opening the link..."));
    try {
        const result = await openGuestLink(token, pin);
        if (result.info) return enter(token, result.info);
        show("guest-paste-form", false);
        show("guest-known", false);
        show("guest-pin-form", true);
        say("");
        $("guest-pin").focus();
    } catch (error) {
        // A wrong PIN or a busy server: keep the PIN box, so trying again is easy.
        if (!$("guest-pin-form").classList.contains("hidden") && error.code !== "GUEST_LINK_GONE") {
            say(error.message);
            $("guest-pin").select();
        } else {
            showStart(error.message);
        }
    }
}

$("guest-pin-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const pin = $("guest-pin").value.trim();
    const button = event.target.querySelector("button");
    if (!pin || button.disabled) return;
    button.disabled = true;
    await open(pin);
    button.disabled = false;
});

$("guest-paste-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    token = tokenFromLink($("guest-paste").value);
    $("guest-paste").value = "";
    if (!token) return say(t("guest.not_a_link", "That isn't a guest link for this site."));
    await open();
});

(async () => {
    const lang = safeGetItem("obsidianscout:lang") || "en";
    await loadLocale("en");
    if (lang !== "en") await setLanguage(lang);
    applyTranslations();
    injectLanguageSelector(document.querySelector("main"));
    const again = new URLSearchParams(window.location.search).get("open");
    token = hash ? tokenFromLink(hash) : (again && readGuestLinks().links[again] ? readGuestLinks().links[again].token : null);
    if (token) await open();
    else showStart(hash ? t("guest.not_a_link", "That isn't a guest link for this site.") : "");
})();
