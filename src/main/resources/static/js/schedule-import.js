/*
 * Matches page: Import schedule (#65). Step 1 reads a file or pasted text through POST /api/matches/import/parse
 * (or /parse-text); photos are read on this device with Tesseract.js from /vendor/tesseract/. Step 2 is
 * a review grid where every cell can be edited; each edit is re-checked by POST /api/matches/import/check, and Save
 * (POST /api/matches/import/commit) stays disabled while there are errors.
 */
(function () {
    let state = null; // last check response
    let checkTimer = null;
    let checkSeq = 0;

    function t(key, fallback, values) {
        let text = (window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t(key, fallback) : fallback;
        Object.entries(values || {}).forEach(([k, v]) => { text = text.split(`{${k}}`).join(String(v)); });
        return text;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    const $ = (id) => document.getElementById(id);
    const eventKey = () => ($("event-filter") || {}).value || "";

    function open() {
        if (!eventKey()) {
            Obsidianscout.showToast(t("import.pick_event", "Pick an event first."), "error");
            return;
        }
        state = null;
        $("si-step-source").classList.remove("hidden");
        $("si-step-review").classList.add("hidden");
        $("si-source-status").textContent = "";
        $("schedule-import-modal").classList.add("show");
    }
    function close() {
        $("schedule-import-modal").classList.remove("show");
    }

    // ------------------------------------------------------------ photos (OCR on this device)

    function loadTesseract() {
        if (window.Tesseract) return Promise.resolve(window.Tesseract);
        return new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = "/vendor/tesseract/tesseract.min.js";
            s.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error("missing")));
            s.onerror = () => reject(new Error("missing"));
            document.head.appendChild(s);
        });
    }

    let workerPromise = null;

    /** One Tesseract worker per page visit, reused for later photos. Everything loads from /vendor/tesseract/. */
    function getWorker() {
        if (!workerPromise) {
            workerPromise = loadTesseract().then((Tesseract) => Tesseract.createWorker("eng", 1, {
                workerPath: "/vendor/tesseract/worker.min.js",
                corePath: "/vendor/tesseract/",
                langPath: "/vendor/tesseract/lang",
                // Load the worker file itself rather than through a blob: URL.
                workerBlobURL: false
            })).catch((e) => { workerPromise = null; throw e; });
        }
        return workerPromise;
    }

    /** Lines from Tesseract's block output (blocks > paragraphs > lines > words). */
    function linesOf(data) {
        if (Array.isArray(data.lines) && data.lines.length) return data.lines;
        const out = [];
        for (const b of data.blocks || []) {
            for (const p of b.paragraphs || []) {
                for (const l of p.lines || []) out.push(l);
            }
        }
        return out;
    }

    /** OCR text with words grouped into lines; returns { text, lowLines } (1-based line numbers under 70% confidence). */
    async function ocr(file) {
        const worker = await getWorker();
        // Sparse text keeps the table's columns apart instead of reading it as paragraphs.
        await worker.setParameters({ tessedit_pageseg_mode: "6", preserve_interword_spaces: "1" });
        const result = await worker.recognize(file, {}, { text: true, blocks: true });
        const lines = linesOf(result.data);
        const lowLines = [];
        const text = lines.map((l, i) => {
            if ((l.confidence || 0) < 70) lowLines.push(i + 1);
            // Gaps between words become cell breaks.
            return (l.words || []).map((w) => w.text).join("  ");
        }).join("\n");
        return { text: text || result.data.text || "", lowLines };
    }

    // ------------------------------------------------------------ reading

    async function read() {
        const file = $("si-file").files[0];
        const text = $("si-text").value.trim();
        const status = $("si-source-status");
        if (!file && !text) {
            status.textContent = t("import.nothing", "Choose a file or paste the schedule.");
            return;
        }
        $("si-read").disabled = true;
        try {
            let res;
            if (file && file.type.startsWith("image/")) {
                status.textContent = t("import.reading_photo", "Reading the photo on this device...");
                let o;
                try {
                    o = await ocr(file);
                } catch (e) {
                    console.warn("[schedule-import] OCR failed", e);
                    status.textContent = t("import.ocr_failed", "Couldn't read the photo. Paste the schedule text instead.");
                    return;
                }
                $("si-text").value = o.text;
                res = await Obsidianscout.request("/api/matches/import/parse-text", { method: "POST", json: { eventKey: eventKey(), text: o.text, format: "photo" } });
                const low = new Set(o.lowLines);
                res.rows = res.rows.map((r) => (low.has(r.sourceLine) ? { ...r, lowConfidence: true } : r));
                if (low.size) res = await check(res.rows);
            } else if (file) {
                status.textContent = t("import.reading_file", "Reading the file...");
                const form = new FormData();
                form.append("file", file, file.name);
                const response = await fetch(`/api/matches/import/parse?eventKey=${encodeURIComponent(eventKey())}`, {
                    method: "POST",
                    body: form,
                    credentials: "same-origin",
                    headers: Object.assign({ "X-Requested-With": "XMLHttpRequest" },
                        Obsidianscout.getCsrfToken && Obsidianscout.getCsrfToken() ? { "X-CSRF-Token": Obsidianscout.getCsrfToken() } : {})
                });
                const body = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(body.message || body.error || `HTTP ${response.status}`);
                res = body;
            } else {
                status.textContent = t("import.reading_text", "Reading the text...");
                res = await Obsidianscout.request("/api/matches/import/parse-text", { method: "POST", json: { eventKey: eventKey(), text } });
            }
            state = res;
            status.textContent = "";
            $("si-step-source").classList.add("hidden");
            $("si-step-review").classList.remove("hidden");
            render();
        } catch (e) {
            status.textContent = e.message || t("import.read_failed", "Couldn't read that schedule.");
        } finally {
            $("si-read").disabled = false;
        }
    }

    function check(rows) {
        return Obsidianscout.request("/api/matches/import/check", { method: "POST", json: { eventKey: eventKey(), rows } });
    }

    /** Re-checks after edits, debounced; only the newest answer is used. */
    function scheduleCheck() {
        clearTimeout(checkTimer);
        $("si-save").disabled = true;
        checkTimer = setTimeout(async () => {
            const seq = ++checkSeq;
            try {
                const res = await check(state.rows);
                if (seq !== checkSeq) return;
                state = { ...res, format: state.format, skipped: state.skipped };
                render(true);
            } catch (e) {
                $("si-summary").innerHTML = `<p class="notice">${esc(e.message)}</p>`;
            }
        }, 400);
    }

    // ------------------------------------------------------------ review grid

    function toLocalInput(epoch) {
        if (!epoch) return "";
        const d = new Date(epoch * 1000);
        const pad = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function render(keepFocus) {
        const size = state.allianceSize || 3;
        const issuesByRow = new Map();
        state.issues.forEach((i) => {
            const k = i.row == null ? -1 : i.row;
            if (!issuesByRow.has(k)) issuesByRow.set(k, []);
            issuesByRow.get(k).push(i);
        });
        const errors = state.issues.filter((i) => i.level === "error");
        const warnings = state.issues.filter((i) => i.level === "warning");
        const counts = { new: 0, changed: 0, unchanged: 0 };
        state.diffs.forEach((d) => { counts[d.status] = (counts[d.status] || 0) + 1; });
        const general = issuesByRow.get(-1) || [];
        $("si-summary").innerHTML = `
            <div><strong>${esc(t("import.summary", "{n} matches: {new} new, {changed} changed, {same} unchanged, {removed} saved matches not in the file", {
                n: state.rows.length, new: counts.new, changed: counts.changed, same: counts.unchanged, removed: state.removed.length }))}</strong></div>
            <div class="sf-muted">${esc(t("import.issue_counts", "{e} errors (must fix), {w} warnings", { e: errors.length, w: warnings.length }))}</div>
            ${general.length ? `<ul class="si-issues">${general.map((i) => `<li class="${i.level}">${esc(i.message)}${i.code === "unknown_team" ? "" : ""}</li>`).join("")}</ul>` : ""}`;

        const head = `<thead><tr>
            <th></th><th>${esc(t("import.col.type", "Type"))}</th><th>#</th><th>${esc(t("import.col.time", "Time"))}</th>
            ${Array.from({ length: size }, (_, i) => `<th>R${i + 1}</th>`).join("")}
            ${Array.from({ length: size }, (_, i) => `<th>B${i + 1}</th>`).join("")}
            <th>${esc(t("import.col.problems", "Problems"))}</th><th>${esc(t("import.col.source", "Source"))}</th><th></th>
        </tr></thead>`;
        const teamInputs = (r, i, side) => Array.from({ length: size }, (_, j) =>
            `<td class="si-${side}"><input inputmode="numeric" data-row="${i}" data-side="${side}" data-slot="${j}" value="${esc((r[side] || [])[j] ?? "")}" /></td>`).join("");
        const body = state.rows.map((r, i) => {
            const rowIssues = issuesByRow.get(i) || [];
            const cls = rowIssues.some((x) => x.level === "error") ? "si-error" : r.lowConfidence ? "si-low" : rowIssues.length ? "si-warning" : "";
            const diff = state.diffs[i] || { status: "new" };
            const oldTip = diff.old ? t("import.was", "Was: red {r}, blue {b}", { r: (diff.old.red || []).join(" "), b: (diff.old.blue || []).join(" ") }) : "";
            return `<tr class="${cls}">
                <td><span class="si-status ${diff.status}" title="${esc(oldTip)}">${esc(t("import.status." + diff.status, diff.status))}</span></td>
                <td><select data-row="${i}" data-field="compLevel">
                    <option value="qm" ${r.compLevel === "qm" ? "selected" : ""}>${esc(t("import.qual", "Qual"))}</option>
                    <option value="practice" ${r.compLevel === "practice" ? "selected" : ""}>${esc(t("import.practice", "Practice"))}</option>
                </select></td>
                <td><input inputmode="numeric" data-row="${i}" data-field="matchNumber" value="${esc(r.matchNumber ?? "")}" style="width:52px" /></td>
                <td><input type="datetime-local" class="si-time" data-row="${i}" data-field="scheduledTime" value="${toLocalInput(r.scheduledTime)}" title="${esc(r.timeText || "")}" /></td>
                ${teamInputs(r, i, "red")}${teamInputs(r, i, "blue")}
                <td>${rowIssues.length ? `<ul class="si-issues">${rowIssues.map((x) => `<li class="${x.level}">${esc(x.message)}</li>`).join("")}</ul>` : ""}</td>
                <td class="si-source" title="${esc(r.source || "")}">${esc(r.source || "")}</td>
                <td><button class="btn ghost" type="button" data-remove-row="${i}" aria-label="${esc(t("import.remove_row", "Remove row"))}"><span class="material-symbols-outlined" style="font-size:16px">delete</span></button></td>
            </tr>`;
        }).join("");
        const active = keepFocus ? document.activeElement : null;
        const focusKey = active && active.dataset ? `${active.dataset.row}|${active.dataset.field || ""}|${active.dataset.side || ""}|${active.dataset.slot || ""}` : null;
        const caret = active && typeof active.selectionStart === "number" ? active.selectionStart : null;
        $("si-grid").innerHTML = head + `<tbody>${body}</tbody>`;
        if (focusKey) {
            const [row, field, side, slot] = focusKey.split("|");
            const sel = field ? `[data-row="${row}"][data-field="${field}"]` : `[data-row="${row}"][data-side="${side}"][data-slot="${slot}"]`;
            const el = $("si-grid").querySelector(sel);
            if (el) { el.focus(); if (caret != null && el.setSelectionRange && el.type !== "datetime-local") el.setSelectionRange(caret, caret); }
        }
        $("si-removed").innerHTML = state.removed.length
            ? `<p class="sf-muted">${esc(t("import.removed", "Saved matches not in the file (removed only in Replace mode): {list}", {
                list: state.removed.map((m) => `${m.compLevel === "practice" ? "P" : "Q"}${m.matchNumber}`).join(", ") }))}</p>`
            : "";
        const skipped = state.skipped || [];
        $("si-skipped").classList.toggle("hidden", !skipped.length);
        $("si-skipped").querySelector("pre").textContent = skipped.join("\n");
        $("si-save").disabled = errors.length > 0 || !state.rows.length;
        $("si-save").title = errors.length ? t("import.fix_first", "Fix the errors first") : "";
    }

    function onEdit(e) {
        const el = e.target;
        const i = Number(el.dataset.row);
        if (!state || Number.isNaN(i) || !state.rows[i]) return;
        const row = { ...state.rows[i], lowConfidence: false };
        if (el.dataset.side) {
            const list = [...(row[el.dataset.side] || [])];
            const n = parseInt(String(el.value).replace(/\D/g, ""), 10);
            list[Number(el.dataset.slot)] = Number.isNaN(n) ? null : n;
            row[el.dataset.side] = list.filter((x) => x != null);
            row.surrogates = (row.surrogates || []).filter((s) => [...row.red, ...row.blue].includes(s));
        } else if (el.dataset.field === "matchNumber") {
            const n = parseInt(el.value, 10);
            row.matchNumber = Number.isNaN(n) ? null : n;
        } else if (el.dataset.field === "scheduledTime") {
            row.scheduledTime = el.value ? Math.floor(new Date(el.value).getTime() / 1000) : null;
        } else if (el.dataset.field === "compLevel") {
            row.compLevel = el.value;
        }
        state.rows[i] = row;
        scheduleCheck();
    }

    function bulk(fn) {
        if (!state) return;
        state.rows = state.rows.map(fn);
        scheduleCheck();
        render(false);
    }

    async function save() {
        const mode = (document.querySelector('input[name="si-mode"]:checked') || {}).value || "merge";
        if (mode === "replace" && state.removed.length &&
            !window.confirm(t("import.confirm_replace", "Replace will remove {n} saved matches that aren't in the file. Continue?", { n: state.removed.length }))) return;
        $("si-save").disabled = true;
        try {
            const res = await Obsidianscout.request("/api/matches/import/commit", { method: "POST", json: { eventKey: eventKey(), rows: state.rows, mode } });
            Obsidianscout.showToast(t("import.saved", "Saved {n} matches{removed}.", { n: res.saved, removed: res.removed ? t("import.saved_removed", ", removed {n}", { n: res.removed }) : "" }), "success");
            close();
            // Reload the list the same way picking the event does.
            $("event-filter")?.dispatchEvent(new Event("change"));
        } catch (e) {
            Obsidianscout.showToast(e.message || t("import.save_failed", "Couldn't save the schedule"), "error");
            $("si-save").disabled = false;
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        const btn = $("import-schedule-btn");
        const addBtn = $("add-match-btn");
        if (!btn || !addBtn) return;
        // Admins only, the same as Add Match Manually: follow that button's visibility.
        const sync = () => btn.classList.toggle("hidden", addBtn.classList.contains("hidden"));
        new MutationObserver(sync).observe(addBtn, { attributes: true, attributeFilter: ["class"] });
        sync();
        btn.addEventListener("click", open);
        $("si-close").addEventListener("click", close);
        $("si-read").addEventListener("click", read);
        $("si-back").addEventListener("click", () => {
            $("si-step-review").classList.add("hidden");
            $("si-step-source").classList.remove("hidden");
        });
        $("si-save").addEventListener("click", save);
        $("si-grid").addEventListener("input", onEdit);
        $("si-grid").addEventListener("change", (e) => { if (e.target.tagName === "SELECT" || e.target.type === "datetime-local") onEdit(e); });
        $("si-grid").addEventListener("click", (e) => {
            const b = e.target.closest("[data-remove-row]");
            if (!b) return;
            const i = Number(b.dataset.removeRow);
            state.rows.splice(i, 1);
            state.diffs.splice(i, 1);
            state.issues = state.issues.filter((x) => x.row !== i).map((x) => (x.row != null && x.row > i ? { ...x, row: x.row - 1 } : x));
            render(false);
            scheduleCheck();
        });
        $("si-shift-btn").addEventListener("click", () => {
            const mins = parseInt($("si-shift").value, 10) || 0;
            bulk((r) => (r.scheduledTime ? { ...r, scheduledTime: r.scheduledTime + mins * 60 } : r));
        });
        $("si-swap").addEventListener("click", () => bulk((r) => ({ ...r, red: r.blue, blue: r.red })));
        $("si-renumber-btn").addEventListener("click", () => {
            let n = parseInt($("si-renumber").value, 10) || 1;
            const counters = {};
            bulk((r) => {
                if (counters[r.compLevel] == null) counters[r.compLevel] = n;
                return { ...r, matchNumber: counters[r.compLevel]++ };
            });
        });
        $("si-add-row").addEventListener("click", () => {
            const last = state.rows[state.rows.length - 1];
            state.rows.push({ compLevel: last ? last.compLevel : "qm", matchNumber: last && last.matchNumber ? last.matchNumber + 1 : 1, red: [], blue: [], surrogates: [] });
            state.diffs.push({ status: "new" });
            render(false);
            scheduleCheck();
        });
    });
})();
