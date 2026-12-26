/**
 * Admin Settings -> Integrations: Team-Wide External AI Fallback Key & Opt-In Daily Automation Digest.
 */
(function () {
    const PROVIDERS = [
        { id: "gemini", label: "Google Gemini", defaultModel: "gemini-4-hydrogen", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta" },
        { id: "openai", label: "OpenAI", defaultModel: "gpt-4o-mini", defaultBaseUrl: "https://api.openai.com/v1" },
        { id: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-sonnet-4-20250514", defaultBaseUrl: "https://api.anthropic.com" },
        { id: "openrouter", label: "OpenRouter", defaultModel: "openai/gpt-4o-mini", defaultBaseUrl: "https://openrouter.ai/api/v1" },
        { id: "groq", label: "Groq", defaultModel: "llama-3.3-70b-versatile", defaultBaseUrl: "https://api.groq.com/openai/v1" },
        { id: "custom", label: "Custom (OpenAI-compatible)", defaultModel: "", defaultBaseUrl: "" }
    ];

    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

    async function init() {
        const root = document.getElementById("team-agent-ai-root");
        if (!root || !window.Obsidianscout) return;

        let settings = { configured: false, provider: "gemini", baseUrl: "", model: "gemini-4-hydrogen", keyHint: "", automationDigestEnabled: false };
        try {
            settings = await window.Obsidianscout.request("/api/agent/team-settings", { noCache: true });
        } catch (_) {
            return;
        }
        if (!root.isConnected) return; // rebuilt meanwhile, which started this again

        function render(currentSettings, initialStatus = "") {
            const optionsHtml = PROVIDERS.map((p) => `<option value="${esc(p.id)}" ${p.id === currentSettings.provider ? "selected" : ""}>${esc(p.label)}</option>`).join("");
            root.innerHTML = `
                <h3 style="margin-top:0;display:flex;align-items:center;gap:8px;">
                    <span class="material-symbols-outlined" aria-hidden="true">smart_toy</span>
                    <span>Team External AI Fallback &amp; Automation Digest</span>
                </h3>
                <p class="notice">Optional team-level External AI key used when a background automation creator or team member has no personal key configured.</p>
                <div class="form-grid">
                    <div class="field">
                        <label for="team-ai-provider">Provider</label>
                        <select id="team-ai-provider">${optionsHtml}</select>
                    </div>
                    <div class="field">
                        <label for="team-ai-model">Model</label>
                        <input id="team-ai-model" type="text" value="${esc(currentSettings.model || "")}" placeholder="gemini-4-hydrogen" />
                    </div>
                    <div class="field">
                        <label for="team-ai-baseurl">Base URL (optional)</label>
                        <input id="team-ai-baseurl" type="text" value="${esc(currentSettings.baseUrl || "")}" placeholder="Default provider URL" />
                    </div>
                    <div class="field">
                        <label for="team-ai-key">Team API Key ${currentSettings.configured && currentSettings.keyHint ? `(Saved: ${esc(currentSettings.keyHint)})` : "(Not set)"}</label>
                        <input id="team-ai-key" type="password" placeholder="${currentSettings.configured ? "Leave blank to keep existing key" : "Enter API key"}" />
                    </div>
                    <div class="field" style="grid-column:1 / -1;">
                        <label style="display:flex;align-items:center;gap:10px;cursor:pointer;">
                            <input id="team-auto-digest" type="checkbox" ${currentSettings.automationDigestEnabled ? "checked" : ""} />
                            <span>Enable opt-in Daily Automation Digest (0 AI credits — sends a daily push summary to Admins only when automations exist and ran in the last 24h)</span>
                        </label>
                    </div>
                </div>
                <label style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;margin-top:12px;">
                    <input id="team-ai-adult" type="checkbox" ${currentSettings.adultConfirmed ? "checked" : ""} />
                    <span>I am 18 or older. You must be at least 18 to add a team key, and each team member must confirm the same in their own settings before they can use it.</span>
                </label>
                <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:center;">
                    <button type="button" class="btn" id="team-ai-save">Save Team AI Settings</button>
                    ${currentSettings.configured ? `<button type="button" class="btn ghost danger" id="team-ai-clear">Clear Saved Key</button>` : ""}
                    <span id="team-ai-status" class="notice" style="margin:0;">${esc(initialStatus)}</span>
                </div>
            `;

            const provEl = document.getElementById("team-ai-provider");
            const modelEl = document.getElementById("team-ai-model");
            const baseEl = document.getElementById("team-ai-baseurl");
            const keyEl = document.getElementById("team-ai-key");
            const digestEl = document.getElementById("team-auto-digest");
            const statusEl = document.getElementById("team-ai-status");

            provEl.addEventListener("change", () => {
                const p = PROVIDERS.find((x) => x.id === provEl.value);
                if (p) {
                    if (p.defaultModel) modelEl.value = p.defaultModel;
                    baseEl.value = p.defaultBaseUrl;
                }
            });

            async function save(clearKey) {
                statusEl.textContent = "Saving...";
                try {
                    const adult = document.getElementById("team-ai-adult").checked;
                    if (adult !== !!currentSettings.adultConfirmed) {
                        await window.Obsidianscout.request("/api/local-ai/external/adult", { method: "PUT", json: { confirmed: adult }, noCache: true });
                        currentSettings.adultConfirmed = adult;
                    }
                    const updated = await window.Obsidianscout.request("/api/agent/team-settings", {
                        method: "PUT",
                        json: {
                            provider: provEl.value,
                            baseUrl: baseEl.value.trim(),
                            model: modelEl.value.trim(),
                            apiKey: clearKey ? "" : keyEl.value.trim(),
                            clearApiKey: !!clearKey,
                            automationDigestEnabled: !!digestEl.checked
                        },
                        noCache: true
                    });
                    render(updated, updated.configured ? `Saved (${updated.keyHint}).` : "Saved.");
                } catch (err) {
                    statusEl.textContent = (err && err.message) || "Failed to save.";
                }
            }

            document.getElementById("team-ai-save").addEventListener("click", () => save(false));
            const clearBtn = document.getElementById("team-ai-clear");
            if (clearBtn) clearBtn.addEventListener("click", () => save(true));
        }

        render(settings);
    }

    // admin-settings.js puts the panel in place once its own data is there, and again after each reload of the settings.
    document.addEventListener("obsidianscout:settings-panel-built", init);
})();
