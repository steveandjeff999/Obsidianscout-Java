// "Why this prediction" card: renders the server's prediction explanation (MatchPredictionResponse.explanation).
// Usage: PredictionWhy.render(containerEl, predictionResponse, selectedSource, { isFtc })
(function () {
    function tr(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }

    function esc(value) {
        if (value === null || value === undefined) return "";
        return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&#039;");
    }

    function teamLabel(teamKey, teamNumber) {
        if (window.Obsidianscout && typeof Obsidianscout.formatTeam === "function") return Obsidianscout.formatTeam(teamKey, teamNumber);
        return String(teamNumber);
    }

    function sourceName(source, isFtc) {
        switch (source) {
            case "scouted": return tr("predictor.why_source_scouted", "Scouting");
            case "epa": return "Statbotics EPA";
            case "xP": return "Match 13 xP";
            case "opr": return isFtc ? "FTC Scout OPR" : "TBA OPR";
            default: return source;
        }
    }

    function sideName(side) {
        if (side === "red") return tr("predictor.red_alliance", "Red Alliance");
        if (side === "blue") return tr("predictor.blue_alliance", "Blue Alliance");
        return tr("predictor.why_tie", "Tie");
    }

    function pct(value) {
        return `${(value * 100).toFixed(0)}%`;
    }

    function headline(exp, isFtc) {
        const agreeing = exp.sources.filter(s => s.favored === exp.consensus).map(s => sourceName(s.source, isFtc));
        switch (exp.consensus) {
            case "red":
            case "blue": {
                const all = agreeing.length === exp.sources.length;
                const count = exp.sources.length;
                if (count === 1) return `${sideName(exp.consensus)} ${tr("predictor.why_favored_by", "is favored by")} ${agreeing[0]}.`;
                return all
                    ? `${tr("predictor.why_all_agree", "All")} ${count} ${tr("predictor.why_sources_favor", "sources favor")} ${sideName(exp.consensus)}.`
                    : `${sideName(exp.consensus)} ${tr("predictor.why_favored_by", "is favored by")} ${agreeing.join(", ")}.`;
            }
            case "split": {
                const red = exp.sources.filter(s => s.favored === "red").map(s => sourceName(s.source, isFtc));
                const blue = exp.sources.filter(s => s.favored === "blue").map(s => sourceName(s.source, isFtc));
                return `${tr("predictor.why_split", "The sources disagree")}: ${red.join(", ")} → ${sideName("red")}; ${blue.join(", ")} → ${sideName("blue")}.`;
            }
            case "tie": return tr("predictor.why_dead_even", "Every source has the alliances dead even.");
            default: return tr("predictor.why_no_data", "Not enough data to explain this match yet.");
        }
    }

    function share(exp, source, teamNumber) {
        const d = (exp.drivers[source] || []).find(x => x.teamNumber === teamNumber);
        return d ? d.shareOfAlliance : null;
    }

    function cautionText(c, exp, isFtc) {
        const team = c.teamNumber ? teamLabel(c.teamKey, c.teamNumber) : "";
        switch (c.kind) {
            case "scouting_vs_external": {
                const scoutedShare = share(exp, "scouted", c.teamNumber);
                const externalShare = share(exp, c.source, c.teamNumber);
                if (scoutedShare !== null && externalShare !== null) {
                    return `${team}: ${tr("predictor.why_c_share_a", "scouting gives it")} ${pct(scoutedShare)} ${tr("predictor.why_c_share_b", "of its alliance's points;")} ${sourceName(c.source, isFtc)} ${tr("predictor.why_c_share_c", "gives it")} ${pct(externalShare)}`;
                }
                return `${team}: ${tr("predictor.why_c_gap", "scouting and")} ${sourceName(c.source, isFtc)} ${tr("predictor.why_c_gap_b", "rate it very differently")}`;
            }
            case "sources_disagree": return tr("predictor.why_c_disagree", "The data sources pick different winners");
            case "close_margin": return `${tr("predictor.why_c_close", "Close call: the margin is only")} ${pct(c.value)} ${tr("predictor.why_c_close_of", "of the combined score")} (${sourceName(c.source, isFtc)})`;
            default: return c.kind;
        }
    }

    // Per-robot cautions of one kind collapse into one line listing the robots.
    function groupedCautions(exp, isFtc) {
        const cautions = exp.cautions || [];
        const lines = [];
        const teams = (kind, source) => cautions.filter(c => c.kind === kind && (source === undefined || c.source === source));
        const list = (items, withValue) => items.map(c => teamLabel(c.teamKey, c.teamNumber) + (withValue ? ` (${c.value})` : "")).join(", ");

        const unscouted = teams("no_scouted_data");
        if (unscouted.length) lines.push(`${tr("predictor.why_c_no_scouting", "Not scouted yet (scouted total counts as 0)")}: ${list(unscouted)}`);
        const few = teams("few_scouted_matches");
        if (few.length) lines.push(`${tr("predictor.why_c_few", "Fewer than 3 scouted matches")}: ${list(few, true)}`);
        const disagree = teams("discrepancy");
        if (disagree.length) lines.push(`${tr("predictor.why_c_discrepancy", "Scouts disagree on the numbers")}: ${list(disagree)}`);
        [...new Set(cautions.filter(c => c.kind === "missing_source_data").map(c => c.source))].forEach(source => {
            lines.push(`${tr("predictor.why_c_missing", "No value from")} ${sourceName(source, isFtc)}: ${list(teams("missing_source_data", source))}`);
        });
        cautions.filter(c => !["no_scouted_data", "few_scouted_matches", "discrepancy", "missing_source_data"].includes(c.kind))
            .forEach(c => lines.push(cautionText(c, exp, isFtc)));
        return lines;
    }

    const CONFIDENCE = {
        high: { icon: "verified", label: "High confidence" },
        medium: { icon: "info", label: "Medium confidence" },
        low: { icon: "warning", label: "Low confidence" }
    };

    function render(container, data, selectedSource, opts) {
        if (!container) return;
        const exp = data && data.explanation;
        const isFtc = !!(opts && opts.isFtc);
        if (!exp) {
            container.classList.add("hidden");
            container.innerHTML = "";
            return;
        }

        const source = (selectedSource && selectedSource !== "all" && exp.drivers[selectedSource === "exp" ? "xP" : selectedSource])
            ? (selectedSource === "exp" ? "xP" : selectedSource)
            : exp.primarySource;
        const drivers = (source && exp.drivers[source]) || [];
        const conf = CONFIDENCE[exp.confidence] || CONFIDENCE.medium;

        const sourcesHtml = exp.sources.map(s => `
            <li class="why-source">
                <span class="why-source-name">${esc(sourceName(s.source, isFtc))}</span>
                <span class="why-side why-side-${esc(s.favored)}">${esc(sideName(s.favored))}</span>
                <span class="notice">${s.favored === "tie" ? "" : `${tr("predictor.why_by", "by")} ${pct(s.marginPct)}`} (${s.red.toFixed(1)} – ${s.blue.toFixed(1)})</span>
            </li>`).join("");

        // Top two robots per alliance in the chosen source.
        const top = ["red", "blue"].map(side => drivers.filter(d => d.alliance === side).slice(0, 2)).flat();
        const driversHtml = top.map(d => {
            const vs = d.vsOpponentAverage;
            const vsText = `${vs >= 0 ? "+" : ""}${vs.toFixed(1)} ${tr("predictor.why_vs_avg", "vs. average opponent")}`;
            return `<li class="why-driver why-driver-${esc(d.alliance)}">
                <span class="team-number-badge">${esc(teamLabel(d.teamKey, d.teamNumber))}</span>
                <span>${d.value.toFixed(1)} · ${pct(d.shareOfAlliance)} ${tr("predictor.why_of_alliance", "of alliance")}</span>
                <span class="notice">${esc(vsText)}</span>
            </li>`;
        }).join("");

        const cautionLines = groupedCautions(exp, isFtc);
        const cautionsHtml = cautionLines.length
            ? `<div class="why-section-title">${esc(tr("predictor.why_watch", "Watch out for"))}</div>
               <ul class="why-cautions">${cautionLines.map(line => `<li><span class="material-symbols-outlined" aria-hidden="true">error_outline</span><span>${esc(line)}</span></li>`).join("")}</ul>`
            : "";

        container.innerHTML = `
            <div class="why-head">
                <h3>${esc(tr("predictor.why_title", "Why this prediction"))}</h3>
                <span class="why-confidence why-confidence-${esc(exp.confidence)}"><span class="material-symbols-outlined" aria-hidden="true">${conf.icon}</span>${esc(tr(`predictor.why_conf_${exp.confidence}`, conf.label))}</span>
            </div>
            <p class="why-headline">${esc(headline(exp, isFtc))}</p>
            ${exp.sources.length ? `<ul class="why-sources">${sourcesHtml}</ul>` : ""}
            ${top.length ? `<div class="why-section-title">${esc(tr("predictor.why_key_robots", "Key robots"))} <span class="notice">(${esc(sourceName(source, isFtc))})</span></div><ul class="why-drivers">${driversHtml}</ul>` : ""}
            ${cautionsHtml}
        `;
        container.classList.remove("hidden");
    }

    window.PredictionWhy = { render };
})();
