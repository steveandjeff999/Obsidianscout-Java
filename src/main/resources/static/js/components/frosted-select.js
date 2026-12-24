/**
 * Frosted Select Component - ObsidianScout
 * Progressively enhances native <select> elements into rounded, semi-frosted
 * monochrome dropdown menus while the Default (Frosted) UI style is active.
 * Keeps the underlying <select> in sync for forms, accessibility, and change listeners.
 */

import { isFrostedUi } from '../layout/theme.js';

const CHEVRON_SVG = `<svg class="fs-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>`;
const CHECK_SVG = `<svg class="fs-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

let initialized = false;
let observer = null;

function setAncestorOpenClass(wrap, open) {
    let el = wrap.parentElement;
    while (el && el !== document.body) {
        if (el.classList && (el.classList.contains("field") || el.classList.contains("card") || el.classList.contains("panel"))) {
            el.classList.toggle("has-open-select", open);
        }
        el = el.parentElement;
    }
}

function closeAll(exceptWrap = null) {
    document.querySelectorAll(".fs-wrap.is-open").forEach((w) => {
        if (w !== exceptWrap) {
            w.classList.remove("is-open", "open-up");
            const trig = w.querySelector(".fs-trigger");
            if (trig) trig.setAttribute("aria-expanded", "false");
            setAncestorOpenClass(w, false);
        }
    });
}

function shouldSkip(select) {
    if (!select || select.tagName !== "SELECT") return true;
    if (select.multiple || (select.size && select.size > 1)) return true;
    if (select.dataset.noFrostedSelect === "true" || select.dataset.nativeSelect === "true") return true;

    // If a page saved & restored innerHTML (e.g. predictor.js), the cloned .fs-wrap has no live
    // expando flag (_fsLive). Unwrap the dead clone so we can re-enhance the <select> cleanly.
    const parent = select.parentElement;
    if (parent && parent.classList && parent.classList.contains("fs-wrap")) {
        if (parent._fsLive) return true;
        select.classList.remove("fs-native-hidden");
        select.tabIndex = 0;
        if (parent.parentNode) {
            parent.parentNode.insertBefore(select, parent);
            parent.remove();
        }
    } else if (select.classList.contains("fs-native-hidden")) {
        select.classList.remove("fs-native-hidden");
        select.tabIndex = 0;
    }

    return false;
}

function rebuildOptions(select, wrap) {
    const labelEl = wrap.querySelector(".fs-label");
    const menuEl = wrap.querySelector(".fs-menu");
    if (!labelEl || !menuEl) return;

    const selectedOpt = select.options[select.selectedIndex];
    labelEl.textContent = selectedOpt ? selectedOpt.text : "";

    menuEl.innerHTML = "";
    Array.from(select.options).forEach((opt, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "fs-option" + (idx === select.selectedIndex ? " is-selected" : "");
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", idx === select.selectedIndex ? "true" : "false");
        btn.disabled = !!opt.disabled;
        const textSpan = document.createElement("span");
        textSpan.textContent = opt.text;
        btn.appendChild(textSpan);
        btn.insertAdjacentHTML("beforeend", CHECK_SVG);

        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            if (opt.disabled) return;
            const changed = select.selectedIndex !== idx;
            select.selectedIndex = idx;
            labelEl.textContent = opt.text;
            menuEl.querySelectorAll(".fs-option").forEach((el, i) => {
                const isSel = i === idx;
                el.classList.toggle("is-selected", isSel);
                el.setAttribute("aria-selected", isSel ? "true" : "false");
            });
            wrap.classList.remove("is-open", "open-up");
            setAncestorOpenClass(wrap, false);
            if (changed) {
                select.dispatchEvent(new Event("input", { bubbles: true }));
                select.dispatchEvent(new Event("change", { bubbles: true }));
            }
        });
        menuEl.appendChild(btn);
    });
}

function enhanceSelect(select) {
    if (!isFrostedUi() || shouldSkip(select)) return;

    const wrap = document.createElement("div");
    wrap.className = "fs-wrap";
    wrap._fsLive = true;

    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);
    select.classList.add("fs-native-hidden");
    select.tabIndex = -1;

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "fs-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.disabled = !!select.disabled;

    const labelEl = document.createElement("span");
    labelEl.className = "fs-label";
    trigger.appendChild(labelEl);
    trigger.insertAdjacentHTML("beforeend", CHEVRON_SVG);

    const menu = document.createElement("div");
    menu.className = "fs-menu";
    menu.setAttribute("role", "listbox");

    wrap.appendChild(trigger);
    wrap.appendChild(menu);

    rebuildOptions(select, wrap);

    const syncLabel = () => {
        const selectedOpt = select.options[select.selectedIndex];
        labelEl.textContent = selectedOpt ? selectedOpt.text : "";
        menu.querySelectorAll(".fs-option").forEach((el, i) => {
            const isSel = i === select.selectedIndex;
            el.classList.toggle("is-selected", isSel);
            el.setAttribute("aria-selected", isSel ? "true" : "false");
        });
    };
    select.addEventListener("change", syncLabel);

    // Pages often set select.value without firing "change" (e.g. restoring a saved setting);
    // shadow the value/selectedIndex setters on this element so the visible label follows.
    const proto = HTMLSelectElement.prototype;
    ["value", "selectedIndex"].forEach((prop) => {
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (!desc || !desc.set || !desc.get) return;
        Object.defineProperty(select, prop, {
            configurable: true,
            get() { return desc.get.call(this); },
            set(v) { desc.set.call(this, v); syncLabel(); }
        });
    });

    trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        if (select.disabled) return;
        const willOpen = !wrap.classList.contains("is-open");
        closeAll(wrap);
        if (willOpen) {
            rebuildOptions(select, wrap);
            const rect = trigger.getBoundingClientRect();
            const spaceBelow = window.innerHeight - rect.bottom;
            const spaceAbove = rect.top;
            wrap.classList.toggle("open-up", spaceBelow < 220 && spaceAbove > spaceBelow);
            wrap.classList.add("is-open");
            trigger.setAttribute("aria-expanded", "true");
            setAncestorOpenClass(wrap, true);
        } else {
            wrap.classList.remove("is-open", "open-up");
            trigger.setAttribute("aria-expanded", "false");
            setAncestorOpenClass(wrap, false);
        }
    });

    // Keep options and disabled state synced when JS populates a <select> later.
    // Coalesce rapid appendChild loops into a single rebuild.
    let rebuildQueued = false;
    const selectObserver = new MutationObserver(() => {
        if (rebuildQueued) return;
        rebuildQueued = true;
        queueMicrotask(() => {
            rebuildQueued = false;
            if (!wrap.isConnected) return;
            trigger.disabled = !!select.disabled;
            rebuildOptions(select, wrap);
        });
    });
    selectObserver.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "selected"] });
    wrap._fsObserver = selectObserver;
}

function unenhanceAll() {
    closeAll();
    document.querySelectorAll(".fs-wrap").forEach((wrap) => {
        if (wrap._fsObserver) wrap._fsObserver.disconnect();
        const select = wrap.querySelector("select.fs-native-hidden");
        if (select && wrap.parentNode) {
            delete select.value;
            delete select.selectedIndex;
            select.classList.remove("fs-native-hidden");
            select.tabIndex = 0;
            wrap.parentNode.insertBefore(select, wrap);
        }
        wrap.remove();
    });
}

function enhanceAll(root = document) {
    if (!isFrostedUi()) return;
    // Clean up any stale cloned .fs-wrap elements that aren't live (from innerHTML restores)
    root.querySelectorAll(".fs-wrap").forEach((w) => {
        if (!w._fsLive) {
            const sel = w.querySelector("select");
            if (sel && w.parentNode) {
                sel.classList.remove("fs-native-hidden");
                sel.tabIndex = 0;
                w.parentNode.insertBefore(sel, w);
            }
            w.remove();
        }
    });
    root.querySelectorAll("select").forEach((sel) => enhanceSelect(sel));
}

export function initFrostedSelects() {
    if (initialized) return;
    initialized = true;

    if (isFrostedUi()) {
        enhanceAll(document);
    }

    document.addEventListener("click", () => closeAll());
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closeAll();
    });

    window.addEventListener("obsidian:ui-style-changed", (e) => {
        if (e && e.detail && e.detail.style === "frosted") {
            enhanceAll(document);
        } else {
            unenhanceAll();
        }
    });

    observer = new MutationObserver((mutations) => {
        if (!isFrostedUi()) return;
        for (const m of mutations) {
            m.addedNodes.forEach((node) => {
                if (!(node instanceof Element)) return;
                if (node.tagName === "SELECT") enhanceSelect(node);
                else if (node.querySelectorAll) enhanceAll(node);
            });
        }
    });
    if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true });
    }
}
