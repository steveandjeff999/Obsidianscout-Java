/**
 * Node tests for guest links in the browser (base/guest-mode.js and what it hooks into): which requests go out and
 * where, fields guests can't answer, the guest queue staying apart from an account's, entries that must not be lost
 * when a link ends, and the mark on QR codes.
 * Run: node --test src/test/js/guest-mode.test.mjs   (also part of `gradlew check` via jsTest)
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
    removeItem: (k) => { store.delete(k); }
};
const events = [];
globalThis.window = {
    location: { href: "https://scout.test/guest/scout", origin: "https://scout.test", pathname: "/guest/scout", search: "", hash: "" },
    addEventListener() {}, removeEventListener() {},
    dispatchEvent: (e) => { events.push(e); return true; },
    Obsidianscout: { isServerOnline: () => true }
};
globalThis.location = window.location;
const element = () => ({
    children: [], dataset: {}, style: {}, innerHTML: "", className: "", id: "", classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, getAttribute: () => null, removeAttribute() {}, addEventListener() {}, appendChild(c) { return c; }, remove() {},
    querySelector: () => null, querySelectorAll: () => []
});
let receipt = null;
globalThis.document = {
    querySelector: () => null, querySelectorAll: () => [], getElementById: (id) => (id === "save-receipt-host" ? receipt : null),
    createElement: element, contains: () => true, cookie: "", body: { ...element(), dataset: { page: "scout" } }, visibilityState: "visible",
    addEventListener() {}, removeEventListener() {}, documentElement: element(), head: element()
};
// Copies of the forms for being offline.
const copies = new Map();
globalThis.caches = {
    open: async (name) => ({
        put: async (key, response) => { copies.set(`${name} ${key}`, await response.text()); },
        match: async (key) => (copies.has(`${name} ${key}`) ? new Response(copies.get(`${name} ${key}`)) : undefined)
    }),
    delete: async () => true
};

const LINK = "11111111-2222-3333-4444-555555555555";
const TOKEN = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const info = { linkId: LINK, title: "Pit crew", teamNumber: 254, program: "FRC", role: "SCOUT", forms: ["match", "pit"], pages: [], qrOnly: false, expiresAt: "2027-01-01T00:00:00Z" };
store.set("obsidianscout:guest_links", JSON.stringify({ current: LINK, links: { [LINK]: { token: TOKEN, info } } }));
// What a member who used this browser before left behind.
store.set("cache:/api/auth/me", JSON.stringify({ user: { userId: "u1", username: "boss", teamNumber: 971, role: "ADMIN" } }));
store.set("osq:pending_scouting_entries:member-1", JSON.stringify({ clientId: "member-1", data: { story: "a member's entry" } }));

const requests = [];
let answer = () => [200, {}];
globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), ...init });
    const [status, body] = answer(String(url), init);
    if (status === 0) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
};
const reset = (next) => { requests.length = 0; answer = next; };

const guest = await import(js("base/guest-mode.js"));
const { request, getCachedData } = await import(js("base/http.js"));
const { getMe, requireAuth, checkLoginStatus } = await import(js("base/auth.js"));
const { safeGetItem, safeSetItem } = await import(js("base/storage.js"));
const sync = await import(js("services/offline-sync.js"));
const { saveScoutingEntry } = await import(js("services/scouting-save.js"));
const { getDeviceHistory } = await import(js("services/device-history.js"));

test("requests go to the guest routes, and never to the normal ones", async () => {
    reset(() => [200, [{ teamNumber: 1 }]]);
    await request("/api/teams?eventKey=2026test");
    await request("/api/scouting", { method: "POST", json: { data: {} } });
    assert.deepEqual(requests.map((r) => r.url), ["/api/guest/teams?eventKey=2026test", "/api/guest/scouting"]);
    requests.forEach((r) => assert.equal(r.headers["X-Guest-Link"], LINK));

    reset(() => [200, {}]);
    assert.equal(await request("/api/chat/unread"), null);
    assert.deepEqual(await request("/api/scouting"), [], "a form page doesn't ask for entries");
    for (const [path, options] of [["/api/assignments/my"], ["/api/alliances"], ["/api/admin/users"], ["/api/bug-reports", { method: "POST", json: {} }],
        ["/api/scouting/1", { method: "PUT", json: {} }], ["/api/scouting/1", { method: "DELETE" }]]) {
        await assert.rejects(request(path, options), (e) => e.status === 404, path);
    }
    assert.equal(requests.length, 0);
});

test("the guest is never the member signed in on the same browser", async () => {
    assert.equal(await checkLoginStatus(), true);
    for (const me of [await getMe(), await requireAuth()]) {
        assert.equal(me.teamNumber, 254);
        assert.equal(me.role, "SCOUT");
        assert.equal(me.guest, true);
    }
    assert.equal(getCachedData("/api/auth/me"), null);
    assert.equal(safeGetItem("cache:/api/auth/me"), null);
    safeSetItem("cache:/api/scouting", "guest data");
    assert.equal(store.has("cache:/api/scouting"), false);
    assert.equal(store.get(`guest:${LINK}:cache:/api/scouting`), "guest data");
    safeSetItem("obsidianscout:lang", "es");
    assert.equal(store.get("obsidianscout:lang"), "es", "the language is the device's");
});

test("fields a guest can't answer become notes without an input", async () => {
    reset(() => [200, { fields: [
        { id: "score", type: "counter", label: "Score", guestAllowed: true },
        { id: "story", type: "textarea", label: "Story", required: true, guestAllowed: false },
        { id: "hidden", type: "counter", label: "Hidden by the team", required: true, guestAllowed: false },
        { id: "future", type: "some_new_type", label: "New", required: true, guestAllowed: false },
        { id: "part", type: "section", label: "Auto", guestAllowed: false }
    ] }]);
    const { fields } = await request("/api/config");
    assert.deepEqual(fields.map((f) => f.type), ["counter", "static_text", "static_text", "static_text", "section"]);
    fields.slice(1, 4).forEach((f) => { assert.equal(f.required, false); assert.equal(f.guestBlocked, true); assert.equal(f.placeholder.en, "Not available to guests."); });
    assert.equal(fields[4].guestBlocked, undefined);
});

test("the forms still load from this device without a connection", async () => {
    reset(() => [200, [{ teamNumber: 254 }]]);
    await request("/api/teams?eventKey=offline");
    await new Promise((r) => setTimeout(r, 5));
    reset(() => [0]);
    assert.deepEqual(await request("/api/teams?eventKey=offline"), [{ teamNumber: 254 }]);
    await assert.rejects(request("/api/teams?eventKey=never-loaded"), (e) => e.network === true);
});

test("a session that ran out is renewed without asking when the link has no PIN", async () => {
    let opened = false;
    reset((url) => {
        if (url === "/api/guest/open") { opened = true; return [200, { requiresPin: false, info }]; }
        return opened ? [200, { status: "saved" }] : [401, { error: "Open again", errorCode: "GUEST_SESSION_ENDED" }];
    });
    assert.deepEqual(await request("/api/scouting", { method: "POST", json: { data: {} } }), { status: "saved" });
    assert.deepEqual(requests.map((r) => r.url), ["/api/guest/scouting", "/api/guest/open", "/api/guest/scouting"]);
    assert.equal(JSON.parse(requests[1].body).token, TOKEN);
});

test("entries stay on the device, in the link's own queue, when the link has ended", async () => {
    receipt = element();
    for (const code of ["GUEST_LINK_GONE", "GUEST_LINK_FULL", "GUEST_EVENT_CHANGED"]) {
        reset((url) => (url.startsWith("/api/guest/") ? [code === "GUEST_EVENT_CHANGED" ? 409 : 403, { error: "No", errorCode: code }] : [200, {}]));
        const saved = await saveScoutingEntry({ kind: "match-scouting", entry: { eventKey: "e", targetTeamNumber: 254, code } });
        assert.equal(saved.where, "local", code);
        assert.match(receipt.innerHTML, /QR code/);
        assert.doesNotMatch(receipt.innerHTML, /\/login|my-stats|Cache Manager/);
    }
    const before = sync.getPendingEntries().length;
    await sync.syncOfflineEntries();
    assert.equal(sync.getPendingEntries().length, before, "a sync that is refused loses nothing");
    assert.equal(sync.getFailedEntries().length, 0);
    assert.equal(before, 3, "a member's waiting entry isn't in the guest queue");
    assert.ok(store.has("osq:pending_scouting_entries:member-1"), "and still in the member's");
    assert.equal([...store.keys()].filter((k) => k.startsWith(`guest:${LINK}:osq:`)).length, 3);
    assert.deepEqual(getDeviceHistory(), [], "nothing in this device's history");
});

test("waiting entries upload once the link works again, and only those", async () => {
    reset(() => [403, { error: "No", errorCode: "GUEST_LINK_FULL" }]);
    await assert.rejects(request("/api/scouting", { method: "POST", json: { data: {} } }));
    assert.equal(guest.getGuestStatus(), "full");
    reset(() => [200, { status: "saved" }]);
    await sync.syncOfflineEntries();
    assert.equal(guest.getGuestStatus(), "ok", "a saved entry shows the link isn't full any more");
    const uploads = requests.filter((r) => r.method === "POST");
    assert.equal(uploads.length, 3);
    uploads.forEach((r) => { assert.equal(r.url, "/api/guest/scouting"); assert.doesNotMatch(r.body, /member/); });
    assert.equal(sync.getPendingEntries().length, 0);
});

test("QR codes are marked, down to each robot of an alliance", () => {
    assert.deepEqual(guest.markForQr({ score: 1 }), { score: 1, guest: true, guestLinkId: LINK });
    const alliance = guest.markForQr({ type: "qual-alliance", entries: [{ a: 1 }, { a: 2 }] });
    alliance.entries.forEach((entry) => assert.equal(entry.guestLinkId, LINK));
    // The scanner sends on only what is under "data".
    const stack = guest.markForQr({ type: "bundle", entries: [{ type: "scout", data: { score: 1 } }] });
    assert.deepEqual(stack.entries, [{ type: "scout", data: { score: 1, guest: true, guestLinkId: LINK } }]);
});

test("only this site's guest links are accepted", () => {
    assert.equal(guest.tokenFromLink(` https://scout.test/guest#${TOKEN} `), TOKEN);
    assert.equal(guest.tokenFromLink(TOKEN), TOKEN);
    for (const bad of ["", "hello", `https://evil.test/guest#${TOKEN}`, `https://scout.test/login#${TOKEN}`, `https://scout.test/guest?token=${TOKEN}`, "https://scout.test/guest#<script>"]) {
        assert.equal(guest.tokenFromLink(bad), null, bad);
    }
});

test("a link lists its own pages, forms first and this device's entries last", () => {
    assert.deepEqual(guest.guestPages(info), ["scout", "pit-scout", "cache-manager"]);
    assert.deepEqual(guest.guestPages({ forms: ["qual"], pages: ["graphs", "users"] }), ["qual-scout", "graphs", "cache-manager"]);
    assert.deepEqual(guest.guestPages({ forms: [], pages: [] }), []);
});
