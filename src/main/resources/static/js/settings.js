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

    /** Resize an image File to a square JPEG data-URL (max `size` px). */
    async function resizeImageToBase64(file, size = 384) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => {
                const img = new Image();
                img.onload = () => {
                    const canvas = document.createElement("canvas");
                    canvas.width = size;
                    canvas.height = size;
                    const ctx = canvas.getContext("2d");
                    ctx.fillStyle = "#ffffff";
                    ctx.fillRect(0, 0, size, size);
                    const srcSize = Math.min(img.width, img.height);
                    const sx = (img.width - srcSize) / 2;
                    const sy = (img.height - srcSize) / 2;
                    ctx.drawImage(img, sx, sy, srcSize, srcSize, 0, 0, size, size);
                    resolve(canvas.toDataURL("image/jpeg", 0.85));
                };
                img.onerror = reject;
                img.src = e.target.result;
            };
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    }

    function wirePersonalAvatarWidget(currentMe) {
        const avatarImg = document.getElementById("personal-avatar-img");
        const avatarPlaceholder = document.getElementById("personal-avatar-placeholder");
        const avatarInput = document.getElementById("personal-avatar-input");
        const avatarRemove = document.getElementById("personal-avatar-remove");
        if (!avatarImg || !avatarPlaceholder || !avatarInput || !avatarRemove) return;

        function renderAvatar(profilePicture) {
            if (profilePicture) {
                avatarImg.src = profilePicture;
                avatarImg.style.display = "block";
                avatarPlaceholder.style.display = "none";
            } else {
                const initials = (currentMe.username || "?").slice(0, 2).toUpperCase();
                let hue = 0;
                for (let i = 0; i < (currentMe.username || "").length; i++) {
                    hue = (hue + currentMe.username.charCodeAt(i) * 37) % 360;
                }
                avatarPlaceholder.textContent = initials;
                avatarPlaceholder.style.setProperty("--avatar-hue", hue + "deg");
                avatarPlaceholder.style.display = "flex";
                avatarImg.style.display = "none";
                avatarImg.src = "";
            }
        }
        renderAvatar(currentMe.profilePicture);

        [avatarImg, avatarPlaceholder].forEach((el) => {
            el.addEventListener("click", () => avatarInput.click());
        });

        avatarInput.addEventListener("change", async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            try {
                const base64 = await resizeImageToBase64(file, 384);
                const updated = await Obsidianscout.request("/api/user/profile-picture", {
                    method: "PUT",
                    json: { profilePicture: base64 }
                });
                renderAvatar(updated.profilePicture);
                Obsidianscout.refreshNavAvatar(updated.profilePicture);
                Obsidianscout.showToast("Profile picture updated", "success");
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to upload picture", "error");
            }
            avatarInput.value = "";
        });

        avatarRemove.addEventListener("click", async () => {
            try {
                await Obsidianscout.request("/api/user/profile-picture", {
                    method: "PUT",
                    json: { clearProfilePicture: true }
                });
                renderAvatar(null);
                Obsidianscout.refreshNavAvatar(null);
                Obsidianscout.showToast("Profile picture removed", "success");
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to remove picture", "error");
            }
        });
    }

    function wirePersonalUsernameWidget(currentMe) {
        const personalUsername = document.getElementById("personal-username");
        const personalSaveUsername = document.getElementById("personal-save-username");
        if (!personalUsername || !personalSaveUsername) return;

        personalUsername.value = currentMe.username || "";

        personalSaveUsername.addEventListener("click", async () => {
            const usernameVal = personalUsername.value.trim();
            if (!usernameVal) {
                Obsidianscout.showToast("Username cannot be blank", "error");
                return;
            }
            if (usernameVal === currentMe.username) {
                Obsidianscout.showToast("Username is already set to this", "info");
                return;
            }
            try {
                const updated = await Obsidianscout.request("/api/user/profile-picture", {
                    method: "PUT",
                    json: { username: usernameVal }
                });
                currentMe.username = updated.username;
                personalUsername.value = updated.username || "";
                try {
                    localStorage.removeItem("cache:/api/auth/me");
                    localStorage.removeItem("etag:/api/auth/me");
                } catch (e) {}
                Obsidianscout.setUserBadge(currentMe);

                // Update avatar initials placeholder if custom photo is not set
                const avatarImg = document.getElementById("personal-avatar-img");
                const avatarPlaceholder = document.getElementById("personal-avatar-placeholder");
                if (avatarPlaceholder && (!avatarImg || avatarImg.style.display === "none")) {
                    const initials = (currentMe.username || "?").slice(0, 2).toUpperCase();
                    let hue = 0;
                    for (let i = 0; i < (currentMe.username || "").length; i++) {
                        hue = (hue + currentMe.username.charCodeAt(i) * 37) % 360;
                    }
                    avatarPlaceholder.textContent = initials;
                    avatarPlaceholder.style.setProperty("--avatar-hue", hue + "deg");
                }

                Obsidianscout.showToast("Username updated successfully", "success");
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to update username", "error");
            }
        });
    }

    function wirePersonalPasswordWidget() {
        const passwordInput = document.getElementById("personal-password");
        const confirmInput = document.getElementById("personal-confirm-password");
        const savePasswordBtn = document.getElementById("personal-save-password");
        if (!passwordInput || !confirmInput || !savePasswordBtn) return;

        savePasswordBtn.addEventListener("click", async () => {
            const password = passwordInput.value;
            const confirm = confirmInput.value;

            if (!password) {
                Obsidianscout.showToast("Please enter a new password", "error");
                return;
            }
            if (password !== confirm) {
                Obsidianscout.showToast("Passwords do not match", "error");
                return;
            }

            try {
                await Obsidianscout.request("/api/user/profile-picture", {
                    method: "PUT",
                    json: { password: password }
                });
                passwordInput.value = "";
                confirmInput.value = "";
                Obsidianscout.showToast("Password updated successfully", "success");
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to update password", "error");
            }
        });
    }

    function wirePersonalEmailWidget(currentMe) {
        const personalEmail = document.getElementById("personal-email");
        const personalSaveEmail = document.getElementById("personal-save-email");
        if (!personalEmail || !personalSaveEmail) return;

        personalEmail.value = currentMe.email || "";

        personalSaveEmail.addEventListener("click", async () => {
            const emailVal = personalEmail.value.trim();
            try {
                const updated = await Obsidianscout.request("/api/user/profile-picture", {
                    method: "PUT",
                    json: { email: emailVal }
                });
                currentMe.email = updated.email;
                personalEmail.value = updated.email || "";
                Obsidianscout.showToast("Email address updated", "success");
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to update email", "error");
            }
        });
    }

    function wirePersonalNotificationPrefWidget(currentMe) {
        const personalNotifPref = document.getElementById("personal-notification-pref");
        if (!personalNotifPref) return;

        personalNotifPref.value = currentMe.notificationPreference || "all";

        personalNotifPref.addEventListener("change", async (e) => {
            const val = e.target.value;
            try {
                const updated = await Obsidianscout.request("/api/user/profile-picture", {
                    method: "PUT",
                    json: { notificationPreference: val }
                });
                currentMe.notificationPreference = updated.notificationPreference;
                personalNotifPref.value = updated.notificationPreference || "all";
                Obsidianscout.showToast("Notification preferences updated", "success");
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to update notification preferences", "error");
            }
        });
    }

    async function wirePersonalSlackPrefWidget() {
        const select = document.getElementById("personal-slack-pref");
        if (!select) return;
        try {
            const current = await Obsidianscout.request("/api/slack/me/preference", { noCache: true });
            select.value = (current && current.preference) || "all";
        } catch (err) {
            select.value = "all";
        }
        select.addEventListener("change", async (e) => {
            try {
                const updated = await Obsidianscout.request("/api/slack/me/preference", {
                    method: "PUT",
                    json: { preference: e.target.value }
                });
                select.value = updated.preference || "all";
                Obsidianscout.showToast(Obsidianscout.t ? Obsidianscout.t("slack.pref_saved", "Slack banner preference updated") : "Slack banner preference updated", "success");
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to update Slack banner preference", "error");
            }
        });
    }

    function wirePersonalBugReportPrefWidget(currentMe) {
        const personalBugPref = document.getElementById("personal-bug-report-pref");
        if (!personalBugPref) return;

        personalBugPref.value = currentMe.bugReportPreference || Obsidianscout.safeGetItem("obsidianscout:bug_report_preference") || "ask";

        personalBugPref.addEventListener("change", async (e) => {
            const val = e.target.value;
            try {
                Obsidianscout.safeSetItem("obsidianscout:bug_report_preference", val);
                const updated = await Obsidianscout.request("/api/user/profile-picture", {
                    method: "PUT",
                    json: { bugReportPreference: val }
                });
                currentMe.bugReportPreference = updated.bugReportPreference || val;
                personalBugPref.value = updated.bugReportPreference || val;
                try {
                    localStorage.removeItem("cache:/api/auth/me");
                    localStorage.removeItem("etag:/api/auth/me");
                } catch (_) {}
                Obsidianscout.showToast("Bug reporting preference updated", "success");
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to update bug reporting preference", "error");
            }
        });
    }

    function wirePersonalLocalAiPrefWidget(currentMe) {
        const localAiPref = document.getElementById("personal-local-ai-pref");
        if (!localAiPref) return;

        const panel = document.getElementById("personal-local-ai-panel");
        const modelsHost = document.getElementById("personal-local-ai-models");
        const tr = (key, fallback) => (typeof Obsidianscout.t === "function" ? Obsidianscout.t(key, fallback) : fallback);

        // Per-device model picker (loaded only when the feature is on).
        async function syncPanel() {
            if (!panel) return;
            const showPanel = currentMe.localAiEnabled || window.localStorage.getItem("obsidianscout.voiceScout") === "1";
            panel.classList.toggle("hidden", !showPanel);
            if (showPanel && modelsHost) {
                try {
                    const ui = (await import("/js/ai/ai-ui.js")).default;
                    await ui.mountSettingsPanel(modelsHost);
                } catch (err) {
                    modelsHost.textContent = err.message || String(err);
                }
            }
        }

        localAiPref.value = currentMe.localAiEnabled ? "enabled" : "disabled";
        syncPanel();

        // Voice scouting is a per-device preference, off by default.
        const voicePref = document.getElementById("personal-voice-scout-pref");
        if (voicePref) {
            voicePref.value = window.localStorage.getItem("obsidianscout.voiceScout") === "1" ? "enabled" : "disabled";
            voicePref.addEventListener("change", () => {
                if (voicePref.value === "enabled") window.localStorage.setItem("obsidianscout.voiceScout", "1");
                else window.localStorage.removeItem("obsidianscout.voiceScout");
                syncPanel();
            });
        }

        localAiPref.addEventListener("change", async (e) => {
            const enabled = e.target.value === "enabled";
            try {
                const updated = await Obsidianscout.request("/api/user", {
                    method: "PUT",
                    json: { localAiEnabled: enabled }
                });
                currentMe.localAiEnabled = !!updated.localAiEnabled;
                localAiPref.value = currentMe.localAiEnabled ? "enabled" : "disabled";
                try {
                    localStorage.removeItem("cache:/api/auth/me");
                    localStorage.removeItem("etag:/api/auth/me");
                } catch (_) {}
                if (typeof Obsidianscout.removeHttpCache === "function") {
                    try { await Obsidianscout.removeHttpCache("/api/auth/me"); } catch (_) {}
                }
                Obsidianscout.adjustNavForRole(currentMe);
                Obsidianscout.showToast(currentMe.localAiEnabled
                    ? tr("ai.settings.toast_enabled", "Local AI Assistant enabled")
                    : tr("ai.settings.toast_disabled", "Local AI Assistant disabled"), "success");
                if (!currentMe.localAiEnabled) {
                    const ai = (await import("/js/ai/local-ai.js")).default;
                    if (await window.Obsidianscout.confirmDialog(tr("ai.settings.confirm_delete", "Also delete AI models downloaded to this device?"), { danger: true })) {
                        await ai.deleteAllDownloaded();
                        await ai.idbClear("summaries");
                        await ai.idbClear("conversations");
                    }
                }
                await syncPanel();
            } catch (err) {
                localAiPref.value = currentMe.localAiEnabled ? "enabled" : "disabled";
                Obsidianscout.showToast(err.message || "Failed to update Local AI preference", "error");
            }
        });
    }

    function wirePersonalNonScoutingToolsPrefWidget(currentMe) {
        const pref = document.getElementById("personal-non-scouting-tools-pref");
        if (!pref) return;

        pref.value = currentMe.nonScoutingToolsEnabled ? "enabled" : "disabled";

        pref.addEventListener("change", async (e) => {
            const enabled = e.target.value === "enabled";
            try {
                const updated = await Obsidianscout.request("/api/user", {
                    method: "PUT",
                    json: { nonScoutingToolsEnabled: enabled }
                });
                currentMe.nonScoutingToolsEnabled = !!updated.nonScoutingToolsEnabled;
                pref.value = currentMe.nonScoutingToolsEnabled ? "enabled" : "disabled";
                try {
                    localStorage.removeItem("cache:/api/auth/me");
                    localStorage.removeItem("etag:/api/auth/me");
                } catch (_) {}
                if (typeof Obsidianscout.removeHttpCache === "function") {
                    try { await Obsidianscout.removeHttpCache("/api/auth/me"); } catch (_) {}
                }
                Obsidianscout.adjustNavForRole(currentMe);
                Obsidianscout.showToast(currentMe.nonScoutingToolsEnabled
                    ? "Non-scouting tools enabled"
                    : "Non-scouting tools disabled", "success");
            } catch (err) {
                pref.value = currentMe.nonScoutingToolsEnabled ? "enabled" : "disabled";
                Obsidianscout.showToast(err.message || "Failed to update Non-Scouting Tools preference", "error");
            }
        });
    }

    function wirePersonalTutorialPrefWidget(currentMe) {
        const tutorialPref = document.getElementById("personal-tutorial-pref");
        if (!tutorialPref) return;

        tutorialPref.value = Obsidianscout.getTutorialMode ? Obsidianscout.getTutorialMode() : (Obsidianscout.safeGetItem("obsidianscout:tutorial_mode") || "standard");

        tutorialPref.addEventListener("change", (e) => {
            const val = e.target.value;
            if (typeof Obsidianscout.setTutorialMode === "function") {
                Obsidianscout.setTutorialMode(val);
            } else {
                Obsidianscout.safeSetItem("obsidianscout:tutorial_mode", val);
            }
            Obsidianscout.showToast("Tutorial guide preference updated", "success");
        });
    }

    function wirePersonalDeleteAccountWidget(currentMe) {
        const deleteBtn = document.getElementById("personal-delete-account");
        if (!deleteBtn) return;

        deleteBtn.addEventListener("click", async () => {
            const confirmed = await window.Obsidianscout.confirmDialog("Are you absolutely sure you want to delete your account? This action cannot be undone and you will be immediately signed out.", { danger: true });
            if (!confirmed) return;

            try {
                await Obsidianscout.request("/api/user", {
                    method: "DELETE"
                });
                Obsidianscout.showToast("Account deleted successfully", "success");
                window.location.href = "/";
            } catch (err) {
                Obsidianscout.showToast(err.message || "Failed to delete account", "error");
            }
        });
    }

    /** Slow-connection mode: queues bulk downloads behind uploads and answers scouting/analytics pages from this device. */
    function wireLowBandwidthPrefWidget() {
        const select = document.getElementById("personal-low-bandwidth-pref");
        const status = document.getElementById("personal-low-bandwidth-status");
        if (!select || typeof Obsidianscout.getLowBandwidthMode !== "function") return;

        const renderStatus = () => {
            if (!status) return;
            const stats = Obsidianscout.getLinkStats();
            const speed = stats.kbps !== null ? `about ${stats.kbps} kbps` : "not measured yet";
            const latency = stats.rttMs !== null ? `, ${stats.rttMs} ms response time` : "";
            status.textContent = `${stats.low ? "On" : "Off"} right now. Connection: ${speed}${latency}.`;
        };

        select.value = Obsidianscout.getLowBandwidthMode();
        renderStatus();
        window.addEventListener("obsidianscout:link-quality-changed", renderStatus);
        select.addEventListener("change", (e) => {
            Obsidianscout.setLowBandwidthMode(e.target.value);
            renderStatus();
            Obsidianscout.showToast("Personal settings saved", "success");
        });
    }

    function wirePersonalReviewBeforeSubmitPrefWidget() {
        const pref = document.getElementById("personal-review-before-submit-pref");
        if (!pref) return;

        pref.value = Obsidianscout.safeGetItem("obsidianscout:review_before_submit") || "enabled";

        pref.addEventListener("change", (e) => {
            Obsidianscout.safeSetItem("obsidianscout:review_before_submit", e.target.value);
            Obsidianscout.showToast("Personal settings saved", "success");
        });
    }

    function wirePersonalNextMatchToastPrefWidget() {
        const pref = document.getElementById("personal-next-match-toast-pref");
        if (!pref) return;

        pref.value = Obsidianscout.safeGetItem("obsidianscout:next_match_toast") || "enabled";

        pref.addEventListener("change", (e) => {
            const enabled = e.target.value !== "disabled";
            Obsidianscout.safeSetItem("obsidianscout:next_match_toast", enabled ? "enabled" : "disabled");
            if (typeof Obsidianscout.setNextMatchToastEnabled === "function") {
                Obsidianscout.setNextMatchToastEnabled(enabled);
            }
            Obsidianscout.showToast("Personal settings saved", "success");
        });
    }

    function wirePersonalKeepScreenOnPrefWidget() {
        const pref = document.getElementById("personal-keep-screen-on-pref");
        if (!pref) return;

        pref.value = Obsidianscout.safeGetItem("obsidianscout:keep_screen_on") || "enabled";

        pref.addEventListener("change", (e) => {
            Obsidianscout.safeSetItem("obsidianscout:keep_screen_on", e.target.value);
            Obsidianscout.showToast("Personal settings saved", "success");
        });
    }

    function wirePersonalHapticPrefWidget() {
        const personalHapticPref = document.getElementById("personal-haptic-pref");
        if (!personalHapticPref) return;

        personalHapticPref.value = Obsidianscout.safeGetItem("obsidianscout:haptic_feedback") || "enabled";

        personalHapticPref.addEventListener("change", (e) => {
            const val = e.target.value;
            Obsidianscout.safeSetItem("obsidianscout:haptic_feedback", val);
            Obsidianscout.showToast("Personal settings saved", "success");
            if (val === "enabled" && typeof Obsidianscout.triggerHaptic === "function") {
                Obsidianscout.triggerHaptic("success");
            }
        });
    }

    function wirePersonalNavLayoutWidget() {
        const personalNavLayoutSelect = document.getElementById("personal-nav-layout");
        if (!personalNavLayoutSelect) return;

        let savedVal = Obsidianscout.safeGetItem("obsidianscout:nav_layout") || "sidebar-left";
        if (savedVal === "sidebar") savedVal = "sidebar-left";
        if (savedVal === "topbar") savedVal = "topbar-top";
        personalNavLayoutSelect.value = savedVal;

        personalNavLayoutSelect.addEventListener("change", (e) => {
            const val = e.target.value;
            Obsidianscout.safeSetItem("obsidianscout:nav_layout", val);
            if (typeof Obsidianscout.applyNavLayout === "function") {
                Obsidianscout.applyNavLayout(val);
            }
            Obsidianscout.showToast("Personal settings saved", "success");
        });
    }

    function wirePersonalThemeWidget() {
        const themeSelect = document.getElementById("personal-theme-mode");
        if (!themeSelect) return;

        const syncThemeSelect = () => {
            const style = typeof Obsidianscout.getUiStyle === "function"
                ? Obsidianscout.getUiStyle()
                : (Obsidianscout.safeGetItem("obsidian-ui-style") || "frosted");
            const frosted = style === "frosted";
            const t = typeof Obsidianscout.t === "function" ? Obsidianscout.t : (_k, fallback) => fallback;
            themeSelect.replaceChildren();
            const makeOpt = (value, i18nKey, fallback) => {
                const opt = document.createElement("option");
                opt.value = value;
                opt.setAttribute("data-i18n", i18nKey);
                opt.textContent = t(i18nKey, fallback);
                return opt;
            };
            if (!frosted) {
                themeSelect.appendChild(makeOpt("default", "theme.mode_default_option", "Default (Dark Grey & Purple)"));
            }
            themeSelect.appendChild(makeOpt("dark", "theme.mode_dark_option", "Dark Mode"));
            themeSelect.appendChild(makeOpt("light", "theme.mode_light_option", "Light Mode"));
            const current = typeof Obsidianscout.getThemeMode === "function"
                ? Obsidianscout.getThemeMode()
                : (Obsidianscout.safeGetItem("obsidian-theme") || "default");
            if (frosted) {
                themeSelect.value = current === "light" ? "light" : "dark";
            } else {
                themeSelect.value = (current === "dark" || current === "light") ? current : "default";
            }
        };
        syncThemeSelect();
        window.addEventListener("obsidian:ui-style-changed", syncThemeSelect);

        themeSelect.addEventListener("change", (e) => {
            const val = e.target.value;
            if (typeof Obsidianscout.setThemeMode === "function") {
                Obsidianscout.setThemeMode(val);
            } else {
                Obsidianscout.safeSetItem("obsidian-theme", val);
            }
            Obsidianscout.showToast(Obsidianscout.t("config.theme_mode_saved", "Theme updated"), "success");
        });

        window.addEventListener("obsidian:theme-changed", syncThemeSelect);
    }

    function wirePersonalUiStyleWidget() {
        const styleSelect = document.getElementById("personal-ui-style");
        if (!styleSelect) return;
        const themeSelect = document.getElementById("personal-theme-mode");
        const navSelect = document.getElementById("personal-nav-layout");

        const sync = () => {
            const style = typeof Obsidianscout.getUiStyle === "function"
                ? Obsidianscout.getUiStyle()
                : (Obsidianscout.safeGetItem("obsidian-ui-style") || "frosted");
            styleSelect.value = style;
            // Only poster styles bring their own colours and masthead; both frosted and old default use theme controls.
            const poster = String(style).startsWith("poster-");
            if (themeSelect) themeSelect.disabled = poster;
            if (navSelect) navSelect.disabled = poster;
        };
        sync();

        styleSelect.addEventListener("change", (e) => {
            if (typeof Obsidianscout.setUiStyle === "function") {
                Obsidianscout.setUiStyle(e.target.value);
            } else {
                Obsidianscout.safeSetItem("obsidian-ui-style", e.target.value);
            }
            sync();
            Obsidianscout.showToast(Obsidianscout.t("config.ui_style_saved", "Interface style updated"), "success");
        });

        window.addEventListener("obsidian:ui-style-changed", sync);
    }

    function wirePersonalFontWidget() {
        const fontSelect = document.getElementById("personal-font-preset");
        const customWrap = document.getElementById("personal-custom-font-wrap");
        const customInput = document.getElementById("personal-custom-font");
        const customApply = document.getElementById("personal-custom-font-apply");
        if (!fontSelect) return;

        const savedPreset = Obsidianscout.safeGetItem("obsidian-font-preset") || "default";
        const savedCustom = Obsidianscout.safeGetItem("obsidian-custom-font") || "";
        fontSelect.value = savedPreset;
        if (customInput) customInput.value = savedCustom;

        function syncCustomWrap(preset) {
            if (customWrap) {
                customWrap.classList.toggle("hidden", preset !== "custom");
            }
        }
        syncCustomWrap(savedPreset);

        fontSelect.addEventListener("change", (e) => {
            const val = e.target.value;
            Obsidianscout.safeSetItem("obsidian-font-preset", val);
            syncCustomWrap(val);
            const customName = customInput ? customInput.value : savedCustom;
            if (typeof Obsidianscout.applyCustomFont === "function") {
                Obsidianscout.applyCustomFont(val, customName);
            }
            Obsidianscout.showToast("Font preference updated", "success");
        });

        function applyCustomInput() {
            if (!customInput) return;
            const raw = customInput.value.trim();
            Obsidianscout.safeSetItem("obsidian-custom-font", raw);
            if (typeof Obsidianscout.applyCustomFont === "function") {
                Obsidianscout.applyCustomFont(fontSelect.value, raw);
            }
            Obsidianscout.showToast("Custom font applied", "success");
        }

        if (customApply) {
            customApply.addEventListener("click", applyCustomInput);
        }
        if (customInput) {
            customInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    applyCustomInput();
                }
            });
        }
    }

    // Initialize personal setting dropdown
    const personalDisplaySelect = document.getElementById("personal-team-display");
    if (personalDisplaySelect) {
        personalDisplaySelect.value = Obsidianscout.safeGetItem("obsidianscout:team_display") || "merged";
        personalDisplaySelect.addEventListener("change", (e) => {
            Obsidianscout.safeSetItem("obsidianscout:team_display", e.target.value);
            Obsidianscout.showToast("Personal settings saved", "success");
            window.dispatchEvent(new CustomEvent("obsidianscout:teamdisplaychange", { detail: { format: e.target.value } }));
        });
    }

    function wirePersonalNodeAlertsWidget(currentMe) {
        const container = document.getElementById("personal-node-alerts-container");
        const toggle = document.getElementById("personal-node-alerts-toggle");
        if (!container || !toggle) return;

        if (currentMe.role === "SUPERADMIN") {
            container.classList.remove("hidden");
            toggle.checked = !!currentMe.nodeAlertsEnabled;

            toggle.addEventListener("change", async (e) => {
                const enrolled = e.target.checked;
                try {
                    const updated = await Obsidianscout.request("/api/user/profile-picture", {
                        method: "PUT",
                        json: { nodeAlertsEnabled: enrolled }
                    });
                    currentMe.nodeAlertsEnabled = updated.nodeAlertsEnabled;
                    toggle.checked = !!updated.nodeAlertsEnabled;
                    try {
                        localStorage.removeItem("cache:/api/auth/me");
                        localStorage.removeItem("etag:/api/auth/me");
                    } catch (e) {}
                    Obsidianscout.showToast(enrolled ? "Enrolled in node health alerts" : "Unsubscribed from node health alerts", "success");
                } catch (err) {
                    toggle.checked = !enrolled;
                    Obsidianscout.showToast(err.message || "Failed to update node alert settings", "error");
                }
            });
        } else {
            container.classList.add("hidden");
        }
    }

    function wirePersonalDeviceSessionsWidget(currentMe) {
        const listEl = document.getElementById("personal-sessions-list");
        const loadingEl = document.getElementById("personal-sessions-loading");
        const revokeOthersBtn = document.getElementById("revoke-other-sessions-btn");
        const cleanupDuplicatesBtn = document.getElementById("cleanup-duplicate-sessions-btn");
        if (!listEl) return;

        function formatRelativeTime(dateStr) {
            if (!dateStr) return "Unknown";
            try {
                const date = new Date(dateStr);
                const now = new Date();
                const diffMs = now - date;
                const diffSec = Math.floor(diffMs / 1000);
                if (diffSec < 60) return "Active just now";
                const diffMin = Math.floor(diffSec / 60);
                if (diffMin < 60) return `${diffMin}m ago`;
                const diffHours = Math.floor(diffMin / 60);
                if (diffHours < 24) return `${diffHours}h ago`;
                const diffDays = Math.floor(diffHours / 24);
                if (diffDays < 7) return `${diffDays}d ago`;
                return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
            } catch (e) {
                return dateStr;
            }
        }

        function getDeviceIcon(clientType, deviceName) {
            const name = (deviceName || "").toLowerCase();
            if (clientType === "mobile" || name.includes("iphone") || name.includes("ipad") || name.includes("android") || name.includes("mobile")) {
                return '<span class="material-symbols-outlined">smartphone</span>';
            }
            if (name.includes("windows") || name.includes("mac") || name.includes("linux") || name.includes("chromeos")) {
                return '<span class="material-symbols-outlined">laptop</span>';
            }
            return '<span class="material-symbols-outlined">public</span>';
        }

        async function loadSessions() {
            try {
                if (loadingEl) loadingEl.style.display = "block";
                listEl.innerHTML = "";

                const res = await Obsidianscout.request("/api/user/sessions", { method: "GET" });
                const sessions = (res && res.sessions) ? res.sessions : [];

                if (loadingEl) loadingEl.style.display = "none";

                if (!sessions || sessions.length === 0) {
                    listEl.innerHTML = `<div style="padding: 12px; color: var(--text-muted, #888); font-size: 14px;">No active sessions found.</div>`;
                    return;
                }

                sessions.forEach((s) => {
                    const icon = getDeviceIcon(s.clientType, s.deviceName);
                    const lastActive = formatRelativeTime(s.lastActiveAt);
                    const createdAt = s.createdAt ? new Date(s.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
                    
                    const item = document.createElement("div");
                    item.className = "card";
                    item.style.cssText = `
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        flex-wrap: wrap;
                        gap: 16px;
                        padding: 14px 18px;
                        border-radius: var(--radius);
                        border: 1px solid ${s.isCurrent ? "var(--accent, #3b82f6)" : "var(--border-color, rgba(255,255,255,0.08))"};
                        background: ${s.isCurrent ? "rgba(59, 130, 246, 0.05)" : "var(--card-bg, rgba(255,255,255,0.02))"};
                    `;

                    const escapedDevice = Obsidianscout.escapeHtml ? Obsidianscout.escapeHtml(s.deviceName || "Unknown Device") : (s.deviceName || "Unknown Device");
                    const escapedIp = s.ipAddress ? (Obsidianscout.escapeHtml ? Obsidianscout.escapeHtml(s.ipAddress) : s.ipAddress) : "";

                    item.innerHTML = `
                        <div style="display: flex; align-items: center; gap: 14px; min-width: 220px; flex: 1;">
                            <div style="font-size: 28px; line-height: 1; display: flex; align-items: center; justify-content: center; width: 44px; height: 44px; border-radius: var(--radius); background: var(--bg-surface, rgba(255,255,255,0.05));">
                                ${icon}
                            </div>
                            <div>
                                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                                    <strong style="font-size: 15px; color: var(--text-primary, #fff);">${escapedDevice}</strong>
                                    ${s.isCurrent ? `<span style="background: rgba(34, 197, 94, 0.15); color: #22c55e; border: 1px solid rgba(34, 197, 94, 0.3); font-size: 11px; padding: 2px 7px; border-radius: var(--radius-sm); font-weight: 600;">This Device (Active)</span>` : ""}
                                </div>
                                <div style="font-size: 13px; color: var(--text-muted, #888); margin-top: 4px; display: flex; flex-wrap: wrap; gap: 12px;">
                                    ${escapedIp ? `<span><span class="material-symbols-outlined">public</span> ${escapedIp}</span>` : ""}
                                    <span><span class="material-symbols-outlined">schedule</span> Last active: ${lastActive}</span>
                                    ${createdAt ? `<span><span class="material-symbols-outlined">calendar_today</span> Signed in: ${createdAt}</span>` : ""}
                                </div>
                            </div>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px;">
                            <button class="btn ${s.isCurrent ? "outline" : "danger"}" type="button" data-session-id="${s.id}" data-is-current="${s.isCurrent}" style="padding: 6px 14px; font-size: 13px; border-radius: var(--radius-sm); font-weight: 500;">
                                ${s.isCurrent ? "Log Out" : "Revoke Access"}
                            </button>
                        </div>
                    `;

                    const btn = item.querySelector("button[data-session-id]");
                    btn.addEventListener("click", async () => {
                        const isCurr = btn.dataset.isCurrent === "true";
                        const promptMsg = isCurr
                            ? "Are you sure you want to log out of this device?"
                            : `Revoke authorization for ${s.deviceName || "this device"}? That device will be immediately logged out.`;
                        if (!await window.Obsidianscout.confirmDialog(promptMsg, { danger: true })) return;

                        try {
                            btn.disabled = true;
                            btn.textContent = "Revoking...";
                            await Obsidianscout.request(`/api/user/sessions/${s.id}`, {
                                method: "DELETE"
                            });
                            Obsidianscout.showToast(isCurr ? "Logged out" : "Authorization revoked", "success");
                            if (isCurr) {
                                window.location.href = "/";
                            } else {
                                await loadSessions();
                            }
                        } catch (err) {
                            btn.disabled = false;
                            btn.textContent = isCurr ? "Log Out" : "Revoke Access";
                            Obsidianscout.showToast(err.message || "Failed to revoke authorization", "error");
                        }
                    });

                    listEl.appendChild(item);
                });
            } catch (err) {
                if (loadingEl) loadingEl.style.display = "none";
                listEl.innerHTML = `<div style="padding: 12px; color: var(--danger, #ef4444); font-size: 14px;">Failed to load active sessions: ${err.message || "Network error"}</div>`;
            }
        }

        if (cleanupDuplicatesBtn) {
            cleanupDuplicatesBtn.addEventListener("click", async () => {
                try {
                    cleanupDuplicatesBtn.disabled = true;
                    cleanupDuplicatesBtn.innerHTML = `<span class="material-symbols-outlined fa-spin" style="">progress_activity</span> Cleaning...`;
                    const res = await Obsidianscout.request("/api/user/sessions?duplicatesOnly=true", {
                        method: "DELETE"
                    });
                    const count = (res && res.revokedCount !== undefined) ? res.revokedCount : 0;
                    if (count > 0) {
                        Obsidianscout.showToast(`Cleaned up ${count} duplicate or stale device session(s)`, "success");
                    } else {
                        Obsidianscout.showToast("No duplicate sessions found. Everything is tidy!", "info");
                    }
                    await loadSessions();
                } catch (err) {
                    Obsidianscout.showToast(err.message || "Failed to clean duplicate sessions", "error");
                } finally {
                    cleanupDuplicatesBtn.disabled = false;
                    cleanupDuplicatesBtn.innerHTML = `<span class="material-symbols-outlined">cleaning_services</span> Clean Up Duplicates`;
                }
            });
        }

        if (revokeOthersBtn) {
            revokeOthersBtn.addEventListener("click", async () => {
                const confirmed = await window.Obsidianscout.confirmDialog("Are you sure you want to log out of all other devices and revoke their authorizations? Only your current device will remain logged in.", { danger: true });
                if (!confirmed) return;

                try {
                    revokeOthersBtn.disabled = true;
                    revokeOthersBtn.textContent = "Revoking...";
                    const res = await Obsidianscout.request("/api/user/sessions?othersOnly=true", {
                        method: "DELETE"
                    });
                    const count = res && res.revokedCount !== undefined ? res.revokedCount : "All other";
                    Obsidianscout.showToast(`Revoked ${count} other device authorization(s)`, "success");
                    await loadSessions();
                } catch (err) {
                    Obsidianscout.showToast(err.message || "Failed to revoke other sessions", "error");
                } finally {
                    revokeOthersBtn.disabled = false;
                    revokeOthersBtn.textContent = "Revoke All Other Devices";
                }
            });
        }

        loadSessions();
    }

    function wirePersonalPasskeysWidget() {
        const passkeysCard = document.getElementById("personal-passkeys-card");
        const passkeysList = document.getElementById("passkeys-list");
        const passkeysLoading = document.getElementById("passkeys-loading");
        const addPasskeyBtn = document.getElementById("add-passkey-btn");
        if (!passkeysCard || !passkeysList || !addPasskeyBtn) return;

        if (!window.PublicKeyCredential) {
            passkeysCard.style.display = "none";
            return;
        }

        function base64UrlToUint8Array(base64Url) {
            const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
            const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
            const raw = window.atob(base64);
            const output = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; ++i) {
                output[i] = raw.charCodeAt(i);
            }
            return output;
        }

        function arrayBufferToBase64Url(buffer) {
            const bytes = new Uint8Array(buffer);
            let binary = '';
            for (let i = 0; i < bytes.byteLength; i++) {
                binary += String.fromCharCode(bytes[i]);
            }
            return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
        }

        function getPasskeyIcon(name) {
            const n = (name || "").toLowerCase();
            if (n.includes("yubikey") || n.includes("titan") || n.includes("fido") || n.includes("key")) {
                return '<span class="material-symbols-outlined" style="color: var(--primary);">key</span>';
            }
            if (n.includes("iphone") || n.includes("ipad") || n.includes("android") || n.includes("phone") || n.includes("mobile")) {
                return '<span class="material-symbols-outlined" style="color: var(--primary);">smartphone</span>';
            }
            if (n.includes("mac") || n.includes("windows") || n.includes("pc") || n.includes("laptop") || n.includes("desktop") || n.includes("linux") || n.includes("chromebook")) {
                return '<span class="material-symbols-outlined" style="color: var(--primary);">laptop</span>';
            }
            return '<span class="material-symbols-outlined" style="color: var(--primary);">fingerprint</span>';
        }

        async function loadPasskeys() {
            passkeysLoading.style.display = "block";
            passkeysList.innerHTML = "";
            try {
                const creds = await Obsidianscout.request("/api/auth/passkey/credentials");
                passkeysLoading.style.display = "none";

                if (!creds || creds.length === 0) {
                    passkeysList.innerHTML = `
                        <div style="padding: 16px; border: 1px dashed var(--border-color, #444); border-radius: var(--radius); text-align: center; color: var(--text-muted, #888); font-size: 14px;">
                            No passkeys registered yet. Click <strong>Add Passkey</strong> to enroll your current device or security key.
                        </div>
                    `;
                    return;
                }

                passkeysList.innerHTML = creds.map(c => `
                    <div class="card soft" style="display: flex; justify-content: space-between; align-items: center; padding: 14px 18px; border-radius: var(--radius); border: 1px solid var(--border-color, rgba(255,255,255,0.08));">
                        <div>
                            <div style="font-weight: 600; font-size: 15px; display: flex; align-items: center; gap: 8px;">
                                ${getPasskeyIcon(c.friendlyName)} ${Obsidianscout.escapeHtml(c.friendlyName || "Passkey")}
                            </div>
                            <div style="font-size: 12px; color: var(--text-muted, #888); margin-top: 4px;">
                                Created: ${new Date(c.createdAt).toLocaleDateString()} ${new Date(c.createdAt).toLocaleTimeString()}
                                ${c.lastUsedAt ? ` · Last used: ${new Date(c.lastUsedAt).toLocaleDateString()}` : ''}
                            </div>
                        </div>
                        <div>
                            <button class="btn ghost delete-passkey-btn" data-id="${c.id}" style="color: #dc3545; border-color: rgba(220,53,69,0.3); padding: 6px 12px; font-size: 12px;">
                                <span class="material-symbols-outlined">delete</span> Remove
                            </button>
                        </div>
                    </div>
                `).join("");

                passkeysList.querySelectorAll(".delete-passkey-btn").forEach(btn => {
                    btn.addEventListener("click", async (e) => {
                        const credId = e.currentTarget.dataset.id;
                        if (!await window.Obsidianscout.confirmDialog("Are you sure you want to remove this passkey?", { danger: true })) return;
                        try {
                            btn.disabled = true;
                            await Obsidianscout.request(`/api/auth/passkey/credentials/${credId}`, {
                                method: "DELETE"
                            });
                            Obsidianscout.showToast("Passkey removed", "success");
                            await loadPasskeys();
                        } catch (err) {
                            Obsidianscout.showToast(err.message || "Failed to remove passkey", "error");
                            btn.disabled = false;
                        }
                    });
                });
            } catch (err) {
                passkeysLoading.style.display = "none";
                passkeysList.innerHTML = `<div style="color: #dc3545; font-size: 14px;">Failed to load passkeys: ${Obsidianscout.escapeHtml(err.message)}</div>`;
            }
        }

        function getDefaultDeviceName() {
            const ua = navigator.userAgent || "";
            let os = "Device";
            if (/iPhone/i.test(ua)) os = "iPhone";
            else if (/iPad/i.test(ua)) os = "iPad";
            else if (/Android/i.test(ua)) os = "Android Device";
            else if (/Macintosh|Mac OS/i.test(ua)) os = "Mac";
            else if (/Windows/i.test(ua)) os = "Windows PC";
            else if (/CrOS/i.test(ua)) os = "Chromebook";
            else if (/Linux/i.test(ua)) os = "Linux PC";

            let browser = "";
            if (/Edg\//i.test(ua)) browser = "Edge";
            else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) browser = "Opera";
            else if (/SamsungBrowser/i.test(ua)) browser = "Samsung Internet";
            else if (/Chrome/i.test(ua) && !/Chromium/i.test(ua)) browser = "Chrome";
            else if (/Firefox/i.test(ua)) browser = "Firefox";
            else if (/Safari/i.test(ua) && !/Chrome/i.test(ua)) browser = "Safari";

            if (browser) {
                return `${os} (${browser})`;
            }
            return os;
        }

        addPasskeyBtn.addEventListener("click", async () => {
            const defaultDevice = getDefaultDeviceName();
            const friendlyName = await window.Obsidianscout.promptDialog("Give this passkey a name (e.g., 'MacBook Touch ID', 'iPhone Face ID', 'YubiKey'):", defaultDevice);
            if (friendlyName === null) return;

            Obsidianscout.setButtonLoading(addPasskeyBtn, true, "Registering...");
            try {
                // 1. Begin registration
                const options = await Obsidianscout.request("/api/auth/passkey/register/begin", {
                    method: "POST"
                });

                const publicKey = {
                    challenge: base64UrlToUint8Array(options.challenge),
                    rp: options.rp,
                    user: {
                        id: base64UrlToUint8Array(options.user.id),
                        name: options.user.name,
                        displayName: options.user.displayName
                    },
                    pubKeyCredParams: options.pubKeyCredParams,
                    timeout: options.timeout || 60000,
                    attestation: options.attestation || "none",
                    authenticatorSelection: options.authenticatorSelection || {}
                };

                if (options.excludeCredentials && options.excludeCredentials.length > 0) {
                    publicKey.excludeCredentials = options.excludeCredentials.map(c => ({
                        type: "public-key",
                        id: base64UrlToUint8Array(c.id),
                        transports: c.transports
                    }));
                }

                const credential = await navigator.credentials.create({ publicKey });
                if (!credential) {
                    throw new Error("No credential was created");
                }

                const finishPayload = {
                    credentialId: credential.id,
                    clientDataJSON: arrayBufferToBase64Url(credential.response.clientDataJSON),
                    attestationObject: arrayBufferToBase64Url(credential.response.attestationObject),
                    friendlyName: friendlyName.trim() || defaultDevice
                };

                await Obsidianscout.request("/api/auth/passkey/register/finish", {
                    method: "POST",
                    json: finishPayload
                });

                Obsidianscout.showToast("Passkey added successfully!", "success");
                await loadPasskeys();
            } catch (err) {
                if (err.name !== "NotAllowedError") {
                    console.error("Passkey registration error:", err);
                    Obsidianscout.showToast(err.message || "Failed to register passkey", "error");
                }
            } finally {
                Obsidianscout.setButtonLoading(addPasskeyBtn, false);
            }
        });

        loadPasskeys();
    }

    function wirePersonalColorblindWidget() {
        const profileSel = document.getElementById("personal-cb-profile");
        const alliancesSel = document.getElementById("personal-cb-alliances");
        const patternsSel = document.getElementById("personal-cb-patterns");
        if (!profileSel && !alliancesSel && !patternsSel) return;

        function syncFromSettings() {
            const cur = typeof Obsidianscout.getColorblindSettings === "function"
                ? Obsidianscout.getColorblindSettings()
                : { profile: "off", safeAlliances: false, patterns: false };
            if (profileSel) {
                profileSel.value = cur.profile === "high_contrast" ? "high-contrast" : (cur.profile || "off");
            }
            if (alliancesSel) {
                alliancesSel.value = cur.safeAlliances ? "enabled" : "disabled";
            }
            if (patternsSel) {
                patternsSel.value = cur.patterns ? "enabled" : "disabled";
            }
        }
        syncFromSettings();

        if (profileSel) {
            profileSel.addEventListener("change", (e) => {
                if (typeof Obsidianscout.setColorblindSettings === "function") {
                    Obsidianscout.setColorblindSettings({ profile: e.target.value });
                }
                Obsidianscout.showToast(Obsidianscout.t("config.cb_saved", "Color vision settings updated"), "success");
            });
        }
        if (alliancesSel) {
            alliancesSel.addEventListener("change", (e) => {
                if (typeof Obsidianscout.setColorblindSettings === "function") {
                    Obsidianscout.setColorblindSettings({ safeAlliances: e.target.value === "enabled" });
                }
                Obsidianscout.showToast(Obsidianscout.t("config.cb_saved", "Color vision settings updated"), "success");
            });
        }
        if (patternsSel) {
            patternsSel.addEventListener("change", (e) => {
                if (typeof Obsidianscout.setColorblindSettings === "function") {
                    Obsidianscout.setColorblindSettings({ patterns: e.target.value === "enabled" });
                }
                Obsidianscout.showToast(Obsidianscout.t("config.cb_saved", "Color vision settings updated"), "success");
            });
        }

        window.addEventListener("obsidian:colorblind-changed", syncFromSettings);
    }

    wirePersonalAvatarWidget(me);
    wirePersonalUsernameWidget(me);
    wirePersonalPasswordWidget();
    wirePersonalEmailWidget(me);
    wirePersonalNotificationPrefWidget(me);
    wirePersonalSlackPrefWidget();
    wirePersonalBugReportPrefWidget(me);
    wirePersonalLocalAiPrefWidget(me);
    wirePersonalNonScoutingToolsPrefWidget(me);
    wirePersonalNodeAlertsWidget(me);
    wirePersonalDeviceSessionsWidget(me);
    wirePersonalPasskeysWidget();
    wirePersonalDeleteAccountWidget(me);
    wirePersonalHapticPrefWidget();
    wirePersonalKeepScreenOnPrefWidget();
    wirePersonalReviewBeforeSubmitPrefWidget();
    function wirePersonalPageColorsPrefWidget() {
        const checkbox = document.getElementById("personal-page-colors-pref");
        if (!checkbox) return;
        const enabled = typeof Obsidianscout.isPageColorsEnabled === "function"
            ? Obsidianscout.isPageColorsEnabled()
            : Obsidianscout.safeGetItem("obsidianscout:enable_page_colors") !== "0";
        checkbox.checked = enabled;
        checkbox.addEventListener("change", (e) => {
            const next = Boolean(e.target.checked);
            if (typeof Obsidianscout.setPageColorsEnabled === "function") {
                Obsidianscout.setPageColorsEnabled(next);
            } else {
                Obsidianscout.safeSetItem("obsidianscout:enable_page_colors", next ? "1" : "0");
            }
            Obsidianscout.showToast("Personal settings saved", "success");
        });
    }

    wirePersonalNextMatchToastPrefWidget();
    wirePersonalPageColorsPrefWidget();
    wireLowBandwidthPrefWidget();
    wirePersonalNavLayoutWidget();
    wirePersonalThemeWidget();
    wirePersonalUiStyleWidget();
    wirePersonalFontWidget();
    wirePersonalColorblindWidget();
    wirePersonalTutorialPrefWidget(me);
});
