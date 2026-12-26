/** Node tests for page access (static/js/base/access.js). Run: node --test src/test/js/access.test.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const { signInUrlForHere, denyAccess } = await import(pathToFileURL(path.resolve(here, "../../main/resources/static/js/base/access.js")));

test("sign-in returns to the page, and never to itself", () => {
    const at = (pathname, search = "", hash = "") => {
        globalThis.window = { location: { pathname, search, hash } };
        return signInUrlForHere();
    };
    assert.equal(at("/match-data", "?a=1&b=2", "#x"), "/login?next=%2Fmatch-data%3Fa%3D1%26b%3D2%23x");
    for (const own of ["/", "/login", "/index"]) assert.equal(at(own, "?next=%2Fscout"), "/login");
});

test("a refusal leaves the page and records why", () => {
    const stored = {};
    let went = null;
    globalThis.window = { location: { replace: (url) => { went = url; } } };
    globalThis.document = { title: "ObsidianScout | Pick List", body: { getAttribute: () => "pick-list" } };
    globalThis.sessionStorage = { setItem: (k, v) => { stored[k] = v; } };
    denyAccess("role", { fallback: "/config" });
    assert.equal(went, "/config");
    const notice = JSON.parse(Object.values(stored)[0]);
    assert.deepEqual([notice.reason, notice.page, notice.title], ["role", "pick-list", "Pick List"]);
    globalThis.sessionStorage = { setItem: () => { throw new Error("full"); } };
    denyAccess("feature");
    assert.equal(went, "/dashboard");
});
