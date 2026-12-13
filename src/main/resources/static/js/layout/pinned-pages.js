/**
 * Layout Pinned Pages Module - ObsidianScout
 * Pinned pages (#17): each user pins up to 8 pages to a "Pinned" group at the top of the sidebar, in their own
 * order (drag to reorder). Pins are stored on the server (/api/user/preferences/pinned-pages) so they follow the
 * user to every device, and cached locally so the sidebar draws at once and works offline.
 *
 * A pinned link is a copy of the page's normal sidebar link, so role and feature rules that hide the original
 * (adjustNavForRole) hide the copy too. A pin for a page the user can no longer open stays stored and is just hidden.
 * Sidebar layouts only: the top-bar layouts rebuild the menu into dropdowns and don't show the Pinned group.
 */

import { safeGetItem, safeSetItem } from '../base/storage.js';
import { request } from '../base/http.js';
import { t } from '../base/i18n.js';
import { updateSectionHeaderVisibility } from './navigation.js';

const CACHE_KEY = "obsidianscout:pinned_pages";
const MAX_PINS = 8;
let pins = [];
let draggingPage = null;

function readCache() {
    try {
        const parsed = JSON.parse(safeGetItem(CACHE_KEY) || "[]");
        return Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string").slice(0, MAX_PINS) : [];
    } catch (e) {
        return [];
    }
}

function writeCache() {
    safeSetItem(CACHE_KEY, JSON.stringify(pins));
}

function toast(message, tone) {
    if (window.Obsidianscout && typeof window.Obsidianscout.showToast === "function") {
        window.Obsidianscout.showToast(message, tone);
    }
}

function pinButton(page, pinned) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sidebar-pin-btn" + (pinned ? " is-pinned" : "");
    btn.dataset.pinPage = page;
    const label = pinned ? t("pins.unpin", "Unpin from sidebar") : t("pins.pin", "Pin to top of sidebar");
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-pressed", pinned ? "true" : "false");
    btn.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">push_pin</span>`;
    btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        togglePin(page);
    });
    return btn;
}

function decorateLinks(nav) {
    nav.querySelectorAll("a.sidebar-link[data-page]:not(.pinned-link)").forEach((link) => {
        const page = link.dataset.page;
        const existing = link.querySelector(".sidebar-pin-btn");
        if (existing) existing.remove();
        link.appendChild(pinButton(page, pins.includes(page)));
    });
}

function render(nav) {
    nav.querySelectorAll(".pinned-link, .sidebar-pinned-title").forEach((el) => el.remove());
    decorateLinks(nav);
    if (!pins.length) {
        updateSectionHeaderVisibility(nav.closest(".sidebar") || document);
        return;
    }
    const title = document.createElement("div");
    title.className = "sidebar-section-title sidebar-pinned-title";
    title.textContent = t("pins.section", "Pinned");
    const fragment = document.createDocumentFragment();
    fragment.appendChild(title);
    pins.forEach((page) => {
        const original = nav.querySelector(`a.sidebar-link[data-page="${CSS.escape(page)}"]:not(.pinned-link)`);
        if (!original) return;
        const copy = original.cloneNode(true);
        copy.classList.add("pinned-link");
        copy.removeAttribute("id");
        copy.querySelector(".sidebar-pin-btn")?.remove();
        copy.appendChild(pinButton(page, true));
        copy.style.display = original.style.display;
        copy.dataset.roleHidden = original.dataset.roleHidden || "false";
        copy.draggable = true;
        copy.addEventListener("dragstart", (e) => {
            draggingPage = page;
            copy.classList.add("pinned-dragging");
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", page);
            }
        });
        copy.addEventListener("dragend", () => {
            draggingPage = null;
            copy.classList.remove("pinned-dragging");
        });
        copy.addEventListener("dragover", (e) => {
            if (draggingPage && draggingPage !== page) e.preventDefault();
        });
        copy.addEventListener("drop", (e) => {
            e.preventDefault();
            if (!draggingPage || draggingPage === page) return;
            const from = pins.indexOf(draggingPage);
            const to = pins.indexOf(page);
            if (from < 0 || to < 0) return;
            pins.splice(to, 0, pins.splice(from, 1)[0]);
            save(nav);
        });
        fragment.appendChild(copy);
    });
    nav.insertBefore(fragment, nav.firstChild);
    updateSectionHeaderVisibility(nav.closest(".sidebar") || document);
}

function currentNav() {
    return document.querySelector(".sidebar .sidebar-nav");
}

async function save(nav) {
    writeCache();
    render(nav || currentNav());
    try {
        const res = await request("/api/user/preferences/pinned-pages", { method: "PUT", json: { pages: pins } });
        if (res && Array.isArray(res.pages)) {
            pins = res.pages;
            writeCache();
        }
    } catch (err) {
        console.warn("[Pinned pages] Save failed; kept on this device:", err);
        toast(t("pins.save_failed", "Pinned on this device. It will reach your other devices once you're online."), "warning");
    }
}

function togglePin(page) {
    const nav = currentNav();
    if (!nav) return;
    if (pins.includes(page)) {
        pins = pins.filter((p) => p !== page);
    } else {
        if (pins.length >= MAX_PINS) {
            toast(t("pins.limit", "You can pin up to 8 pages. Unpin one first."), "warning");
            return;
        }
        pins = pins.concat(page);
    }
    save(nav);
}

export function initPinnedPages(sidebar) {
    if (!sidebar || document.body.classList.contains("nav-layout-topbar")) return;
    const nav = sidebar.querySelector(".sidebar-nav");
    if (!nav) return;
    pins = readCache();
    render(nav);
    const refreshPins = () => {
        request("/api/user/preferences/pinned-pages", { timeoutMs: 5000 })
            .then((res) => {
                if (!res || !Array.isArray(res.pages)) return;
                const changed = res.pages.join("|") !== pins.join("|");
                pins = res.pages.slice(0, MAX_PINS);
                writeCache();
                if (changed) render(nav);
            })
            .catch(() => { /* offline: keep the cached pins */ });
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(refreshPins, { timeout: 1500 });
    } else {
        setTimeout(refreshPins, 800);
    }
}
