function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}

document.addEventListener("DOMContentLoaded", async () => {
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) {
        return;
    }

    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();

    // DOM references declared in outer scope so they can be re-bound and accessed by helper functions
    let editor, saveButton, exportButton, importInput;
    let btnVisual, btnRaw, containerVisual, containerRaw;
    let btnCanvas, containerCanvas, canvasEditor = null;
    let configTitleInput, configVersionInput, btnAddField, visualFieldsList, configModeButtons;
    let adminPanelWrapper = null;
    let adminPanel = null;
    let originalAdminPanelHTML = "";
    let loadedSettings = null;

    const isUserAdmin = Obsidianscout.canUseAdminPage(me.role, "admin-settings");
    const isUserSuperAdmin = Obsidianscout.isSuperAdmin(me.role);
    if (!isUserAdmin) {
        document.getElementById("admin-locked").classList.remove("hidden");
        document.getElementById("admin-panel").classList.add("hidden");
        return;
    }

    const configModes = {
        game: {
            apiPath: "/api/config",
            defaultTitle: "ObsidianScout",
            exportName: "scouting-config.json"
        },
        pit: {
            apiPath: "/api/pit-config",
            defaultTitle: "ObsidianScout Pit Scouting",
            exportName: "pit-scouting-config.json"
        },
        qual: {
            apiPath: "/api/qual-config",
            defaultTitle: "ObsidianScout Qualitative Scouting",
            exportName: "qualitative-scouting-config.json"
        }
    };

    // Local configuration state
    let activeConfigKind = "game";
    let currentConfig = { version: 1, title: "ObsidianScout", fields: [], analytics: [] };

    // Live editing (see /js/services/config-collab.js): edits sync with everyone else editing this form.
    const Collab = window.ObsidianscoutConfigCollab || null;
    const RESERVED_FIELD_IDS = new Set(["eventKey", "matchKey", "matchNumber", "targetTeamNumber"]);
    let collab = null;
    let collabStatusBar = null;
    let viewKeys = [];          // live-editing key of each entry in currentConfig.fields
    let rawBase = null;         // the view the raw JSON text was last synced from
    let rawStale = false;       // others changed the config while the raw JSON editor had focus

    function supportsPointsConfig() {
        return activeConfigKind === "game";
    }

    function supportsPhasesConfig() {
        return activeConfigKind === "game";
    }

    const configurablePages = [
        { id: "dashboard", label: "Dashboard" },
        { id: "my-assignments", label: "My Assignments" },
        { id: "event-info", label: "Event Info" },
        { id: "assignments", label: "Scouting Assignments (Admin)" },
        { id: "scout", label: "Scout" },
        { id: "pit-scout", label: "Pit Scout" },
        { id: "qual-scout", label: "Qual Scout" },
        { id: "prescout", label: "Pre-Scout" },
        { id: "qr-scanner", label: "QR Scanner" },
        { id: "scout-history", label: "Scout History" },
        { id: "all-data", label: "All Data" },
        { id: "match-data", label: "Match Data" },
        { id: "qual-data", label: "Qual Data" },
        { id: "pit-data", label: "Pit Data" },
        { id: "analytics", label: "Analytics" },
        { id: "compare", label: "Compare Teams" },
        { id: "custom-analytics", label: "Custom Analytics" },
        { id: "data-validation", label: "Data Validation" },
        { id: "graphs", label: "Graphs" },
        { id: "events", label: "Events" },
        { id: "teams", label: "Teams" },
        { id: "rankings", label: "Rankings" },
        { id: "projected-rankings", label: "Projected Rankings" },
        { id: "qual-rankings", label: "Qual Rankings" },
        { id: "matches", label: "Matches" },
        { id: "predictor", label: "Predictor" },
        { id: "event-predictor", label: "Event Predictor" },
        { id: "alliances", label: "Alliances" },
        { id: "alliance-selection", label: "Alliance Selection" },
        { id: "playoff-bracket", label: "Playoff Bracket" },
        { id: "pick-list", label: "Pick List" },
        { id: "match-briefing", label: "Match Briefing" },
        { id: "match-planning", label: "Match Planning" },
        { id: "chat", label: "Chat" },
        { id: "backup", label: "Data Sharing" },
        { id: "shared-links", label: "Shared Links" },
        { id: "docs", label: "Docs" },
        { id: "contact", label: "Contact" },
        { id: "admin-settings", label: "Admin Settings" },
        { id: "users", label: "Users" },
        { id: "scouter-report", label: "Scout Report" },
        { id: "banners", label: "Banners" }
    ];

    function renderPermissionsCheckboxes(scoutPages, analyticsPages, adminPages) {
        const scoutList = document.getElementById("scout-pages-list");
        const analyticsList = document.getElementById("analytics-pages-list");
        const adminList = document.getElementById("admin-pages-list");
        if (!scoutList || !analyticsList || !adminList) return;

        scoutList.innerHTML = "";
        analyticsList.innerHTML = "";
        adminList.innerHTML = "";

        configurablePages.forEach((page) => {
            // Determine checkbox states for Scout
            const isScoutDisabled = page.id === "dashboard" || page.id === "my-assignments" || ["admin-settings", "users", "scouter-report", "banners", "assignments"].includes(page.id);
            const isScoutChecked = (page.id === "dashboard" || page.id === "my-assignments") ? true : scoutPages.includes(page.id) && !isScoutDisabled;

            // Scout Checkbox
            const scoutLabel = document.createElement("label");
            scoutLabel.style.display = "flex";
            scoutLabel.style.alignItems = "center";
            scoutLabel.style.gap = "8px";
            scoutLabel.style.cursor = isScoutDisabled ? "not-allowed" : "pointer";
            if (isScoutDisabled) scoutLabel.style.opacity = "0.6";

            const scoutInput = document.createElement("input");
            scoutInput.type = "checkbox";
            scoutInput.id = `scout-page-${page.id}`;
            scoutInput.checked = isScoutChecked;
            if (isScoutDisabled) scoutInput.disabled = true;
            scoutLabel.appendChild(scoutInput);
            scoutLabel.appendChild(document.createTextNode(page.label));
            scoutList.appendChild(scoutLabel);

            // Determine checkbox states for Analytics
            const isAnalyticsDisabled = page.id === "dashboard" || page.id === "my-assignments" || ["admin-settings", "users", "scouter-report", "banners", "assignments"].includes(page.id);
            const isAnalyticsChecked = (page.id === "dashboard" || page.id === "my-assignments") ? true : analyticsPages.includes(page.id) && !isAnalyticsDisabled;

            // Analytics Checkbox
            const analyticsLabel = document.createElement("label");
            analyticsLabel.style.display = "flex";
            analyticsLabel.style.alignItems = "center";
            analyticsLabel.style.gap = "8px";
            analyticsLabel.style.cursor = isAnalyticsDisabled ? "not-allowed" : "pointer";
            if (isAnalyticsDisabled) analyticsLabel.style.opacity = "0.6";

            const analyticsInput = document.createElement("input");
            analyticsInput.type = "checkbox";
            analyticsInput.id = `analytics-page-${page.id}`;
            analyticsInput.checked = isAnalyticsChecked;
            if (isAnalyticsDisabled) analyticsInput.disabled = true;
            analyticsLabel.appendChild(analyticsInput);
            analyticsLabel.appendChild(document.createTextNode(page.label));
            analyticsList.appendChild(analyticsLabel);

            // Determine checkbox states for Admin
            const isAdminDisabled = page.id === "dashboard" || page.id === "admin-settings" || page.id === "assignments" || page.id === "my-assignments";
            const isAdminChecked = isAdminDisabled ? true : (adminPages.includes(page.id) || page.id === "assignments" || page.id === "my-assignments");

            // Admin Checkbox
            const adminLabel = document.createElement("label");
            adminLabel.style.display = "flex";
            adminLabel.style.alignItems = "center";
            adminLabel.style.gap = "8px";
            adminLabel.style.cursor = isAdminDisabled ? "not-allowed" : "pointer";
            if (isAdminDisabled) adminLabel.style.opacity = "0.6";

            const adminInput = document.createElement("input");
            adminInput.type = "checkbox";
            adminInput.id = `admin-page-${page.id}`;
            adminInput.checked = isAdminChecked;
            if (isAdminDisabled) adminInput.disabled = true;
            adminLabel.appendChild(adminInput);
            adminLabel.appendChild(document.createTextNode(page.label));
            adminList.appendChild(adminLabel);
        });
    }

    adminPanel = document.getElementById("admin-panel");
    if (adminPanel) {
        const siblings = Array.from(adminPanel.children).filter(child => child.tagName !== "H1");
        adminPanelWrapper = document.createElement("div");
        adminPanelWrapper.id = "settings-wrapper";
        siblings.forEach(child => adminPanelWrapper.appendChild(child));
        adminPanel.appendChild(adminPanelWrapper);
        originalAdminPanelHTML = adminPanelWrapper.innerHTML;
        await loadSettingsPageData();
    }

    async function loadSettingsPageData() {
        if (!adminPanelWrapper) return;
        Obsidianscout.showLoadingSpinner(adminPanelWrapper, "Loading settings...");

        try {
            const mode = configModes[activeConfigKind];
            const [configResponse, settingsResponse, emailResponse, cloudflaredResponse] = await Promise.all([
                Obsidianscout.request(mode.apiPath + "?local=true"),
                Obsidianscout.request("/api/settings?local=true"),
                isUserSuperAdmin ? Obsidianscout.request("/api/admin/email-settings").catch(err => { console.warn("Failed to load email settings:", err); return null; }) : Promise.resolve(null),
                isUserSuperAdmin ? Obsidianscout.request("/api/admin/cloudflared").catch(err => { console.warn("Failed to load cloudflared settings:", err); return null; }) : Promise.resolve(null)
            ]);

            adminPanelWrapper.innerHTML = originalAdminPanelHTML;
            // Panels with a script of their own (admin-agent-settings.js) were just emptied.
            document.dispatchEvent(new CustomEvent("obsidianscout:settings-panel-built"));

            // Re-query elements
            editor = document.getElementById("config-editor");
            saveButton = document.getElementById("config-save");
            exportButton = document.getElementById("config-export");
            importInput = document.getElementById("config-import");

            btnVisual = document.getElementById("btn-visual-editor");
            btnRaw = document.getElementById("btn-raw-editor");
            containerVisual = document.getElementById("visual-editor-container");
            containerRaw = document.getElementById("raw-editor-container");
            btnCanvas = document.getElementById("btn-canvas-editor");
            containerCanvas = document.getElementById("canvas-editor-container");
            configTitleInput = document.getElementById("config-title");
            configVersionInput = document.getElementById("config-version");
            btnAddField = document.getElementById("btn-add-field");
            visualFieldsList = document.getElementById("visual-fields-list");
            configModeButtons = document.querySelectorAll("[data-config-kind]");
            wireLiveEditing();

            // Sub-tab switching logic
            if (btnVisual && btnRaw && containerVisual && containerRaw) {
                btnVisual.addEventListener("click", () => {
                    const text = editor.value.trim();
                    if (!isValidJson(text)) {
                        Obsidianscout.showToast("Raw JSON is invalid. Fix syntax errors before switching to Visual Editor.", "error");
                        return;
                    }

                    try {
                        if (collab) {
                            commitRawEditor();
                            applyView(collab.lastView);
                        } else {
                            currentConfig = JSON.parse(text);
                            if (!currentConfig.fields) currentConfig.fields = [];
                            if (!currentConfig.analytics) currentConfig.analytics = [];
                        }

                        configTitleInput.value = currentConfig.title || "";
                        configVersionInput.value = currentConfig.version || 1;

                        renderVisualFields();

                        btnRaw.classList.remove("active");
                        btnVisual.classList.add("active");
                        containerRaw.classList.add("hidden");
                        containerVisual.classList.remove("hidden");
                        hideCanvasEditor();
                    } catch (err) {
                        Obsidianscout.showToast("Failed to parse config properties", "error");
                    }
                });
                
                btnRaw.addEventListener("click", () => {
                    updateRawFromVisual();
                    btnVisual.classList.remove("active");
                    btnRaw.classList.add("active");
                    containerVisual.classList.add("hidden");
                    containerRaw.classList.remove("hidden");
                    hideCanvasEditor();
                });
            }

            // Canvas layout editor (match form only): places field widgets, tap buttons and images on a canvas.
            if (btnCanvas && containerCanvas && btnVisual && containerRaw) {
                btnCanvas.addEventListener("click", () => {
                    if (!containerRaw.classList.contains("hidden")) {
                        btnVisual.click(); // applies the raw JSON first, or refuses if it doesn't parse
                        if (containerVisual.classList.contains("hidden")) return;
                    }
                    btnVisual.classList.remove("active");
                    btnRaw.classList.remove("active");
                    btnCanvas.classList.add("active");
                    containerVisual.classList.add("hidden");
                    containerRaw.classList.add("hidden");
                    containerCanvas.classList.remove("hidden");
                    renderCanvasTab();
                    loadSeasonCanvas().then(() => {
                        if (!containerCanvas.classList.contains("hidden")) renderCanvasTab();
                    });
                });
            }

            if (configTitleInput) {
                configTitleInput.addEventListener("input", updateRawFromVisual);
            }
            if (configVersionInput) {
                configVersionInput.addEventListener("input", updateRawFromVisual);
            }
            const roleCheckbox = document.getElementById("config-enable-role-collection");
            if (roleCheckbox) {
                roleCheckbox.addEventListener("change", () => {
                    currentConfig.enableRobotRoleCollection = roleCheckbox.checked;
                    updateRawFromVisual();
                });
            }

            if (btnAddField) {
                btnAddField.addEventListener("click", addField);
            }
            const btnAddSection = document.getElementById("btn-add-section");
            if (btnAddSection) {
                btnAddSection.addEventListener("click", addSectionHeader);
            }

            configModeButtons.forEach((button) => {
                button.addEventListener("click", async () => {
                    const nextKind = button.dataset.configKind;
                    if (!nextKind || nextKind === activeConfigKind || !configModes[nextKind]) {
                        return;
                    }
                    if (collab) {
                        collab.close();
                        collab = null;
                    }
                    activeConfigKind = nextKind;
                    updateConfigModeButtons();
                    await loadActiveConfig();
                });
            });

            updateConfigModeButtons();
            wireTabs();
            if (window.ObsidianscoutAdminSlack) {
                window.ObsidianscoutAdminSlack.mount(document.getElementById("slack-integration-root"));
            }

            // Populate configs
            currentConfig = normalizeConfig(configResponse, mode.defaultTitle);
            editor.value = JSON.stringify(currentConfig, null, 2);
            if (configTitleInput) {
                configTitleInput.value = currentConfig.title || "";
            }
            if (configVersionInput) {
                configVersionInput.value = currentConfig.version || 1;
            }
            renderVisualFields();
            showVisualEditor();
            startLiveEditing(configResponse);
            await updateDefaultPresetsDropdown();

            // Helper functions to safely assign values/checked states
            const setVal = (id, val) => {
                const el = document.getElementById(id);
                if (el) el.value = val;
            };
            const setChecked = (id, val) => {
                const el = document.getElementById(id);
                if (el) el.checked = val;
            };
            const getVal = (id, fallback = "") => {
                const el = document.getElementById(id);
                return el ? el.value : fallback;
            };
            const getChecked = (id) => {
                const el = document.getElementById(id);
                return el ? el.checked : false;
            };
            // Roles new users may pick on the create-account page. Missing/undefined means the default: all roles.
            const ALL_SELF_REGISTER_ROLES = ["ADMIN", "ANALYTICS", "SCOUT"];
            const setSelfRegisterRoles = (roles) => {
                const allowed = Array.isArray(roles) ? roles : ALL_SELF_REGISTER_ROLES;
                document.querySelectorAll(".self-register-role").forEach(cb => {
                    cb.checked = allowed.includes(cb.value);
                });
            };
            const getSelfRegisterRoles = () =>
                Array.from(document.querySelectorAll(".self-register-role"))
                    .filter(cb => cb.checked)
                    .map(cb => cb.value);
            // Role choices only matter while registration is unlocked.
            const syncSelfRegisterRolesEnabled = () => {
                const locked = getChecked("settings-lock-registration");
                const group = document.getElementById("settings-self-register-roles");
                if (group) group.style.opacity = locked ? "0.5" : "1";
                document.querySelectorAll(".self-register-role").forEach(cb => { cb.disabled = locked; });
            };

            // The notes option and public page link only matter while public data is on.
            const syncDataPublicEnabled = () => {
                const isPublic = getChecked("settings-data-public");
                const extra = document.getElementById("settings-data-public-extra");
                if (extra) extra.style.opacity = isPublic ? "1" : "0.5";
                const notes = document.getElementById("settings-data-public-notes");
                if (notes) notes.disabled = !isPublic;
                const link = document.getElementById("settings-data-public-link");
                if (link) {
                    link.href = `/public-data?team=${encodeURIComponent(me.teamNumber)}`;
                    link.classList.toggle("hidden", !(isPublic && loadedSettings && loadedSettings.dataPublic === true));
                }
            };

            // Recency bias: mirrors RecencyBiasSettings on the server (defaults and clamping included).
            const RECENCY_DEFAULTS = { enabled: false, mode: "exponential", halfLifeMatches: 4, windowSize: 6, minMatches: 4, prescoutWeight: 0.5 };
            const clampNum = (value, min, max, fallback) => {
                const n = Number(value);
                return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
            };
            const getRecencyBias = () => ({
                enabled: getChecked("settings-recency-enabled"),
                mode: getVal("settings-recency-mode") === "lastN" ? "lastN" : "exponential",
                halfLifeMatches: clampNum(getVal("settings-recency-halflife"), 1, 20, RECENCY_DEFAULTS.halfLifeMatches),
                windowSize: Math.round(clampNum(getVal("settings-recency-window"), 1, 30, RECENCY_DEFAULTS.windowSize)),
                minMatches: Math.round(clampNum(getVal("settings-recency-min"), 1, 15, RECENCY_DEFAULTS.minMatches)),
                prescoutWeight: clampNum(getVal("settings-recency-prescout"), 0, 1, RECENCY_DEFAULTS.prescoutWeight)
            });
            const syncRecencyControls = () => {
                const r = getRecencyBias();
                const options = document.getElementById("settings-recency-options");
                if (options) options.style.opacity = r.enabled ? "1" : "0.5";
                const halfLifeField = document.getElementById("settings-recency-halflife-field");
                const windowField = document.getElementById("settings-recency-window-field");
                if (halfLifeField) halfLifeField.style.display = r.mode === "exponential" ? "" : "none";
                if (windowField) windowField.style.display = r.mode === "lastN" ? "" : "none";
                const preview = document.getElementById("settings-recency-preview");
                if (preview) {
                    const weights = Array.from({ length: 8 }, (_, age) =>
                        r.mode === "lastN" ? (age < r.windowSize ? 1 : 0) : Math.pow(0.5, age / r.halfLifeMatches));
                    // The page translator tags leaf text matching an English string and later re-applies it,
                    // which would overwrite the live weights; this text is translated here instead.
                    preview.removeAttribute("data-i18n");
                    preview.textContent = r.enabled
                        ? t("config.recency_preview", "Weights from newest to oldest match: {weights}…")
                            .replace("{weights}", weights.map(w => w.toFixed(2)).join(", "))
                        : t("config.recency_preview_off", "Off: every scouted match counts equally.");
                }
            };
            window.addEventListener("obsidianscout:languagechange", syncRecencyControls);
            const setRecencyBias = (saved) => {
                const r = { ...RECENCY_DEFAULTS, ...(saved || {}) };
                setChecked("settings-recency-enabled", r.enabled);
                setVal("settings-recency-mode", r.mode);
                setVal("settings-recency-halflife", r.halfLifeMatches);
                setVal("settings-recency-window", r.windowSize);
                setVal("settings-recency-min", r.minMatches);
                setVal("settings-recency-prescout", r.prescoutWeight);
                syncRecencyControls();
            };
            ["settings-recency-enabled", "settings-recency-mode", "settings-recency-halflife", "settings-recency-window"].forEach(id => {
                const el = document.getElementById(id);
                if (el) {
                    el.addEventListener("input", syncRecencyControls);
                    el.addEventListener("change", syncRecencyControls);
                }
            });

            // Populate settings
            loadedSettings = settingsResponse.settings;
            setVal("settings-year", loadedSettings.year);
            setVal("settings-event-code", loadedSettings.eventCode || "");
            setVal("settings-alternate-event-code", loadedSettings.alternateEventCode || "");
            if (window.ObsidianEventPicker) {
                window.ObsidianEventPicker.attach({
                    yearInput: document.getElementById("settings-year"),
                    codeInput: document.getElementById("settings-event-code"),
                    altInput: document.getElementById("settings-alternate-event-code")
                });
            }
            setVal("settings-timezone", loadedSettings.timezone || "UTC");
            setVal("settings-statbotics-url", loadedSettings.statboticsBaseUrl || "https://api.statbotics.io");
            setVal("settings-match13-url", loadedSettings.match13BaseUrl || "https://actions.match13.com");
            setChecked("settings-epa", loadedSettings.useStatboticsEpa);
            setChecked("settings-xP", loadedSettings.useMatch13xP ?? loadedSettings.useMatch13Exp);
            setChecked("settings-opr", loadedSettings.useTbaOpr);
            setRecencyBias(loadedSettings.recencyBias);
            setChecked("settings-chat", loadedSettings.chatEnabled);
            setChecked("settings-match-predictions", loadedSettings.matchPredictionsEnabled === true);
            setChecked("settings-own-accuracy", loadedSettings.scoutsSeeOwnAccuracy !== false);
            setChecked("settings-device-status", loadedSettings.showScoutDeviceStatus === true);
            // #42: the options are filled from the match form by fillDefenseFieldOptions(); remember the saved choice.
            ["settings-defense-played", "settings-defended"].forEach((id, i) => {
                const el = document.getElementById(id);
                if (el) { el.dataset.value = (i === 0 ? loadedSettings.defensePlayedField : loadedSettings.defendedField) || ""; el.value = el.dataset.value; }
            });
            fillDefenseFieldOptions();
            setChecked("settings-data-public", loadedSettings.dataPublic === true);
            setChecked("settings-data-public-notes", loadedSettings.dataPublicIncludeNotes === true);
            syncDataPublicEnabled();
            const dataPublicToggle = document.getElementById("settings-data-public");
            if (dataPublicToggle) {
                dataPublicToggle.addEventListener("change", async () => {
                    // Turning sharing on publishes the team's data to anyone, so make the admin confirm it.
                    if (dataPublicToggle.checked && !await window.Obsidianscout.confirmDialog(t("config.make_data_public_confirm",
                        "Make your team's scouting data public?\n\nAnyone, without signing in, will be able to browse and analyze your match, pit and qualitative entries on the Public Data page. Scout names stay hidden. You can uncheck this at any time to hide it again."))) {
                        dataPublicToggle.checked = false;
                    }
                    syncDataPublicEnabled();
                });
            }
            setChecked("settings-lock-registration", loadedSettings.registrationLocked || false);
            setSelfRegisterRoles(loadedSettings.selfRegisterRoles);
            syncSelfRegisterRolesEnabled();
            const lockRegistrationToggle = document.getElementById("settings-lock-registration");
            if (lockRegistrationToggle) lockRegistrationToggle.addEventListener("change", syncSelfRegisterRolesEnabled);

            const isFtc = me.program === "FTC";
            const yearNote = document.getElementById("settings-year-note");
            if (yearNote) {
                yearNote.style.display = isFtc ? "block" : "none";
            }

            const tbaCard = document.getElementById("settings-tba-card");
            const tbaHeading = document.getElementById("settings-tba-heading") || document.querySelector('h3[data-i18n="config.the_blue_alliance"]');
            const tbaLabel = document.getElementById("settings-tba-label");
            const tbaField = document.getElementById("settings-tba-field");
            const tbaNotice = document.getElementById("settings-tba-notice");
            const tbaTestBtnEl = document.getElementById("settings-tba-test");

            const firstHeading = document.getElementById("settings-first-heading") || document.querySelector('h3[data-i18n="config.first_api"]');

            if (isFtc) {
                if (tbaCard) tbaCard.style.display = "";
                if (tbaHeading) tbaHeading.textContent = "FTC Scout";
                if (tbaField) tbaField.style.display = "none";
                if (tbaNotice) tbaNotice.style.display = "block";
                if (tbaTestBtnEl) tbaTestBtnEl.textContent = "Test FTC Scout API";

                if (firstHeading) firstHeading.textContent = "FIRST FTC API";

                const epaCheckbox = document.getElementById("settings-epa");
                if (epaCheckbox && epaCheckbox.parentElement) {
                    epaCheckbox.parentElement.style.display = "none";
                }
                const xPCheckbox = document.getElementById("settings-xP");
                if (xPCheckbox && xPCheckbox.parentElement) {
                    xPCheckbox.parentElement.style.display = "none";
                }
                const oprCheckbox = document.getElementById("settings-opr");
                if (oprCheckbox && oprCheckbox.parentElement) {
                    const textNode = Array.from(oprCheckbox.parentElement.childNodes).find(n => n.nodeType === Node.TEXT_NODE);
                    if (textNode) {
                        textNode.textContent = " Use FTC Scout OPR";
                    }
                }
                const statboticsCard = document.getElementById("settings-statbotics-card");
                if (statboticsCard) {
                    statboticsCard.style.display = "none";
                }
                const match13Card = document.getElementById("settings-match13-card");
                if (match13Card) {
                    match13Card.style.display = "none";
                }
            } else {
                if (tbaCard) tbaCard.style.display = "";
                if (tbaHeading) tbaHeading.textContent = "The Blue Alliance";
                if (tbaLabel) tbaLabel.textContent = "TBA key";
                if (tbaField) tbaField.style.display = "";
                if (tbaNotice) tbaNotice.style.display = "none";
                if (tbaTestBtnEl) tbaTestBtnEl.textContent = "Test Connection";

                if (firstHeading) firstHeading.textContent = "FIRST API";

                // Statbotics can be switched off server-wide (feature flag "statbotics"); the saved choice is kept.
                const statboticsOn = !Obsidianscout.hasFeature || Obsidianscout.hasFeature("statbotics");
                const epaCheckbox = document.getElementById("settings-epa");
                if (epaCheckbox && epaCheckbox.parentElement) {
                    epaCheckbox.parentElement.style.display = statboticsOn ? "" : "none";
                }
                const xPCheckbox = document.getElementById("settings-xP");
                if (xPCheckbox && xPCheckbox.parentElement) {
                    xPCheckbox.parentElement.style.display = "";
                }
                const oprCheckbox = document.getElementById("settings-opr");
                if (oprCheckbox && oprCheckbox.parentElement) {
                    const textNode = Array.from(oprCheckbox.parentElement.childNodes).find(n => n.nodeType === Node.TEXT_NODE);
                    if (textNode) {
                        textNode.textContent = " Use TBA OPR";
                    }
                }
                const statboticsCard = document.getElementById("settings-statbotics-card");
                if (statboticsCard) {
                    statboticsCard.style.display = statboticsOn ? "" : "none";
                }
                const match13Card = document.getElementById("settings-match13-card");
                if (match13Card) {
                    match13Card.style.display = "";
                }
            }

            if (loadedSettings.apiKeys) {
                setVal("settings-tba-key", loadedSettings.apiKeys.tbaKey || "");
                setVal("settings-first-user", loadedSettings.apiKeys.firstUsername || "");
                setVal("settings-first-key", loadedSettings.apiKeys.firstKey || "");
                setVal("settings-match13-key", loadedSettings.apiKeys.match13Key || "");
            }

            // "Using a shared key" notes: shown under a source the team has no key of its own for, when a
            // superadmin has set up a shared one.
            const sharedKeySources = new Set(loadedSettings.sharedKeySources || []);
            const updateSharedKeyNotices = () => {
                const ownKey = {
                    tba: getVal("settings-tba-key").trim() !== "",
                    first: getVal("settings-first-user").trim() !== "" && getVal("settings-first-key").trim() !== "",
                    match13: getVal("settings-match13-key").trim() !== ""
                };
                document.querySelectorAll(".shared-key-notice").forEach(el => {
                    const source = el.dataset.sharedSource;
                    const show = sharedKeySources.has(source) && !ownKey[source] && !(isFtc && source !== "first");
                    el.style.display = show ? "block" : "none";
                });
            };
            ["settings-tba-key", "settings-first-user", "settings-first-key", "settings-match13-key"].forEach(id => {
                const input = document.getElementById(id);
                if (input) input.addEventListener("input", updateSharedKeyNotices);
            });
            updateSharedKeyNotices();

            // Render permissions checkboxes
            renderPermissionsCheckboxes(
                loadedSettings.scoutPages || [],
                loadedSettings.analyticsPages || [],
                loadedSettings.adminPages || []
            );

            // Wire Setup Wizard manual trigger
            const btnRunWizard = document.getElementById("btn-run-setup-wizard");
            if (btnRunWizard) {
                btnRunWizard.addEventListener("click", () => {
                    Obsidianscout.safeRemoveItem("obsidianscout:setup-wizard-dismissed");
                    Obsidianscout.showSetupWizardModal(me, loadedSettings, true);
                });
            }



            async function saveDefenseFieldSettings() {
                if (!loadedSettings) return;
                const playedEl = document.getElementById("settings-defense-played");
                const defendedEl = document.getElementById("settings-defended");
                if (!playedEl && !defendedEl) return;
                const nextPlayed = (playedEl && playedEl.value) || "";
                const nextDefended = (defendedEl && defendedEl.value) || "";
                if (nextPlayed === (loadedSettings.defensePlayedField || "") && nextDefended === (loadedSettings.defendedField || "")) {
                    return;
                }
                loadedSettings.defensePlayedField = nextPlayed;
                loadedSettings.defendedField = nextDefended;
                const response = await Obsidianscout.request("/api/settings", {
                    method: "PUT",
                    json: loadedSettings
                });
                if (response && response.settings) {
                    loadedSettings = response.settings;
                }
                if (playedEl) playedEl.dataset.value = loadedSettings.defensePlayedField || "";
                if (defendedEl) defendedEl.dataset.value = loadedSettings.defendedField || "";
            }

            // Save configuration. While live, edits already autosave; Save records a version (revision
            // history + migration check). Otherwise it merges with the latest saved config and saves over REST.
            saveButton.addEventListener("click", async () => {
                let text = editor.value.trim();
                if (!isValidJson(text)) {
                    Obsidianscout.showToast("Config JSON is invalid", "error");
                    return;
                }
                const blankOptionError = window.ObsidianscoutConfigDuplicates && window.ObsidianscoutConfigDuplicates.blankOptionError(JSON.parse(text));
                if (blankOptionError) {
                    Obsidianscout.showToast(blankOptionError, "error");
                    return;
                }

                if (collab) {
                    const kind = activeConfigKind;
                    const apiPath = configModes[kind].apiPath;
                    if (!containerRaw.classList.contains("hidden")) commitRawEditor();
                    saveButton.disabled = true;
                    try {
                        const saveRes = collab.isLive
                            ? await collab.saveVersion()
                            : await collab.saveViaRest(
                                () => Obsidianscout.request(apiPath + "?local=true"),
                                (doc) => Obsidianscout.request(apiPath, { method: "PUT", json: { configJson: JSON.stringify(doc) } })
                            );
                        if (kind === "game") {
                            await saveDefenseFieldSettings();
                            fillDefenseFieldOptions();
                        }
                        Obsidianscout.showToast(collab.isLive ? t('settings.version_saved', "Version saved") : "Config saved", "success");
                        if (saveRes && saveRes.hasFieldChanges && saveRes.entryCount > 0) {
                            showMigrationPromptModal(kind, saveRes.entryCount, saveRes.changedFields || []);
                        }
                    } catch (error) {
                        Obsidianscout.showToast(error.message || "Save failed", "error");
                    } finally {
                        saveButton.disabled = false;
                    }
                    return;
                }

                try {
                    currentConfig = JSON.parse(text);
                    if (!currentConfig.fields) currentConfig.fields = [];
                    if (!currentConfig.analytics) currentConfig.analytics = [];

                    if (configTitleInput) configTitleInput.value = currentConfig.title || "";
                    if (configVersionInput) configVersionInput.value = currentConfig.version || 1;

                    renderVisualFields();
                } catch (err) {}

                try {
                    const saveRes = await Obsidianscout.request(configModes[activeConfigKind].apiPath, {
                        method: "PUT",
                        json: {
                            configJson: text
                        },
                        button: saveButton
                    });
                    if (activeConfigKind === "game") {
                        await saveDefenseFieldSettings();
                        fillDefenseFieldOptions(currentConfig && currentConfig.fields);
                    }
                    Obsidianscout.showToast("Config saved", "success");

                    if (saveRes && saveRes.hasFieldChanges && saveRes.entryCount > 0) {
                        showMigrationPromptModal(activeConfigKind, saveRes.entryCount, saveRes.changedFields || []);
                    }
                } catch (error) {
                    Obsidianscout.showToast(error.message || "Save failed", "error");
                }
            });

            // Export configuration
            exportButton.addEventListener("click", () => {
                updateRawFromVisual();
                const blob = new Blob([editor.value], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const link = document.createElement("a");
                link.href = url;
                link.download = configModes[activeConfigKind].exportName;
                link.click();
                URL.revokeObjectURL(url);
            });

            // Import configuration
            importInput.addEventListener("change", () => {
                const file = importInput.files[0];
                if (!file) {
                    return;
                }
                const reader = new FileReader();
                reader.onload = () => {
                    const text = reader.result;
                    if (isValidJson(text)) {
                        editor.value = text;
                        try {
                            currentConfig = JSON.parse(text);
                            if (!currentConfig.fields) currentConfig.fields = [];
                            if (!currentConfig.analytics) currentConfig.analytics = [];
                            
                            if (configTitleInput) configTitleInput.value = currentConfig.title || "";
                            if (configVersionInput) configVersionInput.value = currentConfig.version || 1;

                            if (collab) {
                                currentConfig = normalizeConfig(currentConfig, configModes[activeConfigKind].defaultTitle);
                                updateRawFromVisual();
                            }
                            renderVisualFields();
                            Obsidianscout.showToast("Config imported successfully", "success");
                        } catch (err) {
                            Obsidianscout.showToast("Imported JSON structure has errors", "error");
                        }
                    } else {
                        Obsidianscout.showToast("Invalid JSON file", "error");
                    }
                };
                reader.readAsText(file);
            });

            // Reset to Default Preset logic
            const btnApplyPreset = document.getElementById("btn-apply-preset");
            if (btnApplyPreset) {
                btnApplyPreset.addEventListener("click", async () => {
                    const selector = document.getElementById("preset-selector");
                    const presetName = selector ? selector.value : "";
                    const targetType = activeConfigKind === "game" ? "match" : (activeConfigKind === "qual" ? "qualitative" : "pit");

                    const label = presetName ? `preset '${presetName}'` : `active program default`;
                    if (!await window.Obsidianscout.confirmDialog(`Are you sure you want to reset the current ${activeConfigKind} config editor to ${label}? Any unsaved changes will be overwritten.`, { danger: true })) {
                        return;
                    }

                    try {
                        let updatedConfigObj;
                        if (presetName) {
                            updatedConfigObj = await Obsidianscout.request("/api/config/apply-default", {
                                method: "POST",
                                json: { configType: targetType, presetName: presetName },
                                button: btnApplyPreset
                            });
                        } else {
                            updatedConfigObj = await Obsidianscout.request("/api/config/reset", {
                                method: "POST",
                                json: { configType: targetType },
                                button: btnApplyPreset
                            });
                        }

                        currentConfig = normalizeConfig(updatedConfigObj, mode.defaultTitle);
                        editor.value = JSON.stringify(currentConfig, null, 2);
                        if (configTitleInput) configTitleInput.value = currentConfig.title || "";
                        if (configVersionInput) configVersionInput.value = currentConfig.version || 1;
                        if (collab) updateRawFromVisual();
                        renderVisualFields();

                        Obsidianscout.showToast(`Reset ${activeConfigKind} config editor to ${label} successfully!`, "success");
                    } catch (err) {
                        Obsidianscout.showToast(err.message || "Failed to reset config to default preset", "error");
                    }
                });
            }

            // API settings save
            const settingsSaveBtn = document.getElementById("settings-save");
            if (settingsSaveBtn) {
                settingsSaveBtn.addEventListener("click", async () => {
                    loadedSettings.year = Number(getVal("settings-year") || new Date().getFullYear());
                    loadedSettings.eventCode = getVal("settings-event-code").trim();
                    loadedSettings.alternateEventCode = getVal("settings-alternate-event-code").trim();
                    loadedSettings.timezone = getVal("settings-timezone").trim();
                    loadedSettings.useStatboticsEpa = getChecked("settings-epa");
                    loadedSettings.useMatch13xP = getChecked("settings-xP");
                    loadedSettings.useTbaOpr = getChecked("settings-opr");
                    loadedSettings.recencyBias = getRecencyBias();
                    loadedSettings.chatEnabled = getChecked("settings-chat");
                    loadedSettings.matchPredictionsEnabled = getChecked("settings-match-predictions");
                    loadedSettings.scoutsSeeOwnAccuracy = getChecked("settings-own-accuracy");
                    loadedSettings.showScoutDeviceStatus = getChecked("settings-device-status");
                    loadedSettings.defensePlayedField = (document.getElementById("settings-defense-played") || {}).value || "";
                    loadedSettings.defendedField = (document.getElementById("settings-defended") || {}).value || "";
                    loadedSettings.dataPublic = getChecked("settings-data-public");
                    loadedSettings.dataPublicIncludeNotes = getChecked("settings-data-public-notes");
                    loadedSettings.registrationLocked = getChecked("settings-lock-registration");
                    loadedSettings.selfRegisterRoles = getSelfRegisterRoles();
                    loadedSettings.statboticsBaseUrl = getVal("settings-statbotics-url").trim() || "https://api.statbotics.io";
                    loadedSettings.match13BaseUrl = getVal("settings-match13-url").trim() || "https://actions.match13.com";
                    loadedSettings.apiKeys = {
                        tbaKey: getVal("settings-tba-key").trim(),
                        firstUsername: getVal("settings-first-user").trim(),
                        firstKey: getVal("settings-first-key").trim(),
                        match13Key: getVal("settings-match13-key").trim()
                    };
                    loadedSettings.setupWizardCompleted = true;
                    Obsidianscout.safeSetItem("obsidianscout:setup-wizard-dismissed", "true");

                    try {
                        const response = await Obsidianscout.request("/api/settings", {
                            method: "PUT",
                            json: loadedSettings,
                            button: settingsSaveBtn
                        });
                        loadedSettings = response.settings;
                        syncDataPublicEnabled();
                        Obsidianscout.showToast("API settings saved", "success");
                    } catch (error) {
                        Obsidianscout.showToast(error.message || "Save failed", "error");
                    }
                });
            }

            // Wire API key test buttons
            const tbaTestBtn = document.getElementById("settings-tba-test");
            if (tbaTestBtn) {
                tbaTestBtn.addEventListener("click", async () => {
                    const isFtc = me.program === "FTC";
                    const apiTarget = isFtc ? "ftcscout" : "tba";
                    const label = isFtc ? "FTC Scout API" : "TBA Key";
                    Obsidianscout.setButtonLoading(tbaTestBtn, true, "Testing...");
                    try {
                        const res = await Obsidianscout.request("/api/settings/test-api", {
                            method: "POST",
                            json: {
                                api: apiTarget,
                                tbaKey: getVal("settings-tba-key").trim()
                            }
                        });
                        if (res && res.success) {
                            Obsidianscout.showToast(res.message || `${label} tested successfully!`, "success");
                        } else {
                            Obsidianscout.showToast((res && res.message) || `${label} test failed.`, "error");
                        }
                    } catch (err) {
                        Obsidianscout.showToast(err.message || `${label} test failed.`, "error");
                    } finally {
                        Obsidianscout.setButtonLoading(tbaTestBtn, false);
                    }
                });
            }

            const firstTestBtn = document.getElementById("settings-first-test");
            if (firstTestBtn) {
                firstTestBtn.addEventListener("click", async () => {
                    Obsidianscout.setButtonLoading(firstTestBtn, true, "Testing...");
                    try {
                        const res = await Obsidianscout.request("/api/settings/test-api", {
                            method: "POST",
                            json: {
                                api: "first",
                                firstUsername: getVal("settings-first-user").trim(),
                                firstKey: getVal("settings-first-key").trim()
                            }
                        });
                        if (res && res.success) {
                            Obsidianscout.showToast(res.message || "FIRST API credentials are valid!", "success");
                        } else {
                            Obsidianscout.showToast((res && res.message) || "FIRST API test failed.", "error");
                        }
                    } catch (err) {
                        Obsidianscout.showToast(err.message || "FIRST API test failed.", "error");
                    } finally {
                        Obsidianscout.setButtonLoading(firstTestBtn, false);
                    }
                });
            }

            const statboticsTestBtn = document.getElementById("settings-statbotics-test");
            if (statboticsTestBtn) {
                statboticsTestBtn.addEventListener("click", async () => {
                    Obsidianscout.setButtonLoading(statboticsTestBtn, true, "Testing...");
                    try {
                        const res = await Obsidianscout.request("/api/settings/test-api", {
                            method: "POST",
                            json: {
                                api: "statbotics",
                                statboticsBaseUrl: getVal("settings-statbotics-url").trim()
                            }
                        });
                        if (res && res.success) {
                            Obsidianscout.showToast(res.message || "Statbotics API connection successful!", "success");
                        } else {
                            Obsidianscout.showToast((res && res.message) || "Statbotics API test failed.", "error");
                        }
                    } catch (err) {
                        Obsidianscout.showToast(err.message || "Statbotics API test failed.", "error");
                    } finally {
                        Obsidianscout.setButtonLoading(statboticsTestBtn, false);
                    }
                });
            }

            const match13TestBtn = document.getElementById("settings-match13-test");
            if (match13TestBtn) {
                match13TestBtn.addEventListener("click", async () => {
                    Obsidianscout.setButtonLoading(match13TestBtn, true, "Testing...");
                    try {
                        const res = await Obsidianscout.request("/api/settings/test-api", {
                            method: "POST",
                            json: {
                                api: "match13",
                                match13BaseUrl: getVal("settings-match13-url").trim(),
                                match13Key: getVal("settings-match13-key").trim()
                            }
                        });
                        if (res && res.success) {
                            Obsidianscout.showToast(res.message || "Match 13 API connection successful!", "success");
                        } else {
                            Obsidianscout.showToast((res && res.message) || "Match 13 API test failed.", "error");
                        }
                    } catch (err) {
                        Obsidianscout.showToast(err.message || "Match 13 API test failed.", "error");
                    } finally {
                        Obsidianscout.setButtonLoading(match13TestBtn, false);
                    }
                });
            }

            // Permissions save
            const permissionsSaveBtn = document.getElementById("permissions-save");
            if (permissionsSaveBtn) {
                permissionsSaveBtn.addEventListener("click", async () => {
                    const scoutPages = [];
                    const analyticsPages = [];
                    const adminPages = [];
                    
                    configurablePages.forEach((page) => {
                        const scoutEl = document.getElementById(`scout-page-${page.id}`);
                        const analyticsEl = document.getElementById(`analytics-page-${page.id}`);
                        const adminEl = document.getElementById(`admin-page-${page.id}`);
                        if (scoutEl && scoutEl.checked) {
                            scoutPages.push(page.id);
                        }
                        if (analyticsEl && analyticsEl.checked) {
                            analyticsPages.push(page.id);
                        }
                        if (adminEl && adminEl.checked) {
                            adminPages.push(page.id);
                        }
                    });
                    
                    if (!adminPages.includes("assignments")) adminPages.push("assignments");
                    if (!adminPages.includes("my-assignments")) adminPages.push("my-assignments");
                    if (!scoutPages.includes("my-assignments")) scoutPages.push("my-assignments");
                    if (!analyticsPages.includes("my-assignments")) analyticsPages.push("my-assignments");
                    
                    loadedSettings.scoutPages = scoutPages;
                    loadedSettings.analyticsPages = analyticsPages;
                    loadedSettings.adminPages = adminPages;
                    loadedSettings.chatEnabled = getChecked("settings-chat");
                    loadedSettings.matchPredictionsEnabled = getChecked("settings-match-predictions");
                    loadedSettings.scoutsSeeOwnAccuracy = getChecked("settings-own-accuracy");
                    loadedSettings.showScoutDeviceStatus = getChecked("settings-device-status");
                    loadedSettings.defensePlayedField = (document.getElementById("settings-defense-played") || {}).value || "";
                    loadedSettings.defendedField = (document.getElementById("settings-defended") || {}).value || "";
                    loadedSettings.dataPublic = getChecked("settings-data-public");
                    loadedSettings.dataPublicIncludeNotes = getChecked("settings-data-public-notes");
                    loadedSettings.registrationLocked = getChecked("settings-lock-registration");
                    loadedSettings.selfRegisterRoles = getSelfRegisterRoles();
                    loadedSettings.setupWizardCompleted = true;
                    Obsidianscout.safeSetItem("obsidianscout:setup-wizard-dismissed", "true");

                    try {
                        const response = await Obsidianscout.request("/api/settings", {
                            method: "PUT",
                            json: loadedSettings,
                            button: permissionsSaveBtn
                        });
                        loadedSettings = response.settings;
                        Obsidianscout.showToast("Permissions saved successfully", "success");
                    } catch (error) {
                        Obsidianscout.showToast(error.message || "Failed to save permissions", "error");
                    }
                });
            }

            // Populate email settings if superadmin
            if (isUserSuperAdmin && emailResponse) {
                const tabEmail = document.getElementById("tab-email");
                if (tabEmail) tabEmail.classList.remove("hidden");

                setVal("settings-email-host", emailResponse.host || "");
                setVal("settings-email-port", emailResponse.port || 587);
                setVal("settings-email-username", emailResponse.username || "");
                setVal("settings-email-password", emailResponse.passwordPlain || "");
                setVal("settings-email-from", emailResponse.fromAddress || "");
                setVal("settings-email-encryption", emailResponse.encryption || "STARTTLS");

                // Save SMTP settings listener
                const emailSaveBtn = document.getElementById("settings-email-save");
                if (emailSaveBtn) {
                    emailSaveBtn.addEventListener("click", async () => {
                        const payload = {
                            host: getVal("settings-email-host").trim(),
                            port: parseInt(getVal("settings-email-port"), 10) || 587,
                            username: getVal("settings-email-username").trim(),
                            passwordPlain: getVal("settings-email-password").trim(),
                            fromAddress: getVal("settings-email-from").trim(),
                            encryption: getVal("settings-email-encryption")
                        };
                        try {
                            await Obsidianscout.request("/api/admin/email-settings", {
                                method: "PUT",
                                json: payload,
                                button: emailSaveBtn
                            });
                            Obsidianscout.showToast("Email settings saved", "success");
                        } catch (err) {
                            Obsidianscout.showToast(err.message || "Failed to save email settings", "error");
                        }
                    });
                }

                // Test SMTP settings listener
                const emailTestBtn = document.getElementById("settings-email-test");
                if (emailTestBtn) {
                    emailTestBtn.addEventListener("click", async () => {
                        const testEmail = getVal("settings-email-test-address").trim();
                        if (!testEmail) {
                            Obsidianscout.showToast("Please enter a recipient email address", "error");
                            return;
                        }
                        Obsidianscout.showToast("Sending test email...", "info");
                        try {
                            await Obsidianscout.request("/api/admin/email-settings/test", {
                                method: "POST",
                                json: {
                                    host: getVal("settings-email-host").trim(),
                                    port: parseInt(getVal("settings-email-port"), 10) || 587,
                                    username: getVal("settings-email-username").trim(),
                                    passwordPlain: getVal("settings-email-password").trim(),
                                    fromAddress: getVal("settings-email-from").trim(),
                                    encryption: getVal("settings-email-encryption"),
                                    testEmail: testEmail
                                },
                                button: emailTestBtn
                            });
                            Obsidianscout.showToast("Test email sent successfully", "success");
                        } catch (err) {
                            Obsidianscout.showToast(err.message || "Failed to send test email", "error");
                        }
                    });
                }
            }

            // Populate Cloudflare Tunnel settings if superadmin
            if (isUserSuperAdmin && cloudflaredResponse) {
                const tabCloudflared = document.getElementById("tab-cloudflared");
                if (tabCloudflared) tabCloudflared.classList.remove("hidden");

                const cfSettings = cloudflaredResponse.settings || {};
                const cfStatus = cloudflaredResponse.status || {};

                const enabledCb = document.getElementById("settings-cloudflared-enabled");
                if (enabledCb) enabledCb.checked = !!cfSettings.enabled;

                setVal("settings-cloudflared-tunnel-id", cfSettings.tunnelId || "");
                setVal("settings-cloudflared-tunnel-token", cfSettings.tunnelToken || "");
                setVal("settings-cloudflared-target-url", cfSettings.targetUrl || "http://localhost:8080");

                const updateStatusUI = (status) => {
                    const statusText = document.getElementById("cloudflared-status-text");
                    if (statusText) {
                        statusText.textContent = status.statusMessage || "Unknown";
                        if (status.isRunning) {
                            statusText.style.color = "#10b981"; // green
                        } else if (status.enabled) {
                            statusText.style.color = "#f59e0b"; // yellow/orange
                        } else {
                            statusText.style.color = "var(--muted)";
                        }
                    }
                };

                updateStatusUI(cfStatus);

                // Save Cloudflared settings listener
                const cfSaveBtn = document.getElementById("settings-cloudflared-save");
                if (cfSaveBtn) {
                    cfSaveBtn.addEventListener("click", async () => {
                        const payload = {
                            enabled: !!(document.getElementById("settings-cloudflared-enabled")?.checked),
                            tunnelId: getVal("settings-cloudflared-tunnel-id").trim(),
                            tunnelToken: getVal("settings-cloudflared-tunnel-token").trim(),
                            targetUrl: getVal("settings-cloudflared-target-url").trim() || "http://localhost:8080"
                        };
                        try {
                            const res = await Obsidianscout.request("/api/admin/cloudflared", {
                                method: "PUT",
                                json: payload,
                                button: cfSaveBtn
                            });
                            updateStatusUI(res.status || {});
                            Obsidianscout.showToast("Cloudflare Tunnel settings saved", "success");
                        } catch (err) {
                            Obsidianscout.showToast(err.message || "Failed to save Cloudflare Tunnel settings", "error");
                        }
                    });
                }

                // Restart Cloudflared tunnel listener
                const cfRestartBtn = document.getElementById("cloudflared-restart-btn");
                if (cfRestartBtn) {
                    cfRestartBtn.addEventListener("click", async () => {
                        Obsidianscout.showToast("Restarting Cloudflare Tunnel...", "info");
                        try {
                            const res = await Obsidianscout.request("/api/admin/cloudflared/restart", {
                                method: "POST",
                                button: cfRestartBtn
                            });
                            updateStatusUI(res.status || {});
                            Obsidianscout.showToast("Cloudflare Tunnel restarted", "success");
                        } catch (err) {
                            Obsidianscout.showToast(err.message || "Failed to restart Cloudflare Tunnel", "error");
                        }
                    });
                }
            }

            // Wipe Team Scouting Data logic
            const btnWipeTeamData = document.getElementById("btn-wipe-team-data");
            const wipePasswordConfirm = document.getElementById("wipe-password-confirm");
            if (btnWipeTeamData && wipePasswordConfirm) {
                btnWipeTeamData.addEventListener("click", async () => {
                    const password = wipePasswordConfirm.value;
                    if (!password) {
                        Obsidianscout.showToast("Please enter your password to confirm data wipe.", "error");
                        return;
                    }

                    if (!await window.Obsidianscout.confirmDialog("ARE YOU ABSOLUTELY SURE? This will permanently delete all of your team's match, pit, and qualitative scouting entries, as well as synced events, teams, and matches!", { danger: true })) {
                        return;
                    }

                    Obsidianscout.setButtonLoading(btnWipeTeamData, true, "Wiping Data...");
                    try {
                        const res = await Obsidianscout.request("/api/admin/wipe-team-data", {
                            method: "POST",
                            json: { password: password }
                        });

                        if (res.success) {
                            Obsidianscout.showToast("Team scouting data wiped successfully!", "success");
                            wipePasswordConfirm.value = "";
                            setTimeout(() => {
                                window.location.reload();
                            }, 1000);
                        } else {
                            Obsidianscout.showToast("Failed to wipe team data: " + (res.error || "Unknown error"), "error");
                            Obsidianscout.setButtonLoading(btnWipeTeamData, false);
                        }
                    } catch (e) {
                        Obsidianscout.showToast("Error wiping team data: " + e.message, "error");
                        Obsidianscout.setButtonLoading(btnWipeTeamData, false);
                    }
                });
            }

            // Storage Manager card (Site Admin / SuperAdmin only)
            const storageManagerCard = document.getElementById("storage-manager-card");
            if (storageManagerCard) {
                storageManagerCard.style.display = isUserSuperAdmin ? "block" : "none";
            }

            // Shared API Keys card (SuperAdmin only)
            const sharedKeysCard = document.getElementById("shared-api-keys-card");
            if (sharedKeysCard) {
                if (isUserSuperAdmin) {
                    sharedKeysCard.style.display = "block";
                    const sourceNames = { tba: "The Blue Alliance", first: "FIRST API", match13: "Match 13" };
                    const fillSharedKeys = (data) => {
                        const frc = (data && data.frc && data.frc.keys) || {};
                        const ftc = (data && data.ftc && data.ftc.keys) || {};
                        setVal("shared-frc-tba-key", frc.tbaKey || "");
                        setVal("shared-frc-first-user", frc.firstUsername || "");
                        setVal("shared-frc-first-key", frc.firstKey || "");
                        setVal("shared-frc-match13-key", frc.match13Key || "");
                        setVal("shared-ftc-first-user", ftc.firstUsername || "");
                        setVal("shared-ftc-first-key", ftc.firstKey || "");
                        const limited = []
                            .concat(((data && data.frc && data.frc.rateLimited) || []).map(s => "FRC " + (sourceNames[s] || s)))
                            .concat(((data && data.ftc && data.ftc.rateLimited) || []).map(s => "FTC " + (sourceNames[s] || s)));
                        const statusEl = document.getElementById("shared-api-keys-status");
                        if (statusEl) {
                            statusEl.textContent = limited.length ? "Rate-limited right now: " + limited.join(", ") + "." : "";
                            statusEl.style.display = limited.length ? "block" : "none";
                        }
                    };
                    Obsidianscout.request("/api/admin/shared-api-keys")
                        .then(fillSharedKeys)
                        .catch(err => console.warn("Failed to load shared API keys:", err));
                    const btnSaveShared = document.getElementById("btn-save-shared-api-keys");
                    if (btnSaveShared) {
                        btnSaveShared.addEventListener("click", async () => {
                            try {
                                const resp = await Obsidianscout.request("/api/admin/shared-api-keys", {
                                    method: "PUT",
                                    json: {
                                        frc: {
                                            tbaKey: getVal("shared-frc-tba-key").trim(),
                                            firstUsername: getVal("shared-frc-first-user").trim(),
                                            firstKey: getVal("shared-frc-first-key").trim(),
                                            match13Key: getVal("shared-frc-match13-key").trim()
                                        },
                                        ftc: {
                                            firstUsername: getVal("shared-ftc-first-user").trim(),
                                            firstKey: getVal("shared-ftc-first-key").trim()
                                        }
                                    },
                                    button: btnSaveShared
                                });
                                fillSharedKeys(resp);
                                Obsidianscout.showToast("Shared API keys saved", "success");
                            } catch (err) {
                                Obsidianscout.showToast("Failed to save shared API keys: " + err.message, "error");
                            }
                        });
                    }
                } else {
                    sharedKeysCard.style.display = "none";
                }
            }

            // Cluster Security Keys card (Site Admin / SuperAdmin only)
            const clusterKeysCard = document.getElementById("cluster-keys-card");
            if (clusterKeysCard) {
                if (isUserSuperAdmin) {
                    clusterKeysCard.style.display = "block";
                    const btnRegen = document.getElementById("btn-regenerate-cluster-keys");
                    if (btnRegen) {
                        btnRegen.addEventListener("click", async () => {
                            if (!await window.Obsidianscout.confirmDialog("Are you sure you want to regenerate all cluster keys (Session Secret & VAPID keys)?\n\nRotating session keys will require active users across all nodes to sign in again.", { danger: true })) {
                                return;
                            }
                            Obsidianscout.setButtonLoading(btnRegen, true, "Regenerating...");
                            try {
                                const resp = await Obsidianscout.request("/api/admin/cluster/regenerate-keys", {
                                    method: "POST"
                                });
                                if (resp && resp.success) {
                                    Obsidianscout.showToast(resp.message || "Cluster keys successfully regenerated!", "success");
                                } else {
                                    Obsidianscout.showToast("Failed to regenerate cluster keys: " + ((resp && (resp.error || resp.message)) || "Unknown error"), "error");
                                }
                            } catch (err) {
                                Obsidianscout.showToast("Error regenerating cluster keys: " + err.message, "error");
                            } finally {
                                Obsidianscout.setButtonLoading(btnRegen, false);
                            }
                        });
                    }
                } else {
                    clusterKeysCard.style.display = "none";
                }
            }

        } catch (error) {

            console.error("Failed to load settings data:", error);
            Obsidianscout.showRetryButton(adminPanelWrapper, "Failed to load settings: " + error.message, loadSettingsPageData);
        }
    }

    async function loadActiveConfig() {
        const mode = configModes[activeConfigKind];
        try {
            const config = await Obsidianscout.request(mode.apiPath + "?local=true");
            currentConfig = normalizeConfig(config, mode.defaultTitle);
            editor.value = JSON.stringify(currentConfig, null, 2);
            if (configTitleInput) {
                configTitleInput.value = currentConfig.title || "";
            }
            if (configVersionInput) {
                configVersionInput.value = currentConfig.version || 1;
            }

            // Qualitative settings card visibility & checkbox state
            const cardQual = document.getElementById("qualitative-settings-card");
            if (cardQual) {
                if (activeConfigKind === "qual") {
                    cardQual.classList.remove("hidden");
                    const roleCheckbox = document.getElementById("config-enable-role-collection");
                    if (roleCheckbox) {
                        roleCheckbox.checked = !!currentConfig.enableRobotRoleCollection;
                    }
                } else {
                    cardQual.classList.add("hidden");
                }
            }

            // Game-form defense field card visibility & options
            const cardDefense = document.getElementById("defense-fields-settings-card");
            if (cardDefense) {
                if (activeConfigKind === "game") {
                    cardDefense.classList.remove("hidden");
                    fillDefenseFieldOptions(currentConfig.fields);
                } else {
                    cardDefense.classList.add("hidden");
                }
            }

            renderVisualFields();
            showVisualEditor();
            startLiveEditing(config);
            await updateDefaultPresetsDropdown();
        } catch (error) {
            Obsidianscout.showToast("Unable to load config", "error");
        }
    }

    async function updateDefaultPresetsDropdown() {
        const selector = document.getElementById("preset-selector");
        if (!selector) return;

        const targetType = activeConfigKind === "game" ? "match" : (activeConfigKind === "qual" ? "qualitative" : "pit");

        try {
            const presets = await Obsidianscout.request(`/api/config/defaults?type=${targetType}`);
            selector.innerHTML = `<option value="">-- Reset to Active Default --</option>`;
            if (presets && Array.isArray(presets)) {
                presets.forEach(p => {
                    const opt = document.createElement("option");
                    opt.value = p.name;
                    opt.textContent = `${p.name}${p.isDefault ? ' (Active Default)' : ''}`;
                    if (p.isDefault) opt.selected = true;
                    selector.appendChild(opt);
                });
            }
        } catch (err) {
            console.warn("Failed to load default presets list for admin editor:", err);
        }
    }

    function canonicalizeFieldType(rawType) {
        if (!rawType) return "text";
        const t = String(rawType).toLowerCase().trim();
        if (t === "counter") return "counter";
        if (t === "timer" || t === "stopwatch" || t === "cycle_timer") return "timer";
        if (t === "number" || t === "int" || t === "integer" || t === "float") return "number";
        if (t === "rating" || t === "stars" || t === "star") return "rating";
        if (t === "checkbox" || t === "toggle" || t === "bool" || t === "boolean") return "checkbox";
        if (t === "select" || t === "dropdown" || t === "choice") return "select";
        if (t === "section" || t === "section_header" || t === "header") return "section";
        if (t === "textarea" || t === "notes" || t === "note" || t === "paragraph") return "textarea";
        if (t === "text" || t === "static" || t === "label") return "text";
        if (t === "image" || t === "photo" || t === "image_upload") return "image";
        return t;
    }

    function normalizeConfig(config, defaultTitle) {
        const parsed = typeof config === "string" ? JSON.parse(config) : (config || {});
        const fields = (Array.isArray(parsed.fields) ? parsed.fields : [])
            .filter((field) => field && !RESERVED_FIELD_IDS.has(field.id))
            .map((field) => ({
                ...field,
                type: canonicalizeFieldType(field.type)
            }));
        return {
            title: parsed.title || defaultTitle,
            version: Number(parsed.version) || 1,
            fields: fields,
            analytics: Array.isArray(parsed.analytics) ? parsed.analytics : [],
            // The server and app use the snake_case key; older web saves wrote camelCase.
            enableRobotRoleCollection: !!(parsed.enableRobotRoleCollection || parsed.enable_robot_role_collection),
            // Optional canvas layout (match form); kept as-is so saving from any editor never drops it.
            ...(parsed.layout && typeof parsed.layout === "object" && !Array.isArray(parsed.layout) ? { layout: parsed.layout } : {})
        };
    }

    function updateConfigModeButtons() {
        configModeButtons.forEach((button) => {
            button.classList.toggle("active", button.dataset.configKind === activeConfigKind);
        });
        const btnMig = document.getElementById("btn-config-migration");
        if (btnMig) {
            btnMig.href = `/config-migration?kind=${activeConfigKind}`;
        }
        const btnHist = document.getElementById("btn-schema-history");
        if (btnHist) {
            btnHist.href = `/schema-history?kind=${activeConfigKind}`;
        }
    }

    async function showMigrationPromptModal(kind, entryCount, changedFields) {
        if (document.getElementById("migration-prompt-backdrop")) return;

        const kindLabel = kind === "game" ? "Game Form" : (kind === "pit" ? "Pit Form" : "Qualitative Form");

        const backdrop = document.createElement("div");
        backdrop.id = "migration-prompt-backdrop";
        backdrop.className = "modal-backdrop show";

        const container = document.createElement("div");
        container.className = "modal-container";
        container.style.width = "min(780px, 95vw)";
        container.style.maxHeight = "90vh";
        container.style.display = "flex";
        container.style.flexDirection = "column";

        const changedListHtml = changedFields.length > 0
            ? `<ul style="margin: 6px 0 0 0; padding-left: 18px; font-size: 12px; color: var(--muted); display: grid; gap: 2px; max-height: 80px; overflow-y: auto;">
                ${changedFields.map(f => `<li>• ${f}</li>`).join("")}
               </ul>`
            : "";

        container.innerHTML = `
            <div class="modal-header">
                <h2 class="modal-title" style="display: flex; align-items: center; gap: 8px; margin: 0; font-size: 18px;">
                    <span><i class="fa-solid fa-rotate"></i></span> Form Changes Detected - Data Migration
                </h2>
                <button class="modal-close btn-prompt-close" aria-label="Close" style="background: none; border: none; font-size: 20px; cursor: pointer; color: var(--muted);">&times;</button>
            </div>
            <div class="modal-body" style="padding: 14px 0; overflow-y: auto; flex: 1;">
                <p style="margin: 0 0 10px 0; font-size: 14px; line-height: 1.4;">
                    Your <strong>${kindLabel}</strong> configuration was saved with field modifications. You have <strong>${entryCount}</strong> existing scouting records in the database.
                </p>
                <div class="card soft" style="background: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.2); padding: 10px; margin-bottom: 14px; border-radius: var(--radius);">
                    <div style="font-size: 12px; font-weight: 600; color: #f59e0b;">Detected Schema Changes:</div>
                    ${changedListHtml || '<div style="font-size: 12px; color: var(--muted); margin-top: 2px;">Field structure modified.</div>'}
                </div>

                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                    <strong style="font-size: 14px;">Field Mapping Matrix</strong>
                    <button id="modal-btn-auto-match" class="btn secondary" type="button" style="padding: 4px 10px; font-size: 12px;">Auto-Match</button>
                </div>

                <div style="max-height: 220px; overflow-y: auto; border: 1px solid rgba(255,255,255,0.08); border-radius: var(--radius); padding: 4px 8px; margin-bottom: 12px;">
                    <table style="width: 100%; border-collapse: collapse; font-size: 12px;">
                        <thead>
                            <tr style="border-bottom: 1px solid rgba(255,255,255,0.08); color: var(--muted); text-align: left;">
                                <th style="padding: 6px;">Legacy Field</th>
                                <th style="padding: 6px;">Action</th>
                                <th style="padding: 6px;">Target New Field</th>
                            </tr>
                        </thead>
                        <tbody id="modal-mapping-tbody">
                            <tr><td colspan="3" style="text-align: center; padding: 12px; color: var(--muted);">Loading schema details...</td></tr>
                        </tbody>
                    </table>
                </div>

                <div id="modal-new-fields-wrap" class="hidden" style="margin-bottom: 12px;">
                    <strong style="font-size: 13px;">Backfill Default Values for New Fields</strong>
                    <div id="modal-new-fields-list" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin-top: 6px;"></div>
                </div>

                <details style="margin-top: 8px;">
                    <summary style="cursor: pointer; font-size: 13px; color: var(--accent); font-weight: 500;">Preview Sample Transformation (Dry Run)</summary>
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px;">
                        <div>
                            <div style="font-size: 11px; font-weight: 600; color: #ef4444; margin-bottom: 4px;">Before</div>
                            <pre id="modal-preview-before" style="background: var(--surface-1); padding: 8px; border-radius: var(--radius-sm); font-size: 11px; max-height: 140px; overflow-y: auto; color: var(--text); border: 1px solid rgba(255,255,255,0.08); margin: 0;"></pre>
                        </div>
                        <div>
                            <div style="font-size: 11px; font-weight: 600; color: #22c55e; margin-bottom: 4px;">After</div>
                            <pre id="modal-preview-after" style="background: var(--surface-1); padding: 8px; border-radius: var(--radius-sm); font-size: 11px; max-height: 140px; overflow-y: auto; color: var(--text); border: 1px solid rgba(255,255,255,0.08); margin: 0;"></pre>
                        </div>
                    </div>
                </details>
            </div>
            <div class="modal-footer" style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; padding-top: 10px; border-top: 1px solid rgba(255,255,255,0.08);">
                <a href="/schema-history?kind=${kind}" class="btn ghost" style="text-decoration: none; font-size: 12px;"><span class="material-symbols-outlined">history_edu</span> Schema History</a>
                <div style="display: flex; gap: 10px;">
                    <button type="button" class="btn ghost btn-prompt-close">Dismiss / Later</button>
                    <button id="modal-btn-execute-migration" type="button" class="btn" style="font-weight: 600;">Migrate Records Now &rarr;</button>
                </div>
            </div>
        `;

        backdrop.appendChild(container);
        document.body.appendChild(backdrop);

        const closeModal = () => {
            backdrop.remove();
        };

        container.querySelectorAll(".btn-prompt-close").forEach(btn => {
            btn.addEventListener("click", closeModal);
        });

        // Load Schema Status into Modal
        let modalSchema = null;
        const tbody = container.querySelector("#modal-mapping-tbody");
        const newFieldsWrap = container.querySelector("#modal-new-fields-wrap");
        const newFieldsList = container.querySelector("#modal-new-fields-list");
        const previewBeforeEl = container.querySelector("#modal-preview-before");
        const previewAfterEl = container.querySelector("#modal-preview-after");
        const btnAutoMatch = container.querySelector("#modal-btn-auto-match");
        const btnExecute = container.querySelector("#modal-btn-execute-migration");

        try {
            modalSchema = await Obsidianscout.request(`/api/config-migration/status?kind=${kind}`);
            renderModalMapping();
            await fetchModalPreview();
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="3" style="color: #ef4444; padding: 10px;">Error loading schema: ${err.message}</td></tr>`;
        }

        function renderModalMapping() {
            if (!modalSchema) return;
            tbody.innerHTML = "";
            const dataKeys = modalSchema.dataKeys || [];
            const configFields = modalSchema.configFields || [];

            if (dataKeys.length === 0) {
                tbody.innerHTML = `<tr><td colspan="3" style="text-align: center; color: var(--muted); padding: 12px;">No existing entries found.</td></tr>`;
                return;
            }

            const esc = Obsidianscout.escapeHtml;
            dataKeys.forEach(k => {
                const isMatched = !modalSchema.unmatchedDataKeys.includes(k);
                const tr = document.createElement("tr");
                tr.dataset.oldKey = k;
                tr.style.borderBottom = "1px solid rgba(255,255,255,0.04)";

                let targetOpts = `<option value="">-- Target Field --</option>`;
                configFields.forEach(f => {
                    const sel = f.id === k ? "selected" : "";
                    targetOpts += `<option value="${esc(f.id)}" ${sel}>${esc(f.label)} (${esc(f.id)})</option>`;
                });

                tr.innerHTML = `
                    <td style="padding: 6px;"><span class="${isMatched ? 'matched-key-badge' : 'legacy-key-badge'}" style="font-size: 11px; padding: 2px 6px;">${esc(k)}</span></td>
                    <td style="padding: 6px;">
                        <select class="input modal-map-action" style="padding: 4px 6px; font-size: 12px; width: 100%;">
                            <option value="map" ${isMatched ? "selected" : ""}>Map</option>
                            <option value="keep">Keep</option>
                            <option value="delete">Delete</option>
                        </select>
                    </td>
                    <td style="padding: 6px;">
                        <select class="input modal-map-target" style="padding: 4px 6px; font-size: 12px; width: 100%;">
                            ${targetOpts}
                        </select>
                    </td>
                `;

                const actionSel = tr.querySelector(".modal-map-action");
                const targetSel = tr.querySelector(".modal-map-target");
                actionSel.addEventListener("change", () => {
                    targetSel.disabled = actionSel.value !== "map";
                    fetchModalPreview();
                });
                targetSel.addEventListener("change", fetchModalPreview);

                tbody.appendChild(tr);
            });

            // New fields backfill
            const newKeys = modalSchema.newConfigKeys || [];
            if (newKeys.length > 0) {
                newFieldsWrap.classList.remove("hidden");
                newFieldsList.innerHTML = "";
                newKeys.forEach(nk => {
                    const f = configFields.find(x => x.id === nk);
                    if (!f) return;
                    const d = document.createElement("div");
                    d.innerHTML = `
                        <label style="font-size: 11px; color: var(--muted); margin-bottom: 2px; display: block;">${esc(f.label)} (${esc(f.id)})</label>
                        <input type="text" class="input modal-default-input" data-field-key="${esc(f.id)}" data-field-type="${esc(f.type)}" placeholder="Default value..." style="padding: 4px 8px; font-size: 12px; width: 100%;">
                    `;
                    d.querySelector("input").addEventListener("input", fetchModalPreview);
                    newFieldsList.appendChild(d);
                });
            } else {
                newFieldsWrap.classList.add("hidden");
            }
        }

        function buildModalPayload() {
            const rows = tbody.querySelectorAll("tr[data-old-key]");
            const mappings = [];
            rows.forEach(tr => {
                const oldKey = tr.dataset.oldKey;
                const actionSel = tr.querySelector(".modal-map-action");
                const targetSel = tr.querySelector(".modal-map-target");
                const action = actionSel ? actionSel.value : "keep";
                const newKey = (action === "map" && targetSel) ? targetSel.value.trim() : null;
                mappings.push({ oldKey, newKey: newKey || null, action });
            });

            const defaultValues = {};
            const defInputs = newFieldsList.querySelectorAll(".modal-default-input");
            defInputs.forEach(inp => {
                const k = inp.dataset.fieldKey;
                const type = inp.dataset.fieldType;
                const v = inp.value;
                if (v !== "" && v !== undefined) {
                    if (type === "checkbox") defaultValues[k] = v === "true";
                    else if (type === "counter" || type === "number") defaultValues[k] = Number(v) || 0;
                    else defaultValues[k] = v;
                }
            });

            return { configKind: kind, mappings, defaultValues };
        }

        async function fetchModalPreview() {
            try {
                const payload = buildModalPayload();
                const prev = await Obsidianscout.request("/api/config-migration/preview", {
                    method: "POST",
                    json: payload
                });
                if (prev.sampleEntries && prev.sampleEntries.length > 0) {
                    previewBeforeEl.textContent = JSON.stringify(prev.sampleEntries[0].before, null, 2);
                    previewAfterEl.textContent = JSON.stringify(prev.sampleEntries[0].after, null, 2);
                } else {
                    previewBeforeEl.textContent = "No entries to preview";
                    previewAfterEl.textContent = "No entries to preview";
                }
            } catch (err) {
                previewBeforeEl.textContent = "Error";
                previewAfterEl.textContent = err.message;
            }
        }

        btnAutoMatch.addEventListener("click", () => {
            if (!modalSchema) return;
            const configFields = modalSchema.configFields || [];
            const rows = tbody.querySelectorAll("tr[data-old-key]");
            let matched = 0;
            rows.forEach(tr => {
                const oldKey = tr.dataset.oldKey;
                const targetSel = tr.querySelector(".modal-map-target");
                const actionSel = tr.querySelector(".modal-map-action");
                if (!targetSel || targetSel.value) return;

                const normOld = oldKey.toLowerCase().replace(/[^a-z0-9]/g, "");
                const found = configFields.find(f => {
                    const normId = f.id.toLowerCase().replace(/[^a-z0-9]/g, "");
                    const normLabel = f.label.toLowerCase().replace(/[^a-z0-9]/g, "");
                    return normId === normOld || normLabel === normOld || normId.includes(normOld) || normOld.includes(normId);
                });
                if (found) {
                    targetSel.value = found.id;
                    actionSel.value = "map";
                    targetSel.disabled = false;
                    matched++;
                }
            });
            if (matched > 0) {
                Obsidianscout.showToast(`Auto-matched ${matched} fields.`, "success");
                fetchModalPreview();
            } else {
                Obsidianscout.showToast("No automatic matches found.", "info");
            }
        });

        btnExecute.addEventListener("click", async () => {
            if (!await window.Obsidianscout.confirmDialog(`Are you sure you want to apply data migration to ${entryCount} records?\n\nThis will update old records to match the current schema.`)) {
                return;
            }

            try {
                Obsidianscout.setButtonLoading(btnExecute, true, "Migrating...");
                const payload = buildModalPayload();
                const res = await Obsidianscout.request("/api/config-migration/apply", {
                    method: "POST",
                    json: payload,
                    button: btnExecute
                });

                Obsidianscout.showToast(res.message || "Migration succeeded!", "success");
                await window.Obsidianscout.alertDialog(`Data Migration Complete!\n\n${res.message || `Successfully migrated ${res.count} records.`}`);
                closeModal();
            } catch (err) {
                console.error("Migration in modal failed:", err);
                Obsidianscout.showToast(err.message || "Migration failed", "error");
            } finally {
                Obsidianscout.setButtonLoading(btnExecute, false);
            }
        });
    }

    // ── Live editing ─────────────────────────────────────────────────

    function projectTop(doc, defaultTitle) {
        const normalized = normalizeConfig({ ...doc, fields: [] }, defaultTitle);
        // Keep an emptied title empty (instead of the default) so it doesn't jump back while being retyped.
        normalized.title = typeof doc.title === "string" ? doc.title : defaultTitle;
        const top = cleanConfigForEditor(normalized);
        delete top.fields;
        return top;
    }

    function projectField(field) {
        if (!field || typeof field !== "object" || Array.isArray(field) || RESERVED_FIELD_IDS.has(field.id)) return null;
        try {
            return cleanFieldForEditor({ ...field });
        } catch (e) {
            return field;
        }
    }

    function startLiveEditing(loadedConfig) {
        if (collab) collab.close();
        collab = null;
        viewKeys = [];
        if (!Collab) return;
        const kind = activeConfigKind;
        const defaultTitle = configModes[kind].defaultTitle;
        const session = new Collab.ConfigCollabSession({
            url: `/api/config-collab/team/${kind}`,
            projectField,
            projectRest: (doc) => projectTop(doc, defaultTitle),
            onView: (view) => { if (collab === session) applyView(view); },
            onStatus: (status) => { if (collab === session) showCollabStatus(status); },
            onPresence: (editors) => {
                if (collab !== session) return;
                if (collabStatusBar) collabStatusBar.setEditors(editors, session.sid);
                Collab.decorateCards(visualFieldsList, editors, session.sid);
            },
            onNotice: (level, message) => {
                if (collab !== session || !message) return;
                Obsidianscout.showToast(message, level === "error" ? "error" : (level === "success" ? "success" : "info"));
            }
        });
        collab = session;
        applyView(session.load(loadedConfig));
        showCollabStatus(session.status);
        session.connect();
    }

    /** Shows the live config (as this editor displays it) without losing the user's place. */
    function applyView(view) {
        if (!view) return;
        const autoIds = new Map();
        (currentConfig.fields || []).forEach((f, i) => {
            if (f && f._autoId && viewKeys[i]) autoIds.set(viewKeys[i], f._autoId);
        });
        currentConfig = JSON.parse(JSON.stringify(view.doc));
        currentConfig.fields.forEach((f, i) => {
            const autoId = autoIds.get(view.keys[i]);
            if (f && autoId && autoId === f.id) f._autoId = autoId;
        });
        viewKeys = view.keys.slice();

        setInputValue(configTitleInput, currentConfig.title || "", (a, b) => a.trim() === b);
        setInputValue(configVersionInput, String(currentConfig.version || 1), (a, b) => String(Number(a) || 1) === b);
        const roleCheckbox = document.getElementById("config-enable-role-collection");
        if (roleCheckbox) roleCheckbox.checked = !!currentConfig.enableRobotRoleCollection;

        if (editor) {
            if (document.activeElement === editor) {
                rawStale = true;
            } else {
                editor.value = JSON.stringify(view.doc, null, 2);
                rawBase = view;
                rawStale = false;
            }
        }
        if (visualFieldsList) {
            Collab.preserveFocus(visualFieldsList, renderVisualFields);
            Collab.decorateCards(visualFieldsList, collab ? collab.editors : [], collab ? collab.sid : null);
        }
    }

    function setInputValue(input, value, same) {
        if (!input || same(input.value, value)) return;
        const focused = document.activeElement === input;
        const start = input.selectionStart;
        const end = input.selectionEnd;
        input.value = value;
        if (focused && typeof start === "number") {
            try { input.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length)); } catch (e) { /* number inputs */ }
        }
    }

    /** Sends edits typed into the raw JSON editor, merged with anything others changed meanwhile. */
    function commitRawEditor() {
        if (!collab || !editor) return false;
        let parsed;
        try { parsed = JSON.parse(editor.value); } catch (e) { return false; }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
        rawBase = collab.commit(parsed, rawBase || collab.lastView);
        if (rawStale && document.activeElement !== editor) {
            editor.value = JSON.stringify(collab.lastView.doc, null, 2);
            rawBase = collab.lastView;
            rawStale = false;
        }
        return true;
    }

    function showCollabStatus(status) {
        if (collabStatusBar) collabStatusBar.update(status);
        if (saveButton) {
            const live = status === "live";
            saveButton.textContent = live ? t('settings.save_version', "Save version") : t('settings.save', "Save config");
            saveButton.title = live
                ? "Changes save automatically. Saving a version records it in Schema History and checks existing scouting data."
                : "";
        }
        const actionBar = document.getElementById("config-action-bar");
        if (actionBar && window.ObsidianscoutActionBar) {
            const live = status === "live";
            if (live !== (actionBar.dataset.actionBarAuto === "true")) {
                window.ObsidianscoutActionBar.setAuto(actionBar, live,
                    live ? t('action_bar.live_version', "Changes sync automatically - Save version records a snapshot") : undefined);
            }
        }
    }

    /** Status bar, presence tracking and raw-editor syncing; re-run whenever the panel is re-rendered. */
    function wireLiveEditing() {
        if (!Collab) return;
        const host = document.getElementById("config-collab-status");
        if (host) {
            host.innerHTML = "";
            collabStatusBar = Collab.createStatusBar(host);
        }
        if (visualFieldsList) {
            visualFieldsList.addEventListener("focusin", (e) => {
                const card = e.target.closest("[data-collab-key]");
                if (collab) collab.setFocus(card ? card.dataset.collabKey : null);
            });
            visualFieldsList.addEventListener("focusout", () => {
                setTimeout(() => {
                    if (collab && visualFieldsList && !visualFieldsList.contains(document.activeElement)) collab.setFocus(null);
                }, 0);
            });
        }
        if (editor) {
            let rawTimer = null;
            editor.addEventListener("input", () => {
                clearTimeout(rawTimer);
                rawTimer = setTimeout(commitRawEditor, 400);
            });
            editor.addEventListener("blur", () => {
                clearTimeout(rawTimer);
                commitRawEditor();
                if (rawStale && collab) {
                    editor.value = JSON.stringify(collab.lastView.doc, null, 2);
                    rawBase = collab.lastView;
                    rawStale = false;
                }
            });
        }
    }

    window.addEventListener("beforeunload", (e) => {
        if (collab && collab.hasUnsavedChanges && !collab.isLive) {
            e.preventDefault();
            e.returnValue = "";
        }
    });

    let canvasSeasonNote = null, canvasEditorRoot = null;
    let seasonCanvas = null, seasonCanvasRequest = null;

    /** The season default canvas a superadmin may have set ({ year, layout|null }), fetched once per page. */
    function loadSeasonCanvas() {
        if (!seasonCanvasRequest) {
            seasonCanvasRequest = Obsidianscout.request("/api/config/season-canvas")
                .then((r) => { seasonCanvas = r || null; })
                .catch(() => { seasonCanvas = null; });
        }
        return seasonCanvasRequest;
    }

    function ensureCanvasEditor() {
        if (canvasEditor || !containerCanvas || !window.ObsidianCanvasEditor) return canvasEditor;
        containerCanvas.innerHTML = "";
        canvasSeasonNote = document.createElement("div");
        canvasSeasonNote.className = "cfe-season-note";
        canvasEditorRoot = document.createElement("div");
        containerCanvas.append(canvasSeasonNote, canvasEditorRoot);
        canvasEditor = window.ObsidianCanvasEditor.create(canvasEditorRoot, {
            getLayout: () => currentConfig.layout,
            getFields: () => currentConfig.fields || [],
            onChange: (layout) => {
                currentConfig.layout = layout;
                updateRawFromVisual();
            }
        });
        return canvasEditor;
    }

    function teamHasOwnLayout() {
        return !!(currentConfig.layout && typeof currentConfig.layout === "object" && !Array.isArray(currentConfig.layout));
    }

    function setTeamLayout(layout) {
        if (layout === null) delete currentConfig.layout;
        else currentConfig.layout = layout;
        updateRawFromVisual();
        renderCanvasTab();
    }

    /**
     * The Canvas Layout tab: the editor, plus where the season default (set by superadmins) stands. A team with no
     * layout of its own follows that default; any choice it makes here (its own canvas, or the classic list) wins.
     */
    function renderCanvasTab() {
        if (!ensureCanvasEditor()) return;
        const season = seasonCanvas && seasonCanvas.layout ? seasonCanvas : null;
        const mk = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text) el.textContent = text; return el; };
        const btn = (cls, iconName, label, onClick) => {
            const b = mk("button", cls);
            b.type = "button";
            b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${iconName}</span>`;
            b.append(document.createTextNode(" " + label));
            b.addEventListener("click", onClick);
            return b;
        };
        canvasSeasonNote.innerHTML = "";

        if (season && !teamHasOwnLayout()) {
            canvasEditorRoot.classList.add("hidden");
            const card = mk("div", "card soft cfe-season-card");
            card.append(
                mk("h3", null, `Your scouts are using the ${season.year} default canvas`),
                mk("p", "cfe-hint", `The site admins designed a canvas for the ${season.year} season. Teams that haven't made their own choice see it on the Scout page. Anything on it tied to a field your form doesn't have is left out, and those fields are listed under the canvas instead.`),
                mk("p", "cfe-hint", "Your season year is set on the API keys tab. Pick what your team wants:"));
            const row = mk("div", "cfe-row");
            row.append(
                btn("btn", "edit", "Make my own copy to change", () => setTeamLayout(JSON.parse(JSON.stringify(season.layout)))),
                btn("btn secondary", "dashboard_customize", "Design my own from my fields", () => setTeamLayout({ mode: "classic", pages: [] })),
                btn("btn ghost", "view_list", "Use the classic list instead", () => {
                    setTeamLayout({ mode: "classic", pages: [] });
                    Obsidianscout.showToast(`Your scouts now get the classic list instead of the ${season.year} default canvas.`, "success");
                }));
            card.append(row,
                mk("p", "cfe-hint", "Staying on the default needs no action: if the site admins change it, your scouts get the update automatically."));
            canvasSeasonNote.append(card);
            return;
        }

        canvasEditorRoot.classList.remove("hidden");
        if (season) {
            const note = mk("div", "cfe-season-inline");
            note.append(
                mk("span", null, `The site admins have a ${season.year} default canvas. Your team is using its own setting below instead.`),
                btn("btn ghost", "undo", `Go back to the ${season.year} default`, async () => {
                    if (!await window.Obsidianscout.confirmDialog(`Switch back to the ${season.year} default canvas? Your team's own canvas design will be removed (you can export it first from Raw JSON).`, { danger: true })) return;
                    setTeamLayout(null);
                }));
            canvasSeasonNote.append(note);
        }
        canvasEditor.reload();
    }

    function hideCanvasEditor() {
        if (btnCanvas) btnCanvas.classList.remove("active");
        if (containerCanvas) containerCanvas.classList.add("hidden");
    }

    /** Canvas layouts are for the match form; keeps the tab and an open editor in step with the config. */
    function syncCanvasEditor() {
        if (!btnCanvas) return;
        const allowed = activeConfigKind === "game" && !!window.ObsidianCanvasEditor;
        btnCanvas.classList.toggle("hidden", !allowed);
        if (!allowed) {
            if (containerCanvas && !containerCanvas.classList.contains("hidden")) showVisualEditor();
            return;
        }
        if (canvasEditor && containerCanvas && !containerCanvas.classList.contains("hidden")) renderCanvasTab();
    }

    function showVisualEditor() {
        hideCanvasEditor();
        if (!btnVisual || !btnRaw || !containerVisual || !containerRaw) {
            return;
        }
        btnRaw.classList.remove("active");
        btnVisual.classList.add("active");
        containerRaw.classList.add("hidden");
        containerVisual.classList.remove("hidden");
    }

    function renderVisualFields() {
        syncCanvasEditor();
        if (!visualFieldsList) return;
        visualFieldsList.classList.remove("view-only-editor");
        visualFieldsList.innerHTML = "";
        refreshDuplicateWarning();

        const fields = currentConfig.fields || [];
        if (fields.length === 0) {
            const emptyNotice = document.createElement("div");
            emptyNotice.className = "notice";
            emptyNotice.style.textAlign = "center";
            emptyNotice.style.padding = "24px";
            emptyNotice.textContent = t('settings.no_fields_configured', "No fields configured. Click '+ Add Field' to start building!");
            visualFieldsList.appendChild(emptyNotice);
            return;
        }

        const hasManualSections = fields.some((field) => canonicalizeFieldType(field.type) === "section");
        if (hasManualSections || !supportsPhasesConfig()) {
            fields.forEach((field, index) => {
                const cardNode = createFieldCard(field, index);
                visualFieldsList.appendChild(cardNode);
            });
            return;
        }

        const groups = [
            { key: "auto", title: "Auto" },
            { key: "teleop", title: "Teleop" },
            { key: "endgame", title: "Endgame" },
            { key: "postmatch", title: "Post Match" },
            { key: "", title: "General" }
        ];

        groups.forEach((group) => {
            const groupFields = fields.filter((field) => {
                const phase = resolveFieldPhase(field);
                if (!group.key) {
                    return !phase;
                }
                return phase === group.key;
            });
            if (!groupFields.length) {
                return;
            }

            const header = document.createElement("div");
            header.className = "form-section";
            const headerTitle = document.createElement("h3");
            headerTitle.textContent = group.title;
            header.appendChild(headerTitle);
            visualFieldsList.appendChild(header);

            groupFields.forEach((field) => {
                const fieldIndex = fields.indexOf(field);
                const cardNode = createFieldCard(field, fieldIndex);
                visualFieldsList.appendChild(cardNode);
            });
        });
    }

    function createFieldCard(field, index) {
        const card = document.createElement("div");
        card.className = "field-card";
        if (viewKeys[index]) card.dataset.collabKey = viewKeys[index];

        const canonicalType = canonicalizeFieldType(field.type);
        field.type = canonicalType;
        if (canonicalType === "section") {
            card.classList.add("field-card-section");
        }

        // Header
        const header = document.createElement("div");
        header.className = "field-card-header";
        
        const title = document.createElement("h4");
        title.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? (Obsidianscout.localize(field.label) || `Field ${index + 1}`) : (field.label || `Field ${index + 1}`);
        
        const controls = document.createElement("div");
        controls.className = "field-card-controls";
        
        const typeBadge = document.createElement("span");
        typeBadge.className = "type-badge";
        typeBadge.textContent = canonicalType === "section" ? "section header" : canonicalType;
        controls.appendChild(typeBadge);
        
        // Move Up
        const btnUp = document.createElement("button");
        btnUp.type = "button";
        btnUp.className = "btn-control-icon";
        btnUp.innerHTML = "▲";
        btnUp.title = "Move Up";
        btnUp.disabled = index === 0;
        btnUp.addEventListener("click", () => moveField(index, -1));
        controls.appendChild(btnUp);
        
        // Move Down
        const btnDown = document.createElement("button");
        btnDown.type = "button";
        btnDown.className = "btn-control-icon";
        btnDown.innerHTML = "▼";
        btnDown.title = "Move Down";
        btnDown.disabled = index === currentConfig.fields.length - 1;
        btnDown.addEventListener("click", () => moveField(index, 1));
        controls.appendChild(btnDown);
        
        // Delete
        const btnDel = document.createElement("button");
        btnDel.type = "button";
        btnDel.className = "btn-control-icon delete";
        btnDel.innerHTML = '<span class="material-symbols-outlined">delete</span>';
        btnDel.title = "Delete Field";
        btnDel.addEventListener("click", () => deleteField(index));
        controls.appendChild(btnDel);
        
        header.appendChild(title);
        header.appendChild(controls);
        card.appendChild(header);
        
        // Card Body
        const body = document.createElement("div");
        body.className = "field-card-body";
        
        // 1. Label Input
        const divLabel = document.createElement("div");
        divLabel.className = "field";
        const labelTag = document.createElement("label");
        labelTag.textContent = canonicalType === "section"
            ? ((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.section_title','Section Title') : 'Section Title')
            : ((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.field_label','Field Label') : 'Field Label');
        const inputLabel = document.createElement("input");
        inputLabel.type = "text";
        inputLabel.value = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : (field.label || "");
        inputLabel.placeholder = canonicalType === "section" ? "e.g. Autonomous, Teleop, Endgame" : "e.g. Teleop Cycles";
        inputLabel.addEventListener("input", (e) => {
            const lang = Obsidianscout.safeGetItem('obsidianscout:lang') || 'en';
            const val = e.target.value;
            if (field && typeof field.label === 'object' && field.label !== null) {
                field.label[lang] = val;
            } else {
                field.label = val;
            }
            title.textContent = val || `Field ${index + 1}`;
            
            const inputId = divId.querySelector("input");
            if (inputId && shouldAutoUpdateId(field, inputId.value)) {
                const base = slugify(e.target.value);
                const autoId = ensureUniqueSlug(base, collectFieldIds(index, field));
                field.id = autoId;
                field._autoId = autoId;
                inputId.value = autoId;
            }
            updateRawFromVisual();
        });
        divLabel.appendChild(labelTag);
        divLabel.appendChild(inputLabel);
        body.appendChild(divLabel);
        
        // 2. ID Input
        const divId = document.createElement("div");
        divId.className = "field";
        const labelId = document.createElement("label");
        labelId.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.field_id','Field ID / Slug') : 'Field ID / Slug';
        const inputId = document.createElement("input");
        inputId.type = "text";
        inputId.value = field.id || "";
        inputId.placeholder = "e.g. teleopCycles";
        inputId.addEventListener("input", (e) => {
            field.id = e.target.value;
            field._autoId = null;
            updateRawFromVisual();
        });
        divId.appendChild(labelId);
        divId.appendChild(inputId);
        body.appendChild(divId);
        
        // 3. Type Select
        const divType = document.createElement("div");
        divType.className = "field";
        const labelType = document.createElement("label");
        labelType.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.type','Type') : 'Type';
        const selectType = document.createElement("select");
        const standardTypes = [
            { value: "counter", label: "COUNTER (+ / -)" },
            { value: "number", label: "NUMBER" },
            { value: "rating", label: "RATING (1-5)" },
            { value: "timer", label: "TIMER (STOPWATCH / CYCLES)" },
            { value: "checkbox", label: "CHECKBOX / TOGGLE" },
            { value: "select", label: "DROPDOWN (SELECT)" },
            { value: "section", label: "SECTION HEADER" },
            { value: "text", label: "TEXT (STATIC DISPLAY)" },
            { value: "textarea", label: "TEXTAREA (INPUT)" },
            { value: "image", label: "IMAGE (PHOTO UPLOAD)" }
        ];

        // Timers are for match scouting only; pit and qualitative pages have no timer widget.
        // A timer already in one of those forms is still listed (below) so the admin can change it.
        const typesList = standardTypes.filter(t => t.value !== "timer" || activeConfigKind === "game");
        if (!typesList.some(t => t.value === canonicalType)) {
            typesList.push({ value: canonicalType, label: String(field.type).toUpperCase() });
        }

        typesList.forEach((t) => {
            const opt = document.createElement("option");
            opt.value = t.value;
            opt.textContent = t.label;
            opt.selected = canonicalType === t.value;
            selectType.appendChild(opt);
        });
        selectType.addEventListener("change", (e) => {
            field.type = canonicalizeFieldType(e.target.value);
            
            if (field.type === "text" || field.type === "section") {
                field.required = false;
            }
            if (field.type === "select" && !field.options) {
                field.options = [];
            }
            if ((field.type === "number" || field.type === "counter" || field.type === "rating") && field.min === undefined) {
                field.min = field.type === "rating" ? 1 : 0;
                field.max = field.type === "rating" ? 5 : (field.type === "counter" ? null : 10);
                field.step = 1;
            }
            if (field.type !== "counter") {
                delete field.doubleStep;
                delete field.double_step;
            }
            if (field.type === "image" || field.type === "text" || field.type === "section" || field.type === "textarea" || field.type === "checkbox") {
                delete field.min;
                delete field.max;
                delete field.step;
                delete field.doubleStep;
                delete field.double_step;
            }
            if (field.type !== "number" && field.type !== "counter" && field.type !== "rating" && field.type !== "checkbox") {
                delete field.pointsPer;
            }
            if (field.type !== "select") {
                delete field.options;
            }
            if (field.type === "timer") {
                delete field.min;
                delete field.max;
                delete field.step;
                if (!field.mode) field.mode = "stopwatch";
            } else {
                delete field.mode;
            }
            updateRawFromVisual();
            renderVisualFields();
        });
        divType.appendChild(labelType);
        divType.appendChild(selectType);
        body.appendChild(divType);

        // 4. Phase Select (auto/teleop/endgame)
        if (supportsPhasesConfig()) {
            const divPhase = document.createElement("div");
            divPhase.className = "field";
            const labelPhase = document.createElement("label");
            labelPhase.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.phase','Phase') : 'Phase';
            const selectPhase = document.createElement("select");
            const phaseOptions = [
                { value: "auto", label: (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('phase.auto','Auto') : 'Auto' },
                { value: "teleop", label: (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('phase.teleop','Teleop') : 'Teleop' },
                { value: "endgame", label: (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('phase.endgame','Endgame') : 'Endgame' },
                { value: "postmatch", label: (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('phase.postmatch','Post Match') : 'Post Match' }
            ];
            phaseOptions.forEach((phase) => {
                const option = document.createElement("option");
                option.value = phase.value;
                option.textContent = phase.label;
                selectPhase.appendChild(option);
            });
            const currentPhaseVal = field.phase || resolveFieldPhase(field) || "teleop";
            selectPhase.value = currentPhaseVal === "general" ? "teleop" : currentPhaseVal;
            selectPhase.addEventListener("change", (e) => {
                field.phase = e.target.value || "teleop";
                updateRawFromVisual();
            });
            divPhase.appendChild(labelPhase);
            divPhase.appendChild(selectPhase);
            body.appendChild(divPhase);
        }
        
        // 5. Required Checkbox (Only for interactive fields, not static text or section headers)
        if (canonicalType !== "text" && canonicalType !== "section") {
            const divReq = document.createElement("div");
            divReq.className = "field";
            const labelReq = document.createElement("label");
            labelReq.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.required','Required') : 'Required';
            const labelWrap = document.createElement("label");
            labelWrap.style.display = "flex";
            labelWrap.style.alignItems = "center";
            labelWrap.style.gap = "8px";
            labelWrap.style.cursor = "pointer";
            labelWrap.style.height = "38px";
            labelWrap.style.margin = "0";
            labelWrap.style.boxSizing = "border-box";
            const inputReq = document.createElement("input");
            inputReq.type = "checkbox";
            inputReq.checked = !!field.required;
            inputReq.addEventListener("change", (e) => {
                field.required = e.target.checked;
                updateRawFromVisual();
            });
            labelWrap.appendChild(inputReq);
            labelWrap.appendChild(document.createTextNode((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.is_required','Is Required') : ' Is Required'));
            divReq.appendChild(labelReq);
            divReq.appendChild(labelWrap);
            body.appendChild(divReq);
        } else {
            field.required = false;
        }
        
        // 5. Numeric Bounds & Stepping
        if (field.type === "number" || field.type === "counter" || field.type === "rating") {
            const boundsDiv = document.createElement("div");
            boundsDiv.className = "field-card-body-full grid gap-12 mt-6";
            boundsDiv.style.gridTemplateColumns = "repeat(auto-fit, minmax(130px, 1fr))";
            boundsDiv.style.alignItems = "start";
            
            // Min
            const divMin = document.createElement("div");
            divMin.className = "field";
            const headerMin = document.createElement("div");
            headerMin.style.minHeight = "20px";
            headerMin.style.display = "flex";
            headerMin.style.alignItems = "center";
            headerMin.style.marginBottom = "4px";
            const labelMin = document.createElement("label");
            labelMin.style.margin = "0";
            labelMin.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.min','Min') : 'Min';
            headerMin.appendChild(labelMin);
            const inputMin = document.createElement("input");
            inputMin.type = "number";
            inputMin.value = field.min !== undefined && field.min !== null ? field.min : "";
            inputMin.addEventListener("input", (e) => {
                field.min = e.target.value !== "" ? Number(e.target.value) : null;
                updateRawFromVisual();
            });
            divMin.appendChild(headerMin);
            divMin.appendChild(inputMin);
            boundsDiv.appendChild(divMin);
            
            // Max
            const divMax = document.createElement("div");
            divMax.className = "field";
            const headerMax = document.createElement("div");
            headerMax.style.minHeight = "20px";
            headerMax.style.display = "flex";
            headerMax.style.justifyContent = "space-between";
            headerMax.style.alignItems = "center";
            headerMax.style.marginBottom = "4px";
            const labelMax = document.createElement("label");
            labelMax.style.margin = "0";
            labelMax.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.max','Max') : 'Max';
            headerMax.appendChild(labelMax);

            const inputMax = document.createElement("input");
            inputMax.type = "number";
            inputMax.value = field.max !== undefined && field.max !== null ? field.max : "";
            const supportsNoLimit = field.type === "counter" || field.type === "number";
            const isNoLimit = supportsNoLimit && (field.max === undefined || field.max === null || field.max === "");
            let inputNoLimit = null;
            inputMax.disabled = isNoLimit;
            inputMax.addEventListener("input", (e) => {
                field.max = e.target.value !== "" ? Number(e.target.value) : null;
                if (inputNoLimit && e.target.value !== "") {
                    inputNoLimit.checked = false;
                    inputMax.disabled = false;
                }
                updateRawFromVisual();
            });

            if (supportsNoLimit) {
                const noLimitWrap = document.createElement("label");
                noLimitWrap.style.display = "flex";
                noLimitWrap.style.alignItems = "center";
                noLimitWrap.style.gap = "4px";
                noLimitWrap.style.cursor = "pointer";
                noLimitWrap.style.fontSize = "11px";
                noLimitWrap.style.fontWeight = "600";
                noLimitWrap.style.color = "var(--muted)";
                noLimitWrap.style.margin = "0";
                inputNoLimit = document.createElement("input");
                inputNoLimit.type = "checkbox";
                inputNoLimit.checked = isNoLimit;
                inputNoLimit.addEventListener("change", (e) => {
                    if (e.target.checked) {
                        field.max = null;
                        inputMax.value = "";
                        inputMax.disabled = true;
                    } else {
                        field.max = 10;
                        inputMax.value = "10";
                        inputMax.disabled = false;
                    }
                    updateRawFromVisual();
                });
                noLimitWrap.appendChild(inputNoLimit);
                noLimitWrap.appendChild(document.createTextNode((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.no_limit','No limit') : 'No limit'));
                headerMax.appendChild(noLimitWrap);
            }
            divMax.appendChild(headerMax);
            divMax.appendChild(inputMax);
            boundsDiv.appendChild(divMax);
            
            // Step
            const divStep = document.createElement("div");
            divStep.className = "field";
            const headerStep = document.createElement("div");
            headerStep.style.minHeight = "20px";
            headerStep.style.display = "flex";
            headerStep.style.alignItems = "center";
            headerStep.style.marginBottom = "4px";
            const labelStep = document.createElement("label");
            labelStep.style.margin = "0";
            labelStep.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.step','Step') : 'Step';
            headerStep.appendChild(labelStep);
            const inputStep = document.createElement("input");
            inputStep.type = "number";
            inputStep.value = field.step !== undefined && field.step !== null ? field.step : "";
            inputStep.addEventListener("input", (e) => {
                field.step = e.target.value !== "" ? Number(e.target.value) : null;
                updateRawFromVisual();
            });
            divStep.appendChild(headerStep);
            divStep.appendChild(inputStep);
            boundsDiv.appendChild(divStep);

            // Double Step (Counter only, disabled by default)
            if (field.type === "counter") {
                const divDoubleStep = document.createElement("div");
                divDoubleStep.className = "field";
                const headerDoubleStep = document.createElement("div");
                headerDoubleStep.style.minHeight = "20px";
                headerDoubleStep.style.display = "flex";
                headerDoubleStep.style.justifyContent = "space-between";
                headerDoubleStep.style.alignItems = "center";
                headerDoubleStep.style.marginBottom = "4px";

                const labelDoubleStep = document.createElement("label");
                labelDoubleStep.style.margin = "0";
                labelDoubleStep.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.double_step','Double Step') : 'Double Step';
                headerDoubleStep.appendChild(labelDoubleStep);
                
                const hasDoubleStep = (field.doubleStep !== undefined && field.doubleStep !== null && field.doubleStep !== "") ||
                                      (field.double_step !== undefined && field.double_step !== null && field.double_step !== "");
                const currentDoubleVal = hasDoubleStep ? (field.doubleStep ?? field.double_step) : "";

                const inputDoubleStep = document.createElement("input");
                inputDoubleStep.type = "number";
                inputDoubleStep.placeholder = "e.g. 5";
                inputDoubleStep.value = currentDoubleVal !== "" ? currentDoubleVal : "";
                inputDoubleStep.disabled = !hasDoubleStep;
                inputDoubleStep.addEventListener("input", (e) => {
                    field.doubleStep = e.target.value !== "" ? Number(e.target.value) : null;
                    updateRawFromVisual();
                });

                const enableDoubleWrap = document.createElement("label");
                enableDoubleWrap.style.display = "flex";
                enableDoubleWrap.style.alignItems = "center";
                enableDoubleWrap.style.gap = "4px";
                enableDoubleWrap.style.cursor = "pointer";
                enableDoubleWrap.style.fontSize = "11px";
                enableDoubleWrap.style.fontWeight = "600";
                enableDoubleWrap.style.color = "var(--muted)";
                enableDoubleWrap.style.margin = "0";
                const inputEnableDouble = document.createElement("input");
                inputEnableDouble.type = "checkbox";
                inputEnableDouble.checked = hasDoubleStep;
                inputEnableDouble.addEventListener("change", (e) => {
                    if (e.target.checked) {
                        inputDoubleStep.disabled = false;
                        if (!inputDoubleStep.value) {
                            inputDoubleStep.value = "5";
                        }
                        field.doubleStep = Number(inputDoubleStep.value);
                    } else {
                        inputDoubleStep.disabled = true;
                        inputDoubleStep.value = "";
                        field.doubleStep = null;
                        if (field.double_step !== undefined) delete field.double_step;
                    }
                    updateRawFromVisual();
                });
                enableDoubleWrap.appendChild(inputEnableDouble);
                enableDoubleWrap.appendChild(document.createTextNode((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? (Obsidianscout.t('settings.enable','Enable')) : 'Enable'));
                headerDoubleStep.appendChild(enableDoubleWrap);

                divDoubleStep.appendChild(headerDoubleStep);
                divDoubleStep.appendChild(inputDoubleStep);
                boundsDiv.appendChild(divDoubleStep);
            }

            // Scoring Points inside boundsDiv for uniform row
            if (supportsPointsConfig()) {
                const divPoints = document.createElement("div");
                divPoints.className = "field";
                const headerPoints = document.createElement("div");
                headerPoints.style.minHeight = "20px";
                headerPoints.style.display = "flex";
                headerPoints.style.alignItems = "center";
                headerPoints.style.marginBottom = "4px";
                const labelPoints = document.createElement("label");
                labelPoints.style.margin = "0";
                labelPoints.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.points_per','Points per action') : 'Points per action';
                headerPoints.appendChild(labelPoints);

                const inputPoints = document.createElement("input");
                inputPoints.type = "number";
                inputPoints.step = "any";
                inputPoints.placeholder = "e.g. 3.0";
                inputPoints.value = field.pointsPer !== undefined && field.pointsPer !== null ? field.pointsPer : "";
                inputPoints.addEventListener("input", (e) => {
                    field.pointsPer = e.target.value !== "" ? Number(e.target.value) : null;
                    updateRawFromVisual();
                });
                divPoints.appendChild(headerPoints);
                divPoints.appendChild(inputPoints);
                boundsDiv.appendChild(divPoints);
            }
            
            body.appendChild(boundsDiv);
        } else if (supportsPointsConfig() && field.type === "checkbox") {
            // Scoring points for standalone checkbox type
            const divPoints = document.createElement("div");
            divPoints.className = "field";
            const labelPoints = document.createElement("label");
            labelPoints.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.points_per','Points per action') : 'Points per action';
            const inputPoints = document.createElement("input");
            inputPoints.type = "number";
            inputPoints.step = "any";
            inputPoints.placeholder = "e.g. 3.0";
            inputPoints.value = field.pointsPer !== undefined && field.pointsPer !== null ? field.pointsPer : "";
            inputPoints.addEventListener("input", (e) => {
                field.pointsPer = e.target.value !== "" ? Number(e.target.value) : null;
                updateRawFromVisual();
            });
            divPoints.appendChild(labelPoints);
            divPoints.appendChild(inputPoints);
            body.appendChild(divPoints);
        }
        
        // 6b. Timer mode
        if (field.type === "timer") {
            const tt = (k, d) => (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(k, d) : d;
            const divMode = document.createElement("div");
            divMode.className = "field";
            const labelMode = document.createElement("label");
            labelMode.textContent = tt('settings.timer_mode', 'Timer mode');
            const selectMode = document.createElement("select");
            [
                { value: "stopwatch", label: tt('settings.timer_mode_stopwatch', 'Stopwatch: total seconds (start / stop)') },
                { value: "cycle", label: tt('settings.timer_mode_cycle', 'Cycle timer: average seconds per lap') }
            ].forEach((m) => {
                const opt = document.createElement("option");
                opt.value = m.value;
                opt.textContent = m.label;
                opt.selected = (field.mode || "stopwatch") === m.value;
                selectMode.appendChild(opt);
            });
            selectMode.addEventListener("change", (e) => {
                field.mode = e.target.value;
                updateRawFromVisual();
            });
            divMode.appendChild(labelMode);
            divMode.appendChild(selectMode);
            body.appendChild(divMode);
        }

        // 7. Select options list builder
        if (field.type === "select") {
            const optBuilder = document.createElement("div");
            optBuilder.className = "field-card-body-full options-builder";
            
            const optHeader = document.createElement("div");
            optHeader.className = "options-builder-header";
            
            const optTitle = document.createElement("div");
            optTitle.className = "options-builder-title";
            optTitle.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.options_title', supportsPointsConfig() ? 'Options (Label | Value | Points)' : 'Options (Label | Value)') : (supportsPointsConfig() ? 'Options (Label | Value | Points)' : 'Options (Label | Value)');
            
            const btnAddOpt = document.createElement("button");
            btnAddOpt.type = "button";
            btnAddOpt.className = "btn secondary";
            btnAddOpt.style.padding = "6px 12px";
            btnAddOpt.style.fontSize = "11px";
            btnAddOpt.style.boxShadow = "none";
            btnAddOpt.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.add_option','+ Add Option') : '+ Add Option';
            
            optHeader.appendChild(optTitle);
            optHeader.appendChild(btnAddOpt);
            optBuilder.appendChild(optHeader);
            
            const optList = document.createElement("div");
            optList.className = "options-builder-list";
            
            const options = field.options || [];
            
            const renderOptionRow = (option, optIdx) => {
                const row = document.createElement("div");
                row.className = "option-item-row";
                
                const inLabel = document.createElement("input");
                inLabel.type = "text";
                inLabel.value = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(option.label) : (option.label || "");
                inLabel.placeholder = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('settings.option_label_placeholder','Label (e.g. High)') : 'Label (e.g. High)';
                inLabel.addEventListener("input", (e) => {
                    const lang = Obsidianscout.safeGetItem('obsidianscout:lang') || 'en';
                    const val = e.target.value;
                    if (option && typeof option.label === 'object' && option.label !== null) {
                        option.label[lang] = val;
                    } else {
                        option.label = val;
                    }
                    if (shouldAutoUpdateOptionValue(option)) {
                        const base = slugify(e.target.value);
                        const autoValue = ensureUniqueSlug(base, collectOptionValues(options, option));
                        option.value = autoValue;
                        option._autoValue = autoValue;
                        inVal.value = autoValue;
                    }
                    updateRawFromVisual();
                });
                
                const inVal = document.createElement("input");
                inVal.type = "text";
                inVal.value = option.value || "";
                inVal.placeholder = "Value";
                inVal.addEventListener("input", (e) => {
                    option.value = e.target.value;
                    option._autoValue = null;
                    updateRawFromVisual();
                });
                // A blank value would save answers as nothing; refill it from the label when left empty.
                inVal.addEventListener("blur", () => {
                    if (String(option.value ?? "").trim() || !window.ObsidianscoutConfigDuplicates) return;
                    inVal.value = window.ObsidianscoutConfigDuplicates.fillBlankOptionValue(option, options);
                    option._autoValue = inVal.value;
                    updateRawFromVisual();
                });
                
                let inPts = null;
                if (supportsPointsConfig()) {
                    inPts = document.createElement("input");
                    inPts.type = "number";
                    inPts.step = "any";
                    inPts.value = option.points !== undefined && option.points !== null ? option.points : 0;
                    inPts.placeholder = "Pts";
                    inPts.addEventListener("input", (e) => {
                        option.points = e.target.value !== "" ? Number(e.target.value) : 0;
                        updateRawFromVisual();
                    });
                }
                
                const btnDelOpt = document.createElement("button");
                btnDelOpt.type = "button";
                btnDelOpt.className = "btn-control-icon delete";
                btnDelOpt.style.width = "32px";
                btnDelOpt.style.height = "32px";
                btnDelOpt.style.borderRadius = "var(--radius)";
                btnDelOpt.innerHTML = '<span class="material-symbols-outlined">delete</span>';
                btnDelOpt.title = "Delete Option";
                btnDelOpt.addEventListener("click", () => {
                    options.splice(optIdx, 1);
                    updateRawFromVisual();
                    
                    optList.innerHTML = "";
                    options.forEach((o, oIdx) => {
                        optList.appendChild(renderOptionRow(o, oIdx));
                    });
                });
                
                row.appendChild(inLabel);
                row.appendChild(inVal);
                if (inPts) {
                    row.appendChild(inPts);
                }
                row.appendChild(btnDelOpt);
                return row;
            };
            
            options.forEach((opt, optIdx) => {
                optList.appendChild(renderOptionRow(opt, optIdx));
            });
            
            btnAddOpt.addEventListener("click", () => {
                const newOpt = supportsPointsConfig() ? { label: "", value: "", points: 0 } : { label: "", value: "" };
                options.push(newOpt);
                updateRawFromVisual();
                optList.appendChild(renderOptionRow(newOpt, options.length - 1));
            });
            
            optBuilder.appendChild(optList);
            body.appendChild(optBuilder);
        }
        
        card.appendChild(body);
        return card;
    }

    function moveField(index, direction) {
        const targetIdx = index + direction;
        if (targetIdx < 0 || targetIdx >= currentConfig.fields.length) {
            return;
        }
        
        const temp = currentConfig.fields[index];
        currentConfig.fields[index] = currentConfig.fields[targetIdx];
        currentConfig.fields[targetIdx] = temp;
        
        updateRawFromVisual();
        renderVisualFields();
    }

    function deleteField(index) {
        const [removed] = currentConfig.fields.splice(index, 1);
        const where = activeConfigKind;
        updateRawFromVisual();
        renderVisualFields();
        Obsidianscout.showUndoToast(Obsidianscout.t("config.field_deleted", "Field deleted: {name}").replace("{name}", removed.label || removed.id), {
            undo: () => {
                if (activeConfigKind !== where || currentConfig.fields.some((field) => field.id === removed.id)) return;
                currentConfig.fields.splice(Math.min(index, currentConfig.fields.length), 0, removed);
                updateRawFromVisual();
                renderVisualFields();
            }
        });
    }

    function addField() {
        const baseId = ensureUniqueSlug(supportsPointsConfig() ? "newField" : "newNote", collectFieldIds());
        const newField = supportsPointsConfig() ? {
            id: baseId,
            _autoId: baseId,
            label: "New Field",
            type: "counter",
            ...(supportsPhasesConfig() ? { phase: "teleop" } : {}),
            required: false,
            min: 0,
            max: null,
            step: 1,
            pointsPer: 0
        } : {
            id: baseId,
            _autoId: baseId,
            label: "New Note",
            type: "textarea",
            ...(supportsPhasesConfig() ? { phase: "teleop" } : {}),
            required: false
        };
        currentConfig.fields.push(newField);
        updateRawFromVisual();
        renderVisualFields();
        
        if (visualFieldsList) {
            setTimeout(() => {
                visualFieldsList.lastElementChild?.scrollIntoView({ behavior: "smooth" });
            }, 50);
        }
    }

    function addSectionHeader() {
        const baseId = ensureUniqueSlug(supportsPhasesConfig() ? "sec_teleop" : "sec_header", collectFieldIds());
        const newSection = {
            id: baseId,
            _autoId: baseId,
            label: "New Section",
            type: "section",
            ...(supportsPhasesConfig() ? { phase: "teleop" } : {}),
            required: false
        };
        currentConfig.fields.push(newSection);
        updateRawFromVisual();
        renderVisualFields();
        
        if (visualFieldsList) {
            setTimeout(() => {
                visualFieldsList.lastElementChild?.scrollIntoView({ behavior: "smooth" });
            }, 50);
        }
    }

    function slugify(text) {
        if (!text) return "";
        return text
            .replace(/[^a-zA-Z0-9\s-_]/g, "")
            .trim()
            .split(/[\s\-_]+/)
            .map((word, index) => {
                if (index === 0) return word.toLowerCase();
                return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
            })
            .join("");
    }

    function collectFieldIds(excludeIndex = -1, excludeField = null) {
        return new Set(
            (currentConfig.fields || [])
                .filter((field, index) => index !== excludeIndex && field !== excludeField)
                .map((field) => field.id)
                .filter((id) => id && id.trim())
        );
    }

    function collectOptionValues(options, excludeOption) {
        return new Set(
            (options || [])
                .filter((option) => option !== excludeOption)
                .map((option) => option.value)
                .filter((value) => value && String(value).trim())
        );
    }

    function ensureUniqueSlug(base, existing) {
        if (!base) return "";
        let candidate = base;
        let counter = 2;
        while (existing && existing.has(candidate)) {
            candidate = `${base}${counter}`;
            counter += 1;
        }
        return candidate;
    }

    function shouldAutoUpdateId(field, currentValue) {
        if (!currentValue) return true;
        if (currentValue.startsWith("field_")) return true;
        if (field && field._autoId && field._autoId === currentValue) return true;
        return false;
    }

    function shouldAutoUpdateOptionValue(option) {
        if (!option) return true;
        if (!option.value) return true;
        if (option._autoValue && option._autoValue === option.value) return true;
        return false;
    }

    function resolveFieldPhase(field) {
        if (!field) return "teleop";
        if (field.phase) {
            const p = String(field.phase).toLowerCase().trim();
            if (p === "general" || p === "") return "teleop";
            if (p === "post" || p === "post_match" || p === "post-match" || p === "postmatch") return "postmatch";
            return p;
        }
        const id = String(field.id || "").toLowerCase();
        if (id.startsWith("auto")) return "auto";
        if (id.startsWith("teleop")) return "teleop";
        if (id.startsWith("endgame")) return "endgame";
        if (id.startsWith("post")) return "postmatch";
        return "teleop";
    }

    function updateRawFromVisual() {
        currentConfig.title = configTitleInput ? configTitleInput.value.trim() : "ObsidianScout";
        currentConfig.version = configVersionInput ? (Number(configVersionInput.value) || 1) : 1;

        const cleanedConfig = cleanConfigForEditor(currentConfig);
        editor.value = JSON.stringify(cleanedConfig, null, 2);
        refreshDuplicateWarning();
        if (collab) {
            viewKeys = collab.commit(cleanedConfig).keys;
            rawBase = collab.lastView;
            rawStale = false;
        }
    }

    /** A field as the editor saves it. Stored fields are shown the same way, so untouched fields never diff. */
    function cleanFieldForEditor(field) {
        const rawType = field.type || "text";
        const canonicalType = canonicalizeFieldType(rawType);

        let normalizedLabel = "";
        if (field.label !== undefined && field.label !== null) {
            if (typeof field.label === 'string') {
                normalizedLabel = field.label.trim();
            } else if (typeof field.label === 'object') {
                const obj = {};
                Object.keys(field.label).forEach((k) => {
                    const v = field.label[k];
                    obj[k] = (typeof v === 'string') ? v.trim() : v;
                });
                normalizedLabel = obj;
            }
        }

        const cleaned = {
            id: field.id ? field.id.trim() : "",
            label: normalizedLabel,
            type: canonicalType,
            required: (canonicalType === "text" || canonicalType === "section") ? false : !!field.required
        };

        if (typeof field.description === "string" && field.description.trim() !== "") {
            cleaned.description = field.description.trim();
        }
        if (typeof field.placeholder === "string" && field.placeholder.trim() !== "") {
            cleaned.placeholder = field.placeholder.trim();
        }
        if (field.defaultValue !== undefined && field.defaultValue !== null) {
            cleaned.defaultValue = field.defaultValue;
        }
        if (canonicalType === "timer" && typeof field.mode === "string" && field.mode.trim() !== "") {
            cleaned.mode = field.mode.trim();
        }
        
        const type = cleaned.type;

        if (supportsPhasesConfig()) {
            if (field.phase) {
                const p = String(field.phase).trim();
                cleaned.phase = (p.toLowerCase() === "general" || p === "") ? "teleop" : p;
            } else {
                cleaned.phase = resolveFieldPhase(field) || "teleop";
            }
        }
        
        if (type === "number" || type === "counter" || type === "rating") {
            if (field.min !== undefined && field.min !== null && field.min !== "") {
                cleaned.min = Number(field.min);
            }
            if (field.max !== undefined && field.max !== null && field.max !== "") {
                cleaned.max = Number(field.max);
            }
            if (field.step !== undefined && field.step !== null && field.step !== "") {
                cleaned.step = Number(field.step);
            }
            const dStep = field.doubleStep !== undefined ? field.doubleStep : field.double_step;
            if (dStep !== undefined && dStep !== null && dStep !== "") {
                cleaned.doubleStep = Number(dStep);
            }
        }
        
        if (supportsPointsConfig() && (type === "number" || type === "counter" || type === "rating" || type === "checkbox")) {
            if (field.pointsPer !== undefined && field.pointsPer !== null && field.pointsPer !== "") {
                cleaned.pointsPer = Number(field.pointsPer);
            }
        }
        
        if (type === "section" || type === "text" || type === "image") {
            delete cleaned.min;
            delete cleaned.max;
            delete cleaned.step;
            delete cleaned.doubleStep;
            delete cleaned.pointsPer;
            delete cleaned.options;
        }
        
        if (type === "select") {
            cleaned.options = (field.options || []).map((opt) => {
                let normalizedOptLabel = "";
                if (opt.label !== undefined && opt.label !== null) {
                    if (typeof opt.label === 'string') {
                        normalizedOptLabel = opt.label.trim();
                    } else if (typeof opt.label === 'object') {
                        const o = {};
                        Object.keys(opt.label).forEach((k) => {
                            const v = opt.label[k];
                            o[k] = (typeof v === 'string') ? v.trim() : v;
                        });
                        normalizedOptLabel = o;
                    }
                }
                return {
                    label: normalizedOptLabel,
                    value: opt.value ? opt.value.trim() : "",
                    ...(supportsPointsConfig() ? { points: opt.points !== undefined && opt.points !== null ? Number(opt.points) : 0 } : {})
                };
            });
        }
        
        return cleaned;
    }

    function cleanConfigForEditor(config) {
        const enableRoles = activeConfigKind === "qual" && !!config.enableRobotRoleCollection;
        return {
            title: String(config.title ?? "").trim(),
            version: Number(config.version) || 1,
            fields: (config.fields || []).map(cleanFieldForEditor),
            analytics: config.analytics || [],
            enableRobotRoleCollection: enableRoles,
            // Scouting forms read the snake_case key.
            ...(activeConfigKind === "qual" ? { enable_robot_role_collection: enableRoles } : {}),
            ...(activeConfigKind === "game" && config.layout && typeof config.layout === "object" && !Array.isArray(config.layout) ? { layout: config.layout } : {})
        };
    }

    function refreshDuplicateWarning() {
        if (visualFieldsList && window.ObsidianscoutConfigDuplicates) {
            window.ObsidianscoutConfigDuplicates.renderDuplicateWarning(visualFieldsList, currentConfig);
        }
    }
});

function wireTabs() {
    const tabs = document.querySelectorAll(".tab");
    const panels = document.querySelectorAll("[data-panel]");
    tabs.forEach((tab) => {
        if (tab.id === "btn-visual-editor" || tab.id === "btn-raw-editor" || tab.id === "btn-canvas-editor" || tab.dataset.configKind) {
            return;
        }
        tab.addEventListener("click", () => {
            tabs.forEach((item) => {
                if (item.id !== "btn-visual-editor" && item.id !== "btn-raw-editor" && item.id !== "btn-canvas-editor" && !item.dataset.configKind) {
                    item.classList.remove("active");
                }
            });
            panels.forEach((panel) => panel.classList.add("hidden"));
            tab.classList.add("active");
            const target = tab.dataset.tab;
            document.querySelector(`[data-panel='${target}']`).classList.remove("hidden");
        });
    });
}

function isValidJson(text) {
    try {
        JSON.parse(text);
        return true;
    } catch (error) {
        return false;
    }
}

/** #42: fills the two defense field pickers with the match form's fields, keeping the saved choice selected. */
async function fillDefenseFieldOptions(fieldsOverride) {
    const selects = ["settings-defense-played", "settings-defended"].map((id) => document.getElementById(id)).filter(Boolean);
    if (!selects.length) return;
    let fields = Array.isArray(fieldsOverride) ? fieldsOverride : [];
    if (!Array.isArray(fieldsOverride)) {
        try {
            const cfg = await Obsidianscout.request("/api/config?local=true");
            fields = (cfg && cfg.fields) || [];
        } catch (e) { return; }
    }
    const label = (f) => (f.label && typeof f.label === "object") ? (f.label.en || Object.values(f.label)[0] || f.id) : (f.label || f.id);
    const usable = fields.filter((f) => !["label", "divider", "section", "header"].includes(String(f.type || "").toLowerCase()));
    selects.forEach((sel) => {
        const keep = sel.value || sel.dataset.value || "";
        const none = sel.options[0] ? sel.options[0].outerHTML : '<option value=""></option>';
        sel.innerHTML = none + usable.map((f) => `<option value="${Obsidianscout.escapeHtml(f.id)}">${Obsidianscout.escapeHtml(label(f))} (${Obsidianscout.escapeHtml(f.type)})</option>`).join("");
        if (keep && !usable.some((f) => f.id === keep)) sel.insertAdjacentHTML("beforeend", `<option value="${Obsidianscout.escapeHtml(keep)}">${Obsidianscout.escapeHtml(keep)}</option>`);
        sel.value = keep;
    });
}

