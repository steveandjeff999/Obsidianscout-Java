/**
 * Voice scouting: streams microphone audio to Gemini Live (via a short-lived token minted by the server)
 * and applies the model's `set_fields` tool calls to the scouting form.
 *
 * window.VoiceScout.isEnabled()            -> per-device preference (default off)
 * window.VoiceScout.mount({ button, form, getFields, onStatus })
 */
(function () {
    "use strict";

    const PREF_KEY = "obsidianscout.voiceScout";
    const WS_HOST = "generativelanguage.googleapis.com";
    const WS_PATH = "/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained";
    const TARGET_RATE = 16000;

    const SKIP_TYPES = new Set(["section", "image", "image_upload", "photo", "static_text", "label", "info", "timer"]);

    function tr(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }

    function loc(text) {
        return (window.Obsidianscout && typeof Obsidianscout.localize === "function") ? Obsidianscout.localize(text) : text;
    }

    function isEnabled() {
        try { return window.localStorage.getItem(PREF_KEY) === "1"; } catch (_) { return false; }
    }

    function optionList(field) {
        return (field.options || []).map((o) => {
            if (typeof o === "string") return { value: o, label: o };
            return { value: String(o.value ?? ""), label: String(loc(o.label) || o.value || "") };
        });
    }

    function describeFields(fields) {
        return fields.filter((f) => f && f.id && !SKIP_TYPES.has(f.type)).map((f) => {
            const d = { id: f.id, label: String(loc(f.label) || f.id), type: f.type };
            if (f.min !== undefined && f.min !== null) d.min = f.min;
            if (f.max !== undefined && f.max !== null) d.max = f.max;
            const opts = optionList(f);
            if (opts.length) d.options = opts;
            return d;
        });
    }

    function buildSetup(model, described, phases) {
        return {
            setup: {
                model: "models/" + model,
                generationConfig: { responseModalities: ["AUDIO"], thinkingConfig: { thinkingLevel: "low" } },
                systemInstruction: {
                    parts: [{
                        text: "You are a silent data-entry helper for a robotics match scouting form. " +
                            "The user narrates what they see. Whenever they state a value, call set_fields with the matching field ids. " +
                            "Use mode 'add' when they say to add or increment a counter (e.g. 'two more cycles'), otherwise 'set'. " +
                            "For checkboxes use 'true' or 'false'. For choice fields use one of the listed option values. " +
                            "For multiselect fields pass a comma separated list of option values. " +
                            "When the user says the match phase changed (e.g. 'now we are in teleop', 'endgame'), call switch_phase with the matching phase id; keep entering values afterwards. " +
                            "If something they say is genuinely ambiguous or unclear (e.g. an unfamiliar term), do NOT guess: call ask_question with a short question and, if known, the related field_id. The user will answer after the match. Never ask about things you can enter. " +
                            "If the user later explains a pending question, call resolve_question with its id and the field updates. " +
                            "Never invent values that were not spoken. Do not speak; after calling a tool reply with at most one word.\n\n" +
                            "Phases (ids): " + JSON.stringify(phases) + "\n" +
                            "Form fields (JSON):\n" + JSON.stringify(described)
                    }]
                },
                tools: [{
                    functionDeclarations: [{
                        name: "switch_phase",
                        description: "Switch the scouting form to another match phase.",
                        parameters: { type: "OBJECT", properties: { phase: { type: "STRING", description: "A phase id." } }, required: ["phase"] }
                    }, {
                        name: "ask_question",
                        description: "Queue a clarifying question for the user to answer after the match.",
                        parameters: { type: "OBJECT", properties: {
                            question: { type: "STRING", description: "Short question." },
                            field_id: { type: "STRING", description: "Related field id, if any." }
                        }, required: ["question"] }
                    }, {
                        name: "resolve_question",
                        description: "Mark a pending question answered and apply the resulting field updates.",
                        parameters: { type: "OBJECT", properties: {
                            question_id: { type: "STRING" },
                            updates: { type: "ARRAY", items: { type: "OBJECT", properties: {
                                field_id: { type: "STRING" }, value: { type: "STRING" }, mode: { type: "STRING" } }, required: ["field_id", "value"] } }
                        }, required: ["question_id"] }
                    }, {
                        name: "set_fields",
                        description: "Set or increment one or more scouting form fields.",
                        parameters: {
                            type: "OBJECT",
                            properties: {
                                updates: {
                                    type: "ARRAY",
                                    items: {
                                        type: "OBJECT",
                                        properties: {
                                            field_id: { type: "STRING", description: "The id of the field." },
                                            value: { type: "STRING", description: "The value as text." },
                                            mode: { type: "STRING", description: "'set' (default) or 'add' for numeric counters." }
                                        },
                                        required: ["field_id", "value"]
                                    }
                                }
                            },
                            required: ["updates"]
                        }
                    }]
                }],
                inputAudioTranscription: {}
            }
        };
    }

    function fire(el, names) {
        names.forEach((n) => el.dispatchEvent(new Event(n, { bubbles: true })));
    }

    function clamp(n, field) {
        let v = n;
        if (field.min !== undefined && field.min !== null && Number.isFinite(Number(field.min))) v = Math.max(v, Number(field.min));
        if (field.max !== undefined && field.max !== null && Number.isFinite(Number(field.max))) v = Math.min(v, Number(field.max));
        return v;
    }

    function matchOption(field, raw) {
        const want = String(raw).trim().toLowerCase();
        return optionList(field).find((o) => o.value.toLowerCase() === want || o.label.toLowerCase() === want) || null;
    }

    /** Applies one update to the form. Returns a result string for the model. */
    function applyUpdate(form, fields, update) {
        const field = fields.find((f) => f.id === update.field_id);
        if (!field || SKIP_TYPES.has(field.type)) return { ok: false, error: "unknown field " + update.field_id };
        const input = form.querySelector("[name='" + String(field.id).replace(/'/g, "\\'") + "']");
        if (!input) return { ok: false, error: "field not on form" };
        const raw = update.value === undefined || update.value === null ? "" : String(update.value);
        const add = String(update.mode || "set").toLowerCase() === "add";
        const type = field.type;

        if (type === "checkbox" || type === "toggle" || type === "boolean") {
            input.checked = /^(true|yes|on|1)$/i.test(raw.trim());
            fire(input, ["input", "change"]);
            return { ok: true };
        }
        if (type === "multiselect") {
            const chosen = raw.split(",").map((s) => matchOption(field, s)).filter(Boolean).map((o) => o.value);
            input.value = JSON.stringify(chosen);
            fire(input, ["input", "change"]);
            return { ok: true };
        }
        if (type === "radio" || type === "select") {
            const opt = matchOption(field, raw);
            if (!opt) return { ok: false, error: "invalid option" };
            input.value = opt.value;
            fire(input, ["input", "change"]);
            return { ok: true };
        }
        if (["number", "counter", "rating", "slider", "range"].includes(type)) {
            const n = Number(raw);
            if (!Number.isFinite(n)) return { ok: false, error: "not a number" };
            const base = add ? Number(input.value || 0) : 0;
            input.value = String(clamp(add ? base + n : n, field));
            fire(input, ["input", "change"]);
            return { ok: true };
        }
        // text, textarea, notes
        input.value = add && input.value ? input.value + " " + raw : raw;
        fire(input, ["input", "change"]);
        return { ok: true };
    }

    function floatTo16BitB64(float32, inRate) {
        let samples = float32;
        if (inRate !== TARGET_RATE) {
            const ratio = inRate / TARGET_RATE;
            const outLen = Math.floor(float32.length / ratio);
            samples = new Float32Array(outLen);
            for (let i = 0; i < outLen; i++) {
                const start = Math.floor(i * ratio);
                const end = Math.min(Math.floor((i + 1) * ratio), float32.length);
                let sum = 0;
                for (let j = start; j < end; j++) sum += float32[j];
                samples[i] = end > start ? sum / (end - start) : 0;
            }
        }
        const buf = new Uint8Array(samples.length * 2);
        const view = new DataView(buf.buffer);
        for (let i = 0; i < samples.length; i++) {
            const s = Math.max(-1, Math.min(1, samples[i]));
            view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        }
        let bin = "";
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return btoa(bin);
    }

    function mount(opts) {
        const { button, form, getFields } = opts;
        if (!button || !form || !isEnabled()) return null;
        const status = typeof opts.onStatus === "function" ? opts.onStatus : () => {};
        const labelEl = button.querySelector(".vs-label");

        let ws = null, stream = null, ctx = null, node = null, source = null, active = false, sessionGen = 0;
        const questions = [];
        let qSeq = 0;
        let panel = null;

        // Everything heard and done this session, saved with the entry.
        let log = [];
        let heardOpen = false;
        const MAX_LOG = 300, MAX_TEXT = 400;
        function addLog(kind, text) {
            heardOpen = false;
            if (log.length >= MAX_LOG) return;
            log.push({ t: new Date().toISOString(), kind, text: String(text).slice(0, MAX_TEXT) });
        }
        function addHeard(chunk) {
            const last = log[log.length - 1];
            if (heardOpen && last && last.kind === "heard") {
                last.text = (last.text + chunk).slice(0, MAX_TEXT);
            } else if (log.length < MAX_LOG) {
                log.push({ t: new Date().toISOString(), kind: "heard", text: String(chunk).slice(0, MAX_TEXT) });
                heardOpen = true;
            }
        }
        function fieldLabel(fields, id) {
            const f = (fields || []).find((x) => x.id === id);
            return f ? String(loc(f.label) || f.id) : id;
        }
        function logUpdates(fields, updates, results, prefix) {
            (updates || []).forEach((u, i) => {
                const r = results[i] || {};
                const mode = String(u.mode || "set").toLowerCase() === "add" ? "added" : "set";
                addLog("action", (prefix || "") + (r.ok ? "" : "FAILED ") + fieldLabel(fields, u.field_id) + " " + mode + " " + u.value + (r.ok ? "" : " (" + (r.error || "error") + ")"));
            });
        }

        function renderQuestions() {
            if (!panel) {
                panel = document.createElement("div");
                panel.className = "card soft mt-12";
                panel.setAttribute("aria-live", "polite");
                // Lives outside the form so answering never triggers its required-field validation.
                form.parentElement.insertBefore(panel, form.nextSibling);
            }
            const open = questions.filter((q) => !q.done);
            panel.classList.toggle("hidden", open.length === 0);
            panel.textContent = "";
            if (!open.length) return;
            const h = document.createElement("strong");
            h.textContent = tr("ai.voice.questions", "Questions to answer");
            panel.appendChild(h);
            open.forEach((q) => {
                const wrap = document.createElement("div");
                wrap.className = "field mt-8";
                const lab = document.createElement("label");
                lab.textContent = q.question;
                const input = document.createElement("input");
                input.type = "text";
                input.placeholder = q.fieldId ? tr("ai.voice.answer_field", "Answer (fills the related field)") : tr("ai.voice.answer_note", "Answer");
                const go = document.createElement("button");
                go.type = "button";
                go.className = "btn secondary btn-sm mt-6";
                go.textContent = tr("ai.voice.resolve", "Resolve");
                input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); go.click(); } });
                go.addEventListener("click", () => {
                    const val = input.value.trim();
                    if (!val) return;
                    if (q.fieldId) {
                        const r = applyUpdate(form, getFields() || [], { field_id: q.fieldId, value: val });
                        if (!r.ok) { status(tr("ai.voice.bad_answer", "That answer does not fit the field: ") + (r.error || ""), "error"); return; }
                        addLog("action", "Answered (typed) \"" + q.question + "\": " + fieldLabel(getFields() || [], q.fieldId) + " set " + val);
                    } else {
                        addLog("action", "Answered (typed) \"" + q.question + "\": " + val);
                    }
                    q.done = true;
                    renderQuestions();
                });
                const skip = document.createElement("button");
                skip.type = "button";
                skip.className = "btn ghost btn-sm mt-6";
                skip.textContent = tr("ai.voice.dismiss", "Dismiss");
                skip.addEventListener("click", () => { addLog("action", "Dismissed question \"" + q.question + "\""); q.done = true; renderQuestions(); });
                wrap.append(lab, input, go, skip);
                panel.appendChild(wrap);
            });
        }

        function setActive(on) {
            active = on;
            button.classList.toggle("active", on);
            button.setAttribute("aria-pressed", on ? "true" : "false");
            if (labelEl) labelEl.textContent = on ? tr("ai.voice.stop", "Stop voice") : tr("ai.voice.start", "Voice scout");
        }

        function teardown() {
            sessionGen++;
            try { if (node) { node.port.onmessage = null; node.disconnect(); } } catch (_) {}
            try { if (source) source.disconnect(); } catch (_) {}
            try { if (ctx) ctx.close(); } catch (_) {}
            try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
            try { if (ws && ws.readyState <= 1) ws.close(); } catch (_) {}
            if (ws && active) addLog("session", "Voice session ended");
            ws = stream = ctx = node = source = null;
            setActive(false);
            if (questions.some((q) => !q.done)) status(tr("ai.voice.pending", "You have unanswered voice questions below the form buttons."), "info");
        }

        function handleMessage(msg, fields) {
            if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
                const responses = msg.toolCall.functionCalls.map((call) => {
                    let result = { ok: false, error: "unsupported" };
                    const args = call.args || {};
                    if (call.name === "switch_phase") {
                        const ok = typeof opts.onSwitchPhase === "function" && opts.onSwitchPhase(String(args.phase || "").toLowerCase());
                        addLog("action", (ok ? "Switched to phase " : "FAILED to switch to phase ") + args.phase);
                        result = ok ? { ok: true } : { ok: false, error: "unknown phase" };
                    } else if (call.name === "ask_question") {
                        const q = { id: "q" + (++qSeq), question: String(args.question || "").slice(0, 300), fieldId: args.field_id || null, done: false };
                        if (q.question) { questions.push(q); renderQuestions(); addLog("question", q.question + (q.fieldId ? " [" + fieldLabel(fields, q.fieldId) + "]" : "")); }
                        result = { ok: true, question_id: q.id };
                    } else if (call.name === "resolve_question") {
                        const q = questions.find((x) => x.id === args.question_id);
                        const results = (args.updates || []).map((u) => applyUpdate(form, fields, u || {}));
                        logUpdates(fields, args.updates, results, "Resolved \"" + (q ? q.question : args.question_id) + "\": ");
                        if (q) { q.done = true; renderQuestions(); }
                        result = { ok: !!q && results.every((r) => r.ok), results };
                    } else if (call.name === "set_fields") {
                        const updates = (call.args && call.args.updates) || [];
                        const results = updates.map((u) => applyUpdate(form, fields, u || {}));
                        logUpdates(fields, updates, results, "");
                        result = { ok: results.every((r) => r.ok), results };
                    }
                    return { id: call.id, name: call.name, response: result };
                });
                ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
            }
            const sc = msg.serverContent;
            if (sc && sc.inputTranscription && sc.inputTranscription.text) addHeard(sc.inputTranscription.text);
            if (sc && (sc.turnComplete || sc.generationComplete)) heardOpen = false;
            if (msg.error) status(msg.error.message || "Voice error", "error");
        }

        async function start() {
            if (active) return;
            const myGen = ++sessionGen;
            setActive(true);
            try {
                status(tr("ai.voice.connecting", "Connecting…"), "info");
                const fields = (getFields() || []).filter((f) => f && f.id);
                const tokenRes = await Obsidianscout.request("/api/local-ai/external/voice-token", { method: "POST", json: {} });
                if (myGen !== sessionGen) return;
                const acquiredStream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
                if (myGen !== sessionGen) {
                    acquiredStream.getTracks().forEach((t) => t.stop());
                    return;
                }
                stream = acquiredStream;
                ws = new WebSocket("wss://" + WS_HOST + WS_PATH + "?access_token=" + encodeURIComponent(tokenRes.token));
                const phases = typeof opts.getPhases === "function" ? opts.getPhases() : [];
                const setup = buildSetup(tokenRes.model, describeFields(fields), phases);
                let ready = false;
                ws.onopen = () => {
                    if (myGen === sessionGen && ws && ws.readyState === 1) ws.send(JSON.stringify(setup));
                };
                ws.onmessage = async (ev) => {
                    let text = ev.data;
                    if (text instanceof Blob) text = await text.text();
                    if (myGen !== sessionGen) return;
                    let msg;
                    try { msg = JSON.parse(text); } catch (_) { return; }
                    if (msg.setupComplete && !ready) {
                        ready = true;
                        await startCapture(myGen);
                        if (myGen !== sessionGen) return;
                        addLog("session", "Voice session started");
                        status(tr("ai.voice.listening", "Listening…"), "success");
                        return;
                    }
                    handleMessage(msg, fields);
                };
                ws.onerror = () => {
                    if (myGen === sessionGen) status(tr("ai.voice.failed", "Voice connection failed"), "error");
                };
                ws.onclose = () => {
                    if (myGen !== sessionGen) return;
                    if (active) status(tr("ai.voice.ended", "Voice session ended"), "info");
                    teardown();
                };
            } catch (err) {
                if (myGen !== sessionGen) return;
                teardown();
                status((err && err.message) || tr("ai.voice.failed", "Voice connection failed"), "error");
            }
        }

        async function startCapture(myGen) {
            const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            ctx = audioCtx;
            await audioCtx.audioWorklet.addModule("/js/ai/voice-capture-worklet.js");
            if (myGen !== sessionGen || !active || ctx !== audioCtx || !stream) {
                try { audioCtx.close(); } catch (_) {}
                return;
            }
            source = audioCtx.createMediaStreamSource(stream);
            node = new AudioWorkletNode(audioCtx, "vs-capture");
            const rate = audioCtx.sampleRate;
            node.port.onmessage = (e) => {
                if (!ws || ws.readyState !== 1) return;
                ws.send(JSON.stringify({ realtimeInput: { audio: { data: floatTo16BitB64(e.data, rate), mimeType: "audio/pcm;rate=" + TARGET_RATE } } }));
            };
            source.connect(node);
        }

        button.addEventListener("click", () => { if (active) teardown(); else start(); });
        window.addEventListener("pagehide", teardown);
        return {
            stop: teardown,
            getLog: () => log.slice(),
            reset: () => { log = []; heardOpen = false; questions.length = 0; renderQuestions(); }
        };
    }

    window.VoiceScout = { isEnabled, mount };
})();
