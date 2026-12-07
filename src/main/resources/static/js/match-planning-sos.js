/*
 * Match Planning: a one-line strength-of-schedule note for our own team (#21), e.g.
 * "Our remaining schedule: 0.61 (harder than normal). Hardest remaining match: Q47." Hidden when there's nothing to say.
 */
(function () {
    let lastKey = null;

    function t(key, fallback, values) {
        let text = (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
        Object.entries(values || {}).forEach(([k, v]) => { text = text.split(`{${k}}`).join(String(v)); });
        return text;
    }

    async function update() {
        const note = document.getElementById("mp-sos-note");
        const select = document.getElementById("event-filter");
        if (!note) return;
        const eventKey = ((select && select.value) || "").toLowerCase();
        if (!eventKey || eventKey === lastKey) return;
        lastKey = eventKey;
        note.classList.add("hidden");
        try {
            const me = await Obsidianscout.requireAuth();
            if (Obsidianscout.hasFeature && !Obsidianscout.hasFeature("strength_of_schedule")) return;
            const teamNumber = me && Number(me.teamNumber);
            if (!teamNumber) return;
            const data = await Obsidianscout.request(`/api/matches/strength-of-schedule?eventKey=${encodeURIComponent(eventKey)}&teamNumber=${teamNumber}`);
            if (eventKey !== lastKey) return;
            const team = (data.teams || [])[0];
            const rem = team && team.remaining;
            if (!rem || !rem.matches || rem.sos == null) return;
            const hardest = (team.matches || []).filter((m) => !m.played).sort((a, b) => a.avgRobotWinProb - b.avgRobotWinProb)[0];
            const feel = rem.sos >= 0.55 ? t("sos.harder", "harder than normal") : rem.sos <= 0.45 ? t("sos.easier", "easier than normal") : t("sos.normal", "about normal");
            let text = t("sos.mp_note", "Our remaining schedule: {sos} ({feel}).", { sos: rem.sos.toFixed(2), feel });
            if (hardest) text += " " + t("sos.mp_hardest", "Hardest remaining match: {label}.", { label: hardest.label });
            note.textContent = text;
            note.classList.remove("hidden");
        } catch (e) {
            /* no access or no schedule: stay hidden */
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        const start = () => (window.Obsidianscout && Obsidianscout.request ? update() : setTimeout(start, 200));
        document.getElementById("event-filter")?.addEventListener("change", () => setTimeout(update, 0));
        // The event list fills in after load; check again once it settles.
        setTimeout(start, 1500);
    });
})();
