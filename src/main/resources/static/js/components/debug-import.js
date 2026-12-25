/*
 * Load a debug file (superadmins, Data Sharing page): previews the file, sets up a test team like the sender's, and can
 * switch this browser to the sender's browser settings and back. Needs debug-config.js for the list of settings.
 */
(function () {
    const MAX_FILE = 40 * 1024 * 1024;

    document.addEventListener("DOMContentLoaded", async () => {
        const card = document.getElementById("debug-import-card");
        if (!card || !window.DebugConfig) return;
        const me = await Obsidianscout.getMe().catch(() => null);
        if (!me || me.role !== "SUPERADMIN") return;
        card.classList.remove("hidden");

        const { t } = window.DebugConfig;
        const esc = Obsidianscout.escapeHtml;
        const byId = (id) => document.getElementById(id);
        const input = byId("debug-import-file");
        const previewEl = byId("debug-import-preview");
        const form = byId("debug-import-form");
        const resultEl = byId("debug-import-result");
        const applyBtn = byId("debug-device-apply");
        const undoBtn = byId("debug-device-undo");
        let file = null;

        const refreshUndo = () => undoBtn.classList.toggle("hidden", localStorage.getItem(window.DebugConfig.BACKUP_KEY) === null);
        refreshUndo();

        const list = (items) => items.length ? `<ul>${items.map((i) => `<li>${esc(String(i))}</li>`).join("")}</ul>` : "";
        const row = (label, value) => `<tr><th scope="row">${esc(label)}</th><td>${esc(String(value || "-"))}</td></tr>`;

        function render(p) {
            const keys = Object.entries(p.keySources).map(([k, v]) => `${k}: ${v}`).join(", ");
            const forms = p.forms.map((f) => `${f.kind}: ${f.title} (${f.fields}, ${f.source})`).join("; ");
            const notes = [...p.problems, ...p.warnings];
            if (p.inAlliance) notes.push(t("debugfile.in_alliance", "They are in an alliance. The event and forms in use are loaded as the test team's own."));
            if (p.fileServerVersion && p.fileServerVersion !== p.thisServerVersion) {
                notes.push(t("debugfile.version_differs", "Their server runs {theirs}; this one runs {ours}.", { theirs: p.fileServerVersion, ours: p.thisServerVersion }));
            }
            if (p.flagsOnlyThere.length) notes.push(t("debugfile.flags_there", "Features on for them but off here: {list}", { list: p.flagsOnlyThere.join(", ") }));
            if (p.flagsOnlyHere.length) notes.push(t("debugfile.flags_here", "Features off for them but on here: {list}", { list: p.flagsOnlyHere.join(", ") }));
            previewEl.innerHTML = `<div style="overflow-x:auto"><table class="table"><tbody>
                ${row(t("debugfile.row_from", "Made in"), `${p.source}, ${p.createdAt}`)}
                ${row(t("debugfile.row_team", "Team"), `${p.teamNumber ?? "?"} (${p.program})`)}
                ${row(t("debugfile.row_user", "User"), `${p.username} (${p.role})`)}
                ${row(t("debugfile.row_event", "Event"), p.eventKey)}
                ${row(t("debugfile.row_forms", "Forms"), forms)}
                ${row(t("debugfile.row_keys", "API keys (not in the file)"), keys)}
            </tbody></table></div>${list(notes)}`;
            previewEl.classList.remove("hidden");
        }

        function reset() {
            file = null;
            [previewEl, form, resultEl, applyBtn].forEach((el) => el.classList.add("hidden"));
        }

        input.addEventListener("change", async () => {
            reset();
            const chosen = input.files && input.files[0];
            if (!chosen) return;
            try {
                if (chosen.size > MAX_FILE) throw new Error(t("debugfile.too_large", "This file is too large"));
                let parsed;
                try { parsed = JSON.parse(await chosen.text()); } catch (_) { parsed = null; }
                if (!parsed || parsed.format !== window.DebugConfig.FORMAT) throw new Error(t("debugfile.not_debug", "This isn't an Obsidianscout debug file"));
                const p = await Obsidianscout.request("/api/admin/debug-config/preview", { method: "POST", json: { file: parsed } });
                file = parsed;
                render(p);
                byId("debug-import-team").value = p.suggestedTeamNumber;
                byId("debug-import-username").value = p.username || "debug";
                form.classList.remove("hidden");
                applyBtn.classList.toggle("hidden", parsed.source !== "web");
                if (parsed.source === "app") {
                    resultEl.textContent = t("debugfile.app_file", "This file is from the app. Open it in the app to use its device settings too.");
                    resultEl.classList.remove("hidden");
                }
            } catch (err) {
                Obsidianscout.showToast(err.message, "error");
                input.value = "";
            }
        });

        form.addEventListener("submit", async (e) => {
            e.preventDefault();
            if (!file) return;
            const button = byId("debug-import-load");
            button.disabled = true;
            try {
                const r = await Obsidianscout.request("/api/admin/debug-config/import", {
                    method: "POST",
                    json: {
                        file,
                        teamNumber: Number(byId("debug-import-team").value) || 0,
                        username: byId("debug-import-username").value.trim(),
                        password: byId("debug-import-password").value
                    }
                });
                byId("debug-import-password").value = "";
                resultEl.innerHTML = esc(t("debugfile.loaded", "Loaded. Sign in as {user} on team {team} ({program}).", { user: r.username, team: r.teamNumber, program: r.program })) + list(r.warnings);
                resultEl.classList.remove("hidden");
                Obsidianscout.showToast(t("debugfile.loaded_toast", "The test team is ready"), "success");
            } catch (err) {
                Obsidianscout.showToast(err.message, "error");
            } finally {
                button.disabled = false;
            }
        });

        applyBtn.addEventListener("click", () => {
            const settings = (file && file.device && file.device.settings) || {};
            const r = window.DebugConfig.applyDevice(settings, localStorage);
            refreshUndo();
            Obsidianscout.showToast(t("debugfile.device_applied", "Their browser settings are on. Reload to see them.") +
                (r.skipped.length ? ` ${t("debugfile.device_skipped", "Skipped: {list}", { list: r.skipped.join(", ") })}` : ""), r.skipped.length ? "warning" : "success");
        });

        undoBtn.addEventListener("click", () => {
            window.DebugConfig.undoDevice(localStorage);
            window.location.reload();
        });
    });
})();
