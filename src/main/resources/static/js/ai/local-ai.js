/**
 * Local AI core - ObsidianScout
 * Runs Qwen2.5 models entirely in the browser (Transformers.js for Lite, WebLLM for Standard/Advanced).
 * The server only serves static weight files from /models/; prompts and data never leave the device.
 *
 * Exposed both as an ES module and as window.ObsidianscoutAI for classic page scripts.
 */

const PREF_TIER = "obsidianscout:local_ai_tier";
/** Troubleshooting switch: ignore WebGPU and use the CPU fallback (Lite only). */
const PREF_FORCE_CPU = "obsidianscout:local_ai_force_cpu";

export function isCpuForced() {
    try {
        return localStorage.getItem(PREF_FORCE_CPU) === "1";
    } catch (_) {
        return false;
    }
}

export async function setCpuForced(value) {
    try {
        if (value) localStorage.setItem(PREF_FORCE_CPU, "1");
        else localStorage.removeItem(PREF_FORCE_CPU);
    } catch (_) { /* storage blocked */ }
    capsPromise = null;
    await unload();
}
export const TIER_ORDER = ["lite", "gemma4e2b", "gemma4e2bq4", "gemma4e4b", "gemma4e4bq4"];
export const EXTERNAL_TIER_ID = "external";
export const EXTERNAL_PROVIDERS = [
    { id: "gemini", label: "Google Gemini", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta", defaultModel: "gemini-4-hydrogen", models: ["gemini-4-hydrogen", "gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite", "gemini-2.0-flash"] },
    { id: "openai", label: "OpenAI", defaultBaseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini", models: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1", "o4-mini"] },
    { id: "anthropic", label: "Anthropic (Claude)", defaultBaseUrl: "https://api.anthropic.com", defaultModel: "claude-sonnet-4-20250514", models: ["claude-sonnet-4-20250514", "claude-3-7-sonnet-latest", "claude-3-5-haiku-latest"] },
    { id: "openrouter", label: "OpenRouter", defaultBaseUrl: "https://openrouter.ai/api/v1", defaultModel: "openai/gpt-4o-mini", models: ["openai/gpt-4o-mini", "anthropic/claude-sonnet-4", "google/gemini-2.5-flash"] },
    { id: "groq", label: "Groq", defaultBaseUrl: "https://api.groq.com/openai/v1", defaultModel: "llama-3.3-70b-versatile", models: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"] },
    { id: "custom", label: "Custom (OpenAI-compatible)", defaultBaseUrl: "", defaultModel: "", models: [] }
];

/**
 * Prompt budgets are counted in tokens (what the model's context window holds) and converted to characters with a
 * conservative ratio: English runs ~4 chars/token, Spanish/Turkish/Hebrew and JSON nearer 3.
 */
export const CHARS_PER_TOKEN = 3;
const SAFETY_TOKENS = 64;

/**
 * Characters of prompt that fit when `reserveTokens` are kept free for the reply, and never more than
 * maxPromptTokens: Transformers.js reads the whole prompt in ONE GPU pass, and a pass that runs longer than about two
 * seconds trips the Windows GPU watchdog (TDR) - the driver resets and the browser loses the GPU until it restarts.
 */
export function promptChars(profile, reserveTokens) {
    const fit = (profile.contextTokens || 2048) - (reserveTokens || 0) - SAFETY_TOKENS;
    const tokens = Math.max(256, Math.min(fit, profile.maxPromptTokens || fit));
    return Math.floor(tokens * CHARS_PER_TOKEN);
}

/**
 * Per-tier behaviour. Features check these flags, never tier ids, so new tiers only need an entry here.
 *  contextTokens   context window the prompt + reply must fit in (Lite's WebLLM build is set to 2048; the Gemma
 *                  tiers have a far larger window, capped here because every prompt token costs prefill time).
 *  toolMode        "router" = rule router first, the model picks tools only when it finds nothing;
 *                  "model" = the model picks tools.
 *  toolFormat      "gemma" = Gemma 4's native function calling (declarations in the chat template, tool_call /
 *                  tool_response turns); "json" = {"calls":[...]} JSON (grammar-constrained on WebLLM).
 *  maxToolCalls    tool calls allowed per question (one routing step may make several).
 *  maxRouterSteps  routing generations per question, plus one repair turn when a call is invalid. Each step re-reads
 *                  the whole prompt, so this is kept small.
 *  maxPromptTokens cap on any single prompt (see promptChars): keeps one prefill pass short enough for the GPU
 *                  watchdog on mid-range GPUs. Tool results beyond it are abbreviated; the tables on screen stay complete.
 *  routerThinking  let the model think (Gemma's thinking channel) before choosing tools.
 *  answerThinking  use Gemma's thinking channel for the answer; when off, a visibleReasoning tier is asked for a short
 *                  <thought> block instead (E2B's native thinking runs long and can leak into the answer as plain text).
 *  codeAnswers     answer with code-built briefs instead of model prose (tiny models invent details).
 *  extractiveSummaries  notes summaries quote scouts instead of being rewritten by the model.
 *  calculate / strategy  enable the calculator tool and the strategy-reasoning prompt.
 *  visibleReasoning  show reasoning before the answer (Gemma's native thinking; a <thought> block on other models).
 */
const BASE_PROFILES = {
    lite: { contextTokens: 2048, maxAnswerTokens: 600, maxRouterTokens: 400, toolMode: "router", toolFormat: "json", maxToolCalls: 15, maxRouterSteps: 2, routerThinking: false, historyTurns: 3, codeAnswers: true, extractiveSummaries: true, calculate: true, strategy: true, visibleReasoning: true },
    gemma4e2b: { contextTokens: 8192, maxPromptTokens: 3000, maxAnswerTokens: 1500, maxRouterTokens: 600, toolMode: "model", toolFormat: "gemma", maxToolCalls: 15, maxRouterSteps: 3, routerToolCount: 6, routerThinking: false, answerThinking: false, historyTurns: 8, codeAnswers: false, extractiveSummaries: false, calculate: true, strategy: true, visibleReasoning: true },
    gemma4e4b: { contextTokens: 12288, maxPromptTokens: 4096, maxAnswerTokens: 2000, maxRouterTokens: 900, toolMode: "model", toolFormat: "gemma", maxToolCalls: 15, maxRouterSteps: 4, routerToolCount: 8, routerThinking: true, answerThinking: true, historyTurns: 10, codeAnswers: false, extractiveSummaries: false, calculate: true, strategy: true, visibleReasoning: true },
    external: { contextTokens: 32768, maxPromptTokens: 20000, maxAnswerTokens: 4096, maxRouterTokens: 4096, toolMode: "model", toolFormat: "json", maxToolCalls: 15, maxRouterSteps: 8, routerToolCount: 32, routerThinking: false, answerThinking: false, historyTurns: 12, codeAnswers: false, extractiveSummaries: false, calculate: true, strategy: true, visibleReasoning: true, actions: true }
};

// The 4-bit builds behave like their 2-bit counterparts; only the weights' precision (and size) differ.
BASE_PROFILES.gemma4e2bq4 = { ...BASE_PROFILES.gemma4e2b };
BASE_PROFILES.gemma4e4bq4 = { ...BASE_PROFILES.gemma4e4b };

// contextChars = prompt room left for the answer step; routerChars = prompt room for a routing step.
export const TIER_PROFILES = Object.fromEntries(Object.entries(BASE_PROFILES).map(([id, p]) => [id, {
    ...p,
    contextChars: promptChars(p, p.maxAnswerTokens),
    routerChars: promptChars(p, p.maxRouterTokens)
}]));

/** Profile for a tier (object or id); unknown tiers get Lite's conservative settings. */
export function tierProfile(tierOrId) {
    const id = typeof tierOrId === "string" ? tierOrId : tierOrId && tierOrId.id;
    return TIER_PROFILES[id] || TIER_PROFILES.lite;
}

function t(key, fallback) {
    return (window.Obsidianscout && typeof window.Obsidianscout.t === "function") ? window.Obsidianscout.t(key, fallback) : fallback;
}

// ------------------------------------------------------------------ user + manifest

let mePromise = null;
export async function getMe(force = false) {
    if (!mePromise || force) {
        mePromise = (async () => {
            try {
                if (window.Obsidianscout && typeof window.Obsidianscout.getMe === "function") {
                    return await window.Obsidianscout.getMe();
                }
            } catch (_) { /* fall through */ }
            return null;
        })();
    }
    return mePromise;
}

/** True when this user has turned the feature on in Personal Settings (off by default). */
export async function isEnabled() {
    const me = await getMe();
    return !!(me && me.localAiEnabled);
}

let manifestPromise = null;
export async function getManifest(force = false) {
    if (!manifestPromise || force) {
        manifestPromise = fetch("/api/local-ai/manifest", { credentials: "same-origin", cache: "no-store" })
            .then((res) => {
                if (!res.ok) throw new Error(`Manifest request failed (${res.status})`);
                return res.json();
            })
            .then((manifest) => {
                pruneRetiredCaches(manifest).catch(() => {});
                return manifest;
            })
            .catch((err) => {
                manifestPromise = null;
                throw err;
            });
    }
    return manifestPromise;
}

/**
 * Deletes browser-cached model files for tiers the server no longer has (e.g. the retired Gemma 2 tiers),
 * superseded versions of current tiers, and old runtimes. Runs at most once per browser session.
 */
export async function pruneRetiredCaches(manifest) {
    if (!manifest || !manifest.knownTiers || !("caches" in window)) return 0;
    try {
        if (sessionStorage.getItem("obsidianscout:ai_cache_pruned") === manifest.runtime.version) return 0;
        sessionStorage.setItem("obsidianscout:ai_cache_pruned", manifest.runtime.version);
    } catch (_) { /* storage blocked: prune anyway */ }
    const known = manifest.knownTiers;
    let removed = 0;
    for (const name of await caches.keys()) {
        if (!(name.startsWith("webllm/") || name === CPU_FILE_CACHE || name === "transformers-cache")) continue;
        const cache = await caches.open(name);
        for (const req of await cache.keys()) {
            const parts = new URL(req.url).pathname.split("/").filter(Boolean); // models, <tier|runtime>, <version>, ...
            if (parts[0] !== "models" || parts.length < 3) continue;
            const stale = parts[1] === "runtime" ? parts[2] !== manifest.runtime.version : known[parts[1]] !== parts[2];
            if (stale) {
                await cache.delete(req);
                removed++;
            }
        }
    }
    return removed;
}

let externalConfigPromise = null;
export async function getExternalConfig(force = false) {
    if (!externalConfigPromise || force) {
        externalConfigPromise = fetch("/api/local-ai/external", { credentials: "same-origin", cache: "no-store" })
            .then((res) => {
                if (!res.ok) throw new Error(`External AI config request failed (${res.status})`);
                return res.json();
            })
            .catch((err) => {
                externalConfigPromise = null;
                throw err;
            });
    }
    return externalConfigPromise;
}

function getCsrfToken() {
    if (typeof window !== "undefined" && window.Obsidianscout && typeof window.Obsidianscout.getCsrfToken === "function") {
        const tok = window.Obsidianscout.getCsrfToken();
        if (tok) return tok;
    }
    try {
        if (typeof document === "undefined") return null;
        const meta = document.querySelector('meta[name="csrf-token"]');
        if (meta && meta.content) return meta.content;
        const value = `; ${document.cookie}`;
        const parts = value.split("; XSRF-TOKEN=");
        if (parts.length === 2) return parts.pop().split(";").shift();
    } catch (_) { /* ignore */ }
    return null;
}

function buildApiHeaders(extra = {}) {
    const headers = { "X-Requested-With": "XMLHttpRequest", ...extra };
    const csrf = getCsrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
    return headers;
}

async function externalApiRequest(path, method, payload, extraOpts = {}) {
    if (typeof window !== "undefined" && window.Obsidianscout && typeof window.Obsidianscout.request === "function") {
        return window.Obsidianscout.request(path, {
            method,
            json: payload,
            noCache: true,
            timeoutMs: extraOpts.timeoutMs
        });
    }
    const res = await fetch(path, {
        method,
        credentials: "same-origin",
        headers: buildApiHeaders(payload !== undefined ? { "Content-Type": "application/json" } : {}),
        body: payload !== undefined ? JSON.stringify(payload) : undefined
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { /* ignore */ }
    if (!res.ok) {
        throw new Error((data && (data.error || data.message)) || text || `Request failed (${res.status})`);
    }
    return data;
}

export async function saveExternalConfig(payload) {
    const saved = await externalApiRequest("/api/local-ai/external", "PUT", payload);
    externalConfigPromise = Promise.resolve(saved);
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("obsidianscout:ai-tierchange", { detail: { tier: EXTERNAL_TIER_ID } }));
    }
    return saved;
}

/** Records (or takes back) the user's statement that they are 18 or older, which every outside AI key needs. */
export async function confirmAdult(confirmed) {
    const saved = await externalApiRequest("/api/local-ai/external/adult", "PUT", { confirmed });
    externalConfigPromise = Promise.resolve(saved);
    return saved;
}

export async function deleteExternalConfig() {
    const cleared = await externalApiRequest("/api/local-ai/external", "DELETE");
    externalConfigPromise = Promise.resolve(cleared);
    if (engine.tierId === EXTERNAL_TIER_ID) await unload();
    if (getSelectedTierId() === EXTERNAL_TIER_ID) {
        try { localStorage.removeItem(PREF_TIER); } catch (_) { /* ignore */ }
    }
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("obsidianscout:ai-tierchange", { detail: { tier: "" } }));
    }
    return cleared;
}

export async function testExternalConfig(payload) {
    return externalApiRequest("/api/local-ai/external/test", "POST", payload || {}, { timeoutMs: 120000 });
}

export function buildExternalTier(cfg) {
    if (!cfg || !cfg.configured) return null;
    const providerLabel = cfg.providerLabel || cfg.provider || "External API";
    return {
        id: EXTERNAL_TIER_ID,
        name: `External API (${providerLabel})`,
        model: cfg.model || "",
        params: providerLabel,
        provider: cfg.provider || "openai",
        keyHint: cfg.keyHint || "",
        baseUrl: cfg.baseUrl || "",
        isExternal: true,
        license: "External API"
    };
}

export async function getInstalledTiers() {
    const [manifestRes, extRes] = await Promise.allSettled([getManifest(), getExternalConfig()]);
    const localTiers = manifestRes.status === "fulfilled"
        ? (manifestRes.value.tiers || []).slice().sort((a, b) => TIER_ORDER.indexOf(a.id) - TIER_ORDER.indexOf(b.id))
        : [];
    const extTier = extRes.status === "fulfilled" ? buildExternalTier(extRes.value) : null;
    return extTier ? [...localTiers, extTier] : localTiers;
}

export function getSelectedTierId() {
    try {
        return localStorage.getItem(PREF_TIER) || "";
    } catch (_) {
        return "";
    }
}

export function setSelectedTierId(id) {
    try {
        localStorage.setItem(PREF_TIER, id);
    } catch (_) { /* storage blocked */ }
    window.dispatchEvent(new CustomEvent("obsidianscout:ai-tierchange", { detail: { tier: id } }));
}

// ------------------------------------------------------------------ device capabilities

let capsPromise = null;
export async function capabilities(force = false) {
    if (!capsPromise || force) {
        capsPromise = (async () => {
            const caps = {
                webgpu: false,
                shaderF16: false,
                maxBufferSize: 0,
                adapterName: "",
                deviceMemory: navigator.deviceMemory || null,
                mobile: false,
                quota: null,
                usage: null,
                forcedCpu: false
            };
            caps.mobile = !!(navigator.userAgentData && navigator.userAgentData.mobile) ||
                /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
            let forceCpu = false;
            try { forceCpu = localStorage.getItem(PREF_FORCE_CPU) === "1"; } catch (_) { /* storage blocked */ }
            caps.forcedCpu = forceCpu;
            try {
                if (navigator.gpu && !forceCpu) {
                    let adapter = null;
                    try {
                        adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
                    } catch (e) {
                        console.warn("[LocalAI] High-performance WebGPU adapter request failed:", e);
                    }
                    if (!adapter) {
                        try {
                            adapter = await navigator.gpu.requestAdapter();
                        } catch (e) {
                            console.warn("[LocalAI] Default WebGPU adapter request failed:", e);
                        }
                    }
                    if (adapter) {
                        caps.webgpu = true;
                        caps.shaderF16 = adapter.features.has("shader-f16");
                        caps.maxBufferSize = Number(adapter.limits.maxBufferSize || 0);
                        const info = adapter.info || {};
                        caps.adapterName = [info.vendor, info.architecture, info.description].filter(Boolean).join(" ");
                    } else {
                        console.warn("[LocalAI] navigator.gpu is available but requestAdapter returned null. Check chrome://gpu.");
                    }
                } else if (!navigator.gpu) {
                    console.warn("[LocalAI] navigator.gpu is undefined. Note: WebGPU requires a Secure Context (https:// or http://localhost).");
                }
            } catch (err) {
                console.warn("[LocalAI] WebGPU detection error:", err);
            }
            try {
                if (navigator.storage && navigator.storage.estimate) {
                    const est = await navigator.storage.estimate();
                    caps.quota = est.quota || null;
                    caps.usage = est.usage || null;
                }
            } catch (_) { /* ignore */ }
            return caps;
        })();
    }
    return capsPromise;
}

/**
 * Whether a tier can run on this device, and on which backend.
 * GPU path = WebLLM (needs WebGPU + shader-f16). CPU path = Transformers.js q8 (Lite only, slower).
 * @returns {{status:'supported'|'slow'|'unsupported', reason:string, backend:'webgpu'|'cpu', downloadBytes:number}}
 */
export function assessTier(tier, caps) {
    if (tier && tier.isExternal) {
        return {
            status: "supported",
            backend: "external",
            downloadBytes: 0,
            reason: ""
        };
    }
    const gpuOk = caps.webgpu && caps.shaderF16 && !!tier.webgpu;
    if (!gpuOk) {
        if (tier.cpu) {
            return {
                status: "slow",
                backend: "cpu",
                downloadBytes: tier.cpu.downloadBytes || 0,
                reason: t("ai.cap.no_webgpu_cpu", "No usable WebGPU: runs on the CPU, so replies are slower.")
            };
        }
        return {
            status: "unsupported",
            backend: "webgpu",
            downloadBytes: (tier.webgpu && tier.webgpu.downloadBytes) || 0,
            reason: caps.forcedCpu
                ? t("ai.cap.gpu_off", "The GPU is switched off on this device (\"don't use the GPU\" is ticked in Settings → AI models).")
                : !caps.webgpu
                ? t("ai.cap.requires_webgpu", "Requires a browser with WebGPU (recent Chrome, Edge or Safari).")
                : t("ai.cap.requires_f16", "This GPU/browser lacks 16-bit shader support (shader-f16).")
        };
    }
    const base = { backend: "webgpu", downloadBytes: tier.webgpu.downloadBytes || 0 };
    if (caps.quota && caps.usage !== null && caps.quota - caps.usage < base.downloadBytes * 1.05) {
        return { ...base, status: "unsupported", reason: t("ai.cap.no_storage", "Not enough browser storage for this model.") };
    }
    // Device rules come from the server manifest (mobile: ok|slow|no, minDeviceMemoryGB, vramMB).
    const gb = Math.max(1, Math.round((tier.vramMB || 0) / 1024 * 10) / 10);
    if (caps.mobile && tier.mobile === "no") {
        return { ...base, status: "unsupported", reason: t("ai.cap.desktop_only_gb", "Needs a laptop or desktop GPU (~{gb} GB of GPU memory).").replace("{gb}", gb) };
    }
    // navigator.deviceMemory is capped at 8 by browsers, so 8 GB requirements pass on any large machine.
    if (tier.minDeviceMemoryGB && caps.deviceMemory && caps.deviceMemory < tier.minDeviceMemoryGB) {
        return { ...base, status: "unsupported", reason: t("ai.cap.low_memory_gb", "Needs at least {gb} GB of device memory.").replace("{gb}", tier.minDeviceMemoryGB) };
    }
    if (caps.mobile && tier.mobile === "slow") {
        return { ...base, status: "slow", reason: t("ai.cap.mobile_slow", "May be slow or run out of memory on phones.") };
    }
    return { ...base, status: "supported", reason: "" };
}

export function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 MB";
    const gb = bytes / (1024 ** 3);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    return `${Math.round(bytes / (1024 ** 2))} MB`;
}

// ------------------------------------------------------------------ downloaded-model cache (Cache Storage)

/** Cache used by the worker for CPU-fallback files (stored in chunks; see ai-worker.js). */
export const CPU_FILE_CACHE = "obsidianscout-ai-files";

/** True when every file the engine needs for this backend is already in Cache Storage. */
export async function isDownloaded(tier, backend) {
    if (tier && tier.isExternal) return true;
    if (!("caches" in window)) return false;
    try {
        const onnx = backend === "cpu" ? tier.cpu : (tier.webgpu && tier.webgpu.engine === "transformers" ? tier.webgpu : null);
        if (backend === "cpu" || onnx) {
            // Transformers.js builds are stored by the worker in chunked Cache Storage entries (see ai-worker.js).
            if (!onnx || !(onnx.files || []).length) return false;
            const cache = await caches.open(CPU_FILE_CACHE);
            for (const file of onnx.files) {
                if (!(await cache.match(new URL(file.url + "?meta", location.origin).href))) return false;
            }
            return true;
        }
        // WebLLM stores weight shards and config in its own webllm/* caches, keyed by URL. (The small model
        // library .wasm goes through the regular HTTP cache, so it isn't checked here.)
        const required = (tier.webgpu.files || []).filter((u) => /params_shard_|mlc-chat-config\.json$/.test(u));
        if (!required.length) return false;
        for (const url of required) {
            if (!(await caches.match(new URL(url, location.origin).href))) return false;
        }
        return true;
    } catch (_) {
        return false;
    }
}

/** Removes every cached file belonging to a tier (any version, both backends). */
export async function deleteDownloaded(tierId) {
    if (engine.tierId === tierId) await unload();
    if (!("caches" in window)) return 0;
    let removed = 0;
    const prefix = `/models/${tierId}/`;
    for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const req of await cache.keys()) {
            if (new URL(req.url).pathname.startsWith(prefix)) {
                await cache.delete(req);
                removed++;
            }
        }
    }
    capsPromise = null;
    return removed;
}

export async function deleteAllDownloaded() {
    let removed = 0;
    for (const id of TIER_ORDER) removed += await deleteDownloaded(id);
    return removed;
}

// ------------------------------------------------------------------ engine (Web Worker)

const engine = {
    worker: null,
    tierId: null,
    backend: null,
    nativeTools: undefined,
    loading: null,
    seq: 0,
    pending: new Map(),
    activeGenerateId: null,
    externalAbort: null,
    queue: Promise.resolve()
};

function ensureWorker() {
    if (engine.worker) return engine.worker;
    const worker = new Worker("/js/ai/ai-worker.js", { type: "module" });
    worker.addEventListener("message", (event) => {
        const msg = event.data || {};
        const pending = engine.pending.get(msg.id);
        if (!pending) return;
        if (msg.type === "progress") {
            pending.onProgress && pending.onProgress(msg);
        } else if (msg.type === "token") {
            pending.onToken && pending.onToken(msg.text, msg.full);
        } else if (msg.type === "warn") {
            console.warn(`[Local AI] ${msg.message}`);
        } else if (msg.type === "error") {
            engine.pending.delete(msg.id);
            pending.reject(new Error(msg.message || "Local AI error"));
        } else if (msg.type === "loaded" || msg.type === "done" || msg.type === "unloaded") {
            engine.pending.delete(msg.id);
            pending.resolve(msg);
        }
    });
    worker.addEventListener("error", (event) => {
        const err = new Error(event.message || "Local AI worker crashed");
        engine.pending.forEach((p) => p.reject(err));
        engine.pending.clear();
        engine.worker = null;
        engine.tierId = null;
        engine.loading = null;
    });
    engine.worker = worker;
    return worker;
}

function call(type, payload, handlers = {}) {
    const worker = ensureWorker();
    const id = ++engine.seq;
    return new Promise((resolve, reject) => {
        engine.pending.set(id, { resolve, reject, ...handlers });
        worker.postMessage({ type, id, ...payload });
    }).then((msg) => ({ ...msg, id }));
}

export function getEngineStatus() {
    return { tierId: engine.tierId, backend: engine.backend, loading: !!engine.loading, nativeTools: engine.nativeTools };
}

/**
 * Loads a tier into the worker, downloading (and caching) weights on first use.
 * onProgress receives { ratio (0..1), loaded, total, text }.
 */
export async function load(tierId, { onProgress } = {}) {
    const tiers = await getInstalledTiers();
    const tier = tiers.find((x) => x.id === tierId);
    if (!tier) throw new Error(t("ai.err.tier_not_installed", "This model is not installed on the server."));
    if (tier.isExternal) {
        if (engine.tierId === EXTERNAL_TIER_ID && !engine.loading) return { tier, backend: "external" };
        if (engine.tierId && engine.tierId !== EXTERNAL_TIER_ID) await unload();
        engine.tierId = EXTERNAL_TIER_ID;
        engine.backend = "external";
        engine.nativeTools = false;
        return { tier, backend: "external" };
    }
    const caps = await capabilities();
    const assessment = assessTier(tier, caps);
    if (assessment.status === "unsupported") throw new Error(assessment.reason);

    if (engine.tierId === tierId && !engine.loading) return { tier, backend: engine.backend };
    if (engine.loading) {
        try { await engine.loading; } catch (_) { /* replaced below */ }
        if (engine.tierId === tierId) return { tier, backend: engine.backend };
    }
    if (engine.tierId && engine.tierId !== tierId) await unload();

    const manifest = await getManifest();
    engine.loading = call("load", {
        tier,
        runtime: manifest.runtime,
        backend: assessment.backend,
        origin: location.origin
    }, { onProgress });
    try {
        const msg = await engine.loading;
        engine.tierId = tierId;
        engine.backend = msg.backend || assessment.backend;
        engine.nativeTools = msg.nativeTools;
        try {
            if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
        } catch (_) { /* best effort */ }
        capsPromise = null;
        return { tier, backend: engine.backend };
    } finally {
        engine.loading = null;
    }
}

function flattenToolMessages(messages) {
    const out = [];
    for (const m of (messages || [])) {
        let next;
        if (m.role === "tool") next = { role: "user", content: `Result of ${m.name || "tool"}:\n${m.content || ""}` };
        else if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
            const calls = m.tool_calls.map((c) => ({ tool: c.function.name, args: c.function.arguments }));
            next = { role: "assistant", content: JSON.stringify({ calls }) };
        } else {
            next = { role: m.role, content: m.content || "" };
        }
        const prev = out[out.length - 1];
        if (prev && prev.role === "user" && next.role === "user") {
            prev.content = `${prev.content}\n\n${next.content}`;
        } else {
            out.push(next);
        }
    }
    return out;
}

// A dropped connection surfaces as a TypeError from fetch/read ("network error", "Failed to fetch", "Load failed").
async function generateExternal(messages, options = {}) {
    try {
        return await generateExternalOnce(messages, options);
    } catch (err) {
        if (!(err instanceof TypeError) || err.partialLength) throw networkError(err);
        // Nothing streamed yet, so a retry can't duplicate text: try once more.
        try {
            return await generateExternalOnce(messages, options);
        } catch (retryErr) {
            throw retryErr instanceof TypeError ? networkError(retryErr) : retryErr;
        }
    }
}

function networkError(err) {
    if (!(err instanceof TypeError)) return err;
    return new Error(t("ai.err.external_network", "Lost the connection to the server while waiting for the AI provider. Check your connection and try again."));
}

async function generateExternalOnce(messages, options = {}) {
    const controller = new AbortController();
    engine.externalAbort = controller;
    let full = "";
    try {
        const res = await fetch("/api/local-ai/external/chat", {
            method: "POST",
            credentials: "same-origin",
            headers: buildApiHeaders({ "Content-Type": "application/json" }),
            signal: controller.signal,
            body: JSON.stringify({
                messages: flattenToolMessages(messages),
                maxTokens: options.maxTokens || 1024,
                temperature: options.temperature ?? 0.3,
                jsonMode: false
            })
        });
        if (!res.ok) {
            const text = await res.text();
            let msg = text;
            try {
                const parsed = JSON.parse(text);
                msg = parsed.error || parsed.message || text;
            } catch (_) { /* ignore */ }
            throw new Error(msg || `External AI error (${res.status})`);
        }
        if (!res.body) throw new Error("External AI returned an empty stream.");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nlIdx;
            while ((nlIdx = buffer.indexOf("\n")) !== -1) {
                const line = buffer.slice(0, nlIdx).trim();
                buffer = buffer.slice(nlIdx + 1);
                if (!line.startsWith("data:")) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === "[DONE]") continue;
                let evt;
                try { evt = JSON.parse(payload); } catch (_) { continue; }
                if (evt.error) throw new Error(evt.error);
                if (evt.delta) {
                    full += evt.delta;
                    if (options.onToken) options.onToken(evt.delta, full);
                }
                if (evt.done) return { text: full, raw: full };
            }
        }
        return { text: full, raw: full };
    } catch (err) {
        if (err && err.name === "AbortError") {
            const abortErr = new DOMException("Aborted", "AbortError");
            abortErr.partial = full;
            throw abortErr;
        }
        if (err instanceof TypeError) err.partialLength = full.length;
        throw err;
    } finally {
        if (engine.externalAbort === controller) engine.externalAbort = null;
    }
}

/**
 * Streams a chat completion. messages: [{role:'system'|'user'|'assistant'|'tool', content, tool_calls?}].
 * options: { maxTokens, temperature, onToken(delta, full), signal, jsonSchema, tools, thinking, raw }
 *   tools     native function declarations (Gemma 4 reads them through its chat template; other models ignore them)
 *   thinking  turn on Gemma 4's thinking channel (shown as <thought>...</thought>)
 *   raw       resolve to the raw output with special tokens (tool-call markers) instead of the display text
 * Requests are serialized: only one generation runs at a time.
 */
export function generate(messages, options = {}) {
    const request = () => engine.tierId === EXTERNAL_TIER_ID
        ? generateExternal(messages, options)
        : call("generate", {
            messages,
            options: {
                maxTokens: options.maxTokens || 400,
                temperature: options.temperature ?? 0.3,
                jsonSchema: options.jsonSchema || null,
                tools: options.tools || null,
                thinking: !!options.thinking
            }
        }, { onToken: options.onToken });
    const pick = (result) => (options.raw ? (result.raw ?? result.text) : result.text) || "";
    const run = async () => {
        if (!engine.tierId) throw new Error(t("ai.err.not_loaded", "No model is loaded."));
        if (options.signal && options.signal.aborted) throw new DOMException("Aborted", "AbortError");
        const onAbort = () => abort();
        if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
        try {
            const result = await request();
            if (options.signal && options.signal.aborted) {
                const err = new DOMException("Aborted", "AbortError");
                err.partial = result.text || "";
                throw err;
            }
            return pick(result);
        } catch (err) {
            if (err && err.name === "AbortError") throw err;
            const isDisposedOrUnloaded = /disposed|not loaded|MLCEngine\.reload|Device lost|GrammarMatcher|GPUBuffer|mapAsync|unmapped|GPU adapter|no available backend/i.test(err.message || "");
            if (isDisposedOrUnloaded && engine.tierId && engine.tierId !== EXTERNAL_TIER_ID) {
                const currentTierId = engine.tierId;
                try {
                    await unload();
                    await load(currentTierId);
                    return pick(await request());
                } catch (retryErr) {
                    // The graphics driver reset (e.g. a Windows GPU timeout) and the browser has no GPU until it restarts.
                    if (/GPU adapter|no available backend|Device lost|webgpu/i.test(String((retryErr && retryErr.message) || retryErr))) {
                        throw new Error(t("ai.err.gpu_lost", "The graphics card stopped responding and the browser lost access to it. Restart the browser, then try again, or pick a smaller model (a 2-bit build or Lite)."));
                    }
                    throw retryErr;
                }
            }
            throw err;
        } finally {
            if (options.signal) options.signal.removeEventListener("abort", onAbort);
        }
    };
    const next = engine.queue.then(run, run);
    engine.queue = next.catch(() => {});
    return next;
}

export function abort() {
    if (engine.externalAbort) {
        engine.externalAbort.abort();
        engine.externalAbort = null;
    }
    if (engine.worker) engine.worker.postMessage({ type: "abort" });
}

export async function unload() {
    if (engine.externalAbort) {
        engine.externalAbort.abort();
        engine.externalAbort = null;
    }
    if (engine.worker) {
        try {
            await call("unload", {});
        } catch (_) { /* ignore */ }
        engine.worker.terminate();
        engine.worker = null;
    }
    engine.tierId = null;
    engine.backend = null;
    engine.nativeTools = undefined;
}

/**
 * Picks the tier features should use on this device: the user's selection if it's installed and runnable,
 * otherwise the best tier that is already downloaded, otherwise the best runnable tier.
 */
export async function resolveTier() {
    const tiers = await getInstalledTiers();
    if (!tiers.length) return null;
    const caps = await capabilities();
    const runnable = tiers.filter((tier) => assessTier(tier, caps).status !== "unsupported");
    if (!runnable.length) return null;
    const selected = runnable.find((tier) => tier.id === getSelectedTierId());
    if (selected) return selected;
    for (const tier of runnable.slice().reverse()) {
        if (await isDownloaded(tier, assessTier(tier, caps).backend)) return tier;
    }
    return runnable[0];
}

// ------------------------------------------------------------------ IndexedDB (summaries, conversations)

const DB_NAME = "obsidianscout-ai";
let dbPromise = null;

function openDb() {
    if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("summaries")) db.createObjectStore("summaries");
                if (!db.objectStoreNames.contains("conversations")) db.createObjectStore("conversations");
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        }).catch((err) => {
            dbPromise = null;
            throw err;
        });
    }
    return dbPromise;
}

export async function idbGet(store, key) {
    try {
        const db = await openDb();
        return await new Promise((resolve, reject) => {
            const req = db.transaction(store, "readonly").objectStore(store).get(key);
            req.onsuccess = () => resolve(req.result ?? null);
            req.onerror = () => reject(req.error);
        });
    } catch (_) {
        return null;
    }
}

export async function idbSet(store, key, value) {
    try {
        const db = await openDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(store, "readwrite");
            tx.objectStore(store).put(value, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (_) { /* storage blocked */ }
}

export async function idbDelete(store, key) {
    try {
        const db = await openDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(store, "readwrite");
            tx.objectStore(store).delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (_) { /* storage blocked */ }
}

export async function idbClear(store) {
    try {
        const db = await openDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(store, "readwrite");
            tx.objectStore(store).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (_) { /* storage blocked */ }
}

/** Short stable hash for cache keys. */
export function hashString(text) {
    let h1 = 0xdeadbeef ^ text.length;
    let h2 = 0x41c6ce57 ^ text.length;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

if (typeof window !== "undefined") window.addEventListener("pagehide", () => {
    if (engine.worker) {
        engine.worker.terminate();
        engine.worker = null;
        engine.tierId = null;
    }
});

const api = {
    TIER_ORDER,
    EXTERNAL_TIER_ID,
    EXTERNAL_PROVIDERS,
    TIER_PROFILES,
    tierProfile,
    promptChars,
    CHARS_PER_TOKEN,
    pruneRetiredCaches,
    getMe,
    isEnabled,
    getManifest,
    getExternalConfig,
    saveExternalConfig,
    deleteExternalConfig,
    confirmAdult,
    testExternalConfig,
    buildExternalTier,
    getInstalledTiers,
    getSelectedTierId,
    setSelectedTierId,
    capabilities,
    isCpuForced,
    setCpuForced,
    assessTier,
    formatBytes,
    isDownloaded,
    deleteDownloaded,
    deleteAllDownloaded,
    getEngineStatus,
    load,
    generate,
    abort,
    unload,
    resolveTier,
    idbGet,
    idbSet,
    idbDelete,
    idbClear,
    hashString
};

if (typeof window !== "undefined") window.ObsidianscoutAI = Object.assign(window.ObsidianscoutAI || {}, api);
export default api;
