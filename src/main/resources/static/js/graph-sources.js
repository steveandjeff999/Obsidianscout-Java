// Shared data model for the non-scouted graph sources (Statbotics EPA, Match 13 xP, TBA/FTC Scout OPR,
// and scouted data when it is combined with them under "All Sources").
// Used by graphs.js and shared-viewer.js so both pages plot exactly the same values.
//
// Rule: a value is plotted only when the source actually has it. Missing values are null and are
// left out, never drawn as 0.
(function () {
    "use strict";

    const SCOPES = ["total", "auto", "teleop", "endgame"];

    function num(value) {
        if (value === null || value === undefined || value === "") return null;
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }

    function firstNum(...values) {
        for (const v of values) {
            const n = num(v);
            if (n !== null) return n;
        }
        return null;
    }

    function tr(key, fallback) {
        if (typeof window.t === "function") return window.t(key, fallback);
        if (window.Obsidianscout && typeof Obsidianscout.t === "function") return Obsidianscout.t(key, fallback);
        return fallback;
    }

    // ---- Match labels -------------------------------------------------------------------------

    function matchLabel(matchKey) {
        if (!matchKey) return "Match";
        const str = String(matchKey).trim();
        const parts = str.split("_");
        const comp = (parts.length > 1 ? parts[parts.length - 1] : str).toLowerCase();
        let m;
        if (comp.startsWith("qm")) return `QM ${comp.slice(2)}`;
        if ((m = comp.match(/^ef(\d+)m(\d+)/))) return `EF ${m[1]}-${m[2]}`;
        if ((m = comp.match(/^qf(\d+)m(\d+)/))) return `QF ${m[1]}-${m[2]}`;
        if ((m = comp.match(/^sf(\d+)m(\d+)/))) return `SF ${m[1]}-${m[2]}`;
        if ((m = comp.match(/^f(\d+)m(\d+)/))) return `Final ${m[2]}`;
        if (/^(pm|pr|p)\d/.test(comp)) return `Practice ${comp.replace(/\D/g, "")}`;
        return comp.toUpperCase();
    }

    function sortWeight(label) {
        if (!label) return 0;
        const str = String(label).trim();
        const nums = (str.match(/\d+/g) || []).map((n) => parseInt(n, 10));
        const a = nums[0] || 0;
        const b = nums[1] || 0;
        if (/prescout/i.test(str)) return a;
        if (/^(practice|pm|pr)/i.test(str)) return 100000 + a * 100;
        if (/^(qm|q\s|qual|match)/i.test(str)) return 200000 + a * 100;
        if (/^ef/i.test(str)) return 300000 + a * 1000 + b;
        if (/^qf/i.test(str)) return 400000 + a * 1000 + b;
        if (/^(sf|semi)/i.test(str)) return 500000 + a * 1000 + b;
        if (/^(f\s|f\d|final)/i.test(str)) return 600000 + a * 1000 + b;
        return 200000 + a * 100;
    }

    function sortedCategories(series) {
        const labels = new Set();
        series.forEach((s) => (s.x || []).forEach((l) => l !== null && l !== undefined && labels.add(String(l))));
        return Array.from(labels).sort((a, b) => (sortWeight(a) - sortWeight(b)) || a.localeCompare(b, undefined, { numeric: true }));
    }

    // ---- Metric scope -------------------------------------------------------------------------

    // The phase a metric asks for: total / auto / teleop / endgame. External "ext_*" metrics are totals.
    function scopeOf(metric) {
        if (!metric) return "total";
        const id = String(metric.id || "");
        if (id.startsWith("ext_")) return "total";
        if (id === "score_auto") return "auto";
        if (id === "score_teleop") return "teleop";
        if (id === "score_endgame") return "endgame";
        if (id === "score_total") return "total";
        return SCOPES.includes(metric.scope) ? metric.scope : null;
    }

    // ---- Match 13 xP --------------------------------------------------------------------------

    function extractTeamxPData(matchObj, teamNumber) {
        if (!matchObj || typeof matchObj !== "object") return null;
        const teams = matchObj.teams;
        if (!teams) return null;
        const n = Number(teamNumber);
        if (Array.isArray(teams)) {
            return teams.find((t) => {
                const tNum = t.teamNumber || t.team_number || t.team || String(t.teamKey || "").replace(/\D/g, "");
                return Number(tNum) === n;
            }) || null;
        }
        if (typeof teams === "object") {
            return teams[n] || teams[String(n)] || teams[`frc${n}`] || teams[`ftc${n}`] || teams[`frc_${n}`] || null;
        }
        return null;
    }

    // A played match's xP. "Post" is the value after the match; matches that only carry a "Pre"
    // prediction have not been played, so they give null.
    function xPValue(td, scope) {
        if (!td) return null;
        if (scope === "auto") return firstNum(td.xAutoPost, td.xAuto, td.auto, td.auto_xP, td.auto_exp, td.autoExp);
        if (scope === "teleop") return firstNum(td.xTelePost, td.xTele, td.teleop, td.teleop_xP, td.teleop_exp, td.teleopExp);
        if (scope === "endgame") return firstNum(td.xEndPost, td.xEnd, td.endgame, td.endgame_xP, td.endgame_exp, td.endgameExp);
        if (scope === "total") return firstNum(td.xpPost, td.xp, td.xP, td.exp, td.total, td.total_points);
        return null;
    }

    // ---- Statbotics EPA -----------------------------------------------------------------------

    function epaValue(rec, scope) {
        const e = rec && typeof rec.epa === "object" ? rec.epa : null;
        if (!e) return null;
        if (scope === "auto") return firstNum(e.auto_points, e.auto_epa);
        if (scope === "teleop") return firstNum(e.teleop_points, e.teleop_epa);
        if (scope === "endgame") return firstNum(e.endgame_points, e.endgame_epa);
        if (scope === "total") return firstNum(e.total_points, e.epa);
        return null;
    }

    function epaRecordsFor(statsHistory, teamNumber) {
        const n = Number(teamNumber);
        return (statsHistory?.epaHistory || []).filter((r) => {
            const t = r && (r.team ?? r.teamNumber ?? String(r.teamKey || "").replace(/\D/g, ""));
            return Number(t) === n;
        });
    }

    // ---- Sources ------------------------------------------------------------------------------

    function sourceLabel(source, isFtc) {
        if (source === "epa") return tr("predictor.statbotics_epa", "Statbotics EPA");
        if (source === "xP") return tr("alliance-selection.match13_xP", "Match 13 xP");
        if (source === "opr") return isFtc ? tr("predictor.ftcscout_opr", "FTC Scout OPR") : tr("predictor.tba_opr", "TBA OPR");
        return tr("predictor.scouted_data", "Scouted Data");
    }

    // Which sources a graph draws for this datasource and metric.
    function sourcesFor(ctx) {
        const ds = ctx.datasource === "exp" ? "xP" : ctx.datasource;
        if (ds === "epa" || ds === "xP" || ds === "opr") return [ds];
        if (ds !== "all") return [];
        const id = String(ctx.metric?.id || "");
        if (id === "ext_epa") return ["epa"];
        if (id === "ext_xP" || id === "ext_exp") return ["xP"];
        if (id === "ext_opr") return ["opr"];
        const list = ["scouted"];
        if (ctx.enabled?.epa !== false) list.push("epa");
        if (ctx.enabled?.xP !== false) list.push("xP");
        if (ctx.enabled?.opr !== false) list.push("opr");
        return list;
    }

    // Per-match points for one team: [{ label, sortWeight, value }], played matches only.
    function perMatch(ctx, source, teamNumber) {
        const scope = scopeOf(ctx.metric);
        let pts = [];
        if (source === "scouted") {
            pts = typeof ctx.scoutedMatches === "function" ? (ctx.scoutedMatches(teamNumber) || []) : [];
        } else if (source === "xP") {
            (ctx.statsHistory?.match13History || []).forEach((matchObj) => {
                const value = xPValue(extractTeamxPData(matchObj, teamNumber), scope);
                if (value === null) return;
                const label = matchLabel(matchObj.key || matchObj.matchKey || matchObj.match_key || matchObj.match);
                pts.push({ label, sortWeight: sortWeight(label), value });
            });
        } else if (source === "epa") {
            epaRecordsFor(ctx.statsHistory, teamNumber).forEach((rec) => {
                const value = epaValue(rec, scope);
                if (value === null) return;
                const label = matchLabel(rec.match || rec.matchKey || rec.key);
                pts.push({ label, sortWeight: sortWeight(label), value, time: num(rec.timestamp) });
            });
        }
        // OPR is one number per team for the whole event: it has no per-match points.
        return pts.filter((p) => num(p.value) !== null).sort((a, b) => a.sortWeight - b.sortWeight);
    }

    // One value per team, or null when the source has nothing for this team and metric.
    function teamValue(ctx, source, teamNumber) {
        const scope = scopeOf(ctx.metric);
        const team = ctx.teamsMap ? ctx.teamsMap.get(Number(teamNumber)) : null;
        if (source === "scouted") {
            return typeof ctx.scoutedAverage === "function" ? num(ctx.scoutedAverage(teamNumber)) : null;
        }
        if (source === "xP") {
            const pts = perMatch(ctx, "xP", teamNumber);
            if (pts.length) return pts.reduce((s, p) => s + p.value, 0) / pts.length;
            return scope === "total" ? firstNum(team?.xP, team?.exp, team?.match13xP, team?.match13Exp) : null;
        }
        if (source === "epa") {
            // EPA is a running estimate: the team's value is its latest one, not an average.
            if (scope === "total") {
                const direct = firstNum(team?.epa, team?.statboticsEpa);
                if (direct !== null) return direct;
            }
            const recs = epaRecordsFor(ctx.statsHistory, teamNumber)
                .map((rec) => ({ rec, label: matchLabel(rec.match || rec.matchKey || rec.key) }))
                .sort((a, b) => sortWeight(a.label) - sortWeight(b.label));
            for (let i = recs.length - 1; i >= 0; i--) {
                const v = epaValue(recs[i].rec, scope);
                if (v !== null) return v;
            }
            return null;
        }
        if (source === "opr") {
            if (scope !== "total") return null;
            const oprs = ctx.statsHistory?.oprs || {};
            return firstNum(team?.opr, oprs[teamNumber], oprs[String(teamNumber)], oprs[`frc${teamNumber}`], oprs[`ftc${teamNumber}`]);
        }
        return null;
    }

    function hasPerMatch(source) {
        return source === "scouted" || source === "xP" || source === "epa";
    }

    // ---- Plotly output ------------------------------------------------------------------------

    function baseLayout(theme, height, extra) {
        return Object.assign({
            height,
            margin: { l: 55, r: 20, t: 45, b: 65 },
            paper_bgcolor: "rgba(0,0,0,0)",
            plot_bgcolor: "rgba(0,0,0,0)",
            font: { color: theme.text },
            xaxis: { gridcolor: theme.grid, zerolinecolor: theme.grid, automargin: true, tickangle: -45 },
            yaxis: { gridcolor: theme.grid, zerolinecolor: theme.grid, automargin: true },
            legend: { orientation: "h", yanchor: "bottom", y: 1.05, xanchor: "center", x: 0.5 }
        }, extra || {});
    }

    function fmt(v) {
        return Number.isInteger(v) ? String(v) : Number(v).toFixed(1);
    }

    function noPerMatchNotice(sources, isFtc) {
        const names = sources.filter((s) => !hasPerMatch(s)).map((s) => sourceLabel(s, isFtc));
        if (names.length && names.length === sources.length) {
            return `${names.join(", ")} is one value per team for the whole event, so it has no per-match data. Use Team averages with a Bar or Scatter graph.`;
        }
        const all = sources.map((s) => sourceLabel(s, isFtc)).join(", ");
        return `No ${all} match data for the selected teams.`;
    }

    function sortTeams(rows, sort) {
        return rows.sort((a, b) => {
            if (sort === "team_asc") return a.team - b.team;
            if (sort === "team_desc") return b.team - a.team;
            const av = a.key, bv = b.key;
            if (av === null && bv === null) return a.team - b.team;
            if (av === null) return 1;
            if (bv === null) return -1;
            return sort === "value_asc" ? (av - bv) : (bv - av);
        });
    }

    // Plotly rejects trace properties that are present but undefined, so drop them.
    function clean(obj) {
        if (Array.isArray(obj)) return obj.map(clean);
        if (!obj || typeof obj !== "object") return obj;
        const out = {};
        Object.keys(obj).forEach((k) => { if (obj[k] !== undefined) out[k] = clean(obj[k]); });
        return out;
    }

    function build(ctx, graphType, theme) {
        const result = buildRaw(ctx, graphType, theme);
        return result.notice ? result : { traces: clean(result.traces), layout: clean(result.layout) };
    }

    // Builds one graph. Returns { traces, layout } to plot, or { notice } when there is nothing real to draw.
    // ctx: { datasource, dataView, metric, metricLabel, selectedTeams, teamsMap, statsHistory, sort, isFtc,
    //        enabled: { epa, xP, opr }, scoutedMatches(team), scoutedAverage(team) }
    function buildRaw(ctx, graphType, theme) {
        const sources = sourcesFor(ctx);
        const teams = Array.from(ctx.selectedTeams || []).map(Number).filter(Boolean);
        const multi = sources.length > 1;
        const isDistribution = graphType === "box" || graphType === "violin" || graphType === "histogram";
        const perMatchView = ctx.dataView === "matches" || isDistribution;

        if (!sources.length) return { notice: "Unknown data source." };
        if (scopeOf(ctx.metric) === null) return { notice: "This metric is not available for this data source." };

        if (!perMatchView && (graphType === "line" || graphType === "area")) {
            const typeLabel = graphType === "area" ? "Area" : "Line";
            return { notice: tr(`graphs.${graphType}_not_supported_averages`, `${typeLabel} graphs are not supported for team averages as they require multiple data points across matches. Switch to Match-by-match view to use ${typeLabel} graphs.`) };
        }

        if (perMatchView) {
            const series = [];
            const bySource = new Map();
            // Order teams by their value so sort settings apply here too.
            const keyOf = (team) => {
                for (const source of sources) {
                    const v = teamValue(ctx, source, team);
                    if (v !== null) return v;
                }
                return null;
            };
            const ordered = sortTeams(teams.map((team) => ({ team, key: keyOf(team) })), ctx.sort);
            ordered.forEach(({ team }) => {
                sources.forEach((source) => {
                    const pts = perMatch(ctx, source, team);
                    if (!pts.length) return;
                    const name = multi ? `Team ${team} (${sourceLabel(source, ctx.isFtc)})` : `Team ${team}`;
                    series.push({ name, source, x: pts.map((p) => p.label), y: pts.map((p) => p.value) });
                    if (!bySource.has(source)) bySource.set(source, []);
                    bySource.get(source).push(...pts.map((p) => p.value));
                });
            });
            if (!series.length) return { notice: noPerMatchNotice(sources, ctx.isFtc) };

            if (graphType === "box" || graphType === "violin") {
                const traces = series.map((s) => ({
                    type: graphType, name: s.name, y: s.y,
                    boxpoints: graphType === "box" ? "outliers" : undefined,
                    meanline: { visible: true }
                }));
                return { traces, layout: baseLayout(theme, 320) };
            }
            if (graphType === "histogram") {
                const traces = Array.from(bySource.entries()).map(([source, values], i) => ({
                    type: "histogram", x: values, name: sourceLabel(source, ctx.isFtc),
                    opacity: bySource.size > 1 ? 0.65 : 1,
                    marker: { color: i === 0 ? theme.accent : undefined },
                    hovertemplate: "Range: %{x}<br>Count: %{y}<extra></extra>"
                }));
                return { traces, layout: baseLayout(theme, 320, { barmode: bySource.size > 1 ? "overlay" : undefined, xaxis: { gridcolor: theme.grid, automargin: true } }) };
            }
            const categories = sortedCategories(series);
            const traces = series.map((s) => {
                if (graphType === "bar") return { type: "bar", name: s.name, x: s.x, y: s.y };
                const tr0 = { type: "scatter", name: s.name, x: s.x, y: s.y, mode: graphType === "scatter" ? "markers" : "lines+markers", line: { width: 2.2 }, marker: { size: 6 } };
                if (graphType === "area") { tr0.mode = "lines"; tr0.fill = "tozeroy"; }
                return tr0;
            });
            const layout = baseLayout(theme, 320);
            layout.xaxis.categoryorder = "array";
            layout.xaxis.categoryarray = categories;
            if (graphType === "bar") layout.barmode = "group";
            return { traces, layout };
        }

        // Team averages: bar or scatter, one value per team per source.
        const rows = teams.map((team) => {
            const values = {};
            sources.forEach((s) => { values[s] = teamValue(ctx, s, team); });
            return { team, values, key: values[sources.find((s) => values[s] !== null) || sources[0]] ?? null };
        }).filter((r) => sources.some((s) => r.values[s] !== null));

        if (!rows.length) {
            const names = sources.map((s) => sourceLabel(s, ctx.isFtc)).join(", ");
            return { notice: `No ${names} data for the selected teams${scopeOf(ctx.metric) !== "total" ? ` and ${ctx.metricLabel || "metric"}` : ""}.` };
        }
        // Rank by the first source that has data, so "All Sources" sorts the way single sources do.
        const primary = sources.find((s) => rows.some((r) => r.values[s] !== null));
        rows.forEach((r) => { r.key = r.values[primary]; });
        sortTeams(rows, ctx.sort);
        const usedSources = sources.filter((s) => rows.some((r) => r.values[s] !== null));
        const labels = rows.map((r) => `Team ${r.team}`);

        if (graphType === "bar" && usedSources.length === 1) {
            const s = usedSources[0];
            const kept = rows.filter((r) => r.values[s] !== null);
            const trace = {
                type: "bar", orientation: "h",
                x: kept.map((r) => r.values[s]), y: kept.map((r) => `Team ${r.team}`),
                marker: { color: theme.accent },
                text: kept.map((r) => fmt(r.values[s])), textposition: "auto",
                hovertemplate: `<b>%{y}</b><br>${sourceLabel(s, ctx.isFtc)}: %{x:.2f}<extra></extra>`
            };
            const layout = baseLayout(theme, Math.max(260, kept.length * 32 + 80), { margin: { l: 110, r: 24, t: 15, b: 40 } });
            layout.xaxis.tickangle = 0;
            layout.yaxis.autorange = "reversed";
            return { traces: [trace], layout };
        }
        if (graphType === "bar" || graphType === "scatter") {
            const traces = usedSources.map((s) => ({
                type: graphType === "bar" ? "bar" : "scatter",
                mode: graphType === "scatter" ? "markers" : undefined,
                marker: graphType === "scatter" ? { size: 8 } : undefined,
                name: sourceLabel(s, ctx.isFtc),
                x: labels,
                y: rows.map((r) => r.values[s])
            }));
            const layout = baseLayout(theme, 320, graphType === "bar" ? { barmode: "group" } : {});
            layout.xaxis.categoryorder = "array";
            layout.xaxis.categoryarray = labels;
            return { traces, layout };
        }
        return { notice: "Unsupported graph type." };
    }

    // 3D points from non-scouted sources. Each axis metric names its own source; a point is kept only
    // when all three axes have a real value.
    function build3D(ctx, axes, perMatchWanted) {
        const ds = ctx.datasource === "exp" ? "xP" : ctx.datasource;
        const axisSource = (metric) => {
            const id = String(metric?.id || "");
            if (id === "ext_epa") return "epa";
            if (id === "ext_xP" || id === "ext_exp") return "xP";
            if (id === "ext_opr") return "opr";
            return ds === "all" ? "scouted" : ds;
        };
        const axisCtx = (metric) => Object.assign({}, ctx, { metric });
        const teams = Array.from(ctx.selectedTeams || []).map(Number).filter(Boolean);
        const srcs = axes.map(axisSource);
        const sameMatchSource = srcs[0] === srcs[1] && srcs[1] === srcs[2] && hasPerMatch(srcs[0]) && srcs[0] !== "scouted";

        const series = [];
        teams.forEach((team) => {
            if (perMatchWanted && sameMatchSource) {
                const lists = axes.map((m) => new Map(perMatch(axisCtx(m), srcs[0], team).map((p) => [p.label, p])));
                const points = [];
                lists[0].forEach((p, label) => {
                    const y = lists[1].get(label), z = lists[2].get(label);
                    if (!y || !z) return;
                    points.push({ x: p.value, y: y.value, z: z.value, label: `${team}`, matchLabel: label, w: p.sortWeight });
                });
                points.sort((a, b) => a.w - b.w);
                if (points.length) series.push({ name: `Team ${team}`, points: points.map(({ w, ...rest }) => rest) });
                return;
            }
            const [x, y, z] = axes.map((m, i) => teamValue(axisCtx(m), srcs[i], team));
            if (x === null || y === null || z === null) return;
            series.push({ name: `Team ${team}`, points: [{ x, y, z, label: `${team}` }], key: z });
        });
        return series;
    }

    window.ObsidianGraphSources = {
        scopeOf, sourcesFor, perMatch, teamValue, hasPerMatch, sourceLabel,
        matchLabel, sortWeight, extractTeamxPData, xPValue, epaValue, build, build3D
    };
})();
