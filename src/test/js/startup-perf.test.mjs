/**
 * Unit tests for startup performance optimizations:
 * - http.js in-flight GET deduplication, recentGets short-TTL cache, mutation invalidation, primeHttpCache
 * - auth.js checkLoginStatus deduplication & markLoginStatus
 * - request-scheduler.js priority promotion for /api/summary and /api/dashboard/bootstrap
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const js = (p) => pathToFileURL(path.resolve(here, "../../main/resources/static/js", p)).href;

const store = new Map();
globalThis.localStorage = {
    get length() { return store.size; },
    key: (i) => Array.from(store.keys())[i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => store.clear()
};
const listeners = new Map();
globalThis.window = globalThis.window || {
    location: { href: "http://localhost/dashboard", origin: "http://localhost", pathname: "/dashboard", search: "" },
    addEventListener: (t, f) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(f); },
    removeEventListener: (t, f) => { listeners.set(t, (listeners.get(t) || []).filter((g) => g !== f)); },
    dispatchEvent: (e) => { (listeners.get(e.type) || []).slice().forEach((f) => f(e)); return true; },
    setTimeout, clearTimeout,
    Obsidianscout: { isServerOnline: () => true }
};
if (typeof globalThis.CustomEvent === "undefined") {
    globalThis.CustomEvent = class CustomEvent extends Event {
        constructor(type, init = {}) { super(type); this.detail = init.detail; }
    };
}
if (typeof globalThis.navigator === "undefined") {
    globalThis.navigator = { onLine: true };
} else {
    try { Object.defineProperty(globalThis.navigator, "onLine", { value: true, configurable: true }); } catch (_) {}
}
globalThis.document = globalThis.document || { querySelector: () => null, getElementById: () => null, cookie: "", body: null };

const http = await import(js("base/http.js"));
const auth = await import(js("base/auth.js"));
const scheduler = await import(js("base/request-scheduler.js"));

test("request-scheduler promotes /api/summary to HIGH and /api/dashboard/bootstrap to CRITICAL", () => {
    assert.equal(scheduler.priorityFor("GET", "/api/dashboard/bootstrap"), scheduler.PRIORITY.CRITICAL);
    assert.equal(scheduler.priorityFor("GET", "/api/summary?teamNumber=5454"), scheduler.PRIORITY.HIGH);
    assert.equal(scheduler.priorityFor("GET", "/api/settings"), scheduler.PRIORITY.HIGH);
});

test("http.request deduplicates concurrent GETs and caches within TTL until mutated", async () => {
    http.clearRecentGets();
    const realFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = async (url) => {
        fetchCount++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({ ok: true, count: fetchCount, url }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
        });
    };

    try {
        const [a, b, c] = await Promise.all([
            http.request("/api/test-dedupe"),
            http.request("/api/test-dedupe"),
            http.request("/api/test-dedupe")
        ]);
        assert.equal(fetchCount, 1, "concurrent GETs should share one fetch");
        assert.deepEqual(a, b);
        assert.deepEqual(b, c);

        // Sequential GET within TTL should hit recentGets without another fetch
        const d = await http.request("/api/test-dedupe");
        assert.equal(fetchCount, 1, "sequential GET within TTL should hit recentGets");
        assert.deepEqual(d, a);

        // Mutation should invalidate recentGets
        await http.request("/api/test-mutate", { method: "POST", json: { x: 1 } });
        assert.equal(fetchCount, 2);

        const e = await http.request("/api/test-dedupe");
        assert.equal(fetchCount, 3, "GET after mutation should re-fetch");
        assert.equal(e.count, 3);
    } finally {
        http.clearRecentGets();
        globalThis.fetch = realFetch;
    }
});

test("http.primeHttpCache populates recentGets and localStorage mirrors", async () => {
    http.clearRecentGets();
    localStorage.clear();
    const realFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = async () => {
        fetchCount++;
        return new Response("{}", { status: 200 });
    };

    try {
        const sampleSettings = { settings: { year: 2026, eventCode: "oktu" } };
        http.primeHttpCache("/api/settings", sampleSettings);
        const res = await http.request("/api/settings");
        assert.equal(fetchCount, 0, "primed GET should not hit network");
        assert.deepEqual(res, sampleSettings);

        const cachedSync = http.getCachedData("/api/settings");
        assert.deepEqual(cachedSync, sampleSettings);
    } finally {
        http.clearRecentGets();
        globalThis.fetch = realFetch;
    }
});

test("auth.checkLoginStatus deduplicates concurrent calls and respects markLoginStatus", async () => {
    auth.markLoginStatus(null);
    const realFetch = globalThis.fetch;
    let statusFetches = 0;
    globalThis.fetch = async () => {
        statusFetches++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({ loggedIn: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
        });
    };

    try {
        const results = await Promise.all([
            auth.checkLoginStatus(),
            auth.checkLoginStatus(),
            auth.checkLoginStatus(),
            auth.checkLoginStatus()
        ]);
        assert.deepEqual(results, [true, true, true, true]);
        assert.equal(statusFetches, 1, "concurrent checkLoginStatus calls should share one /api/auth/status fetch");

        // Subsequent call within TTL uses cache
        assert.equal(await auth.checkLoginStatus(), true);
        assert.equal(statusFetches, 1);

        // markLoginStatus(false) overrides cached status
        auth.markLoginStatus(false);
        assert.equal(await auth.checkLoginStatus(), false);
        assert.equal(statusFetches, 1);
    } finally {
        auth.markLoginStatus(null);
        globalThis.fetch = realFetch;
    }
});
