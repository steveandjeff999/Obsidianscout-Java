/**
 * Guest Chrome - ObsidianScout
 * What surrounds a guest page: who it is for, the pages of the link, entries waiting to upload, and Exit.
 */

import { injectLanguageSelector, t } from '../base/i18n.js';
import { faIcon } from '../utilities/fa-icons.js';
import { confirmDialog } from './dialogs.js';
import { showToast } from './toast.js';
import { showQrModal } from './qr-modal.js';
import { describeEntryPayload } from './save-receipt.js';
import {
    GUEST_LOCAL_PAGE, GUEST_STATUS_EVENT, forgetGuestLink, getGuestContext, getGuestStatus, guestPages, isGuestFormPage, leaveIfNotAllowed, refreshGuestInfo
} from '../base/guest-mode.js';
import {
    PENDING_CHANGED_EVENT, discardFailedEntry, getFailedEntries, getPendingEntries, getQueuedPayload, queueReady, removePendingItem, syncOfflineEntries
} from '../services/offline-sync.js';

const PAGE_NAMES = {
    "scout": ["guest.page.scout", "Match scouting"],
    "pit-scout": ["guest.page.pit", "Pit scouting"],
    "qual-scout": ["guest.page.qual", "Qualitative scouting"],
    [GUEST_LOCAL_PAGE]: ["guest.page.local", "Local data"],
    "match-data": ["public.page.match-data", "Match Data"],
    "pit-data": ["public.page.pit-data", "Pit Data"],
    "qual-data": ["public.page.qual-data", "Qual Data"],
    "all-data": ["public.page.all-data", "All Data"],
    "team": ["public.page.team", "Team"],
    "graphs": ["public.page.graphs", "Graphs"],
    "analytics": ["public.page.analytics", "Analytics"],
    "compare": ["public.page.compare", "Compare Teams"],
    "custom-analytics": ["public.page.custom-analytics", "Custom Analytics"],
    "rankings": ["public.page.rankings", "Rankings"],
    "projected-rankings": ["public.page.projected-rankings", "Projected Rankings"],
    "predictor": ["public.page.predictor", "Match Predictor"],
    "event-predictor": ["public.page.event-predictor", "Event Predictor"]
};

const QR_TYPES = {
    "match-scouting": ["scout", "Match Scouting"],
    "pit-scouting": ["pit-scout", "Pit Scouting"],
    "qual-scouting": ["qual-scout", "Qualitative Scouting"]
};

let panelOpen = false;

function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function guestPageName(page) {
    const [key, fallback] = PAGE_NAMES[page] || ["", page];
    return t(key, fallback);
}

export function guestTeamLabel(info) {
    return `${info.program === "FTC" ? "FTC " : ""}${info.teamNumber}`;
}

function unsentEntries() {
    const waiting = getPendingEntries().map((entry) => ({ type: entry.type, data: entry.data, clientId: entry.item.clientId }));
    const refused = getFailedEntries().map((entry) => ({ type: entry.type, data: getQueuedPayload(entry.item), failedId: entry.failedId, message: entry.message }));
    return [...waiting, ...refused];
}

/** Draws the page's frame. False when the visitor is being sent elsewhere because this page isn't theirs. */
export async function startGuestPage(sidebar) {
    document.body.classList.add("public-mode", "guest-mode");
    if (leaveIfNotAllowed()) return false;
    applyLinkSettings();
    renderSidebar(sidebar);
    renderBanner();
    wireGuestLinks();
    wireQrOnly();
    window.addEventListener("obsidianscout:languagechange", () => { renderSidebar(sidebar); renderBanner(); });
    window.addEventListener(GUEST_STATUS_EVENT, renderBanner);
    window.addEventListener(PENDING_CHANGED_EVENT, renderBanner);
    queueReady().then(renderBanner);
    const before = JSON.stringify(getGuestContext().info);
    refreshGuestInfo().then((info) => {
        if (!info || JSON.stringify(info) === before || leaveIfNotAllowed()) return;
        applyLinkSettings();
        renderSidebar(sidebar);
        renderBanner();
    });
    return true;
}

function applyLinkSettings() {
    const { info } = getGuestContext();
    document.body.classList.toggle("guest-qr-only", Boolean(info.qrOnly));
    // Styles hide links to pages this link doesn't open.
    document.body.dataset.guestPages = guestPages(info).join(" ");
}

function renderSidebar(sidebar) {
    if (!sidebar) return;
    const { page: current, info } = getGuestContext();
    const pages = guestPages(info);
    const link = (page) => `
        <a class="sidebar-link${page === current ? " active" : ""}" href="/guest/${page}" title="${escapeHtml(guestPageName(page))}">
            ${faIcon(page === GUEST_LOCAL_PAGE ? "cloud-arrow-up" : isGuestFormPage(page) ? "clipboard" : "chart-simple", 18)}
            <span class="sidebar-link-text">${escapeHtml(guestPageName(page))}</span>
        </a>`;
    const analysis = pages.filter((page) => !isGuestFormPage(page) && page !== GUEST_LOCAL_PAGE);
    sidebar.innerHTML = `
        <div class="sidebar-header">
            <a class="sidebar-brand" href="/guest" title="ObsidianScout">
                <img class="sidebar-brand-icon" src="/assets/images/obsidian/obsidian-192.png" alt="ObsidianScout Logo">
                <span class="sidebar-brand-text">ObsidianScout</span>
            </a>
        </div>
        <div class="public-sidebar-team">
            <div class="public-sidebar-label">${escapeHtml(t("guest.link", "Guest link"))}</div>
            <div class="public-sidebar-name">${escapeHtml(info.title)}</div>
            <div class="public-sidebar-note">${escapeHtml(t("guest.until", "Works until {date}").replace("{date}", new Date(info.expiresAt).toLocaleString()))}</div>
        </div>
        <nav class="sidebar-nav">
            ${pages.filter(isGuestFormPage).map(link).join("")}${link(GUEST_LOCAL_PAGE)}
            ${analysis.length ? `<div class="sidebar-section-title"></div>${analysis.map(link).join("")}` : ""}
        </nav>
        <div class="sidebar-footer"></div>`;
    injectLanguageSelector(sidebar);
}

function statusText(status, info) {
    if (status === "pin") return t("guest.status_pin", "Open the guest link again to keep uploading. Entries stay on this device until then.");
    if (status === "gone") return t("guest.status_gone", "This guest link has ended. A team member can still scan the QR codes of the entries on this device.");
    if (status === "full") return t("guest.status_full", "This guest link has reached its limit. A team member can still scan the QR codes of the entries on this device.");
    if (status === "event") return t("guest.status_event", "The team moved on to another event, so some entries can't upload. A team member can still scan their QR codes.");
    if (info.qrOnly) return t("guest.status_qr_only", "This link makes QR codes. Show each one to a team member to scan.");
    return "";
}

function renderBanner() {
    const main = document.querySelector(".main-content");
    if (!main) return;
    const ctx = getGuestContext();
    const status = getGuestStatus();
    const unsent = unsentEntries();
    let banner = document.getElementById("guest-banner");
    if (!banner) {
        banner = document.createElement("div");
        banner.id = "guest-banner";
        banner.addEventListener("click", onBannerClick);
    }
    if (main.firstElementChild !== banner) main.prepend(banner);

    const note = statusText(status, ctx.info);
    const waiting = unsent.length === 1
        ? t("guest.unsent_one", "1 entry hasn't been sent.")
        : t("guest.unsent_many", "{count} entries haven't been sent.").replace("{count}", unsent.length);
    // "banner-container" makes pages that rebuild their content leave it where it is.
    banner.className = `banner-container guest-banner${status === "ok" ? "" : " guest-banner-warning"}`;
    banner.innerHTML = `
        <div class="guest-banner-row">
            <strong>${escapeHtml(t("guest.scouting_for", "Guest scouting for team {team}").replace("{team}", guestTeamLabel(ctx.info)))}</strong>
            <button type="button" class="btn ghost" data-guest-action="exit">${escapeHtml(t("guest.exit", "Exit"))}</button>
        </div>
        ${note ? `<p>${escapeHtml(note)} ${status === "pin" ? `<a href="/guest?open=${encodeURIComponent(ctx.linkId)}">${escapeHtml(t("guest.open_again", "Open it again"))}</a>` : ""}</p>` : ""}
        ${unsent.length ? `
            <div class="guest-banner-row">
                <span role="status">${escapeHtml(waiting)}</span>
                <span class="row gap-8 wrap">
                    ${ctx.page === GUEST_LOCAL_PAGE ? "" : `<a class="btn ghost" href="/guest/${GUEST_LOCAL_PAGE}">${escapeHtml(guestPageName(GUEST_LOCAL_PAGE))}</a>`}
                    ${status === "ok" && !ctx.info.qrOnly ? `<button type="button" class="btn ghost" data-guest-action="send">${escapeHtml(t("guest.send_now", "Send now"))}</button>` : ""}
                    <button type="button" class="btn ghost" data-guest-action="toggle" aria-expanded="${panelOpen}">${escapeHtml(panelOpen ? t("guest.hide_unsent", "Hide") : t("guest.show_unsent", "Show QR codes"))}</button>
                </span>
            </div>
            ${panelOpen ? `
                <p>${escapeHtml(t("guest.unsent_help", "Have a team member scan each code. Remove an entry only after it was scanned."))}</p>
                <ul class="guest-unsent">
                    ${unsent.map((entry, i) => `
                        <li>
                            <span>${escapeHtml(guestPageName(QR_TYPES[entry.type] ? QR_TYPES[entry.type][0] : entry.type))} · ${escapeHtml(describeEntryPayload(entry.data))}
                                ${entry.message ? `<br><small>${escapeHtml(entry.message)}</small>` : ""}</span>
                            <span class="row gap-8">
                                <button type="button" class="btn secondary" data-guest-action="qr" data-index="${i}">${escapeHtml(t("guest.qr_code", "QR code"))}</button>
                                <button type="button" class="btn ghost" data-guest-action="remove" data-index="${i}">${escapeHtml(t("guest.remove", "Remove"))}</button>
                            </span>
                        </li>`).join("")}
                </ul>` : ""}` : ""}`;
    banner._unsent = unsent;
}

async function onBannerClick(event) {
    const button = event.target.closest("[data-guest-action]");
    if (!button) return;
    const entry = (event.currentTarget._unsent || [])[Number(button.dataset.index)];
    switch (button.dataset.guestAction) {
        case "exit": return exitGuestLink();
        case "send":
            button.disabled = true;
            await syncOfflineEntries();
            return renderBanner();
        case "toggle":
            panelOpen = !panelOpen;
            return renderBanner();
        case "qr": {
            if (!entry) return;
            const [type, label] = QR_TYPES[entry.type] || ["scout", "Match Scouting"];
            await loadQrLibrary();
            return showQrModal({ ...entry.data, type: entry.data.type || type }, label, entry.data.targetTeamNumber, entry.data.matchKey || null);
        }
        case "remove":
            if (!entry || !await confirmDialog(t("guest.remove_confirm", "Remove this entry from this device? If nobody scanned its QR code, it is lost."), { danger: true })) return;
            if (entry.failedId) await discardFailedEntry(entry.failedId);
            else await removePendingItem(entry.type, entry.clientId);
            return renderBanner();
    }
}

/** Only the form pages load it themselves. */
function loadQrLibrary() {
    if (typeof window.QRCode !== "undefined") return Promise.resolve();
    return new Promise((resolve) => {
        const script = document.createElement("script");
        script.src = "/vendor/qrcode.min.js";
        script.onload = script.onerror = () => resolve();
        document.head.appendChild(script);
    });
}

async function exitGuestLink() {
    await queueReady();
    const count = unsentEntries().length;
    const question = count
        ? t("guest.exit_unsent", "{count} entries on this device haven't been sent. If you exit, they are deleted for good.").replace("{count}", count)
        : t("guest.exit_confirm", "Exit guest scouting? Drafts on this device are deleted. You can open the link again later.");
    if (!await confirmDialog(question, { danger: count > 0 })) return;
    await forgetGuestLink(getGuestContext().linkId);
    window.location.replace("/guest");
}

/** Keeps in-page links inside the link's pages. Anything else needs an account. */
function wireGuestLinks() {
    document.addEventListener("click", (event) => {
        const link = event.target.closest && event.target.closest("a[href]");
        if (!link || link.target === "_blank" || event.defaultPrevented) return;
        const href = link.getAttribute("href");
        if (!href || !href.startsWith("/") || href.startsWith("//") || /^\/guest(\/|\?|$)/.test(href)) return;
        const url = new URL(href, window.location.origin);
        const page = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.html$/, "");
        event.preventDefault();
        event.stopPropagation();
        if (guestPages(getGuestContext().info).includes(page)) window.location.href = `/guest/${page}${url.search}`;
        else showToast(t("guest.page_unavailable", "That page isn't part of this guest link."), "info");
    }, true);
}

/** Pressing Enter in a form saves it, which a QR-only link can't do: make the code instead. */
function wireQrOnly() {
    document.addEventListener("submit", (event) => {
        if (!getGuestContext().info.qrOnly) return;
        const button = document.getElementById("scout-gen-qr") || document.getElementById("pit-gen-qr");
        if (!button || !event.target.contains(button)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        button.click();
    }, true);
}
