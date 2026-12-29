/** Smooth navigation: the next page starts with the account the last one had, and fetches everything else again. */
import assert from "node:assert/strict";
import test from "node:test";

const store = new Map();
globalThis.localStorage = {
    get length() { return store.size; }, key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); }
};
globalThis.window = Object.assign(new EventTarget(), {
    location: { href: "http://localhost/teams", origin: "http://localhost", pathname: "/teams", search: "" }, setTimeout, clearTimeout
});
globalThis.document = { querySelector: () => null, getElementById: () => null, cookie: "", body: { dataset: { page: "teams" }, getAttribute: () => "teams" } };
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });

const asked = [];
let answer = null; // stands in for the server when set
let lastInit = null;
globalThis.fetch = async (url, init) => {
    lastInit = init;
    const path = String(url).replace("http://localhost", "");
    asked.push(path);
    if (answer) return answer();
    return new Response(JSON.stringify({ path, number: asked.length }), { status: 200, headers: { "Content-Type": "application/json" } });
};
const { request, startPageRequests, requestSequence, busyAfter } = await import("../../main/resources/static/js/base/http.js");
const count = (path) => asked.filter((item) => item === path).length;

test("the account is reused by the next page, its data isn't", async () => {
    const account = await request("/api/auth/me");
    await request("/api/teams");
    startPageRequests();
    const again = await request("/api/auth/me");
    await request("/api/teams");
    assert.equal(count("/api/auth/me"), 1);
    assert.equal(count("/api/teams"), 2);
    assert.deepEqual(again, account);
    assert.notEqual(again, account, "a copy, so the last page can't change it");
});

test("checking the account with the server updates what the next page gets", async () => {
    const fresh = await request("/api/auth/me", { forceRefresh: true, background: true });
    assert.equal(count("/api/auth/me"), 2);
    startPageRequests();
    assert.deepEqual(await request("/api/auth/me"), fresh);
    assert.equal(count("/api/auth/me"), 2);
});

test("a change pushed by the server, a save, or a minute passing ends the reuse", async () => {
    const reused = async (between) => {
        await request("/api/auth/me");
        const before = count("/api/auth/me");
        await between();
        startPageRequests();
        await request("/api/auth/me");
        return count("/api/auth/me") === before;
    };
    assert.equal(await reused(() => {}), true);
    assert.equal(await reused(() => window.dispatchEvent(new Event("obsidianscout:invalidate"))), false);
    assert.equal(await reused(() => request("/api/things", { method: "POST", json: {} })), false);
    const now = Date.now;
    try {
        assert.equal(await reused(() => { Date.now = () => now() + 61_000; }), false);
    } finally {
        Date.now = now;
    }
});

test("background requests don't hold up showing a page", async () => {
    const before = requestSequence();
    const background = request("/api/matches", { background: true });
    assert.equal(busyAfter(before), false);
    const counted = request("/api/events");
    assert.equal(busyAfter(before), true);
    await Promise.all([background, counted]);
    assert.equal(busyAfter(before), false);
});

test("a refusal is reported, while an outage still shows the saved copy", async () => {
    const saved = await request("/api/stats", { forceRefresh: true });
    const reply = (status) => async () => new Response(JSON.stringify({ error: "no" }), { status, headers: { "Content-Type": "application/json" } });
    try {
        for (const status of [400, 403, 404]) {
            answer = reply(status);
            await assert.rejects(request("/api/stats", { forceRefresh: true }), (error) => error.status === status);
        }
        for (const failing of [reply(500), reply(503), async () => { throw new TypeError("Failed to fetch"); }]) {
            answer = failing;
            assert.deepEqual(await request("/api/stats", { forceRefresh: true }), saved);
        }
    } finally {
        answer = null;
    }
});

test("a delete sent as the page closes goes out at once and outlives the page", async () => {
    const answers = [];
    answer = () => new Promise((resolve) => answers.push(() => resolve(new Response("{}", { status: 200 }))));
    try {
        const waiting = Array.from({ length: 12 }, (_, i) => request(`/api/slow/${i}`, { noCache: true }));
        await new Promise((r) => setTimeout(r, 5));
        const last = request("/api/assignments/1", { method: "DELETE", keepalive: true });
        await new Promise((r) => setTimeout(r, 5));
        assert.equal(count("/api/assignments/1"), 1, "it doesn't wait for a free slot");
        assert.equal(lastInit.keepalive, true);
        answer = null;
        answers.forEach((reply) => reply());
        await Promise.all([...waiting, last]);
        await request("/api/other", { method: "DELETE" });
        assert.equal(lastInit.keepalive, undefined);
    } finally {
        answer = null;
    }
});
