/*
 * Match Planning: the Defense card (#42). GET /api/matches/defense-plan?matchKey= suggests which opponent our
 * defender should play, with net points (points saved minus the defender's own offense) and a confidence label.
 */
(function () {
    let lastKey = "";
    let featureChecked = false;
    let featureOn = true;

    function t(key, fallback, values) {
        let text = (window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t(key, fallback) : fallback;
        Object.entries(values || {}).forEach(([k, v]) => { text = text.split(`{${k}}`).join(String(v)); });
        return text;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    const n0 = (v) => Math.round(v);

    async function load(matchKey) {
        const card = document.getElementById("mp-defense-card");
        if (!featureChecked) {
            if (Obsidianscout.getMe) await Obsidianscout.getMe();
            featureOn = !Obsidianscout.hasFeature || Obsidianscout.hasFeature("defense_plan");
            featureChecked = true;
        }
        if (!featureOn || !matchKey) { card.classList.add("hidden"); return; }
        try {
            const d = await Obsidianscout.request(`/api/matches/defense-plan?matchKey=${encodeURIComponent(matchKey)}`);
            if (matchKey !== lastKey) return;
            document.getElementById("mp-defense-source").textContent = d.source || "";
            document.getElementById("mp-defense-rec").textContent = d.recommendation + (d.note ? ` (${d.note})` : "");
            const rows = (d.options || []).slice(0, 6).map((o) => `<tr class="${o.net > 0 ? "sos-easy" : ""}">
                <td>${esc(o.defender)} &rarr; ${esc(o.opponent)}</td>
                <td title="${esc(t("defense.tip_saved", "{pts} expected x {pct}% lost when defended x {str} defender strength", { pts: n0(o.opponentPoints), pct: Math.round(o.opponentEffect * 100), str: o.defenderStrength.toFixed(2) }))}">${n0(o.pointsSaved)}${o.opponentEffectIsEstimate ? "*" : ""}</td>
                <td>${n0(o.defenderOffense)}</td>
                <td><strong>${o.net >= 0 ? "+" : ""}${n0(o.net)}</strong></td>
                <td>${esc(t("defense.conf_" + o.confidence.toLowerCase(), o.confidence))}</td>
            </tr>`).join("");
            document.getElementById("mp-defense-table").innerHTML = `<thead><tr>
                <th>${esc(t("defense.col_pair", "Defender → target"))}</th>
                <th>${esc(t("defense.col_saved", "Points saved"))}</th>
                <th>${esc(t("defense.col_cost", "Offense given up"))}</th>
                <th>${esc(t("defense.col_net", "Net"))}</th>
                <th>${esc(t("defense.col_conf", "Confidence"))}</th>
            </tr></thead><tbody>${rows}</tbody>`;
            card.classList.remove("hidden");
        } catch (e) {
            card.classList.add("hidden");
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        const select = document.getElementById("match-select");
        if (!select) return;
        // The page sets the match from the URL without a change event, so watch the value.
        const check = () => {
            const key = select.value || "";
            if (key === lastKey) return;
            lastKey = key;
            if (window.Obsidianscout && Obsidianscout.request) load(key);
        };
        select.addEventListener("change", check);
        setInterval(check, 1000);
    });
})();
