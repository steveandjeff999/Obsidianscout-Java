document.addEventListener("DOMContentLoaded", async () => {
    // 1. Authenticate and authorize
    const adminLocked = document.getElementById("admin-locked");
    const adminPanel = document.getElementById("admin-panel");

    let me = null;
    try {
        me = await Obsidianscout.requireAuth();
    } catch (e) {
        // Redirect to login handled by requireAuth
        return;
    }

    if (!me || !Obsidianscout.isAdmin(me.role)) {
        if (adminLocked) adminLocked.classList.remove("hidden");
        if (adminPanel) adminPanel.classList.add("hidden");
        return;
    }

    if (adminLocked) adminLocked.classList.add("hidden");
    if (adminPanel) adminPanel.classList.remove("hidden");

    // Initialize layout / sidebar
    if (window.Obsidianscout && typeof Obsidianscout.initLayout === "function") {
        Obsidianscout.initLayout();
    }
    if (window.Obsidianscout && typeof Obsidianscout.initTheme === "function") {
        Obsidianscout.initTheme();
    }

    // 2. Load settings
    const previewBox = document.getElementById("theme-preview-box");
    if (previewBox && previewBox.parentElement && !document.getElementById("theme-preview-vision-sim")) {
        if (window.Obsidianscout && typeof Obsidianscout.injectLiquidGlassSVG === "function") {
            Obsidianscout.injectLiquidGlassSVG();
        }
        const simBar = document.createElement("div");
        simBar.style.cssText = "display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-bottom:8px;";
        const tr = (key, fallback) => (window.Obsidianscout && typeof Obsidianscout.t === "function")
            ? Obsidianscout.t(key, fallback)
            : fallback;
        simBar.innerHTML = `
            <label for="theme-preview-vision-sim" style="font-size:0.85rem;color:var(--muted);" data-i18n="theme_editor.simulate_vision">${tr("theme_editor.simulate_vision", "Simulate Vision:")}</label>
            <select id="theme-preview-vision-sim" style="padding:4px 8px;border-radius:var(--radius-sm,4px);border:1px solid var(--border);background:var(--surface-2);color:var(--ink);font-size:0.85rem;">
                <option value="off" data-i18n="theme_editor.sim_normal">${tr("theme_editor.sim_normal", "Normal")}</option>
                <option value="protanopia" data-i18n="theme_editor.sim_protanopia">${tr("theme_editor.sim_protanopia", "Protanopia")}</option>
                <option value="deuteranopia" data-i18n="theme_editor.sim_deuteranopia">${tr("theme_editor.sim_deuteranopia", "Deuteranopia")}</option>
                <option value="tritanopia" data-i18n="theme_editor.sim_tritanopia">${tr("theme_editor.sim_tritanopia", "Tritanopia")}</option>
                <option value="achromatopsia" data-i18n="theme_editor.sim_monochrome">${tr("theme_editor.sim_monochrome", "Monochrome")}</option>
            </select>
        `;
        previewBox.parentElement.insertBefore(simBar, previewBox);
        const simSelect = simBar.querySelector("#theme-preview-vision-sim");
        simSelect.addEventListener("change", () => {
            const val = simSelect.value;
            previewBox.style.filter = val === "off" ? "" : `url(#cb-sim-${val})`;
        });
    }
    const NEW_DEFAULT_COLORS = {
        light: {
            accent: "#5b4ec7",
            accent2: "#7065a2",
            accent3: "#7d71dc",
            ink: "#1b1a17",
            muted: "#6e6b64",
            card: "#ffffff",
            bg: "#f5f4f0"
        },
        dark: {
            accent: "#7065a2",
            accent2: "#968cc9",
            accent3: "#b4acdc",
            ink: "#f2f1f6",
            muted: "#b5b3c2",
            card: "#2b2c32",
            bg: "#222327"
        }
    };

    const LEGACY_DEFAULT_DARK = {
        accent: new Set(["", "#3ccfc0", "#7065a2"]),
        accent2: new Set(["", "#f2a353", "#968cc9"]),
        accent3: new Set(["", "#6aa2ff", "#b4acdc"]),
        ink: new Set(["", "#f4f2ed", "#f2f1f6"]),
        muted: new Set(["", "#c3bfb8", "#b5b3c2"]),
        card: new Set(["", "#111116", "#2b2c32"]),
        bg: new Set(["", "#222327"])
    };

    const LEGACY_DEFAULT_LIGHT = {
        accent: new Set(["", "#0b8f88", "#5b4ec7"]),
        accent2: new Set(["", "#f28b35", "#7065a2"]),
        accent3: new Set(["", "#255a9c", "#7d71dc"]),
        ink: new Set(["", "#1d1a17", "#1b1a17"]),
        muted: new Set(["", "#5f5b55", "#6e6b64"]),
        card: new Set(["", "#ffffff"]),
        bg: new Set(["", "#f6f1e8", "#f5f4f0"])
    };

    function displayColorForForm(value, isDefaultPreset, legacySet, fallback) {
        if (!value || !String(value).trim()) return fallback;
        const trimmed = String(value).trim();
        if (isDefaultPreset && legacySet.has(trimmed.toLowerCase())) return fallback;
        return trimmed;
    }

    let loadedSettings = {};
    let themes = [];
    let activeThemeName = "";
    let selectedPresetIndex = 0;
    let isSaving = false;
    let pendingSave = false;

    try {
        const response = await Obsidianscout.request("/api/settings?local=true");
        loadedSettings = response.settings || response;
        themes = loadedSettings.themes || [];
        activeThemeName = loadedSettings.activeThemeName || "";

        // If themes list is empty, initialize with a Default preset using existing theme values
        if (themes.length === 0) {
            const legacyTheme = loadedSettings.theme || {};
            themes.push({
                name: "Default",
                lightAccent: legacyTheme.lightAccent || "#5b4ec7",
                lightAccent2: legacyTheme.lightAccent2 || "#7065a2",
                lightAccent3: legacyTheme.lightAccent3 || "#7d71dc",
                lightInk: legacyTheme.lightInk || "#1b1a17",
                lightMuted: legacyTheme.lightMuted || "#6e6b64",
                lightBg: legacyTheme.lightBg || "#f5f4f0",
                lightRadius: legacyTheme.lightRadius || legacyTheme.btnRadius || "4px",
                darkAccent: legacyTheme.darkAccent || "#7065a2",
                darkAccent2: legacyTheme.darkAccent2 || "#968cc9",
                darkAccent3: legacyTheme.darkAccent3 || "#b4acdc",
                darkInk: legacyTheme.darkInk || "#f2f1f6",
                darkMuted: legacyTheme.darkMuted || "#b5b3c2",
                darkBg: legacyTheme.darkBg || "#222327",
                darkRadius: legacyTheme.darkRadius || legacyTheme.btnRadius || "4px",
                btnRadius: legacyTheme.darkRadius || legacyTheme.btnRadius || "4px",
                lightCard: legacyTheme.lightCard || "#ffffff",
                darkCard: legacyTheme.darkCard || "#2b2c32"
            });
            activeThemeName = "Default";
        }

        // Set initial selected preset index
        selectedPresetIndex = themes.findIndex(t => t.name === activeThemeName);
        if (selectedPresetIndex === -1) {
            selectedPresetIndex = 0;
        }

        rebuildPresetDropdown();
        populateForm(themes[selectedPresetIndex]);
        updateVisualThemePreview();

    } catch (error) {
        Obsidianscout.showToast(error.message || "Failed to load settings", "error");
    }

    // 3. Background Design Engine Helpers
    function switchBgMode(target, mode) {
        const btns = document.querySelectorAll(`.bg-mode-btn[data-target="${target}"]`);
        btns.forEach(btn => {
            btn.classList.toggle("active", btn.dataset.mode === mode);
        });
        
        const sections = ["solid", "gradient", "preset"];
        sections.forEach(sec => {
            const el = document.getElementById(`bg-editor-${sec}-${target}`);
            if (el) {
                el.classList.toggle("hidden", sec !== mode);
            }
        });
    }

    function parseAndPopulateBg(target, bgValue) {
        if (!bgValue) bgValue = "";
        
        const presetItems = document.querySelectorAll(`#bg-editor-preset-${target} .bg-preset-item`);
        let foundPreset = false;
        
        // Remove active borders from all presets
        presetItems.forEach(item => item.style.outline = "");

        for (const item of presetItems) {
            if (item.getAttribute("data-value") === bgValue) {
                switchBgMode(target, "preset");
                item.style.outline = "3px solid var(--accent)";
                foundPreset = true;
                break;
            }
        }
        
        if (!foundPreset) {
            const gradMatch = bgValue.match(/linear-gradient\((\d+)deg,\s*(#[a-fA-F0-9]{6})\s+0%,\s*(#[a-fA-F0-9]{6})\s+100%\)/);
            if (gradMatch) {
                switchBgMode(target, "gradient");
                document.getElementById(`theme-${target}-bg-grad1`).value = gradMatch[2];
                document.getElementById(`theme-${target}-bg-grad2`).value = gradMatch[3];
                document.getElementById(`theme-${target}-bg-angle`).value = gradMatch[1];
                document.getElementById(`theme-${target}-bg-angle-val`).textContent = gradMatch[1] + "°";
            } else {
                switchBgMode(target, "solid");
                if (bgValue.startsWith("#") && (bgValue.length === 4 || bgValue.length === 7)) {
                    document.getElementById(`theme-${target}-bg-solid`).value = bgValue;
                } else {
                    document.getElementById(`theme-${target}-bg-solid`).value = target === "light" ? "#f5f4f0" : "#222327";
                }
            }
        }
        
        document.getElementById(`theme-${target}-bg`).value = bgValue;
    }

    function setupBgEventListeners(target) {
        // Mode switch tabs
        const btns = document.querySelectorAll(`.bg-mode-btn[data-target="${target}"]`);
        btns.forEach(btn => {
            btn.addEventListener("click", async () => {
                switchBgMode(target, btn.dataset.mode);
                generateBgFromControls(target);
                await saveAllThemes(true);
            });
        });
        
        // Solid color input
        const solidColorInput = document.getElementById(`theme-${target}-bg-solid`);
        if (solidColorInput) {
            solidColorInput.addEventListener("input", () => generateBgFromControls(target));
            solidColorInput.addEventListener("change", () => saveAllThemes(true));
        }
        
        // Gradient color inputs
        const grad1 = document.getElementById(`theme-${target}-bg-grad1`);
        const grad2 = document.getElementById(`theme-${target}-bg-grad2`);
        const angle = document.getElementById(`theme-${target}-bg-angle`);
        
        if (grad1) {
            grad1.addEventListener("input", () => generateBgFromControls(target));
            grad1.addEventListener("change", () => saveAllThemes(true));
        }
        if (grad2) {
            grad2.addEventListener("input", () => generateBgFromControls(target));
            grad2.addEventListener("change", () => saveAllThemes(true));
        }
        if (angle) {
            angle.addEventListener("input", () => {
                document.getElementById(`theme-${target}-bg-angle-val`).textContent = angle.value + "°";
                generateBgFromControls(target);
            });
            angle.addEventListener("change", () => saveAllThemes(true));
        }
        
        // Preset clicks
        const presetItems = document.querySelectorAll(`#bg-editor-preset-${target} .bg-preset-item`);
        presetItems.forEach(item => {
            item.addEventListener("click", async () => {
                presetItems.forEach(i => i.style.outline = "");
                item.style.outline = "3px solid var(--accent)";
                
                const val = item.getAttribute("data-value");
                document.getElementById(`theme-${target}-bg`).value = val;
                updateVisualThemePreview();
                await saveAllThemes(true);
            });
        });
    }

    function generateBgFromControls(target) {
        const activeBtn = document.querySelector(`.bg-mode-btn.active[data-target="${target}"]`);
        const mode = activeBtn ? activeBtn.dataset.mode : "solid";
        let val = "";
        
        if (mode === "solid") {
            val = document.getElementById(`theme-${target}-bg-solid`).value;
        } else if (mode === "gradient") {
            const g1 = document.getElementById(`theme-${target}-bg-grad1`).value;
            const g2 = document.getElementById(`theme-${target}-bg-grad2`).value;
            const angleVal = document.getElementById(`theme-${target}-bg-angle`).value;
            document.getElementById(`theme-${target}-bg-angle-val`).textContent = angleVal + "°";
            val = `linear-gradient(${angleVal}deg, ${g1} 0%, ${g2} 100%)`;
        } else if (mode === "preset") {
            const activePreset = document.querySelector(`#bg-editor-preset-${target} .bg-preset-item[style*="outline"]`);
            if (activePreset) {
                val = activePreset.getAttribute("data-value");
            } else {
                val = document.getElementById(`theme-${target}-bg`).value;
            }
        }
        
        document.getElementById(`theme-${target}-bg`).value = val;
        updateVisualThemePreview();
    }

    // 4. Form Population and Extraction
    function setRadiusSelectValue(selectId, val) {
        const sel = document.getElementById(selectId);
        if (!sel) return;
        const normalized = val || "4px";
        const exists = Array.from(sel.options).some(opt => opt.value === normalized);
        if (!exists) {
            const opt = document.createElement("option");
            opt.value = normalized;
            opt.textContent = `Custom (${normalized})`;
            sel.appendChild(opt);
        }
        sel.value = normalized;
    }

    function populateForm(theme) {
        if (!theme) return;
        const isDefaultPreset = !theme.name || theme.name === "Default";
        document.getElementById("theme-light-accent").value = displayColorForForm(theme.lightAccent, isDefaultPreset, LEGACY_DEFAULT_LIGHT.accent, NEW_DEFAULT_COLORS.light.accent);
        document.getElementById("theme-light-accent2").value = displayColorForForm(theme.lightAccent2, isDefaultPreset, LEGACY_DEFAULT_LIGHT.accent2, NEW_DEFAULT_COLORS.light.accent2);
        document.getElementById("theme-light-accent3").value = displayColorForForm(theme.lightAccent3, isDefaultPreset, LEGACY_DEFAULT_LIGHT.accent3, NEW_DEFAULT_COLORS.light.accent3);
        document.getElementById("theme-light-ink").value = displayColorForForm(theme.lightInk, isDefaultPreset, LEGACY_DEFAULT_LIGHT.ink, NEW_DEFAULT_COLORS.light.ink);
        document.getElementById("theme-light-muted").value = displayColorForForm(theme.lightMuted, isDefaultPreset, LEGACY_DEFAULT_LIGHT.muted, NEW_DEFAULT_COLORS.light.muted);
        const lightCardEl = document.getElementById("theme-light-card");
        if (lightCardEl) lightCardEl.value = displayColorForForm(theme.lightCard, isDefaultPreset, LEGACY_DEFAULT_LIGHT.card, NEW_DEFAULT_COLORS.light.card);
        setRadiusSelectValue("theme-light-radius", theme.lightRadius || theme.btnRadius || "4px");
        parseAndPopulateBg("light", displayColorForForm(theme.lightBg, isDefaultPreset, LEGACY_DEFAULT_LIGHT.bg, NEW_DEFAULT_COLORS.light.bg));

        document.getElementById("theme-dark-accent").value = displayColorForForm(theme.darkAccent, isDefaultPreset, LEGACY_DEFAULT_DARK.accent, NEW_DEFAULT_COLORS.dark.accent);
        document.getElementById("theme-dark-accent2").value = displayColorForForm(theme.darkAccent2, isDefaultPreset, LEGACY_DEFAULT_DARK.accent2, NEW_DEFAULT_COLORS.dark.accent2);
        document.getElementById("theme-dark-accent3").value = displayColorForForm(theme.darkAccent3, isDefaultPreset, LEGACY_DEFAULT_DARK.accent3, NEW_DEFAULT_COLORS.dark.accent3);
        document.getElementById("theme-dark-ink").value = displayColorForForm(theme.darkInk, isDefaultPreset, LEGACY_DEFAULT_DARK.ink, NEW_DEFAULT_COLORS.dark.ink);
        document.getElementById("theme-dark-muted").value = displayColorForForm(theme.darkMuted, isDefaultPreset, LEGACY_DEFAULT_DARK.muted, NEW_DEFAULT_COLORS.dark.muted);
        const darkCardEl = document.getElementById("theme-dark-card");
        if (darkCardEl) darkCardEl.value = displayColorForForm(theme.darkCard, isDefaultPreset, LEGACY_DEFAULT_DARK.card, NEW_DEFAULT_COLORS.dark.card);
        setRadiusSelectValue("theme-dark-radius", theme.darkRadius || theme.btnRadius || "4px");
        parseAndPopulateBg("dark", displayColorForForm(theme.darkBg, isDefaultPreset, LEGACY_DEFAULT_DARK.bg, NEW_DEFAULT_COLORS.dark.bg));
    }

    function saveCurrentPresetFromForm() {
        if (selectedPresetIndex < 0 || selectedPresetIndex >= themes.length) return;
        const lightRadiusVal = document.getElementById("theme-light-radius").value;
        const darkRadiusVal = document.getElementById("theme-dark-radius").value;

        themes[selectedPresetIndex].lightAccent = document.getElementById("theme-light-accent").value;
        themes[selectedPresetIndex].lightAccent2 = document.getElementById("theme-light-accent2").value;
        themes[selectedPresetIndex].lightAccent3 = document.getElementById("theme-light-accent3").value;
        themes[selectedPresetIndex].lightInk = document.getElementById("theme-light-ink").value;
        themes[selectedPresetIndex].lightMuted = document.getElementById("theme-light-muted").value;
        const lightCardEl = document.getElementById("theme-light-card");
        if (lightCardEl) themes[selectedPresetIndex].lightCard = lightCardEl.value;
        themes[selectedPresetIndex].lightBg = document.getElementById("theme-light-bg").value.trim();
        themes[selectedPresetIndex].lightRadius = lightRadiusVal;

        themes[selectedPresetIndex].darkAccent = document.getElementById("theme-dark-accent").value;
        themes[selectedPresetIndex].darkAccent2 = document.getElementById("theme-dark-accent2").value;
        themes[selectedPresetIndex].darkAccent3 = document.getElementById("theme-dark-accent3").value;
        themes[selectedPresetIndex].darkInk = document.getElementById("theme-dark-ink").value;
        themes[selectedPresetIndex].darkMuted = document.getElementById("theme-dark-muted").value;
        const darkCardEl = document.getElementById("theme-dark-card");
        if (darkCardEl) themes[selectedPresetIndex].darkCard = darkCardEl.value;
        themes[selectedPresetIndex].darkBg = document.getElementById("theme-dark-bg").value.trim();
        themes[selectedPresetIndex].darkRadius = darkRadiusVal;
        themes[selectedPresetIndex].btnRadius = darkRadiusVal; // fallback for legacy
    }

    function rebuildPresetDropdown() {
        const selector = document.getElementById("preset-selector");
        if (!selector) return;
        selector.innerHTML = "";
        themes.forEach((t, index) => {
            const opt = document.createElement("option");
            opt.value = index;
            opt.textContent = t.name;
            selector.appendChild(opt);
        });
        selector.value = selectedPresetIndex;
        updateActivePresetLabel();
    }

    function updateActivePresetLabel() {
        const selector = document.getElementById("preset-selector");
        if (selector) {
            selector.value = selectedPresetIndex;
        }
        const nameLabel = document.getElementById("active-preset-name");
        if (nameLabel) {
            nameLabel.textContent = activeThemeName || "None";
        }
    }

    // 5. Live Component Sandbox preview logic
    
    function updateVisualThemePreview() {
        if (!previewBox) return;
        const isDarkPreview = previewBox.classList.contains("theme-dark-preview");
        const radiusVal = isDarkPreview
            ? document.getElementById("theme-dark-radius").value
            : document.getElementById("theme-light-radius").value;
        
        previewBox.style.setProperty('--preview-radius', radiusVal);

        let cardRadius = "16px";
        if (radiusVal === "0px") cardRadius = "0px";
        else if (radiusVal === "6px") cardRadius = "8px";
        else if (radiusVal === "8px") cardRadius = "12px";
        else if (radiusVal === "12px") cardRadius = "16px";
        else if (radiusVal === "999px" || parseInt(radiusVal) >= 999) cardRadius = "20px";
        else {
            const num = parseInt(radiusVal);
            cardRadius = isNaN(num) ? "16px" : Math.min(24, Math.max(0, num)) + "px";
        }
        previewBox.style.setProperty('--preview-card-radius', cardRadius);

        function getContrastColor(hexColor) {
            if (!hexColor || typeof hexColor !== 'string') return '#ffffff';
            const match = hexColor.match(/#(?:[0-9a-fA-F]{3,8})/);
            if (!match) return '#ffffff';
            let hex = match[0].replace('#', '');
            if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
            if (hex.length >= 6) {
                const r = parseInt(hex.substring(0, 2), 16);
                const g = parseInt(hex.substring(2, 4), 16);
                const b = parseInt(hex.substring(4, 6), 16);
                const yiq = (r * 299 + g * 587 + b * 114) / 1000;
                return yiq >= 165 ? '#09090b' : '#ffffff';
            }
            return '#ffffff';
        }

        if (isDarkPreview) {
            const bg = document.getElementById("theme-dark-bg").value.trim() || NEW_DEFAULT_COLORS.dark.bg;
            const accent = document.getElementById("theme-dark-accent").value;
            const accent2 = document.getElementById("theme-dark-accent2").value;
            const accent3 = document.getElementById("theme-dark-accent3").value;
            const ink = document.getElementById("theme-dark-ink").value;
            const muted = document.getElementById("theme-dark-muted").value;
            const cardBg = document.getElementById("theme-dark-card") ? document.getElementById("theme-dark-card").value : NEW_DEFAULT_COLORS.dark.card;
            
            previewBox.style.background = bg;
            previewBox.style.setProperty('--preview-accent', accent);
            previewBox.style.setProperty('--preview-on-accent', getContrastColor(accent));
            previewBox.style.setProperty('--preview-accent2', accent2);
            previewBox.style.setProperty('--preview-accent3', accent3);
            previewBox.style.setProperty('--preview-ink', ink);
            previewBox.style.setProperty('--preview-muted', muted);
            previewBox.style.setProperty('--preview-card-bg', cardBg);
            previewBox.style.setProperty('--preview-card-border', 'rgba(255, 255, 255, 0.12)');
        } else {
            const bg = document.getElementById("theme-light-bg").value.trim() || NEW_DEFAULT_COLORS.light.bg;
            const accent = document.getElementById("theme-light-accent").value;
            const accent2 = document.getElementById("theme-light-accent2").value;
            const accent3 = document.getElementById("theme-light-accent3").value;
            const ink = document.getElementById("theme-light-ink").value;
            const muted = document.getElementById("theme-light-muted").value;
            const cardBg = document.getElementById("theme-light-card") ? document.getElementById("theme-light-card").value : "#ffffff";
            
            previewBox.style.background = bg;
            previewBox.style.setProperty('--preview-accent', accent);
            previewBox.style.setProperty('--preview-on-accent', getContrastColor(accent));
            previewBox.style.setProperty('--preview-accent2', accent2);
            previewBox.style.setProperty('--preview-accent3', accent3);
            previewBox.style.setProperty('--preview-ink', ink);
            previewBox.style.setProperty('--preview-muted', muted);
            previewBox.style.setProperty('--preview-card-bg', cardBg);
            previewBox.style.setProperty('--preview-card-border', 'rgba(0, 0, 0, 0.1)');
        }
    }

    // 6. Wire Events
    const presetSelector = document.getElementById("preset-selector");
    if (presetSelector) {
        presetSelector.addEventListener("change", async () => {
            saveCurrentPresetFromForm();
            selectedPresetIndex = parseInt(presetSelector.value);
            populateForm(themes[selectedPresetIndex]);
            activeThemeName = themes[selectedPresetIndex].name;
            updateActivePresetLabel();
            updateVisualThemePreview();
            await saveAllThemes(true);
        });
    }

    const themeInputs = [
        "theme-light-accent", "theme-light-accent2", "theme-light-accent3", "theme-light-ink", "theme-light-muted", "theme-light-card",
        "theme-dark-accent", "theme-dark-accent2", "theme-dark-accent3", "theme-dark-ink", "theme-dark-muted", "theme-dark-card"
    ];
    themeInputs.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener("input", updateVisualThemePreview);
            el.addEventListener("change", () => saveAllThemes(true));
        }
    });

    // Independent radius controls between light & dark
    const lightRadius = document.getElementById("theme-light-radius");
    const darkRadius = document.getElementById("theme-dark-radius");
    if (lightRadius) {
        lightRadius.addEventListener("change", () => {
            updateVisualThemePreview();
            saveAllThemes(true);
        });
    }
    if (darkRadius) {
        darkRadius.addEventListener("change", () => {
            updateVisualThemePreview();
            saveAllThemes(true);
        });
    }

    const togglePreviewModeBtn = document.getElementById("preview-toggle-mode");
    if (togglePreviewModeBtn && previewBox) {
        const isBodyDark = document.body.classList.contains("theme-dark");
        previewBox.classList.toggle("theme-dark-preview", isBodyDark);
        
        togglePreviewModeBtn.addEventListener("click", () => {
            previewBox.classList.toggle("theme-dark-preview");
            updateVisualThemePreview();
        });
    }

    // Preset Buttons
    const btnCreate = document.getElementById("btn-create-preset");
    if (btnCreate) {
        btnCreate.addEventListener("click", async () => {
            saveCurrentPresetFromForm();
            const name = prompt("Enter a name for the new theme preset:");
            if (!name || !name.trim()) return;
            const cleaned = name.trim();
            if (themes.some(t => t.name.toLowerCase() === cleaned.toLowerCase())) {
                Obsidianscout.showToast("A preset with that name already exists.", "error");
                return;
            }
            // Clone currently selected theme
            const cloned = { ...themes[selectedPresetIndex], name: cleaned };
            themes.push(cloned);
            selectedPresetIndex = themes.length - 1;
            activeThemeName = cleaned;
            rebuildPresetDropdown();
            populateForm(themes[selectedPresetIndex]);
            updateVisualThemePreview();
            await saveAllThemes(true);
            Obsidianscout.showToast(`Preset "${cleaned}" created and set active.`, "success");
        });
    }

    const btnRename = document.getElementById("btn-rename-preset");
    if (btnRename) {
        btnRename.addEventListener("click", async () => {
            const current = themes[selectedPresetIndex];
            const name = prompt("Enter a new name for the selected theme preset:", current.name);
            if (!name || !name.trim()) return;
            const cleaned = name.trim();
            if (cleaned === current.name) return;
            if (themes.some(t => t.name.toLowerCase() === cleaned.toLowerCase())) {
                Obsidianscout.showToast("A preset with that name already exists.", "error");
                return;
            }
            const oldName = current.name;
            if (activeThemeName === oldName) {
                activeThemeName = cleaned;
            }
            current.name = cleaned;
            rebuildPresetDropdown();
            await saveAllThemes(true);
            Obsidianscout.showToast(`Preset renamed to "${cleaned}".`, "info");
        });
    }

    const btnDelete = document.getElementById("btn-delete-preset");
    if (btnDelete) {
        btnDelete.addEventListener("click", async () => {
            if (themes.length <= 1) {
                Obsidianscout.showToast("You must keep at least one theme preset.", "error");
                return;
            }
            const current = themes[selectedPresetIndex];
            if (!confirm(`Are you sure you want to delete the preset "${current.name}"?`)) return;

            themes.splice(selectedPresetIndex, 1);
            if (activeThemeName === current.name) {
                activeThemeName = themes[0].name;
            }
            selectedPresetIndex = 0;
            rebuildPresetDropdown();
            populateForm(themes[selectedPresetIndex]);
            updateVisualThemePreview();
            await saveAllThemes(true);
            Obsidianscout.showToast("Preset deleted.", "info");
        });
    }

    // Save All Logic (with Mutex Concurrency Queue)
    async function saveAllThemes(silent = false) {
        if (isSaving) {
            pendingSave = true;
            return;
        }
        isSaving = true;

        do {
            pendingSave = false;
            saveCurrentPresetFromForm();
            loadedSettings.themes = themes;
            loadedSettings.activeThemeName = activeThemeName;

            const activeTheme = themes.find(t => t.name === activeThemeName) || themes[0];
            loadedSettings.theme = activeTheme;

            try {
                await Obsidianscout.request("/api/settings", {
                    method: "PUT",
                    json: loadedSettings,
                    ...(silent ? {} : { button: document.getElementById("theme-save-all") })
                });
                
                if (activeTheme) {
                    Obsidianscout.safeSetItem("obsidian-custom-theme-config", JSON.stringify(activeTheme));
                    if (window.Obsidianscout && typeof Obsidianscout.initTheme === "function") {
                        Obsidianscout.initTheme();
                    }
                }
                
                if (!silent && !pendingSave) {
                    Obsidianscout.showToast("Theme configurations saved successfully. Reloading...", "success");
                    setTimeout(() => {
                        window.location.reload();
                    }, 1000);
                }

            } catch (error) {
                if (!silent) {
                    Obsidianscout.showToast(error.message || "Failed to save theme settings", "error");
                }
            }
        } while (pendingSave);

        isSaving = false;
    }

    // Bind save buttons
    const saveAllBtn = document.getElementById("theme-save-all");
    if (saveAllBtn) {
        saveAllBtn.addEventListener("click", () => saveAllThemes(false));
    }

    // Reset button
    const resetBtn = document.getElementById("theme-reset");
    if (resetBtn) {
        resetBtn.addEventListener("click", () => {
            document.getElementById("theme-light-accent").value = "#5b4ec7";
            document.getElementById("theme-light-accent2").value = "#7065a2";
            document.getElementById("theme-light-accent3").value = "#7d71dc";
            document.getElementById("theme-light-ink").value = "#1b1a17";
            document.getElementById("theme-light-muted").value = "#6e6b64";
            if (document.getElementById("theme-light-card")) document.getElementById("theme-light-card").value = "#ffffff";
            setRadiusSelectValue("theme-light-radius", "4px");
            parseAndPopulateBg("light", NEW_DEFAULT_COLORS.light.bg);

            document.getElementById("theme-dark-accent").value = "#7065a2";
            document.getElementById("theme-dark-accent2").value = "#968cc9";
            document.getElementById("theme-dark-accent3").value = "#b4acdc";
            document.getElementById("theme-dark-ink").value = "#f2f1f6";
            document.getElementById("theme-dark-muted").value = "#b5b3c2";
            if (document.getElementById("theme-dark-card")) document.getElementById("theme-dark-card").value = "#2b2c32";
            setRadiusSelectValue("theme-dark-radius", "4px");
            parseAndPopulateBg("dark", NEW_DEFAULT_COLORS.dark.bg);
            
            updateVisualThemePreview();
            Obsidianscout.showToast("Selected preset values reset in form. Click Save to persist.", "info");
        });
    }

    // Initialize Background editor tab handlers
    setupBgEventListeners("light");
    setupBgEventListeners("dark");
});
