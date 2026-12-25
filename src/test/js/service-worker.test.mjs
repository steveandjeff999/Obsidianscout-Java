/** The offline cache (sw.js): edited files under `gradlew run`, and the pages of smooth navigation. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../../main/resources/static/sw.js", import.meta.url), "utf8");
const MARKER = "const FILES_CHANGE_IN_PLACE = false;";
const URL_OF_FILE = "http://localhost/js/common.js?v=1.0";

function worker(inPlace) {
    const listeners = {};
    const cached = new Map([[URL_OF_FILE, "old"]]);
    const cache = { put: async (request, response) => { cached.set(request.url, await response.text()); } };
    const state = { online: true };
    vm.runInNewContext(inPlace ? source.replace(MARKER, MARKER.replace("false", "true")) : source, {
        URL, Response, Promise, setTimeout, console,
        self: { addEventListener: (type, run) => { listeners[type] = run; }, location: new URL("http://localhost/sw.js") },
        caches: {
            open: async () => cache, keys: async () => [],
            match: async (request) => (cached.has(request.url) ? new Response(cached.get(request.url)) : undefined)
        },
        fetch: async () => { if (!state.online) throw new Error("offline"); return new Response("new"); },
        navigator: {}
    });
    const get = async () => {
        let answer;
        listeners.fetch({ request: { url: URL_OF_FILE, method: "GET", mode: "cors", headers: new Headers() }, respondWith: (value) => { answer = value; } });
        return (await answer).text();
    };
    return { get, state };
}

test("the server finds the line it switches", () => {
    assert.equal(source.split(MARKER).length, 2);
    const routes = readFileSync(new URL("../../main/kotlin/com/obsidianscout/routes/StaticWebRoutes.kt", import.meta.url), "utf8");
    assert.ok(routes.includes(MARKER));
});

test("a release keeps using the cached copy of its own version", async () => {
    assert.equal(await worker(false).get(), "old");
});

test("a development server's edited file is used at once, and still opens offline", async () => {
    const { get, state } = worker(true);
    assert.equal(await get(), "new");
    await new Promise((resolve) => setTimeout(resolve, 10));
    state.online = false;
    assert.equal(await get(), "new");
});

/** A browser that saved normal pages, on a server that now sends the smooth kind. */
function smoothWorker({ failing = null } = {}) {
    const listeners = {};
    const pathOf = (key) => new URL(typeof key === "string" ? key : key.url, "http://localhost").pathname;
    const saved = new Map([["/teams", "<body data-page=\"teams\">"], ["/js/common.js", "script"]]);
    const asked = [];
    const answer = (path, text) => new Response(text, { headers: { "Content-Type": path.startsWith("/views/") ? "text/javascript" : "text/html" } });
    const cache = {
        match: async (key) => (saved.has(pathOf(key)) ? answer(pathOf(key), saved.get(pathOf(key))) : undefined),
        put: async (key, response) => { saved.set(pathOf(key), await response.text()); },
        delete: async (key) => saved.delete(pathOf(key))
    };
    const state = { failing };
    vm.runInNewContext(source, {
        URL, Response, Promise, setTimeout, console,
        self: { addEventListener: (type, run) => { listeners[type] = run; }, location: new URL("http://localhost/sw.js") },
        caches: { open: async () => cache, keys: async () => [], match: cache.match },
        fetch: async (url) => {
            const path = pathOf(url);
            asked.push(path);
            if (path === state.failing) throw new Error("offline");
            if (path.startsWith("/views/")) return answer(path, "x = { modules: 1 }");
            return answer(path, `<body data-soft-view="${path.slice(1)}">`);
        },
        navigator: {}
    });
    const tell = async (on) => {
        let done;
        listeners.message({ data: { type: "SMOOTH_PAGES", on }, waitUntil: (promise) => { done = promise; } });
        await done;
    };
    return { tell, saved, asked, state };
}

test("pages saved before smooth navigation was on are replaced, with their scripts, once", async () => {
    const { tell, saved, asked } = smoothWorker();
    await tell(true);
    assert.match(saved.get("/teams"), /data-soft-view="teams"/);
    assert.ok(saved.has("/views/teams.js") && saved.has("/views/teams.m0.js"));
    const count = asked.length;
    await tell(true);
    assert.equal(asked.length, count);
    // Off and on again: pages seen meanwhile may be the other kind.
    await tell(false);
    saved.set("/teams", "<body data-page=\"teams\">");
    await tell(true);
    assert.match(saved.get("/teams"), /data-soft-view="teams"/);
});

test("a page whose scripts can't be saved keeps its old copy, and is tried again", async () => {
    const { tell, saved, state } = smoothWorker({ failing: "/views/teams.m0.js" });
    await tell(true);
    assert.doesNotMatch(saved.get("/teams"), /data-soft-view/);
    state.failing = null;
    await tell(true);
    assert.match(saved.get("/teams"), /data-soft-view="teams"/);
});
