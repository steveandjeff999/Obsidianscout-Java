import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../main/resources/static");
const jsDir = path.join(staticDir, "js");

class Storage {
    constructor(data = {}) { this.map = new Map(Object.entries(data)); }
    get length() { return this.map.size; }
    key(i) { return [...this.map.keys()][i] ?? null; }
    getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
    setItem(k, v) { this.map.set(k, String(v)); }
    removeItem(k) { this.map.delete(k); }
    dump() { return Object.fromEntries(this.map); }
}

function load({ storage = new Storage(), fetch, request } = {}) {
    const window = {
        localStorage: storage, location: { origin: "https://example.test" }, navigator: { userAgent: "UA", onLine: true },
        innerWidth: 100, innerHeight: 100, matchMedia: () => ({ matches: false }), Obsidianscout: { request }
    };
    const context = { window, document: { addEventListener() {} }, fetch, URL, console, Intl, setTimeout };
    vm.runInNewContext(readFileSync(path.join(jsDir, "components/debug-config.js"), "utf8"), context);
    return window.DebugConfig;
}

test("every storage key the site uses is on one of the lists", () => {
    const D = load();
    const files = readdirSync(jsDir, { recursive: true }).filter((f) => f.endsWith(".js") && !/debug-(config|import)\.js$/.test(f));
    const missing = new Set();
    for (const f of files) {
        const src = readFileSync(path.join(jsDir, f), "utf8");
        const keys = new Set();
        for (const m of src.matchAll(/(?:localStorage\.(?:get|set)Item|safe(?:Get|Set)Item)\(\s*(["'`])([^"'`$]+)/g)) keys.add(m[2]);
        for (const m of src.matchAll(/(?:localStorage\.(?:get|set)Item|safe(?:Get|Set)Item)\(\s*([A-Z][A-Z_]+)\b/g)) {
            const def = src.match(new RegExp(`const ${m[1]}\\s*=\\s*["'\`]([^"'\`$]+)`));
            if (def) keys.add(def[1]);
        }
        for (const k of keys) if (!(k in D.DEVICE_SETTINGS) && !D.isNotSetting(k)) missing.add(`${k} (${f})`);
    }
    assert.deepEqual([...missing], [], "Add these keys to DEVICE_SETTINGS or NOT_SETTINGS in debug-config.js");
});

test("the device part has listed settings only, and names of unknown keys without ids", () => {
    const D = load();
    const device = D.readDevice(new Storage({
        "obsidian-theme": "dark", "obsidian_device_id": "DEVICE", "cache:/api/auth/me": "ME", "other-site": "x",
        "obsidianscout:new_thing_2026txho": "VALUE"
    }), []);
    assert.equal(JSON.stringify(device.settings), JSON.stringify({ "obsidian-theme": "dark" }));
    assert.equal(device.unlistedKeys.join(), "obsidianscout:new_thing_*");
    assert.doesNotMatch(JSON.stringify(device), /DEVICE|ME"|VALUE|2026txho/);
});

const saved = {
    "/api/auth/me": { user: { username: "sam", teamNumber: 5454, program: "FRC", role: "SCOUT", email: "SECRET", sessionId: "SECRET", notificationPreference: "all" }, features: ["chat"] },
    "/api/settings": { settings: { year: 2026, eventCode: "txho", eventKey: "2026txho", apiKeys: { tbaKey: "********", firstUsername: "SECRET" }, statboticsBaseUrl: "https://u:SECRET@x.test/a?k=SECRET" } },
    "/api/config": { title: "Form", first_key: "SECRET", first_username: "SECRET", fields: [] }
};

test("with the server unreachable, saved copies are used and hold no secrets", async () => {
    const D = load({
        storage: new Storage({ "obsidianscout:lang": "es" }),
        fetch: async () => { throw new Error("offline"); },
        request: async (p) => { if (saved[p]) return saved[p]; throw new Error("none"); }
    });
    const file = await D.build();
    assert.equal(file.team.from, "browser-cache");
    assert.equal(file.team.effective.eventKey, "2026txho");
    assert.equal(file.team.keySources.tba, "set");
    assert.equal(file.team.configs.match.effective.title, "Form");
    assert.equal(file.user.username, "sam");
    assert.equal(file.device.settings["obsidianscout:lang"], "es");
    assert.ok(file.problems.length > 0);
    assert.doesNotMatch(JSON.stringify(file), /SECRET/);
    assert.match(D.fileName(file), /^obsidianscout-debug-web-5454-\d{8}-\d{4}\.json$/);
});

test("the server's part is used as it is", async () => {
    const D = load({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ team: { from: "server", number: 1, settings: {} }, user: { role: "ADMIN" }, server: {}, problems: ["p"] }) }) });
    const file = await D.build();
    assert.equal(file.source, "web");
    assert.equal(file.team.from, "server");
    assert.equal(file.problems.join(), "p");
});

test("using someone's browser settings can be undone, and unsafe values are refused", () => {
    const D = load();
    const own = { "obsidian-theme": "light", "obsidianscout:lang": "en", "obsidian_device_id": "mine" };
    const storage = new Storage(own);
    const r = D.applyDevice({
        "obsidian-theme": "dark", "obsidian_device_id": "theirs", "obsidian-custom-font": "x</style><script>",
        "obsidian_gamepad_profiles_v1": '[{"name":"<img>"}]', "obsidianscout:nav_layout": "top"
    }, storage);
    assert.equal(r.applied, 2);
    assert.equal(r.skipped.length, 2);
    assert.equal(storage.getItem("obsidian-theme"), "dark");
    assert.equal(storage.getItem("obsidianscout:lang"), null);
    assert.equal(storage.getItem("obsidian_device_id"), "mine");
    D.applyDevice({ "obsidian-theme": "system" }, storage); // a second file must not replace the saved originals
    assert.ok(D.undoDevice(storage));
    assert.deepEqual(storage.dump(), own);
});
