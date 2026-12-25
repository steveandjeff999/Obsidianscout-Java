/**
 * Dropdowns for the Default (frosted) interface style.
 *
 * Each native <select> stays in the page as the source of truth, visually hidden, with a button in front of it.
 * One shared menu is filled when a dropdown opens and lives outside the cards, so nothing can clip it.
 * Focus stays on the button (or the search box in long lists) and the highlighted option is announced through
 * aria-activedescendant. Touch devices keep the native select: the system picker is faster there.
 */

import { isFrostedUi } from '../layout/theme.js';
import { stepIndex, firstIndex, lastIndex, pageIndex, typeaheadIndex, filterItems } from './select-keys.js';

const CHEVRON_SVG = `<svg class="fs-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>`;
const CHECK_SVG = `<svg class="fs-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

/** Lists longer than this get a search box. */
const SEARCH_THRESHOLD = 12;
const TYPEAHEAD_RESET_MS = 600;
const MENU_GAP = 6;
const MENU_MAX_HEIGHT = 320;
const VIEWPORT_MARGIN = 8;
/** Inline sizing pages put on a select has to apply to the wrapper that now takes its place. */
const COPIED_STYLES = ["width", "minWidth", "maxWidth", "flex", "margin"];

let initialized = false;
let menu = null;
let list = null;
let search = null;
/** The open dropdown: { select, wrap, trigger, all, items, active } */
let open = null;
let typed = "";
let typedAt = 0;

const t = (key, fallback) => {
    const translate = window.Obsidianscout && window.Obsidianscout.t;
    return typeof translate === "function" ? translate(key, fallback) : fallback;
};

function usesNativePicker() {
    return typeof window.matchMedia === "function" && window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

/* ---------- Shared menu ---------- */

function ensureMenu() {
    if (menu) return;
    menu = document.createElement("div");
    menu.className = "fs-menu";
    menu.hidden = true;

    search = document.createElement("input");
    search.type = "text";
    search.className = "fs-search";
    search.autocomplete = "off";
    search.spellcheck = false;
    search.setAttribute("role", "combobox");
    search.setAttribute("aria-autocomplete", "list");
    search.setAttribute("aria-expanded", "true");
    search.setAttribute("aria-controls", "fs-listbox");

    list = document.createElement("div");
    list.className = "fs-list";
    list.id = "fs-listbox";
    list.setAttribute("role", "listbox");

    menu.append(search, list);

    // Pages close their own popovers on outside clicks; a click in this menu is not one of those.
    ["pointerdown", "mousedown", "click"].forEach((type) => menu.addEventListener(type, (e) => {
        e.stopPropagation();
        // Keep focus on the trigger or search box.
        if (type === "mousedown" && e.target !== search) e.preventDefault();
    }));
    list.addEventListener("click", (e) => {
        const el = e.target.closest(".fs-option");
        if (el) choose(Number(el.dataset.index));
    });
    list.addEventListener("pointermove", (e) => {
        const el = e.target.closest(".fs-option");
        if (el && open && Number(el.dataset.index) !== open.active) setActive(Number(el.dataset.index), false);
    });
    search.addEventListener("input", () => {
        if (!open) return;
        open.items = filterItems(open.all, search.value);
        renderList();
        setActive(firstIndex(open.items));
        place();
    });
    search.addEventListener("keydown", onKeydown);
    search.addEventListener("blur", onBlur);
}

function readItems(select) {
    return Array.from(select.options)
        .filter((opt) => !opt.hidden && opt.style.display !== "none")
        .map((opt) => {
            const group = opt.parentElement && opt.parentElement.tagName === "OPTGROUP" ? opt.parentElement : null;
            return {
                option: opt,
                text: opt.text,
                search: opt.title || opt.text,
                disabled: opt.disabled || Boolean(group && group.disabled),
                group: group ? group.label : ""
            };
        });
}

function renderList() {
    const nodes = [];
    let group = "";
    open.items.forEach((item, i) => {
        if (item.group !== group) {
            group = item.group;
            if (group) {
                const heading = document.createElement("div");
                heading.className = "fs-group";
                heading.setAttribute("role", "presentation");
                heading.textContent = group;
                nodes.push(heading);
            }
        }
        const el = document.createElement("div");
        el.className = "fs-option";
        el.id = `fs-option-${i}`;
        el.dataset.index = String(i);
        el.setAttribute("role", "option");
        el.setAttribute("aria-selected", String(item.option.selected));
        if (item.disabled) el.setAttribute("aria-disabled", "true");
        const text = document.createElement("span");
        // A blank option still needs a row of normal height.
        text.textContent = item.text || "\u00a0";
        el.append(text);
        el.insertAdjacentHTML("beforeend", CHECK_SVG);
        nodes.push(el);
    });
    if (!open.items.length) {
        const empty = document.createElement("div");
        empty.className = "fs-empty";
        empty.textContent = t("common.no_matches_found", "No matches");
        nodes.push(empty);
    }
    list.replaceChildren(...nodes);
}

function setActive(index, scroll = true) {
    const previous = list.querySelector(".fs-option.is-active");
    if (previous) previous.classList.remove("is-active");
    open.active = index;
    const owner = search.hidden ? open.trigger : search;
    const el = index >= 0 ? document.getElementById(`fs-option-${index}`) : null;
    if (!el) {
        owner.removeAttribute("aria-activedescendant");
        return;
    }
    el.classList.add("is-active");
    owner.setAttribute("aria-activedescendant", el.id);
    if (scroll) el.scrollIntoView({ block: "nearest" });
}

function place() {
    const rect = open.trigger.getBoundingClientRect();
    if (!open.trigger.isConnected || rect.bottom < 0 || rect.top > window.innerHeight) {
        closeMenu();
        return;
    }
    const below = window.innerHeight - rect.bottom - MENU_GAP - VIEWPORT_MARGIN;
    const above = rect.top - MENU_GAP - VIEWPORT_MARGIN;
    const up = below < 220 && above > below;
    menu.style.minWidth = `${rect.width}px`;
    menu.style.maxWidth = `${Math.min(Math.max(rect.width, 420), window.innerWidth - VIEWPORT_MARGIN * 2)}px`;
    menu.style.maxHeight = `${Math.min(MENU_MAX_HEIGHT, up ? above : below)}px`;
    menu.style.top = up ? "auto" : `${rect.bottom + MENU_GAP}px`;
    menu.style.bottom = up ? `${window.innerHeight - rect.top + MENU_GAP}px` : "auto";
    // Measured from the left edge: a fixed box shrinks to the room on its right, then grows again once moved.
    menu.style.left = "0";
    const width = menu.offsetWidth;
    const rtl = getComputedStyle(open.trigger).direction === "rtl";
    const left = rtl ? rect.right - width : rect.left;
    menu.style.left = `${Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - width - VIEWPORT_MARGIN))}px`;
}

function openMenu(select, wrap, trigger) {
    if (select.disabled) return;
    closeMenu();
    ensureMenu();
    const all = readItems(select);
    open = { select, wrap, trigger, all, items: all, active: -1 };
    typed = "";

    // A modal <dialog> makes everything outside it inert, so the menu has to go inside.
    const host = trigger.closest("dialog[open]") || document.fullscreenElement || document.body;
    if (menu.parentNode !== host) host.append(menu);

    const name = trigger.getAttribute("aria-label") || "";
    list.setAttribute("aria-label", name);
    search.hidden = all.length <= SEARCH_THRESHOLD;
    search.value = "";
    search.placeholder = t("common.search", "Search");
    search.setAttribute("aria-label", name);

    renderList();
    menu.hidden = false;
    list.scrollTop = 0;
    trigger.setAttribute("aria-expanded", "true");
    place();
    if (!open) return;
    const selected = all.findIndex((item) => item.option.selected && !item.disabled);
    setActive(selected >= 0 ? selected : firstIndex(all));
    // Safari does not focus a button when it is clicked, and the keys only work from the focused element.
    (search.hidden ? trigger : search).focus({ preventScroll: true });
}

function closeMenu({ refocus = false } = {}) {
    if (!open) return;
    const { trigger } = open;
    open = null;
    menu.hidden = true;
    list.replaceChildren();
    search.removeAttribute("aria-activedescendant");
    trigger.removeAttribute("aria-activedescendant");
    trigger.setAttribute("aria-expanded", "false");
    if (refocus) trigger.focus({ preventScroll: true });
}

function choose(index) {
    const item = open && open.items[index];
    if (!item || item.disabled) return;
    const { select } = open;
    const changed = !item.option.selected;
    if (changed) select.selectedIndex = item.option.index;
    closeMenu({ refocus: true });
    if (changed) {
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
    }
}

function onBlur() {
    // Focus may be moving between the trigger and the search box; look once it has settled.
    setTimeout(() => {
        if (!open) return;
        const focused = document.activeElement;
        if (focused !== open.trigger && !menu.contains(focused) && document.hasFocus()) closeMenu();
    }, 0);
}

function onKeydown(e) {
    if (!open || e.isComposing) return;
    const searching = e.currentTarget === search;
    const { items, active } = open;
    const moves = {
        ArrowDown: () => stepIndex(items, active, 1),
        ArrowUp: () => stepIndex(items, active, -1),
        PageDown: () => pageIndex(items, active, 1),
        PageUp: () => pageIndex(items, active, -1)
    };
    if (!searching) {
        moves.Home = () => firstIndex(items);
        moves.End = () => lastIndex(items);
    }

    if (e.key === "ArrowUp" && e.altKey) {
        closeMenu({ refocus: true });
    } else if (moves[e.key]) {
        setActive(moves[e.key]());
    } else if (e.key === "Enter" || (e.key === " " && !searching && !isTyping())) {
        choose(active);
    } else if (e.key === "Escape") {
        closeMenu({ refocus: true });
    } else if (e.key === "Tab") {
        // Move on from the trigger, not from the menu at the end of the page.
        closeMenu({ refocus: true });
        return;
    } else if (!searching && isPrintable(e)) {
        setActive(matchTyped(e.key, items, active));
    } else {
        if (searching) e.stopPropagation();
        return;
    }
    e.preventDefault();
    e.stopPropagation();
}

const isPrintable = (e) => e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
const isTyping = () => typed !== "" && Date.now() - typedAt < TYPEAHEAD_RESET_MS;

function matchTyped(key, items, from) {
    typed = isTyping() ? typed + key : key;
    typedAt = Date.now();
    const found = typeaheadIndex(items, typed, from);
    return found >= 0 ? found : from;
}

/* ---------- One dropdown ---------- */

function labelText(select) {
    const explicit = select.getAttribute("aria-label");
    if (explicit) return explicit;
    const labelledBy = select.getAttribute("aria-labelledby");
    const source = (labelledBy && document.getElementById(labelledBy)) || (select.labels && select.labels[0]);
    if (!source) return select.title || "";
    const copy = source.cloneNode(true);
    copy.querySelectorAll(".fs-wrap, select, .material-symbols-outlined, svg").forEach((el) => el.remove());
    return copy.textContent.replace(/\s+/g, " ").trim();
}

function shouldSkip(select) {
    if (select.multiple || select.size > 1) return true;
    if (select.dataset.noFrostedSelect === "true" || select.dataset.nativeSelect === "true") return true;
    return Boolean(select.parentElement && select.parentElement._fsLive);
}

function enhanceSelect(select) {
    if (shouldSkip(select)) return;

    const wrap = document.createElement("div");
    wrap.className = "fs-wrap";
    wrap._fsLive = true;
    select.parentNode.insertBefore(wrap, select);

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "fs-trigger";
    trigger.setAttribute("role", "combobox");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-controls", "fs-listbox");
    const label = document.createElement("span");
    label.className = "fs-label";
    trigger.append(label);
    trigger.insertAdjacentHTML("beforeend", CHEVRON_SVG);

    wrap.append(select, trigger);
    select.classList.add("fs-native-hidden");
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");

    const sync = () => {
        const chosen = select.options[select.selectedIndex];
        label.textContent = chosen ? chosen.text : "";
        trigger.disabled = select.disabled;
        trigger.title = select.title;
        const name = labelText(select);
        if (name) trigger.setAttribute("aria-label", name);
        COPIED_STYLES.forEach((prop) => {
            if (wrap.style[prop] !== select.style[prop]) wrap.style[prop] = select.style[prop];
        });
        wrap.hidden = select.hidden || select.style.display === "none" || select.classList.contains("hidden");
    };
    sync();

    const signal = (wrap._fsAbort = new AbortController()).signal;
    select.addEventListener("change", sync, { signal });
    // A click on the <label>, form validation and select.focus() all land on the native element.
    select.addEventListener("focus", () => trigger.focus(), { signal });
    if (select.form) select.form.addEventListener("reset", () => setTimeout(sync, 0), { signal });

    // Pages often set select.value without firing "change"; shadow the setters so the visible label follows.
    ["value", "selectedIndex"].forEach((prop) => {
        const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop);
        Object.defineProperty(select, prop, {
            configurable: true,
            get() { return desc.get.call(this); },
            set(v) { desc.set.call(this, v); sync(); }
        });
    });

    trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        if (open && open.trigger === trigger) closeMenu();
        else openMenu(select, wrap, trigger);
    });
    trigger.addEventListener("blur", onBlur);
    trigger.addEventListener("keydown", (e) => {
        if (open && open.trigger === trigger) {
            onKeydown(e);
            return;
        }
        sync();
        if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
            openMenu(select, wrap, trigger);
        } else if (isPrintable(e)) {
            openMenu(select, wrap, trigger);
            if (open && search.hidden) {
                setActive(matchTyped(e.key, open.items, open.active));
            } else if (open) {
                // Long list: the first letter starts the search.
                search.value = e.key;
                search.dispatchEvent(new Event("input"));
            }
        } else {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
    });

    // Options, disabled state and visibility often change after the page loads its data.
    let queued = false;
    wrap._fsObserver = new MutationObserver(() => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
            queued = false;
            if (!wrap.isConnected) return;
            sync();
            if (open && open.select === select) {
                open.all = readItems(select);
                open.items = filterItems(open.all, search.value);
                renderList();
                setActive(Math.min(open.active, open.items.length - 1));
            }
        });
    });
    wrap._fsObserver.observe(select, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["disabled", "selected", "hidden", "style", "class", "title", "label"]
    });
}

function restoreSelect(wrap) {
    if (wrap._fsObserver) wrap._fsObserver.disconnect();
    if (wrap._fsAbort) wrap._fsAbort.abort();
    const select = wrap.querySelector("select");
    if (select) {
        delete select.value;
        delete select.selectedIndex;
        select.classList.remove("fs-native-hidden");
        select.removeAttribute("tabindex");
        select.removeAttribute("aria-hidden");
        wrap.before(select);
    }
    wrap.remove();
}

function enhanceAll(root) {
    if (!isFrostedUi() || usesNativePicker()) return;
    // Pages that save and restore innerHTML bring back wrappers with no behaviour attached.
    root.querySelectorAll(".fs-wrap").forEach((wrap) => {
        if (!wrap._fsLive) restoreSelect(wrap);
    });
    if (root.tagName === "SELECT") enhanceSelect(root);
    root.querySelectorAll("select").forEach(enhanceSelect);
}

export function initFrostedSelects() {
    if (initialized || !document.body) return;
    initialized = true;

    enhanceAll(document);

    document.addEventListener("click", () => closeMenu());
    window.addEventListener("resize", () => open && place());
    window.addEventListener("scroll", (e) => {
        if (open && !menu.contains(e.target)) place();
    }, { capture: true, passive: true });

    window.addEventListener("obsidian:ui-style-changed", () => {
        closeMenu();
        if (isFrostedUi()) enhanceAll(document);
        else document.querySelectorAll(".fs-wrap").forEach(restoreSelect);
    });

    new MutationObserver((mutations) => {
        for (const m of mutations) {
            m.addedNodes.forEach((node) => {
                if (node instanceof Element && node.isConnected && node !== menu && !menu?.contains(node)) enhanceAll(node);
            });
        }
        if (open && !open.trigger.isConnected) closeMenu();
    }).observe(document.body, { childList: true, subtree: true });
}
