/**
 * Proposal previews (AGENT_ASSISTANT_PLAN, "Previews"). Every kind is drawn in the same frame:
 *   1. a plain-words summary, 2. Added / Changed / Removed counts, 3. warnings first, 4. the change itself.
 * Change is never shown by colour alone: each marker has an icon and a word for screen readers.
 * The preview object comes from the server (ai/agent/ProposalKinds.kt), built by code, never by the model.
 */

const t = (key, fallback) => (window.Obsidianscout && typeof Obsidianscout.t === "function" ? Obsidianscout.t(key, fallback) : fallback);
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ms = (name) => `<span class="pv-mark" aria-hidden="true">${name}</span>`;

const COUNT_META = {
    added: { icon: "add", label: () => t("agent.pv.added", "Added") },
    changed: { icon: "edit", label: () => t("agent.pv.changed", "Changed") },
    removed: { icon: "remove", label: () => t("agent.pv.removed", "Removed") }
};

/** A name with its change marker, e.g. "+ Sam" (added), "Alex -> Sam" (changed). */
function scoutHtml(s) {
    const name = esc(s.name);
    const dbl = s.double ? ` <span class="pv-team">${esc(t("agent.pv.double", "planned double"))}</span>` : "";
    switch (s.change) {
        case "add":
            return `<span class="pv-scout pv-add">${ms("add")}<span class="sr-only">${esc(t("agent.pv.sr_added", "added"))} </span>${name}</span>${dbl}`;
        case "change":
            return `<span class="pv-scout pv-change">${ms("swap_horiz")}<span class="pv-from">${esc(s.from || "")}</span> ${name}<span class="sr-only"> ${esc(t("agent.pv.sr_replaces", "replaces"))} ${esc(s.from || "")}</span></span>${dbl}`;
        case "remove":
            return `<span class="pv-scout pv-remove">${ms("remove")}<span class="sr-only">${esc(t("agent.pv.sr_removed", "removed"))} </span>${name}</span>`;
        default:
            return `<span class="pv-scout pv-same">${name}</span>${dbl}`;
    }
}

function frame(preview, body, { compact }) {
    const counts = preview.counts || {};
    const chips = Object.keys(COUNT_META).filter((k) => counts[k] > 0).map((k) =>
        `<span class="pv-chip" data-kind="${k}">${ms(COUNT_META[k].icon)}${counts[k]} ${esc(COUNT_META[k].label())}</span>`).join("");
    const warnings = (preview.warnings || []);
    const warnList = warnings.length ? `<ul class="pv-warnings" role="list" aria-label="${esc(t("agent.pv.warnings", "Warnings"))}">${
        warnings.map((w) => {
            const icon = w.level === "error" ? "error" : (w.level === "info" ? "info" : "warning");
            const text = w.ref ? `<button type="button" class="pv-jump" data-ref="${esc(w.ref)}">${esc(w.text)}</button>` : esc(w.text);
            return `<li data-level="${esc(w.level)}">${ms(icon)}<span>${text}</span></li>`;
        }).join("")}</ul>` : "";
    const wrap = document.createElement("div");
    wrap.className = "pv";
    wrap.dataset.compact = compact ? "true" : "false";
    wrap.innerHTML = `<div class="pv-summary">${esc(preview.summary || "")}</div>${chips ? `<div class="pv-counts">${chips}</div>` : ""}${warnList}`;
    if (body) wrap.appendChild(body);
    wrap.querySelectorAll(".pv-jump").forEach((btn) => btn.addEventListener("click", () => {
        const row = wrap.querySelector(`[data-row-ref="${CSS.escape(btn.dataset.ref)}"]`);
        if (row) {
            row.scrollIntoView({ behavior: "smooth", block: "center" });
            row.querySelector("th")?.focus?.();
        } else if (wrap.dataset.compact === "true") {
            wrap.dispatchEvent(new CustomEvent("pv:expand", { bubbles: true }));
        }
    }));
    return wrap;
}

// ------------------------------------------------------------------ assignment_grid

function assignmentGrid(data, preview, { compact }) {
    const body = document.createElement("div");
    const matches = data.matches || [];
    const warnRefs = new Set((preview.warnings || []).map((w) => w.ref).filter(Boolean));
    const shown = compact ? matches.slice(0, 4) : matches;

    if (matches.length) {
        // Columns: the seats any shown match uses, red first, in order.
        const seatOrder = ["R1", "R2", "R3", "B1", "B2", "B3"];
        const seats = seatOrder.filter((s) => shown.some((m) => (m.cells || []).some((c) => c.seat === s)));
        const extra = shown.some((m) => (m.cells || []).some((c) => !seatOrder.includes(c.seat)));
        const head = seats.map((s) => `<th scope="col" class="${s[0] === "R" ? "pv-red" : "pv-blue"}">${esc((s[0] === "R" ? t("agent.pv.red", "Red") : t("agent.pv.blue", "Blue")) + " " + s[1])}</th>`).join("") +
            (extra ? `<th scope="col">${esc(t("agent.pv.other_seat", "Other"))}</th>` : "");
        const rows = shown.map((m) => {
            const cells = seats.map((s) => {
                const c = (m.cells || []).find((x) => x.seat === s);
                if (!c) return "<td></td>";
                const cls = c.alliance === "RED" ? "pv-red" : (c.alliance === "BLUE" ? "pv-blue" : "");
                const scouts = (c.scouts || []);
                const inner = scouts.length ? scouts.map(scoutHtml).join("") : `<span class="pv-scout">${esc(t("agent.pv.open_seat", "No scout"))}</span>`;
                return `<td class="${cls}${scouts.length ? "" : " pv-open"}"><span class="pv-team">${esc(c.team)}</span>${inner}</td>`;
            }).join("");
            const others = extra ? `<td>${(m.cells || []).filter((c) => !seatOrder.includes(c.seat)).map((c) => `<span class="pv-team">${esc(c.team)}</span>${(c.scouts || []).map(scoutHtml).join("")}`).join("")}</td>` : "";
            const played = m.played ? `<span class="pv-played">${ms("history")}${esc(t("agent.pv.played", "Played"))}</span>` : "";
            return `<tr data-row-ref="${esc(m.matchKey)}" class="${warnRefs.has(m.matchKey) ? "pv-flag" : ""}"><th scope="row" tabindex="-1">${esc(m.label)}${played}</th>${cells}${others}</tr>`;
        }).join("");
        const grid = document.createElement("div");
        grid.className = "pv-grid-wrap";
        grid.innerHTML = `<table class="pv-grid"><caption class="sr-only">${esc(t("agent.pv.grid_caption", "Assignments by match and seat"))}</caption><thead><tr><th scope="col">${esc(t("agent.pv.match", "Match"))}</th>${head}</tr></thead><tbody>${rows}</tbody></table>`;
        body.appendChild(grid);
        if (compact && matches.length > shown.length) {
            const more = document.createElement("p");
            more.className = "pv-empty pv-more";
            more.textContent = t("agent.pv.more_matches", "+ {n} more matches in the full preview").replace("{n}", matches.length - shown.length);
            body.appendChild(more);
        }
    }

    const others = data.others || [];
    if (others.length && !compact) {
        const box = document.createElement("div");
        box.className = "pv-others";
        box.innerHTML = `<h4>${esc(t("agent.pv.pit_qual", "Pit and qualitative"))}</h4><ul>${others.map((o) =>
            `<li>${esc(o.label)}: ${scoutHtml(o)}</li>`).join("")}</ul>`;
        body.appendChild(box);
    } else if (others.length) {
        const p = document.createElement("p");
        p.className = "pv-empty pv-more";
        p.textContent = t("agent.pv.others_count", "{n} pit / qualitative changes").replace("{n}", others.length);
        body.appendChild(p);
    }

    const load = data.load || [];
    if (load.length && !compact) {
        const max = Math.max(1, ...load.map((l) => Math.max(l.before, l.after)));
        const box = document.createElement("div");
        box.className = "pv-load";
        box.innerHTML = `<h4>${esc(t("agent.pv.workload", "Workload (match assignments at this event)"))}</h4>` + load.map((l) => {
            const hot = l.streak >= 6;
            const label = t("agent.pv.load_row", "{before} to {after}").replace("{before}", l.before).replace("{after}", l.after);
            const streak = l.streak > 1 ? ` · ${t("agent.pv.streak", "{n} in a row").replace("{n}", l.streak)}` : "";
            return `<div class="pv-load-row" data-hot="${hot}"><span>${esc(l.name)}</span>
                <span class="pv-load-bar" role="img" aria-label="${esc(`${l.name}: ${label}`)}"><span class="pv-load-before" style="width:${(l.before / max) * 100}%"></span><span style="width:${(l.after / max) * 100}%; opacity:.85"></span></span>
                <span class="pv-load-num">${esc(label + streak)}</span></div>`;
        }).join("");
        body.appendChild(box);
    }
    if (!matches.length && !others.length) body.innerHTML = `<p class="pv-empty">${esc(t("agent.pv.nothing", "Nothing to show."))}</p>`;
    return body;
}

// ------------------------------------------------------------------ ranked_list_diff

function moveHtml(item) {
    if (item.from == null) return `<span class="pv-move new">${ms("fiber_new")}${esc(t("agent.pv.new", "New"))}</span>`;
    const d = item.from - item.rank;
    if (d > 0) return `<span class="pv-move up">${ms("arrow_upward")}${d}<span class="sr-only"> ${esc(t("agent.pv.sr_up", "places up"))}</span></span>`;
    if (d < 0) return `<span class="pv-move down">${ms("arrow_downward")}${-d}<span class="sr-only"> ${esc(t("agent.pv.sr_down", "places down"))}</span></span>`;
    return `<span class="pv-move" aria-label="${esc(t("agent.pv.same", "Same place"))}">=</span>`;
}

function rankedList(data, preview, { compact }) {
    const body = document.createElement("div");
    const limit = compact ? 8 : Infinity;
    const team = (x) => `<span><strong>${esc(x.team)}</strong>${x.name ? ` <span class="pv-name">${esc(x.name)}</span>` : ""}</span>`;
    const current = (data.current || []).slice(0, limit);
    const proposed = (data.proposed || []).slice(0, limit);
    const changedTeams = new Set((data.proposed || []).filter((p) => p.from !== p.rank).map((p) => p.team));
    const grid = document.createElement("div");
    grid.className = "pv-rank";
    grid.innerHTML = `
        <div class="pv-current"><h4>${esc(t("agent.pv.now", "Now"))}</h4><ol>${current.length ? current.map((c) =>
            `<li><span class="pv-pos">${c.rank}</span>${team(c)}<span></span></li>`).join("") : `<li><span></span><span class="pv-empty">${esc(t("agent.pv.empty_list", "Empty"))}</span><span></span></li>`}</ol></div>
        <div><h4>${esc(t("agent.pv.proposed", "Proposed"))}</h4><ol>${proposed.map((p) =>
            `<li class="${changedTeams.has(p.team) ? "pv-changed-row" : ""}"><span class="pv-pos">${p.rank}</span>${team(p)}${moveHtml(p)}${p.reason ? `<span class="pv-reason">${esc(p.reason)}</span>` : ""}</li>`).join("")}</ol></div>`;
    body.appendChild(grid);
    const longer = Math.max((data.current || []).length, (data.proposed || []).length);
    if (compact && longer > limit) {
        const more = document.createElement("p");
        more.className = "pv-empty pv-more";
        more.textContent = t("agent.pv.more_teams", "+ {n} more teams in the full preview").replace("{n}", longer - limit);
        body.appendChild(more);
    }
    const lists = [
        ["dnpAdd", t("agent.pv.dnp_add", "Added to Do Not Pick"), "block", "pv-remove-ish"],
        ["dnpRemove", t("agent.pv.dnp_remove", "Taken off Do Not Pick"), "undo", ""],
        ["dropped", t("agent.pv.dropped", "Leaving the ranking"), "remove", ""]
    ].filter(([k]) => (data[k] || []).length);
    if (lists.length) {
        const box = document.createElement("div");
        box.className = "pv-dnp";
        box.innerHTML = lists.map(([k, label, icon]) => `<div><strong>${ms(icon)}${esc(label)}</strong><ul>${(data[k] || []).map((x) =>
            `<li>${team(x)}${x.reason ? ` - ${esc(x.reason)}` : ""}</li>`).join("")}</ul></div>`).join("");
        body.appendChild(box);
    }
    return body;
}

// ------------------------------------------------------------------ shared text helpers

/**
 * Markdown as it will look on its page. Uses the site's marked + DOMPurify when the page has them; otherwise a small,
 * escape-first formatter (headings, lists, bold, italics, line breaks), so nothing from a draft can inject markup.
 */
function markdownHtml(text) {
    const src = String(text || "");
    if (window.marked && window.DOMPurify) {
        return window.DOMPurify.sanitize(window.marked.parse(src, { breaks: true, gfm: true }), { USE_PROFILES: { html: true }, FORBID_TAGS: ["style", "img", "iframe", "form", "input"], FORBID_ATTR: ["style"] });
    }
    const inline = (line) => esc(line).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|\s)\*([^*]+)\*(?=\s|$)/g, "$1<em>$2</em>");
    const out = [];
    let listOpen = null;
    src.split(/\r?\n/).forEach((line) => {
        const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
        const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
        const heading = /^(#{1,4})\s+(.*)$/.exec(line);
        const want = bullet ? "ul" : (numbered ? "ol" : null);
        if (listOpen && want !== listOpen) { out.push(`</${listOpen}>`); listOpen = null; }
        if (want) {
            if (!listOpen) { out.push(`<${want}>`); listOpen = want; }
            out.push(`<li>${inline((bullet || numbered)[1])}</li>`);
        } else if (heading) {
            const level = Math.min(6, heading[1].length + 2);
            out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        } else if (line.trim()) {
            out.push(`<p>${inline(line)}</p>`);
        }
    });
    if (listOpen) out.push(`</${listOpen}>`);
    return out.join("");
}

/** Word-level changes between two texts, as HTML with <ins> / <del> (and words for screen readers). */
function wordDiffHtml(before, after) {
    const a = String(before || "").split(/(\s+)/);
    const b = String(after || "").split(/(\s+)/);
    if (a.length * b.length > 400000) {
        return `<del>${esc(before)}</del> <ins>${esc(after)}</ins>`;
    }
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const out = [];
    let i = 0; let j = 0;
    const del = t("agent.pv.sr_removed", "removed");
    const ins = t("agent.pv.sr_added", "added");
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) { out.push(esc(a[i])); i++; j++; }
        else if (j < b.length && (i >= a.length || dp[i][j + 1] >= dp[i + 1][j])) { out.push(`<ins><span class="sr-only">${esc(ins)} </span>${esc(b[j])}</ins>`); j++; }
        else { out.push(`<del><span class="sr-only">${esc(del)} </span>${esc(a[i])}</del>`); i++; }
    }
    return out.join("").replace(/\n/g, "<br>");
}

function moreNote(body, total, shown, key, fallback) {
    if (total <= shown) return;
    const p = document.createElement("p");
    p.className = "pv-empty pv-more";
    p.textContent = t(key, fallback).replace("{n}", total - shown);
    body.appendChild(p);
}

const CHANGE_META = {
    add: { icon: "add", word: () => t("agent.pv.sr_added", "added") },
    change: { icon: "edit", word: () => t("agent.pv.sr_changed", "changed") },
    remove: { icon: "remove", word: () => t("agent.pv.sr_removed", "removed") },
    same: { icon: "", word: () => "" }
};

function changeMark(change) {
    const m = CHANGE_META[change] || CHANGE_META.same;
    return m.icon ? `${ms(m.icon)}<span class="sr-only">${esc(m.word())} </span>` : "";
}

// ------------------------------------------------------------------ document

function documentView(data, preview, { compact }) {
    const body = document.createElement("div");
    const docs = data.docs || [];
    const shown = compact ? docs.slice(0, 1) : docs;
    shown.forEach((d) => {
        const box = document.createElement("article");
        box.className = "pv-doc";
        if (data.banner) box.dataset.banner = data.banner;
        const meta = (d.meta || []).map((m) => `<span><strong>${esc(m.label)}:</strong> ${esc(m.value)}</span>`).join("");
        const rendered = d.format === "text" ? `<p>${esc(d.after).replace(/\n/g, "<br>")}</p>` : markdownHtml(d.after);
        box.innerHTML = `<header class="pv-doc-head"><span class="pv-doc-target">${ms("description")}${esc(d.target)}</span><h4>${esc(d.heading)}</h4>${meta ? `<div class="pv-doc-meta">${meta}</div>` : ""}</header>
            <div class="pv-doc-body ai-markdown${compact ? " pv-doc-clamp" : ""}">${rendered}</div>`;
        if (d.before && !compact) {
            const toggle = document.createElement("button");
            toggle.type = "button";
            toggle.className = "btn ghost btn-sm pv-doc-toggle";
            toggle.setAttribute("aria-pressed", "false");
            toggle.textContent = t("agent.pv.show_changes", "Show changes");
            const view = box.querySelector(".pv-doc-body");
            toggle.addEventListener("click", () => {
                const on = toggle.getAttribute("aria-pressed") !== "true";
                toggle.setAttribute("aria-pressed", String(on));
                toggle.textContent = on ? t("agent.pv.show_result", "Show result") : t("agent.pv.show_changes", "Show changes");
                view.classList.toggle("pv-doc-diff", on);
                view.innerHTML = on ? wordDiffHtml(d.before, d.after) : rendered;
            });
            box.querySelector(".pv-doc-head").appendChild(toggle);
        } else if (d.before && compact) {
            box.querySelector(".pv-doc-head").insertAdjacentHTML("beforeend", `<span class="pv-played">${ms("edit")}${esc(t("agent.pv.replaces_text", "Replaces the current text"))}</span>`);
        }
        body.appendChild(box);
    });
    if (compact) moreNote(body, docs.length, shown.length, "agent.pv.more_docs", "+ {n} more in the full preview");
    if (!docs.length) body.innerHTML = `<p class="pv-empty">${esc(t("agent.pv.nothing", "Nothing to show."))}</p>`;
    return body;
}

// ------------------------------------------------------------------ field_table

function fieldTable(data, preview, { compact }) {
    const body = document.createElement("div");
    const rows = data.rows || [];
    const changed = rows.filter((r) => r.change !== "same");
    const limit = compact ? 6 : Infinity;
    let showSame = false;
    const draw = () => {
        const list = (showSame ? rows : changed.length ? changed : rows).slice(0, limit);
        const hasBefore = list.some((r) => r.before != null);
        const hasReason = list.some((r) => r.reason);
        let group = null;
        const trs = list.map((r) => {
            const head = r.group !== group ? `<tr class="pv-group"><th colspan="${3 + (hasBefore ? 1 : 0) + (hasReason ? 1 : 0)}" scope="rowgroup">${esc(r.group)}</th></tr>` : "";
            group = r.group;
            return `${head}<tr class="pv-row-${esc(r.change)}"><td>${changeMark(r.change)}${esc(r.field)}${r.label ? ` <span class="pv-name">${esc(r.label)}</span>` : ""}</td>` +
                (hasBefore ? `<td class="pv-before">${r.before != null ? esc(r.before) : ""}</td>` : "") +
                `<td class="pv-after">${r.after != null ? esc(r.after) : `<span class="pv-empty">${esc(t("agent.pv.removed_value", "(removed)"))}</span>`}</td>` +
                (hasReason ? `<td class="pv-why">${esc(r.reason || "")}</td>` : "") + "</tr>";
        }).join("");
        body.innerHTML = `<div class="pv-grid-wrap"><table class="pv-fields"><caption class="sr-only">${esc(preview.summary || "")}</caption><thead><tr>
            <th scope="col">${esc(t("agent.pv.field", "Item"))}</th>${hasBefore ? `<th scope="col">${esc(t("agent.pv.now", "Now"))}</th>` : ""}<th scope="col">${esc(t("agent.pv.proposed", "Proposed"))}</th>${hasReason ? `<th scope="col">${esc(t("agent.pv.reason", "Reason"))}</th>` : ""}
            </tr></thead><tbody>${trs}</tbody></table></div>`;
        if (compact) moreNote(body, (showSame ? rows : changed.length ? changed : rows).length, list.length, "agent.pv.more_rows", "+ {n} more rows in the full preview");
        if (!compact && changed.length && changed.length < rows.length) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "btn ghost btn-sm pv-doc-toggle";
            btn.setAttribute("aria-pressed", String(showSame));
            btn.textContent = showSame ? t("agent.pv.hide_unchanged", "Hide unchanged") : t("agent.pv.show_unchanged", "Show unchanged ({n})").replace("{n}", rows.length - changed.length);
            btn.addEventListener("click", () => { showSame = !showSame; draw(); });
            body.appendChild(btn);
        }
        if (!rows.length) body.innerHTML = `<p class="pv-empty">${esc(t("agent.pv.nothing", "Nothing to show."))}</p>`;
    };
    draw();
    return body;
}

// ------------------------------------------------------------------ checklist_diff

const PRIORITY_WORDS = { critical: ["agent.pv.pri_critical", "Critical"], high: ["agent.pv.pri_high", "High"], normal: ["agent.pv.pri_normal", "Normal"], low: ["agent.pv.pri_low", "Low"] };

function checklistView(data, preview, { compact }) {
    const body = document.createElement("div");
    (data.lists || []).forEach((list) => {
        const items = list.items || [];
        const added = items.filter((i) => i.change !== "same");
        const shown = compact ? added.slice(0, 5) : items;
        const box = document.createElement("section");
        box.className = "pv-check";
        box.innerHTML = `<h4>${ms("checklist")}${esc(list.title)}</h4><ul role="list">${shown.map((i) => {
            const pri = PRIORITY_WORDS[i.priority] || PRIORITY_WORDS.normal;
            const fromPri = i.fromPriority && i.fromPriority !== i.priority ? (PRIORITY_WORDS[i.fromPriority] || [null, i.fromPriority]) : null;
            const textHtml = i.change === "change" && i.from && i.from !== i.text
                ? `<span class="pv-from">${esc(i.from)}</span> ${esc(i.text)}`
                : esc(i.text);
            const priHtml = fromPri
                ? `<span class="pv-pri" data-pri="${esc(i.priority)}"><span class="pv-from">${esc(fromPri[0] ? t(fromPri[0], fromPri[1]) : fromPri[1])}</span> ${esc(t(pri[0], pri[1]))}</span>`
                : `<span class="pv-pri" data-pri="${esc(i.priority)}">${esc(t(pri[0], pri[1]))}</span>`;
            return `<li class="pv-row-${esc(i.change)}"><span class="pv-box" aria-hidden="true"></span>${changeMark(i.change)}<span>${textHtml}</span>${priHtml}</li>`;
        }).join("")}</ul>`;
        body.appendChild(box);
        if (compact) moreNote(body, added.length, shown.length, "agent.pv.more_items", "+ {n} more items");
    });
    if (data.notes) {
        const n = data.notes;
        const box = document.createElement("section");
        box.className = "pv-check";
        box.innerHTML = `<h4>${ms("sticky_note_2")}${esc(t("agent.pv.match_notes", "Notes for {match}").replace("{match}", n.label))}</h4>` +
            (n.before && !compact ? `<p class="pv-before"><del>${esc(n.before)}</del></p>` : "") + `<p class="pv-after">${esc(n.after).replace(/\n/g, "<br>")}</p>`;
        body.appendChild(box);
    }
    const batteries = data.batteries || [];
    if (batteries.length) {
        const shown = compact ? batteries.slice(0, 6) : batteries;
        const box = document.createElement("div");
        box.className = "pv-grid-wrap";
        box.innerHTML = `<table class="pv-fields"><caption class="sr-only">${esc(t("agent.pv.battery_caption", "Battery for each match"))}</caption><thead><tr><th scope="col">${esc(t("agent.pv.match", "Match"))}</th><th scope="col">${esc(t("agent.pv.now", "Now"))}</th><th scope="col">${esc(t("agent.pv.battery", "Battery"))}</th></tr></thead><tbody>${
            shown.map((b) => `<tr class="pv-row-${esc(b.change)}"><th scope="row">${esc(b.match)}</th><td class="pv-before">${esc(b.before || t("agent.pv.auto_rotation", "Automatic rotation"))}</td><td class="pv-after">${changeMark(b.change)}${esc(b.after)}</td></tr>`).join("")}</tbody></table>`;
        body.appendChild(box);
        if (compact) moreNote(body, batteries.length, shown.length, "agent.pv.more_matches", "+ {n} more matches in the full preview");
    }
    return body;
}

// ------------------------------------------------------------------ schedule_timeline

function minutesOf(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ""));
    return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

function timelineView(data, preview, { compact }) {
    const body = document.createElement("div");
    (data.days || []).forEach((day) => {
        const blocks = day.blocks || [];
        if (!blocks.length) return;
        const start = Math.min(...blocks.map((b) => minutesOf(b.start)));
        const end = Math.max(...blocks.map((b) => minutesOf(b.end)));
        const span = Math.max(30, end - start);
        const box = document.createElement("section");
        box.className = "pv-timeline";
        const dayLabel = (() => { const d = new Date(`${day.day}T12:00:00`); return Number.isNaN(d.getTime()) ? day.day : d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" }); })();
        box.innerHTML = `<h4>${ms("calendar_today")}${esc(dayLabel)}</h4>
            <div class="pv-track" role="img" aria-label="${esc(blocks.map((b) => `${b.title} ${b.start}-${b.end}`).join(", "))}">${blocks.map((b) =>
                `<span class="pv-block pv-row-${esc(b.change)}" style="inset-inline-start:${((minutesOf(b.start) - start) / span) * 100}%;width:${Math.max(4, ((minutesOf(b.end) - minutesOf(b.start)) / span) * 100)}%">${esc(b.title)}</span>`).join("")}</div>
            <div class="pv-track-scale"><span>${esc(blocks.slice().sort((a, b) => minutesOf(a.start) - minutesOf(b.start))[0].start)}</span><span>${esc(blocks.slice().sort((a, b) => minutesOf(b.end) - minutesOf(a.end))[0].end)}</span></div>`;
        const shown = compact ? blocks.filter((b) => b.change !== "same").slice(0, 2) : blocks;
        shown.forEach((b) => {
            const card = document.createElement("div");
            card.className = `pv-shift pv-row-${b.change}`;
            const rows = (b.rows || []).filter((r) => !compact || r.from !== undefined || b.change === "add").slice(0, compact ? 6 : 99);
            card.innerHTML = `<h5>${changeMark(b.change)}${esc(b.title)} <span class="pv-name">${esc(b.start)} - ${esc(b.end)}</span></h5><ul role="list">${rows.map((r) =>
                `<li><span class="pv-seat">${esc(r.label)}</span>${r.from !== undefined ? `<span class="pv-scout pv-change">${ms("swap_horiz")}<span class="pv-from">${esc(r.from || t("agent.pv.open_seat", "No scout"))}</span> ${esc(r.value || t("agent.pv.open_seat", "No scout"))}</span>` : `<span class="pv-scout">${esc(r.value || t("agent.pv.open_seat", "No scout"))}</span>`}</li>`).join("")}</ul>`;
            box.appendChild(card);
        });
        body.appendChild(box);
    });
    return body;
}

// ------------------------------------------------------------------ notification

function notificationView(data, preview, { compact }) {
    const body = document.createElement("div");
    body.className = "pv-notify";
    const recipients = data.recipients || [];
    const shown = compact ? recipients.slice(0, 8) : recipients;
    body.innerHTML = `<div class="pv-phone" aria-label="${esc(t("agent.pv.notification_mock", "How the notification looks"))}">
            <div class="pv-phone-app">${ms("notifications")}${esc(data.channel || "")}</div>
            <div class="pv-phone-title">${esc(data.title || "")}</div>
            <div class="pv-phone-body">${esc(data.body || "").replace(/\n/g, "<br>")}</div>
            ${data.url ? `<div class="pv-phone-link">${ms("link")}${esc(data.url)}</div>` : ""}
        </div>` + (recipients.length ? `<div class="pv-recipients"><h4>${esc(t("agent.pv.recipients", "Recipients ({n})").replace("{n}", data.count ?? recipients.length))}</h4><ul role="list">${
            shown.map((r) => `<li><span>${esc(r.name)}</span>${r.detail ? ` <span class="pv-name">${esc(r.detail)}</span>` : ""}</li>`).join("")}</ul></div>` : "");
    if (compact) moreNote(body, recipients.length, shown.length, "agent.pv.more_people", "+ {n} more people");
    return body;
}

const VIEWS = {
    assignment_grid: assignmentGrid,
    ranked_list_diff: rankedList,
    document: documentView,
    field_table: fieldTable,
    checklist_diff: checklistView,
    schedule_timeline: timelineView,
    notification: notificationView
};

/**
 * @param preview  ProposalPreview from the server
 * @param options  { compact: chat card size (first rows only), error: text when the server couldn't build a preview }
 */
export function renderProposalPreview(preview, { compact = false, error = null } = {}) {
    if (!preview) {
        const p = document.createElement("p");
        p.className = "pv-error";
        p.textContent = error || t("agent.pv.unavailable", "Preview unavailable.");
        return p;
    }
    const view = VIEWS[preview.view];
    const body = view ? view(preview.data || {}, preview, { compact }) : null;
    return frame(preview, body, { compact });
}

export default { renderProposalPreview };
