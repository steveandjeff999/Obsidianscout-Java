/** Smooth navigation: a page left behind must not keep running, or reach the page shown after it. */
import assert from "node:assert/strict";
import test from "node:test";

const { createViewScope } = await import("../../main/resources/static/js/layout/view-scope.js");

/** Just enough of a browser window, counting what is still running. */
function fakeWindow() {
    const running = new Set();
    let nextId = 1;
    const start = (fn, _ms, ...args) => {
        const id = nextId++;
        running.add(id);
        tasks.set(id, () => fn(...args));
        return id;
    };
    const stop = (id) => { running.delete(id); tasks.delete(id); };
    const tasks = new Map();
    const element = (name) => ({ name, querySelector: (s) => `${name}:${s}`, querySelectorAll: (s) => [`${name}:${s}`] });
    const document = Object.assign(new EventTarget(), element("live"), {
        title: "Start", body: element("body"), head: element("head"), documentElement: element("html"),
        getElementById: (id) => `live:#${id}`, createElement: (tag) => ({ tag }), createElementNS: (_ns, tag) => ({ tag })
    });
    const location = { href: "https://site.test/scout?m=1", pathname: "/scout", search: "?m=1", hash: "", reloads: 0, reload() { this.reloads++; } };
    return Object.assign(new EventTarget(), {
        document, location, navigator: { onLine: true }, history: { length: 1 }, Event, running,
        runTimers: () => [...tasks].forEach(([id, task]) => { if (running.has(id)) task(); }),
        setTimeout: start, setInterval: start, requestAnimationFrame: start,
        clearTimeout: stop, clearInterval: stop, cancelAnimationFrame: stop, queueMicrotask,
        MutationObserver: class { static open = 0; observe() { this.constructor.open++; } disconnect() { closed.push("observer"); } },
        WebSocket: class { close() { closed.push("socket"); } },
        closed: null
    }, (() => { closed = []; return { closed }; })());
}
let closed = [];

function open(options = {}) {
    const win = fakeWindow();
    const visits = [];
    const states = [];
    const errors = [];
    const scope = createViewScope({
        win,
        navigate: (url, { replace }) => visits.push([url, replace]),
        history: { replaceState: (...a) => states.push(["replace", ...a]), pushState: (...a) => states.push(["push", ...a]) },
        onError: (error) => errors.push(error.message),
        ...options
    });
    return { win, scope, visits, states, errors, ...scope.env };
}

test("a page starts on its own DOMContentLoaded and load, once and in order", () => {
    const { scope, document, window } = open();
    const seen = [];
    window.addEventListener("load", () => seen.push("load"));
    document.addEventListener("DOMContentLoaded", () => seen.push(document.readyState));
    window.addEventListener("DOMContentLoaded", () => seen.push("window"));
    assert.equal(document.readyState, "loading");
    scope.start();
    scope.start();
    assert.deepEqual(seen, ["complete", "window", "load"]);
});

test("one failing start handler doesn't stop the others", () => {
    const { scope, document, errors } = open();
    let ran = false;
    document.addEventListener("DOMContentLoaded", () => { throw new Error("broken"); });
    document.addEventListener("DOMContentLoaded", () => { ran = true; });
    scope.start();
    assert.deepEqual(errors, ["broken"]);
    assert.ok(ran);
});

test("leaving removes the page's listeners, timers, observers and sockets", () => {
    const { win, scope, document, window, setInterval, setTimeout, requestAnimationFrame, MutationObserver, WebSocket } = open();
    let calls = 0;
    const count = () => { calls++; };
    document.addEventListener("click", count, true);
    window.addEventListener("resize", count);
    setInterval(count, 1000);
    window.setTimeout(count, 1000);
    setTimeout(count, 1000);
    requestAnimationFrame(count);
    new MutationObserver(count).observe();
    new WebSocket("wss://site.test");
    win.document.dispatchEvent(new Event("click"));
    win.dispatchEvent(new Event("resize"));
    assert.equal(calls, 2);

    scope.dispose({});
    win.document.dispatchEvent(new Event("click"));
    win.dispatchEvent(new Event("resize"));
    win.runTimers();
    assert.equal(calls, 2);
    assert.equal(win.running.size, 0);
    assert.deepEqual(closed.sort(), ["observer", "socket"]);
    assert.deepEqual(scope.active(), { listeners: 0, timers: 0, cleanups: 0 });
});

test("a listener the page removed itself is forgotten", () => {
    const { win, scope, window } = open();
    let calls = 0;
    const listener = () => { calls++; };
    window.addEventListener("focus", listener);
    window.removeEventListener("focus", listener);
    win.dispatchEvent(new Event("focus"));
    assert.equal(calls, 0);
    assert.equal(scope.active().listeners, 0);
});

test("code that finishes after the page was left can't reach the next page", () => {
    const { win, scope, visits, states, document, window, location, history, setInterval } = open();
    const old = { querySelector: (s) => `old:${s}`, querySelectorAll: (s) => [`old:${s}`] };
    assert.equal(document.getElementById("list"), "live:#list");
    scope.dispose(old);
    win.location.href = "https://site.test/teams";

    assert.equal(document.getElementById("list"), "old:#list");
    assert.equal(document.querySelector(".a"), "old:.a");
    assert.equal(document.body, old);
    document.title = "Too late";
    assert.equal(win.document.title, "Start");
    window.leftOver = 1;
    assert.equal("leftOver" in win, false);
    location.href = "/dashboard";
    window.location = "/dashboard";
    location.reload();
    history.replaceState(null, "", "/x");
    assert.deepEqual([visits, states, win.location.reloads], [[], [], 0]);
    assert.equal(setInterval(() => {}, 5), 0);
    window.addEventListener("resize", () => assert.fail("must not listen"));
    win.dispatchEvent(new Event("resize"));
    assert.equal(location.href, "https://site.test/scout?m=1", "it still sees its own address");
});

test("page globals disappear with the page, and replaced ones come back", () => {
    const { win, scope, window } = open();
    win.shared = "before";
    window.shared = "page";
    window.pageOnly = true;
    assert.equal(win.pageOnly, true);
    scope.dispose({});
    assert.equal(win.shared, "before");
    assert.equal("pageOnly" in win, false);
});

test("moving the browser goes through the router", () => {
    const { visits, states, window, location, history } = open();
    location.href = "/teams";
    window.location = "/events?x=1";
    location.replace("/matches");
    location.search = "?m=2";
    history.replaceState({ a: 1 }, "", "/scout?m=3");
    assert.deepEqual(visits, [
        ["https://site.test/teams", false], ["https://site.test/events?x=1", false],
        ["https://site.test/matches", true], ["https://site.test/scout?m=2", false]
    ]);
    assert.deepEqual(states, [["replace", { a: 1 }, "", "/scout?m=3"]]);
    assert.equal(String(location), "https://site.test/scout?m=1");
});

test("unsaved changes: both ways a page can ask are understood", () => {
    const quiet = open();
    quiet.window.addEventListener("beforeunload", () => {});
    assert.equal(quiet.scope.hasUnsavedChanges(), false);
    const prevented = open();
    prevented.window.addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = ""; });
    assert.equal(prevented.scope.hasUnsavedChanges(), true);
    const answered = open();
    answered.window.addEventListener("beforeunload", (e) => { e.returnValue = "Sure?"; });
    assert.equal(answered.scope.hasUnsavedChanges(), true);
});

test("a draft is saved before its autosave stops, and subscriptions end", () => {
    const { win, scope, Obsidianscout: none } = open();
    assert.equal(none, undefined);
    const log = [];
    win.Obsidianscout = {
        startDraftAutosave: () => Object.assign(() => log.push("stopped"), { flush: () => log.push("saved") }),
        liveRefresh: () => () => log.push("refresh ended"),
        plain() { return this !== undefined; }
    };
    const api = scope.env.Obsidianscout;
    api.startDraftAutosave("form");
    const stopRefresh = api.liveRefresh([], () => {});
    stopRefresh();
    assert.ok(api.plain());
    scope.dispose({});
    assert.deepEqual(log, ["refresh ended", "saved", "stopped"]);
    api.liveRefresh([], () => {});
    assert.equal(log.length, 3, "a page that was left can't subscribe");
});

test("pagehide still reaches the page when it is left", () => {
    const { scope, window } = open();
    let hidden = 0;
    window.addEventListener("pagehide", () => { hidden++; });
    scope.dispose({});
    assert.equal(hidden, 1);
});
