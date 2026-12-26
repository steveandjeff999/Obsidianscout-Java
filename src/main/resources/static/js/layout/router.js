/**
 * Smooth navigation (feature flag `soft_navigation`): opens the app's pages inside the current document. The sidebar,
 * the connections and the shared scripts keep running; <main>, the page's dialogs and its scripts are replaced.
 *
 * The server only loads this file, and only marks pages with data-soft-view, for browsers with the flag's cookie (see
 * routes/PageViews.kt). Anything that can't be swapped is a normal page load: other addresses, a page from a newer
 * release, an error, or a page that isn't marked.
 */

import { softNavigationFlag } from '../base/auth.js';
import { startPageRequests, busyAfter, requestSequence } from '../base/http.js';
import { isLowBandwidth } from '../base/net-quality.js';
import { t } from '../base/i18n.js';
import { createViewScope } from './view-scope.js';

const PAGE_CHANGE_EVENT = "obsidianscout:pagechange";
/** How long a fetched page is reused. Short enough that a release is noticed. */
const PAGE_TTL_MS = 5 * 60 * 1000;
const PROGRESS_DELAY_MS = 150;
/** The new page is shown once it has been quiet this long, or after the longest wait with whatever it has by then. */
const QUIET_MS = 50;
const LONGEST_WAIT_MS = 700;
const HOVER_DELAY_MS = 80;
const SCROLL_KEY = "obsidianscout:soft_scroll";
const PAGE_HEAD = 'style, link[rel="stylesheet"], meta[name="description"], link[rel="canonical"]';

const views = (window.__obsidianViews = window.__obsidianViews || {});
const pages = new Map();
const scripts = new Map();
const version = versionOf(document);

let current = null;
let sequence = 0;
let ignoredPops = 0;
let scrolls = readScrolls();

// ---- Pages ----

function versionOf(doc) {
    const script = doc.querySelector('script[src*="/js/common.js"]');
    return script ? new URL(script.getAttribute("src"), location.origin).searchParams.get("v") || "" : "";
}

const versioned = (path) => (version ? `${path}?v=${encodeURIComponent(version)}` : path);

/** The page's HTML as a document, or null when it has to be opened normally. */
function fetchPage(pathname) {
    const known = pages.get(pathname);
    if (known && Date.now() - known.at < PAGE_TTL_MS) return known.page;
    const page = (async () => {
        const response = await fetch(pathname, { headers: { Accept: "text/html" } });
        if (!response.ok || response.redirected) return null;
        const doc = new DOMParser().parseFromString(await response.text(), "text/html");
        const name = doc.body.dataset.softView;
        if (!name || !doc.querySelector("main") || versionOf(doc) !== version) return null;
        return { name, doc };
    })();
    pages.set(pathname, { at: Date.now(), page });
    // Only a page that can be swapped is worth keeping.
    page.then((result) => { if (!result) pages.delete(pathname); }, () => pages.delete(pathname));
    return page;
}

/** Adds a script once per document, however many pages ask for it. */
function loadScript(src, isModule = false) {
    const path = new URL(src, location.origin).pathname;
    if (!scripts.has(path)) {
        const loaded = new Promise((resolve, reject) => {
            const script = document.createElement("script");
            if (isModule) script.type = "module";
            script.async = false;
            script.src = src;
            script.onload = resolve;
            script.onerror = () => {
                scripts.delete(path);
                script.remove();
                reject(new Error(`Could not load ${path}`));
            };
            document.head.appendChild(script);
        });
        scripts.set(path, loaded);
    }
    return scripts.get(path);
}

function noteScripts() {
    document.querySelectorAll("script[src]").forEach((script) => {
        const path = new URL(script.src).pathname;
        if (!scripts.has(path)) scripts.set(path, Promise.resolve());
    });
}

const loadModules = (view, name) =>
    Promise.all(Array.from({ length: view.modules }, (_, index) => import(versioned(`/views/${name}.m${index}.js`))));

/** Downloads everything the page runs, without running the page. */
async function loadAssets({ name, doc }) {
    const shared = [...doc.querySelectorAll("script[src]")].map((script) => ({
        src: script.getAttribute("src"), isModule: script.type === "module"
    })).filter(({ src }) => !/\/js\/(common|boot-theme|layout\/(router|view-parts))\.js/.test(src));
    await Promise.all([
        ...shared.map(({ src, isModule }) => loadScript(src, isModule)),
        ...[...doc.querySelectorAll('head link[rel="stylesheet"]')].map(({ attributes }) => preloadStyle(attributes.href.value))
    ]);
    if (!views[name]) throw new Error(`No scripts for ${name}`);
    return loadModules(views[name], name);
}

/** A stylesheet that arrives after the swap would show the page unstyled for a moment. */
function preloadStyle(href) {
    if (document.querySelector(`link[rel="stylesheet"][href="${CSS.escape(href)}"]`)) return null;
    return fetch(href).catch(() => null);
}

// ---- Running a page ----

const describe = () => ({ index: current.index, key: current.key });

const routerHistory = {
    replaceState(state, title, url) {
        history.replaceState({ ...(state || {}), obsidianView: describe() }, title, url);
        current.url = location.href;
    },
    pushState(state, title, url) {
        rememberScroll();
        current.index += 1;
        current.key = newKey();
        history.pushState({ ...(state || {}), obsidianView: describe() }, title, url);
        current.url = location.href;
    }
};

function run(name, modules) {
    const scope = createViewScope({ navigate, history: routerHistory });
    current.scope = scope;
    try {
        views[name].run(scope.env);
    } catch (error) {
        reportError(error);
    }
    const running = modules.map((module) => module.default(scope.env));
    running.forEach((page) => page.catch(reportError));
    // Modules run up to their first await right away, so there is normally nothing to wait for.
    if (running.length) Promise.allSettled(running).then(() => scope.start());
    else scope.start();
    return scope;
}

/** Dialogs opened through shared code belong to the page they were opened on. */
const isPageDialog = (el) => el.matches('.modal-backdrop, .modal-overlay, .share-modal-overlay, [aria-modal="true"]') &&
    !/command-palette/.test(`${el.id} ${el.className}`);

function takeAway() {
    const { scope } = current;
    const remains = document.createElement("div");
    const main = document.querySelector("main");
    main.querySelectorAll("video, audio").forEach((media) => {
        media.pause();
        const stream = media.srcObject;
        if (stream && stream.getTracks) stream.getTracks().forEach((track) => track.stop());
    });
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    if (window.Plotly) {
        main.querySelectorAll(".js-plotly-plot").forEach((plot) => {
            try { window.Plotly.purge(plot); } catch (error) { /* already gone */ }
        });
    }
    scope.dispose(remains);
    const parts = [...document.querySelectorAll("[data-view-part]"), ...document.body.children]
        .filter((el) => el.hasAttribute("data-view-part") || scope.owns(el) || isPageDialog(el));
    const styles = [...document.head.querySelectorAll("style, link")].filter((el) => scope.owns(el));
    [...current.head, ...styles].forEach((el) => el.remove());
    document.body.classList.remove("modal-open", ...current.bodyClasses);
    document.body.style.overflow = "";
    document.documentElement.style.overflow = "";
    return { main, remains, parts };
}

/** Puts the new page's elements in place of the old one's. Its scripts haven't run yet. */
function swap({ name, doc }) {
    const old = takeAway();
    const copy = (el) => document.importNode(el, true);

    const head = [...doc.head.querySelectorAll(PAGE_HEAD)]
        .filter((el) => !(el.rel === "stylesheet" && /\/css\/app\.css/.test(el.getAttribute("href")))).map(copy);
    document.head.append(...head);

    const main = copy(doc.querySelector("main"));
    // The team's banners are the same on every page. Drawing them again would push the page down once more.
    main.prepend(...old.main.querySelectorAll(":scope > .banner-container:not(.sync-status-host)"));
    old.main.replaceWith(main);
    old.remains.append(old.main, ...old.parts);

    const isPart = (el) => el.tagName !== "SCRIPT" && !el.matches(".app-shell, .sidebar, main");
    const shell = document.querySelector(".app-shell");
    for (const [from, to] of [[doc.querySelector(".app-shell"), shell], [doc.body, document.body]]) {
        for (const el of [...from.children].filter(isPart)) {
            const part = copy(el);
            part.setAttribute("data-view-part", "");
            to.append(part);
        }
    }

    const bodyClasses = [...doc.body.classList];
    document.body.classList.add(...bodyClasses);
    document.body.dataset.page = doc.body.dataset.page || "";
    document.body.dataset.softView = name;
    document.title = doc.title;
    Object.assign(current, { name, head, bodyClasses });
    return main;
}

// ---- Scroll positions ----

const newKey = () => Math.random().toString(36).slice(2, 10);

function readScrolls() {
    try {
        return new Map(JSON.parse(sessionStorage.getItem(SCROLL_KEY) || "[]"));
    } catch (error) {
        return new Map();
    }
}

function rememberScroll() {
    scrolls.delete(current.key);
    scrolls.set(current.key, [Math.round(scrollX), Math.round(scrollY)]);
    while (scrolls.size > 50) scrolls.delete(scrolls.keys().next().value);
}

/** The page may need its data before it is tall enough, so this keeps trying until it is or the person scrolls. */
function restoreScroll(key) {
    const [x, y] = scrolls.get(key) || [0, 0];
    window.scrollTo({ left: x, top: y, behavior: "instant" });
    if (y <= 0) return;
    const until = Date.now() + 4000;
    const stop = new AbortController();
    for (const type of ["wheel", "touchstart", "keydown", "pointerdown"]) {
        window.addEventListener(type, () => stop.abort(), { signal: stop.signal, passive: true });
    }
    const attempt = () => {
        if (stop.signal.aborted || current.key !== key || Math.abs(scrollY - y) < 2 || Date.now() > until) return stop.abort();
        window.scrollTo({ left: x, top: y, behavior: "instant" });
        setTimeout(attempt, 100);
    };
    attempt();
}

function scrollToHash(hash) {
    const target = hash.length > 1 && document.getElementById(decodeURIComponent(hash.slice(1)));
    if (target) target.scrollIntoView();
    return !!target;
}

// ---- Feedback ----

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolves when the new page has its data and has stopped changing. The browser still shows the old page meanwhile, so
 * tables filling up and parts moving down are never seen. No animation frames here: there are none during that time.
 */
async function settled(main, afterRequest, outdated) {
    const end = Date.now() + LONGEST_WAIT_MS;
    let activeAt = Date.now();
    const observer = new MutationObserver(() => { activeAt = Date.now(); });
    observer.observe(main, { childList: true, subtree: true, characterData: true });
    // The quiet time also covers the gap between two requests that a page makes one after the other.
    while (!outdated() && Date.now() < end && Date.now() - activeAt < QUIET_MS) {
        await wait(10);
        if (busyAfter(afterRequest)) activeAt = Date.now();
    }
    observer.disconnect();
}

/** Parts that fade or slide in would do that on top of the page's own fade. Spinners keep turning. */
function finishAnimations() {
    for (const animation of document.getAnimations()) {
        const { effect } = animation;
        if (!effect || (effect.pseudoElement || "").startsWith("::view-transition")) continue;
        if (Number.isFinite(effect.getComputedTiming().endTime)) animation.finish();
    }
}

/** The clicked entry lights up at once, before the page is there. */
function highlight(pathname) {
    document.querySelectorAll(".sidebar-link").forEach((link) => {
        const isTarget = link.getAttribute("href") === pathname;
        if (link.classList.contains("active") === isTarget) return;
        link.classList.toggle("active", isTarget);
        // Without its own fade: the picture of the old page may be taken in the next moment.
        link.getAnimations({ subtree: true }).forEach((animation) => {
            if (Number.isFinite(animation.effect.getComputedTiming().endTime)) animation.finish();
        });
    });
}

let progressTimer = null;

function showProgress(on) {
    clearTimeout(progressTimer);
    const set = (value) => document.documentElement.classList.toggle("soft-nav-loading", value);
    if (on) progressTimer = setTimeout(() => set(true), PROGRESS_DELAY_MS);
    else set(false);
}

function announce(text) {
    let region = document.getElementById("soft-nav-announcer");
    if (!region) {
        region = document.createElement("div");
        region.id = "soft-nav-announcer";
        region.setAttribute("aria-live", "polite");
        region.setAttribute("aria-atomic", "true");
        document.body.appendChild(region);
    }
    region.textContent = text;
}

/** Without this, keyboard and screen reader users would be left on a link of the page that is gone. */
function focusPage(scope) {
    const main = document.querySelector("main");
    const active = document.activeElement;
    if (active && active !== document.body && main.contains(active)) return;
    const target = main.querySelector("h1") || main;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
    // Many pages draw themselves again once their data is there, which drops the focused heading.
    setTimeout(() => {
        if (!scope.disposed && (!document.activeElement || document.activeElement === document.body)) focusPage(scope);
    }, 600);
}

// ---- Navigation ----

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const canAnimate = () => !!document.startViewTransition && !document.hidden && !reducedMotion();

/** Runs [change] as a fade where the browser can. Until [change] is done, the browser keeps showing the old page. */
async function withTransition(animated, change) {
    if (!animated) return change();
    const root = document.documentElement;
    root.classList.add("soft-nav-swap");
    const transition = document.startViewTransition(change);
    transition.ready.catch(() => {}); // Skipped (a new navigation, a hidden tab): the change itself still happens.
    transition.finished.catch(() => {}).then(() => root.classList.remove("soft-nav-swap"));
    return transition.updateCallbackDone;
}

function openNormally(url, { replace = false, isPop = false } = {}) {
    // The browser already shows the address when going back or forward.
    if (isPop) location.reload();
    else if (replace) location.replace(url);
    else location.href = url;
}

/** The server only sends this router with the flag on, so only a clear "off" since then counts. */
const isOn = () => window.top === window && softNavigationFlag() !== false;
const isPagePath = (url) => url.origin === location.origin && /^\/[a-z0-9-]+$/.test(url.pathname);

/** The question on screen about leaving unsaved changes, with the history step that asked it, if one did. */
let leaving = null;

function askToLeave() {
    return window.Obsidianscout.confirmDialog(t("app.unsaved_changes", "You have unsaved changes on this page. Leave without saving?"), { danger: true });
}

export async function navigate(href, { replace = false, pop = null } = {}) {
    const url = new URL(href, location.href);
    const isPop = !!pop;
    if (!isOn() || !isPagePath(url)) return openNormally(url.href, { replace, isPop });
    if (leaving) {
        // Back or forward pressed while the question is open: remember where the browser is now.
        if (isPop) leaving.pop = pop;
        return undefined;
    }
    if (current.scope.hasUnsavedChanges()) {
        leaving = { pop };
        const leave = await askToLeave();
        const latest = leaving.pop;
        leaving = null;
        if (!leave) {
            if (latest && latest.index !== current.index) {
                ignoredPops += 1;
                history.go(current.index - latest.index);
            }
            return undefined;
        }
        // The browser moved on while the question was open: its address is the one to show.
        if (latest !== pop) return openNormally(location.href, { isPop: true });
    }

    highlight(url.pathname);
    const turn = ++sequence;
    const outdated = () => turn !== sequence;
    showProgress(true);
    let page;
    let modules;
    try {
        page = await fetchPage(url.pathname);
        if (outdated()) return undefined;
        if (!page) return openNormally(url.href, { replace, isPop });
        modules = await loadAssets(page);
    } catch (error) {
        if (outdated()) return undefined;
        console.warn("[Router] Opening the page normally:", error);
        showProgress(false);
        return openNormally(url.href, { replace, isPop });
    }
    if (outdated()) return undefined;

    let scope = null;
    const animated = canAnimate();
    await withTransition(animated, async () => {
        if (outdated()) return;
        rememberScroll();
        const from = current.name;
        const main = swap(page);
        if (isPop) {
            current.index = pop.index;
            current.key = pop.key;
        } else {
            if (!replace) current.index += 1;
            current.key = newKey();
            history[replace ? "replaceState" : "pushState"]({ obsidianView: describe() }, "", url.href);
        }
        current.url = location.href;
        startPageRequests();
        window.dispatchEvent(new CustomEvent(PAGE_CHANGE_EVENT, { detail: { from, to: page.name, main } }));
        const before = requestSequence();
        scope = run(page.name, modules);
        if (isPop) restoreScroll(current.key);
        else if (!scrollToHash(url.hash)) window.scrollTo({ left: 0, top: 0, behavior: "instant" });
        if (!animated) return;
        await settled(main, before, outdated);
        finishAnimations();
    });
    if (!scope || scope.disposed) return undefined;
    showProgress(false);
    focusPage(scope);
    announce(document.title);
    return undefined;
}

function linkFor(event) {
    const link = event.target instanceof Element && event.target.closest("a[href]");
    if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return null;
    const url = new URL(link.href, location.href);
    if (!isPagePath(url)) return null;
    // A jump within the page is the browser's.
    if (url.hash && url.pathname === location.pathname && url.search === location.search) return null;
    return url;
}

function onClick(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const url = linkFor(event);
    if (!url || !isOn()) return;
    event.preventDefault();
    navigate(url.href, { replace: url.href === location.href });
}

function onPopState(event) {
    const view = event.state && event.state.obsidianView;
    if (ignoredPops > 0) {
        ignoredPops -= 1;
        return;
    }
    const url = new URL(location.href);
    const before = new URL(current.url);
    const samePage = url.pathname === before.pathname;
    if (!view) {
        // A new #hash made this entry.
        current.index += 1;
        current.key = newKey();
        history.replaceState({ ...(event.state || {}), obsidianView: describe() }, "");
        current.url = url.href;
        return;
    }
    if (samePage && (url.search === before.search || current.scope.handles("popstate"))) {
        Object.assign(current, { index: view.index, key: view.key, url: url.href });
        return;
    }
    navigate(url.href, { pop: view });
}

// ---- Fetching ahead ----

let hoverTimer = null;

function fetchAhead(event) {
    const url = linkFor(event);
    clearTimeout(hoverTimer);
    if (!url || url.pathname === location.pathname || !isOn() || isLowBandwidth()) return;
    if (navigator.connection && navigator.connection.saveData) return;
    hoverTimer = setTimeout(async () => {
        try {
            const page = await fetchPage(url.pathname);
            if (page) await loadAssets(page);
        } catch (error) { /* The click tries again. */ }
    }, HOVER_DELAY_MS);
}

// ---- Start ----

async function start() {
    const name = document.body.dataset.softView;
    if (!name) return;
    noteScripts();
    const saved = history.state && history.state.obsidianView;
    current = {
        name,
        scope: null,
        index: saved ? saved.index : 0,
        key: saved ? saved.key : newKey(),
        url: location.href,
        head: [...document.head.querySelectorAll("[data-view-head]")],
        bodyClasses: [...document.body.classList].filter((name) => name === "is-guest")
    };
    history.scrollRestoration = "manual";
    history.replaceState({ ...(history.state || {}), obsidianView: describe() }, "");

    window.addEventListener("click", onClick);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("pagehide", () => {
        rememberScroll();
        try { sessionStorage.setItem(SCROLL_KEY, JSON.stringify([...scrolls])); } catch (error) { /* full */ }
    });
    for (const type of ["pointerover", "focusin", "touchstart"]) document.addEventListener(type, fetchAhead, { passive: true });
    window.Obsidianscout.navigate = navigate;

    try {
        if (!views[name]) throw new Error(`No scripts for ${name}`);
        run(name, await loadModules(views[name], name));
        if (saved) restoreScroll(current.key);
    } catch (error) {
        // Without its scripts the page can't work. The version for browsers without the flag has them itself.
        console.error("[Router] Falling back to normal pages:", error);
        document.cookie = "os_soft_nav=; path=/; max-age=0; SameSite=Lax";
        if (!sessionStorage.getItem("obsidianscout:soft_nav_failed")) {
            sessionStorage.setItem("obsidianscout:soft_nav_failed", "1");
            location.reload();
        }
    }
}

/** For tests. */
window.__obsidianRouter = { active: () => (current && current.scope ? current.scope.active() : null) };

start();
