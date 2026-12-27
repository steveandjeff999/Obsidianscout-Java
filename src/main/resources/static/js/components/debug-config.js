/*
 * Debug file (docs/dev/DEBUG_CONFIG_EXPORT_PLAN.md): Settings > "Download debug file" saves the user's team and user
 * settings as one JSON file they can send in when a problem can't be reproduced.
 *   server, team, user   from GET /api/user/debug-config (or saved copies when the server can't be reached)
 *   device, client       from this browser
 * Only settings on the DEVICE_SETTINGS list are copied, never "everything except secrets". The same list decides what
 * loading a file may change (debug-import.js). src/test/js/debug-config.test.mjs fails when the site uses a storage key
 * that is on neither list.
 * Classic script: exposes window.DebugConfig.
 */
(function () {
    const FORMAT = "obsidianscout-debug";
    const FORMAT_VERSION = 1;
    const BACKUP_KEY = "obsidianscout:debug_settings_backup";
    const MAX_VALUE = 200000;

    /** Browser settings that go in the file. "json" values hold JSON; the rest are short words. */
    const DEVICE_SETTINGS = {
        "obsidian-theme": "text",
        "obsidian-ui-style": "text",
        "obsidianscout:enable_page_colors": "text",
        "obsidian-font-preset": "text",
        "obsidian-custom-font": "text",
        "obsidian-cb-profile": "text",
        "obsidian-cb-alliances": "text",
        "obsidian-cb-patterns": "text",
        "obsidianscout:lang": "text",
        "obsidianscout:low_bandwidth_mode": "text",
        "obsidian-scout-form-style": "text",
        "obsidianscout:review_before_submit": "text",
        "obsidianscout:keep_screen_on": "text",
        "obsidianscout:auto_advance_assignments": "text",
        "obsidianscout:next_match_toast": "text",
        "obsidianscout:qr_max_chunk_size": "text",
        "obsidianscout:nav_layout": "text",
        "obsidianscout:haptic_feedback": "text",
        "obsidianscout:team_display": "text",
        "obsidianscout:tutorial_mode": "text",
        "obsidianscout:zachary_voice_muted": "text",
        "obsidianscout:bug_report_preference": "text",
        "obsidianscout:local_ai_tier": "text",
        "obsidianscout:local_ai_force_cpu": "text",
        "obsidianscout.voiceScout": "text",
        "obsidianscout:agentMode": "text",
        "obsidianscout:leaderboard-scope": "text",
        "obsidianscout:predictions-show": "text",
        "obsidian-pick-list-metric": "text",
        "obsidian-canvas-editor-tips": "text",
        "obsidianscout:setup-wizard-dismissed": "text",
        "obsidian-alliance-rec-view": "json",
        "obsidianscout:tour_completed_list": "json",
        "obsidian_gamepad_profiles_v1": "json",
        "obsidian_gamepad_active_id_v1": "text"
    };

    /** Known keys that are data, caches or passing state, not settings. Never copied. */
    const NOT_SETTINGS = [
        "obsidian-custom-theme-config", "obsidian_cached_event", "obsidian_device_id", "obsidian_form_config",
        "obsidianscout:config", "active_config", "pending_match_predictions", "failed_offline_entries",
        "obsidianscout:base_html", "obsidianscout:base_html_version", "obsidianscout:dismissed_banners",
        "obsidianscout:pinned_pages", "obsidianscout:scanned_qr_entries", "obsidianscout:scroll_positions",
        "obsidianscout:server_version", "obsidianscout:tour_active", "obsidianscout:tour_active_id",
        "obsidianscout:tour_step_index", "obsidianscout:tour_fetched", "obsidianscout.backupExport", "obsidianscout.backupImport",
        "obsidianscout:public-directory", "obsidianscout:push_sub_meta", "obsidianscout:recent_pages",
        "obsidianscout:server_offline_since", "obsidianscout:device_warning_dismissed_until",
        "obsidianscout:next_match_toast_dismissed", "obsidianscout:assignments_local_done", "obsidianscout:last_origin",
        "obsidianscout:origin_note_dismissed", "obsidianscout_passkey_prompt_dismissed", "obsidianscout:pending_match_plans",
        "obsidianscout_device_history", "obsidianscout.slack.pending", "obsidianscout.slack.seen", "obsidianscout.slack.lastAt",
        "obsidianscout:guest_links", "obsidianscout:upload_sign_in_needed", "obsidianscout:last_offline_sync_ts", "obsidianscout:page_context",
        "obsidianscout:ai_cache_pruned", BACKUP_KEY
    ];
    const NOT_SETTINGS_PREFIXES = [
        "guest:", "cache:", "etag:", "osq:", "osf:", "obsidianscout:draft:", "obsidianscout:warm:", "obsidianscout:team_avatars:",
        "obsidianscout:match_plan:", "obsidianscout:checklist-drafts:", "obsidianscout:battery-drafts:",
        "obsidian-alliance-selection-", "obsidian-pick-lists-", "obsidianscout_cache_backup_", "obsidianscout_device_history_backup_"
    ];

    /** Team settings kept from a saved /api/settings reply. It also holds the FIRST username, which must not be copied. */
    const TEAM_FIELDS = [
        "year", "eventCode", "alternateEventCode", "eventKey", "timezone", "useStatboticsEpa", "useTbaOpr", "useMatch13xP",
        "recencyBias", "chatEnabled", "matchPredictionsEnabled", "dataPublic", "dataPublicIncludeNotes", "scoutPages",
        "analyticsPages", "adminPages", "theme", "themes", "activeThemeName", "setupWizardCompleted", "registrationLocked",
        "selfRegisterRoles", "program", "statboticsBaseUrl", "match13BaseUrl", "assignmentReminderMinutes",
        "enableAssignmentPushReminders", "enableAssignmentEmailReminders", "scoutsSeeOwnAccuracy", "showScoutDeviceStatus",
        "defensePlayedField", "defendedField"
    ];
    const FORM_SECRETS = ["tba_key", "first_username", "first_key", "match13_key", "tbaKey", "firstUsername", "firstKey", "match13Key", "apiKeys"];
    const USER_PREFS = ["notificationPreference", "bugReportPreference", "nodeAlertsEnabled", "localAiEnabled", "nonScoutingToolsEnabled", "tourProgress"];

    const os = () => window.Obsidianscout || {};
    function t(key, fallback, vars) {
        let s = typeof os().t === "function" ? os().t(key, fallback) : fallback;
        if (vars) Object.keys(vars).forEach((k) => { s = s.split(`{${k}}`).join(vars[k]); });
        return s;
    }

    function pick(source, fields) {
        const out = {};
        fields.forEach((f) => { if (source && source[f] !== undefined && source[f] !== null) out[f] = source[f]; });
        return out;
    }

    function cleanUrl(raw) {
        try { const u = new URL(raw); return u.origin + (u.pathname === "/" ? "" : u.pathname); } catch (_) { return ""; }
    }

    function isNotSetting(key) {
        return NOT_SETTINGS.includes(key) || NOT_SETTINGS_PREFIXES.some((p) => key.startsWith(p));
    }

    /** The `device` part: listed settings, and only the names of site keys nobody has put on a list yet. */
    function readDevice(storage, problems) {
        const settings = {};
        const unlisted = new Set();
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (Object.prototype.hasOwnProperty.call(DEVICE_SETTINGS, key)) {
                const value = storage.getItem(key);
                if (value === null) continue;
                if (value.length > MAX_VALUE) problems.push(`${key} is too large and was left out`);
                else settings[key] = value;
            } else if (/^obsidian/i.test(key) && !isNotSetting(key)) {
                unlisted.add(key.replace(/[0-9a-f]{8}-[0-9a-f-]{20,}|\d+[a-z0-9]*/gi, "*").slice(0, 80));
            }
        }
        return { from: "browser", settings, unlistedKeys: [...unlisted].sort() };
    }

    function readClient() {
        const nav = window.navigator || {};
        const media = (q) => { try { return window.matchMedia(q).matches; } catch (_) { return null; } };
        let unsent = null;
        try { const s = os().getPendingSummary(); unsent = { total: s.total, failed: s.failed, byType: s.byType }; } catch (_) { /* not loaded */ }
        return {
            platform: "web",
            siteAddress: window.location.origin,
            siteVersion: (() => { try { return window.localStorage.getItem("obsidianscout:server_version"); } catch (_) { return null; } })(),
            userAgent: nav.userAgent,
            language: nav.language,
            timezone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (_) { return null; } })(),
            online: nav.onLine,
            installedApp: media("(display-mode: standalone)"),
            darkMode: media("(prefers-color-scheme: dark)"),
            reducedMotion: media("(prefers-reduced-motion: reduce)"),
            window: { width: window.innerWidth, height: window.innerHeight, pixelRatio: window.devicePixelRatio },
            screen: window.screen ? { width: window.screen.width, height: window.screen.height } : null,
            touchPoints: nav.maxTouchPoints,
            unsentEntries: unsent
        };
    }

    /** The server parts rebuilt from replies this browser already saved, for when the server can't be reached. */
    function fromSavedReplies(saved) {
        const settings = saved.settings && (saved.settings.settings || saved.settings);
        const me = saved.me && (saved.me.user || saved.me);
        const out = {};
        if (settings || saved.match || saved.pit || saved.qualitative) {
            const s = settings || {};
            const keys = s.apiKeys || {};
            const clean = pick(s, TEAM_FIELDS);
            ["statboticsBaseUrl", "match13BaseUrl"].forEach((k) => { if (clean[k]) clean[k] = cleanUrl(clean[k]); });
            const configs = {};
            ["match", "pit", "qualitative"].forEach((kind) => {
                const form = saved[kind];
                if (!form || typeof form !== "object" || !Array.isArray(form.fields)) return;
                const copy = { ...form };
                FORM_SECRETS.forEach((k) => delete copy[k]);
                configs[kind] = { source: "unknown", effective: copy };
            });
            out.team = {
                from: "browser-cache",
                number: me ? me.teamNumber : null,
                program: s.program || (me && me.program) || "FRC",
                settings: clean,
                effective: pick(s, ["year", "eventCode", "alternateEventCode", "eventKey"]),
                keySources: {
                    tba: keys.tbaKey ? "set" : "none", first: keys.firstKey ? "set" : "none", match13: keys.match13Key ? "set" : "none"
                },
                configs,
                gamepadProfiles: (saved.gamepad && saved.gamepad.profiles) || []
            };
        }
        if (me) {
            out.user = { from: "browser-cache", username: me.username, role: me.role, preferences: pick(me, USER_PREFS) };
            if (settings && Array.isArray(settings.customPages)) out.user.customPages = settings.customPages;
        }
        if (saved.me && Array.isArray(saved.me.features)) out.server = { from: "browser-cache", features: saved.me.features };
        return out;
    }

    async function readSaved() {
        const get = async (path) => { try { return await os().request(path); } catch (_) { return null; } };
        const [me, settings, match, pit, qualitative, gamepad] = await Promise.all(
            ["/api/auth/me", "/api/settings", "/api/config", "/api/pit-config", "/api/qual-config", "/api/gamepad/profiles"].map(get)
        );
        return { me, settings, match, pit, qualitative, gamepad };
    }

    async function build() {
        const problems = [];
        let server = null;
        try {
            const res = await fetch("/api/user/debug-config", {
                credentials: "same-origin", cache: "no-store", headers: { "Accept": "application/json", "X-Requested-With": "XMLHttpRequest" }
            });
            if (res.status === 429) throw Object.assign(new Error(t("debugfile.too_many", "Too many debug files. Wait a minute and try again.")), { stop: true });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            server = await res.json();
        } catch (err) {
            if (err.stop) throw err;
            problems.push(`The server couldn't make its part (${err.message}); saved copies in this browser were used`);
            server = fromSavedReplies(await readSaved());
            if (!server.team) problems.push("No saved team settings in this browser");
            if (!server.user) problems.push("No saved user settings in this browser");
        }
        const device = readDevice(window.localStorage, problems);
        return {
            format: FORMAT, formatVersion: FORMAT_VERSION, source: "web", createdAt: new Date().toISOString(),
            server: server.server || {}, team: server.team || {}, user: server.user || {},
            device, client: readClient(), problems: [...(server.problems || []), ...problems]
        };
    }

    function fileName(file) {
        const stamp = file.createdAt.slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
        return `obsidianscout-debug-web-${file.team.number || "unknown"}-${stamp}.json`;
    }

    function save(name, text) {
        const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    /** Whether [value] from a file may be written for [key]. Files can be edited, so markup is refused. */
    function isSafeValue(key, value) {
        const kind = Object.prototype.hasOwnProperty.call(DEVICE_SETTINGS, key) ? DEVICE_SETTINGS[key] : null;
        if (!kind || typeof value !== "string" || value.length > MAX_VALUE) return false;
        if (kind === "text") return /^[\p{L}\p{N} _.,:+-]{0,128}$/u.test(value);
        if (/[<>]/.test(value)) return false;
        try { JSON.parse(value); return true; } catch (_) { return false; }
    }

    /** Sets this browser up like the file's. The browser's own settings are kept so [undoDevice] can put them back. */
    function applyDevice(settings, storage) {
        const keys = Object.keys(DEVICE_SETTINGS);
        if (storage.getItem(BACKUP_KEY) === null) {
            const own = {};
            keys.forEach((k) => { const v = storage.getItem(k); if (v !== null) own[k] = v; });
            storage.setItem(BACKUP_KEY, JSON.stringify(own));
        }
        let applied = 0;
        const skipped = [];
        keys.forEach((k) => {
            if (settings[k] === undefined) storage.removeItem(k);
            else if (isSafeValue(k, settings[k])) { storage.setItem(k, settings[k]); applied++; }
            else skipped.push(k);
        });
        return { applied, skipped };
    }

    function undoDevice(storage) {
        const raw = storage.getItem(BACKUP_KEY);
        if (raw === null) return false;
        const own = JSON.parse(raw);
        Object.keys(DEVICE_SETTINGS).forEach((k) => {
            if (own[k] === undefined) storage.removeItem(k); else storage.setItem(k, own[k]);
        });
        storage.removeItem(BACKUP_KEY);
        return true;
    }

    window.DebugConfig = {
        FORMAT, BACKUP_KEY, DEVICE_SETTINGS, isNotSetting, readDevice, fromSavedReplies, isSafeValue, applyDevice, undoDevice, build, fileName, t
    };

    document.addEventListener("DOMContentLoaded", () => {
        const btn = document.getElementById("debug-config-download");
        if (!btn) return;
        btn.addEventListener("click", async () => {
            btn.disabled = true;
            try {
                const file = await build();
                save(fileName(file), JSON.stringify(file, null, 2));
                const partial = !file.team.settings || file.team.from !== "server";
                os().showToast(partial
                    ? t("debugfile.done_partial", "Debug file saved, but the server couldn't be reached, so parts may be old or missing.")
                    : t("debugfile.done", "Debug file saved. Send it to the person helping you."), partial ? "warning" : "success");
            } catch (err) {
                os().showToast(err.message || t("debugfile.failed", "Could not make the debug file"), "error");
            } finally {
                btn.disabled = false;
            }
        });
    });
})();
