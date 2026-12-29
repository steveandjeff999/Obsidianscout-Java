/** The team hover card counts the matches of the event on screen, not prescouting or other events. */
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

const entries = [
    { eventKey: "2026aaa", targetTeamNumber: 254 }, { eventKey: "2026aaa", targetTeamNumber: 254 },
    { eventKey: "2026bbb", targetTeamNumber: 254 }, { eventKey: "2026aaa", targetTeamNumber: 254, isPrescout: true }
];
globalThis.fetch = async (url) => {
    const { pathname, searchParams } = new URL(url, "http://localhost");
    let body = {};
    if (pathname === "/api/teams") body = [{ teamNumber: 254 }];
    if (pathname === "/api/pit-scouting") body = [];
    if (pathname === "/api/scouting") {
        const event = searchParams.get("eventKey");
        body = entries.filter((e) => (!event || e.eventKey === event) && (!e.isPrescout || searchParams.get("includePrescout") === "true"));
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
};
const { ensureEventCaches, cachedScoutEntries } = await import("../../main/resources/static/js/components/team-hover-preview.js");

test("only the event's own matches count", async () => {
    await ensureEventCaches("2026aaa");
    assert.equal(cachedScoutEntries("254").length, 2);
});

test("another event asked for while one is loading gets its own numbers", async () => {
    const first = ensureEventCaches("2026ccc");
    await ensureEventCaches("2026bbb");
    await first;
    assert.deepEqual(cachedScoutEntries("254").map((e) => e.eventKey), ["2026bbb"]);
});
