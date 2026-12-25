/**
 * Node tests for the page the app runs the assistant's tools in (js/ai/app-engine.js): the request bridge, and one
 * whole question answered through it by a scripted model.
 * Run: node --test src/test/js/app-engine.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.addEventListener = globalThis.addEventListener || (() => {});
globalThis.dispatchEvent = globalThis.dispatchEvent || (() => true);
globalThis.document = { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener() {}, documentElement: { setAttribute() {}, classList: { toggle() {} } } };
const { createBridgeFetch, createRequest, createEngine, createScreenControl, BRIDGE_VERSION } = await import("../../main/resources/static/js/ai/app-engine.js");
const { default: Tools } = await import("../../main/resources/static/js/ai/ai-tools.js");

const EVENT = "2026test";
const DATA = {
    "/api/settings": { settings: { year: 2026, eventKey: EVENT } },
    "/api/config": { fields: [{ id: "auto_scored", type: "counter", label: "Auto Fuel", pointsPer: 1 }] },
    "/api/qual-config": { fields: [] },
    "/api/pit-config": { fields: [] },
    [`/api/teams?eventKey=${EVENT}`]: [{ teamNumber: 5454, nickname: "Us" }, { teamNumber: 148, nickname: "Them" }],
    [`/api/matches?eventKey=${EVENT}`]: [],
    "/api/scouting?includePrescout=true": [5454, 148].map((n, i) => ({
        id: `e${n}`, targetTeamNumber: n, eventKey: EVENT, matchNumber: 1, matchKey: `${EVENT}_qm1`,
        data: { eventKey: EVENT, matchNumber: 1, targetTeamNumber: n, auto_scored: 5 + i }, createdAt: "2026-10-01T00:00:00Z"
    })),
    "/api/local-ai/external": { configured: true, provider: "gemini", model: "test-model", hasKey: true }
};

test("bridge fetch streams chunks, reports errors and forwards an abort", async () => {
    const sent = [];
    const bridge = createBridgeFetch((m) => sent.push(m));
    const pending = bridge("/api/x", { method: "post", body: "{}" });
    const { id } = sent[0];
    assert.deepEqual(sent[0], { type: "http", id, method: "POST", path: "/api/x", body: "{}" });
    bridge.receive({ type: "head", id, status: 200, contentType: "text/event-stream" });
    const res = await pending;
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body.getReader();
    bridge.receive({ type: "chunk", id, text: "héllo" });
    assert.equal(new TextDecoder().decode((await reader.read()).value), "héllo");
    bridge.receive({ type: "end", id });
    assert.equal((await reader.read()).done, true);

    const failing = bridge("/api/y");
    bridge.receive({ type: "fail", id: sent[1].id, message: "offline" });
    await assert.rejects(failing, /offline/);

    const controller = new AbortController();
    const aborted = bridge("/api/z", { signal: controller.signal });
    controller.abort();
    await assert.rejects(aborted, { name: "AbortError" });
    assert.deepEqual(sent.at(-1), { type: "abort", id: sent[2].id });
});

test("request keeps the status and the server's own message", async () => {
    let bridge;
    bridge = createBridgeFetch((m) => queueMicrotask(() => {
        bridge.receive({ type: "head", id: m.id, status: 403, contentType: "application/json" });
        bridge.receive({ type: "chunk", id: m.id, text: '{"error":"Admins only"}' });
        bridge.receive({ type: "end", id: m.id });
    }));
    await assert.rejects(createRequest(bridge)("/api/x"), (e) => e.status === 403 && e.message === "Admins only");
});

test("an ask-only host gets ask_user but none of the page-control tools", () => {
    const names = Tools.allowedTools({ uiControl: { askOnly: true } }, { actions: true, calculate: true });
    assert.ok(names.includes("ask_user"));
    assert.deepEqual(names.filter((n) => n.startsWith("ui_") || n.endsWith("ui_control")), []);
    assert.ok(Tools.allowedTools({}, { actions: true }).includes("request_ui_control"), "the site keeps them");
});

test("a question runs the model, a clarifying question and a tool, then answers", async () => {
    const out = [];
    const turns = [
        { status: "tool_calls", toolCalls: [{ id: "1", name: "ask_user", args: { question: "Which team?", options: ["148", "5454"] } }] },
        { status: "tool_calls", toolCalls: [{ id: "2", name: "top_teams", args: { metric: "Auto Fuel", n: 2 } }] },
        { status: "done", text: "Team 148 leads." }
    ];
    const bodies = [];
    let engine;
    const waiters = [];
    const until = (match) => {
        const found = out.find(match);
        return found ? Promise.resolve(found) : new Promise((resolve) => waiters.push({ match, resolve }));
    };
    engine = createEngine((m) => {
        out.push(m);
        waiters.filter((w) => w.match(m)).forEach((w) => w.resolve(m));
        if (m.type !== "http") return;
        const reply = (status, contentType, text) => queueMicrotask(() => {
            engine.receive({ v: BRIDGE_VERSION, type: "head", id: m.id, status, contentType });
            engine.receive(JSON.stringify({ v: BRIDGE_VERSION, type: "chunk", id: m.id, text }));
            engine.receive({ v: BRIDGE_VERSION, type: "end", id: m.id });
        });
        if (m.path === "/api/agent/turn/stream") {
            bodies.push(JSON.parse(m.body));
            reply(200, "text/event-stream", `event: done\ndata: ${JSON.stringify(turns.shift())}\n\n`);
        } else reply(200, "application/json", JSON.stringify(DATA[m.path] ?? []));
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => (String(url).startsWith("/i18n/") ? Promise.resolve(new Response("{}")) : realFetch(url, init));

    engine.receive({ v: 99, type: "load", callId: "ignored" });
    engine.receive({ v: BRIDGE_VERSION, type: "load", callId: "a", lang: "en", me: { user: { userId: "u1", teamNumber: 5454 }, features: [] }, kinds: [] });
    const loaded = await until((m) => m.callId === "a" && (m.type === "loaded" || m.type === "failed"));
    assert.equal(loaded.type, "loaded", loaded.message);
    assert.equal(loaded.context.eventKey, EVENT);
    assert.ok(loaded.suggestions.length > 0);

    engine.receive({ v: BRIDGE_VERSION, type: "ask", callId: "b", question: "Who has the best auto?", history: [] });
    const question = await until((m) => m.type === "ask" || m.type === "failed");
    assert.equal(question.type, "ask", question.message);
    assert.deepEqual(question.options, ["148", "5454"]);
    engine.receive({ v: BRIDGE_VERSION, type: "reply", askId: question.askId, answer: "148" });

    const answer = await until((m) => m.callId === "b" && (m.type === "answer" || m.type === "failed"));
    assert.equal(answer.type, "answer", answer.message);
    assert.match(answer.message.content, /148/);
    assert.ok(answer.message.display.some((d) => d.tool === "top_teams" && d.table));
    assert.ok(answer.message.steps.every((s) => s.status === "done"));
    assert.equal(bodies[0].uiControlAvailable, false);
    assert.ok(!JSON.stringify(bodies[0].tools).includes("request_ui_control"));
});

test("on-device models are listed, need consent to download, and get a pass first", async () => {
    const out = [];
    const calls = [];
    const saved = new Set();
    let selected = null;
    let loadedId = null;
    const tiers = [{ id: "lite", name: "Lite", params: "1B" }, { id: "big", name: "Big", params: "4B" }];
    const ai = {
        getExternalConfig: async () => null,
        getInstalledTiers: async () => tiers,
        capabilities: async () => ({}),
        assessTier: (tier) => ({ status: tier.id === "big" ? "unsupported" : "supported", reason: tier.id === "big" ? "No GPU" : "", backend: "webgpu", downloadBytes: 10 }),
        isDownloaded: async (tier) => saved.has(tier.id),
        resolveTier: async () => tiers.find((x) => x.id === selected) || tiers[0],
        getEngineStatus: () => ({ tierId: loadedId, loading: false }),
        load: async (id, { onProgress }) => { calls.push(`load ${id}`); onProgress({ ratio: 0.5, loaded: 5, total: 10 }); saved.add(id); loadedId = id; },
        setSelectedTierId: (id) => { selected = id; },
        deleteDownloaded: async (id) => { saved.delete(id); loadedId = null; }
    };
    const win = {
        caches: {},
        fetch: async (url, init) => { calls.push(`${init.method} ${url} ${init.body}`); return new Response(null, { status: 204 }); }
    };
    let engine;
    engine = createEngine((m) => {
        out.push(m);
        if (m.type !== "http") return;
        calls.push(`${m.method} ${m.path}`);
        queueMicrotask(() => {
            engine.receive({ v: BRIDGE_VERSION, type: "head", id: m.id, status: 200, contentType: "application/json" });
            engine.receive({ v: BRIDGE_VERSION, type: "chunk", id: m.id, text: '{"pass":"p1"}' });
            engine.receive({ v: BRIDGE_VERSION, type: "end", id: m.id });
        });
    }, { win, ai });
    const send = async (message) => {
        engine.receive({ v: BRIDGE_VERSION, ...message });
        for (let i = 0; i < 200; i++) {
            const found = out.find((m) => m.callId === message.callId && m.type !== "event");
            if (found) return found;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error("no reply");
    };

    const list = await send({ type: "models", callId: "1" });
    assert.deepEqual(list.models.map((m) => [m.id, m.status, m.downloaded]), [["lite", "supported", false], ["big", "unsupported", false]]);
    assert.equal(list.selected, "lite");

    engine.state.ctx = {};
    const refused = await send({ type: "ask", callId: "2", question: "Hi" });
    assert.equal(refused.type, "failed");
    assert.deepEqual(calls, [], "a question never starts a download");

    const used = await send({ type: "use", callId: "3", model: "lite" });
    assert.equal(used.type, "models", used.message);
    assert.equal(used.models[0].downloaded, true);
    assert.deepEqual(calls, ["POST /api/local-ai/model-pass", 'POST /models/pass {"pass":"p1"}', "load lite"]);
    assert.ok(out.some((m) => m.type === "event" && m.event.type === "progress" && m.event.total === 10));

    const removed = await send({ type: "remove", callId: "4", model: "lite" });
    assert.equal(removed.models[0].downloaded, false);

    delete win.caches;
    assert.deepEqual((await send({ type: "models", callId: "5" })).models, []);
});

test("screen control passes calls to the app, remembers permission and never hangs", async () => {
    const sent = [];
    const screens = createScreenControl((m) => sent.push(m));
    const ctrl = screens.forCall("c1", async () => ({ answer: "yes" }));
    const ctx = { uiControl: ctrl };
    const names = Tools.allowedTools(ctx, { actions: true, calculate: true });
    assert.ok(["request_ui_control", "ui_click", "ui_type", "ui_select", "ui_navigate", "ui_snapshot", "ui_wait", "close_ui_control"].every((n) => names.includes(n)));
    const snapshot = { path: "/teams", title: "Teams", headings: ["Teams"], text: ["148 Robowranglers"], elements: [{ ref: "e1", tag: "button", label: "Scroll down" }] };

    const asked = Tools.TOOLS.request_ui_control.run(ctx, { reason: "Look", start_path: "/teams" });
    assert.deepEqual(sent[0], { type: "ui", callId: "c1", uiId: sent[0].uiId, op: "request", args: { reason: "Look", path: "/teams" } });
    assert.equal(ctrl.isActive(), false);
    screens.receive({ type: "ui_result", uiId: sent[0].uiId, result: { granted: true, confirmWrites: true, snapshot } });
    const granted = await asked;
    assert.equal(ctrl.isActive(), true);
    assert.match(granted.facts.snapshot.elementsText, /148 Robowranglers[\s\S]*e1 \[button\] "Scroll down"/);

    const read = Tools.TOOLS.ui_snapshot.run(ctx, {});
    screens.receive({ type: "ui_result", uiId: sent[1].uiId, result: snapshot });
    assert.equal((await read).facts.snapshot.path, "/teams");

    const refused = ctrl.click("Sign out");
    screens.receive({ type: "ui_result", uiId: sent[2].uiId, error: "Blocked" });
    await assert.rejects(refused, /Blocked/);

    const waiting = ctrl.click("e1");
    screens.settle("c1");
    await assert.rejects(waiting, /Stopped/);

    // Permission carries over to the next question until the user stops it.
    assert.equal(screens.forCall("c2", null).isActive(), true);
    screens.receive({ type: "ui_active", active: false });
    assert.equal(ctrl.isActive(), false);
});
