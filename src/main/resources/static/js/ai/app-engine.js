/**
 * The assistant's tools, run for the ObsidianScout app - ObsidianScout
 *
 * The app draws the chat natively and loads /assistant-engine in a hidden web view, so both use the same tools. This
 * page has no session cookie: every /api/ call is sent to the app, which checks it against its own list and makes the
 * request with the user's session. Messages are JSON objects carrying `v`, the bridge version.
 *
 * App -> page (window.ObsidianEngine.receive(json)):
 *   load   {callId, eventKey, force, lang, me, kinds, agentMode, threadId}
 *   ask    {callId, question, history, route?, revise?, noTools?, threadId}
 *   models {callId, lang}                 which models this device can use, and the one it will use
 *   use    {callId, model}                picks a model, downloading it first if needed (sends progress events)
 *   remove {callId, model}                deletes a downloaded model
 *   stop   {callId}
 *   reply  {askId, answer? | cancelled}
 *   head   {id, status, contentType} then chunk {id, text}... then end {id}, or fail {id, message}
 * Page -> app:
 *   ready  {}
 *   http   {id, method, path, body?}   |  abort {id}
 *   loaded {callId, context, suggestions}
 *   models {callId, models: [{id, name, detail, external, status, reason, downloadBytes, downloaded}], selected}
 *   event  {callId, event: {type: status|thought|token|steps|display|proposal|progress, ...}}
 *   ask    {callId, askId, question, options}
 *   answer {callId, message}  |  failed {callId, aborted, message}
 */
import Tools, { toolTitle } from "./ai-tools.js";
import AI from "./local-ai.js";
import Data from "./ai-data.js";
import { localize, setLanguage, t } from "../base/i18n.js";
import { primeHttpCache } from "../base/http.js";
import { formatSnapshotForAgent } from "../components/ui-control.js";

export const BRIDGE_VERSION = 1;

/** The model streams words faster than a screen needs them. */
const TOKEN_INTERVAL_MS = 80;

const fmt = (text, values) => String(text).replace(/\{(\w+)\}/g, (_, k) => (values[k] !== undefined ? values[k] : `{${k}}`));

function abortError() {
    return new DOMException("Aborted", "AbortError");
}

/** fetch() for /api/ paths, carried out by the app. Bodies arrive in pieces, so streamed answers work as they do on the site. */
export function createBridgeFetch(post) {
    const open = new Map();
    let seq = 0;

    function bridgeFetch(path, init = {}) {
        const id = `r${++seq}`;
        const signal = init.signal;
        return new Promise((resolve, reject) => {
            if (signal && signal.aborted) { reject(abortError()); return; }
            let controller = null;
            const stream = new ReadableStream({
                start(c) { controller = c; },
                cancel() { finish(); post({ type: "abort", id }); }
            });
            const encoder = new TextEncoder();
            const finish = () => {
                open.delete(id);
                if (signal) signal.removeEventListener("abort", onAbort);
            };
            const fail = (err) => {
                finish();
                reject(err); // does nothing once the headers have arrived; the reader gets the error instead
                try { controller.error(err); } catch (_) { /* already closed */ }
            };
            const onAbort = () => {
                post({ type: "abort", id });
                fail(abortError());
            };
            if (signal) signal.addEventListener("abort", onAbort, { once: true });
            open.set(id, {
                head: (m) => {
                    const noBody = m.status === 204 || m.status === 205 || m.status === 304;
                    resolve(new Response(noBody ? null : stream, { status: m.status, headers: { "content-type": m.contentType || "application/json" } }));
                },
                chunk: (m) => controller.enqueue(encoder.encode(m.text || "")),
                end: () => { finish(); try { controller.close(); } catch (_) { /* already closed */ } },
                fail: (m) => fail(new TypeError(m.message || "Request failed"))
            });
            const body = init.body === undefined || init.body === null ? null : String(init.body);
            post({ type: "http", id, method: String(init.method || "GET").toUpperCase(), path, body });
        });
    }

    /** Handles head / chunk / end / fail; returns whether the message was one of them. */
    bridgeFetch.receive = (m) => {
        if (!["head", "chunk", "end", "fail"].includes(m.type)) return false;
        const entry = open.get(m.id);
        if (entry) entry[m.type](m);
        return true;
    };
    return bridgeFetch;
}

/** The site's Obsidianscout.request, over the bridge: parsed JSON, or an Error with the status and the server's message. */
export function createRequest(bridgeFetch) {
    return async (path, options = {}) => {
        const res = await bridgeFetch(path, {
            method: options.method || "GET",
            body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
            signal: options.signal
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (_) { /* not JSON */ }
        if (!res.ok) {
            const err = new Error((data && (data.error || data.message)) || `Request failed (${res.status})`);
            err.status = res.status;
            throw err;
        }
        return data;
    };
}

/** Quick questions for the loaded event, the same ones the Assistant page offers. */
export function suggestionsFor(ctx) {
    const top = Data.rankTeams(ctx, ctx.metrics[0]).slice(0, 2).map((r) => r.teamNumber);
    const label = (id) => (ctx.metrics.find((m) => m.id === id) || {}).label;
    const auto = label("score_auto");
    return [
        auto ? { text: fmt(t("ai.suggest.top_auto", "Top 5 teams by {metric}"), { metric: auto.toLowerCase() }), route: { tool: "top_teams", args: { metric: auto, n: 5 } } } : null,
        top.length === 2 ? { text: fmt(t("ai.suggest.compare", "Compare {a} and {b}"), { a: top[0], b: top[1] }), route: { tool: "compare_teams", args: { teams: top } } } : null,
        top.length ? { text: fmt(t("ai.suggest.notes", "Summarize the notes on {a}"), { a: top[0] }), route: { tool: "summarize_notes", args: { team: top[0] } } } : null,
        ctx.matches.length && ctx.ourTeam ? { text: t("ai.suggest.next_match", "Preview our next match"), route: { tool: "match_preview", args: { match: "next" } } } : null,
        { text: t("ai.suggest.picks", "Who should we pick for our alliance?"), route: { tool: "pick_candidates", args: { n: 8 } } },
        auto && label("score_teleop") ? { text: t("ai.suggest.scatter", "Scatter auto vs teleop"), route: { tool: "scatter", args: { metric_x: auto, metric_y: label("score_teleop") } } } : null
    ].filter(Boolean);
}

export function describeContext(ctx) {
    return {
        eventKey: ctx.eventKey || "",
        teams: Array.from(ctx.stats.values()).filter((s) => s.matchesScouted > 0).length,
        entries: ctx.entries.length,
        matches: ctx.matches.length,
        loadedAt: ctx.loadedAt ? ctx.loadedAt.getTime() : Date.now()
    };
}

/** What a tool drew, in the shape the Assistant page saves with a chat thread, so a thread opens the same in both. */
export function displayOf(name, result) {
    return {
        tool: name,
        title: result.table ? ((result.facts && result.facts.title) || toolTitle(name)) : "",
        table: result.table || null,
        chart: result.chart || null,
        artifact: result.artifact || null,
        proposal: result.proposal || null,
        links: result.links || null,
        spec: result.spec || null
    };
}

/** Collects one answer's events into steps and drawings and passes them on. */
export function answerCollector(emit, now = () => Date.now()) {
    const steps = [];
    const display = [];
    let lastToken = 0;
    const sendSteps = () => emit({ type: "steps", steps: steps.map((s) => ({ ...s, title: toolTitle(s.name) })) });
    const onEvent = (ev) => {
        if (ev.type === "status") emit({ type: "status", text: ev.text });
        else if (ev.type === "thought" || ev.type === "token") {
            if (now() - lastToken < TOKEN_INTERVAL_MS) return;
            lastToken = now();
            emit({ type: ev.type, full: ev.full || "" });
        } else if (ev.type === "tool_start") {
            steps.push({ name: ev.name, status: "running", detail: "" });
            sendSteps();
        } else if (ev.type === "tool_rejected") {
            steps.push({ name: ev.name, status: "rejected", detail: (ev.errors || [])[0] ? String(ev.errors[0]).slice(0, 140) : "" });
            sendSteps();
        } else if (ev.type === "tool") {
            const result = ev.result || {};
            const step = steps.slice().reverse().find((s) => s.name === ev.name && s.status === "running");
            if (step) {
                const err = result.facts && result.facts.error;
                step.status = err ? "error" : "done";
                step.detail = err ? String(err).slice(0, 140) : (result.proposal ? result.proposal.title : "");
                sendSteps();
            }
            // A corrected draft replaces the card of the draft it fixes.
            if (result.replaces) {
                const i = display.findIndex((x) => x.proposal && x.proposal.id === result.replaces);
                if (i >= 0) display.splice(i, 1);
            }
            if (result.proposal && (result.updatedId || result.replaces)) {
                emit({ type: "proposal", proposal: result.proposal, replaces: result.replaces || null });
            }
            display.push(displayOf(ev.name, result));
            emit({ type: "display", display });
        }
    };
    const finished = () => steps.map((s) => ({ name: s.name, status: s.status === "running" ? "done" : s.status, detail: s.detail }));
    return { onEvent, display, steps: finished };
}

/**
 * The site's Live Web UI Control, working on the app's own screens. The app asks for permission, reads the screen,
 * highlights and acts; this side only passes the calls on and remembers whether the user has allowed it.
 */
export function createScreenControl(send) {
    const pending = new Map();
    let seq = 0;
    let active = false;

    const op = (callId, name, args = {}) => new Promise((resolve, reject) => {
        const uiId = `u${++seq}`;
        pending.set(uiId, { callId, resolve, reject });
        send({ type: "ui", callId, uiId, op: name, args });
    });
    const withText = (snap) => (snap ? { ...snap, elementsText: formatSnapshotForAgent(snap) } : snap);
    const withSnapshot = (res) => (res && res.snapshot ? { ...res, snapshot: withText(res.snapshot) } : res);

    return {
        forCall: (callId, askUser) => ({
            appScreens: true,
            isActive: () => active,
            askUser,
            requestControl: async ({ reason, startPath }) => {
                const res = withSnapshot(await op(callId, "request", { reason, path: startPath || "/dashboard" }));
                active = !!(res && res.granted);
                return res;
            },
            navigate: async (path) => withText(await op(callId, "navigate", { path: String(path || "") })),
            snapshot: async () => withText(await op(callId, "snapshot")),
            click: async (target) => withSnapshot(await op(callId, "click", { target: String(target ?? "") })),
            type: async (target, text, clear = true) => withSnapshot(await op(callId, "type", { target: String(target ?? ""), text: String(text ?? ""), clear })),
            select: async (target, value) => withSnapshot(await op(callId, "select", { target: String(target ?? ""), value: String(value ?? "") })),
            waitFor: async (ms) => withSnapshot(await op(callId, "wait", { ms: Number(ms) || 800 })),
            close: () => {
                active = false;
                send({ type: "ui", callId, uiId: `u${++seq}`, op: "close", args: {} });
            }
        }),
        settle(callId) {
            pending.forEach((p, uiId) => {
                if (p.callId !== callId) return;
                pending.delete(uiId);
                p.reject(new Error("Stopped."));
            });
        },
        receive(m) {
            if (m.type === "ui_active") {
                active = !!m.active;
                return true;
            }
            if (m.type !== "ui_result") return false;
            const p = pending.get(m.uiId);
            pending.delete(m.uiId);
            if (p && m.error) p.reject(new Error(m.error));
            else if (p) p.resolve(m.result);
            return true;
        }
    };
}

/** A model pass lasts 12 hours on the server; ask for another well before that. */
const PASS_REUSE_MS = 6 * 60 * 60 * 1000;

export function createEngine(post, { win = window, ai = AI } = {}) {
    const send = (message) => post({ v: BRIDGE_VERSION, ...message });
    const bridgeFetch = createBridgeFetch(send);
    const request = createRequest(bridgeFetch);
    const realFetch = win.fetch.bind(win);
    const state = { ctx: null, me: null, kinds: [], agentMode: true, threadId: null };
    const running = new Map();
    const questions = new Map();
    let askSeq = 0;
    const screens = createScreenControl(send);

    // The tools and the model client call these two. Files such as translations still come straight from the server.
    win.fetch = (input, init) => {
        const path = typeof input === "string" ? input : (input && input.url) || "";
        return path.startsWith("/api/") ? bridgeFetch(path, init) : realFetch(input, init);
    };
    win.Obsidianscout = { request, getMe: async () => state.me, t, localize, showToast() {} };

    const askUser = (callId) => ({ question, options }) => new Promise((resolve) => {
        const askId = `q${++askSeq}`;
        questions.set(askId, { callId, resolve });
        send({ type: "ask", callId, askId, question: String(question || ""), options: Array.isArray(options) ? options.map(String).slice(0, 5) : [] });
    });

    function settleQuestions(callId) {
        questions.forEach((q, askId) => {
            if (q.callId !== callId) return;
            questions.delete(askId);
            q.resolve({ cancelled: true });
        });
    }

    // ---------------------------------------------------------------- models

    let passAt = 0;
    /** This page has no session, so it needs a pass before the server hands it model files. */
    async function ensureModelPass() {
        if (Date.now() - passAt < PASS_REUSE_MS) return;
        const { pass } = await request("/api/local-ai/model-pass", { method: "POST", json: {} });
        const res = await realFetch("/models/pass", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
            body: JSON.stringify({ pass })
        });
        if (!res.ok) throw new Error(`The server refused the model download (${res.status}).`);
        passAt = Date.now();
    }

    async function usableTiers() {
        await ai.getExternalConfig(true).catch(() => null); // the key may have changed in the app's settings
        const tiers = await ai.getInstalledTiers();
        // Without Cache Storage (a plain http:// server) there is nowhere to keep a downloaded model.
        return "caches" in win ? tiers : tiers.filter((tier) => tier.isExternal);
    }

    async function models(m) {
        if (m.lang) await setLanguage(m.lang);
        const tiers = await usableTiers();
        const caps = await ai.capabilities();
        const list = [];
        for (const tier of tiers) {
            const a = ai.assessTier(tier, caps);
            list.push({
                id: tier.id,
                name: tier.isExternal ? tier.name : t(`ai.tier.${tier.id}`, tier.name),
                detail: (tier.isExternal ? tier.model : tier.params) || "",
                external: !!tier.isExternal,
                status: a.status,
                reason: a.reason || "",
                downloadBytes: a.downloadBytes || 0,
                downloaded: a.status !== "unsupported" && await ai.isDownloaded(tier, a.backend)
            });
        }
        const chosen = tiers.length ? await ai.resolveTier() : null;
        const selected = chosen && tiers.some((tier) => tier.id === chosen.id) ? chosen.id : null;
        send({ type: "models", callId: m.callId, models: list, selected });
    }

    /** Gets a model ready to answer. Only downloads one when `download` says the user agreed to it. */
    async function loadModel(tier, callId, download) {
        if (!tier.isExternal) {
            const { tierId, loading } = ai.getEngineStatus();
            if (tierId === tier.id && !loading) return;
            const { backend } = ai.assessTier(tier, await ai.capabilities());
            const downloaded = await ai.isDownloaded(tier, backend);
            if (!downloaded && !download) throw new Error(t("agent.app.model.not_downloaded", "Pick a model to download first."));
            try {
                await ensureModelPass();
            } catch (err) {
                if (!downloaded) throw err; // a saved model may still load without the server
            }
        }
        const name = tier.isExternal ? tier.name : t(`ai.tier.${tier.id}`, tier.name);
        let lastSent = 0;
        await ai.load(tier.id, {
            onProgress: (p) => {
                if (Date.now() - lastSent < TOKEN_INTERVAL_MS) return;
                lastSent = Date.now();
                send({ type: "event", callId, event: { type: "progress", name, ratio: p.ratio || 0, loaded: p.loaded || 0, total: p.total || 0 } });
            }
        });
    }

    async function use(m) {
        const tier = (await usableTiers()).find((x) => x.id === m.model);
        if (!tier) throw new Error(t("ai.err.tier_not_installed", "This model is not installed on the server."));
        await loadModel(tier, m.callId, true);
        ai.setSelectedTierId(tier.id);
        await models(m);
    }

    async function remove(m) {
        await ai.deleteDownloaded(m.model);
        await models(m);
    }

    async function load(m) {
        await setLanguage(m.lang || "en");
        const raw = m.me || {};
        primeHttpCache("/api/auth/me", raw); // statboticsOn() reads the team's feature flags from here
        state.me = raw.user || raw;
        win.__agentMe = state.me.userId || state.me.id || null;
        state.kinds = Array.isArray(m.kinds) ? m.kinds : [];
        state.agentMode = m.agentMode !== false;
        state.threadId = m.threadId || null;
        state.ctx = await Data.loadContext({ eventKey: m.eventKey || null, force: !!m.force });
        send({ type: "loaded", callId: m.callId, context: describeContext(state.ctx), suggestions: suggestionsFor(state.ctx) });
    }

    async function ask(m) {
        if (!state.ctx) throw new Error("The scouting data is not loaded yet.");
        const controller = new AbortController();
        running.set(m.callId, controller);
        try {
            const tiers = await usableTiers();
            const chosen = tiers.length ? await ai.resolveTier() : null;
            const tier = chosen && tiers.find((x) => x.id === chosen.id);
            if (!tier) throw new Error(t("ai.err.not_loaded", "No model is loaded."));
            await loadModel(tier, m.callId, false);
            if (controller.signal.aborted) throw abortError();
            const ctx = state.ctx;
            ctx.agent = { ...(ctx.agent || {}), kinds: state.kinds, mode: state.agentMode, threadId: m.threadId || null, model: tier.name };
            // Questions always work in the app; the page-control tools need an app that can drive its own screens.
            ctx.uiControl = m.screens
                ? screens.forCall(m.callId, askUser(m.callId))
                : { askOnly: true, isActive: () => false, askUser: askUser(m.callId) };
            const collector = answerCollector((event) => send({ type: "event", callId: m.callId, event }));
            const answer = await Tools.answerQuestion({
                question: m.question,
                history: Array.isArray(m.history) ? m.history : [],
                ctx,
                tier,
                route: m.route || null,
                reviseProposal: m.revise || null,
                noTools: !!m.noTools,
                isZachary: false,
                signal: controller.signal,
                onEvent: collector.onEvent
            });
            send({
                type: "answer",
                callId: m.callId,
                message: { role: "assistant", content: answer.text || "", display: collector.display, unverified: answer.unverified || [], tier: tier.id, steps: collector.steps() },
                context: describeContext(ctx)
            });
        } finally {
            running.delete(m.callId);
            settleQuestions(m.callId);
            screens.settle(m.callId);
        }
    }

    const report = (m, work) => work.catch((err) => send({
        type: "failed",
        callId: m.callId,
        aborted: !!err && err.name === "AbortError",
        message: (err && err.message) || String(err)
    }));

    function receive(message) {
        const m = typeof message === "string" ? JSON.parse(message) : message;
        if (m.v !== BRIDGE_VERSION) return;
        if (bridgeFetch.receive(m) || screens.receive(m)) return;
        if (m.type === "load") report(m, load(m));
        else if (m.type === "ask") report(m, ask(m));
        else if (m.type === "models") report(m, models(m));
        else if (m.type === "use") report(m, use(m));
        else if (m.type === "remove") report(m, remove(m));
        else if (m.type === "stop") {
            const controller = running.get(m.callId);
            if (controller) controller.abort();
            settleQuestions(m.callId);
            screens.settle(m.callId);
        } else if (m.type === "reply") {
            const q = questions.get(m.askId);
            if (!q) return;
            questions.delete(m.askId);
            q.resolve(m.cancelled ? { cancelled: true } : { answer: String(m.answer || "") });
        }
    }

    return { receive, state };
}

/** How the app listens: a JavaScript channel (Android, iOS, macOS) or WebView2's host object (Windows). */
function hostPost(win) {
    if (win.ObsidianEngineHost) return (m) => win.ObsidianEngineHost.postMessage(JSON.stringify(m));
    if (win.chrome && win.chrome.webview) return (m) => win.chrome.webview.postMessage(m);
    return null;
}

if (typeof window !== "undefined" && typeof document !== "undefined" && document.body && document.body.dataset && document.body.dataset.page === "assistant-engine") {
    const post = hostPost(window);
    if (post) {
        window.ObsidianEngine = createEngine(post);
        post({ v: BRIDGE_VERSION, type: "ready" });
    }
}
