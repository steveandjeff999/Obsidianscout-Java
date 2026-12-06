/*
 * Assignments page: the Double-scouting card (#28). POST /api/assignments/double-scout adds a second scout to every
 * single-scouted robot-match in the chosen set; the server picks the least-busy scout who isn't already in that match.
 */
(function () {
    function t(key, fallback) {
        return (window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t(key, fallback) : fallback;
    }

    document.addEventListener("DOMContentLoaded", () => {
        const scope = document.getElementById("double-scout-scope");
        const list = document.getElementById("double-scout-matches");
        const run = document.getElementById("double-scout-run");
        const status = document.getElementById("double-scout-status");
        if (!scope || !run) return;
        scope.addEventListener("change", () => list.classList.toggle("hidden", scope.value !== "list"));
        run.addEventListener("click", async () => {
            const eventKey = (document.getElementById("event-select") || {}).value || "";
            if (!eventKey) {
                status.textContent = t("assignments.double_scout_no_event", "Pick an event first.");
                return;
            }
            const matchKeys = scope.value === "list"
                ? list.value.split(/[\s,]+/).map((k) => k.trim()).filter(Boolean)
                    .map((k) => (k.includes("_") ? k : `${eventKey}_${k}`).toLowerCase())
                : [];
            run.disabled = true;
            status.textContent = t("assignments.double_scout_working", "Adding second scouts...");
            try {
                const res = await Obsidianscout.request("/api/assignments/double-scout", {
                    method: "POST",
                    json: { eventKey, scope: scope.value, matchKeys }
                });
                status.textContent = res.message || "";
                if (res.created > 0) {
                    Obsidianscout.showToast?.(res.message, "success");
                    if (typeof window.__assignmentsReload === "function") await window.__assignmentsReload();
                }
            } catch (e) {
                status.textContent = e.message || t("assignments.double_scout_failed", "Could not add second scouts");
            } finally {
                run.disabled = false;
            }
        });
    });
})();
