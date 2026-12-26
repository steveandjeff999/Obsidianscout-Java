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

    /** Decode an image File and draw it onto an offscreen canvas scaled for OCR (~2000px wide). */
    async function loadImageCanvas(file) {
        let bmp = null;
        let url = null;
        try {
            if (typeof createImageBitmap === "function") {
                bmp = await createImageBitmap(file);
            } else {
                url = URL.createObjectURL(file);
                bmp = await new Promise((resolve, reject) => {
                    const img = new Image();
                    img.onload = () => resolve(img);
                    img.onerror = reject;
                    img.src = url;
                });
            }
            const srcW = bmp.width || bmp.naturalWidth;
            const srcH = bmp.height || bmp.naturalHeight;
            const scale = Math.min(2.5, Math.min(2400 / Math.max(srcW, srcH), Math.max(1, 2000 / srcW)));
            const w = Math.max(1, Math.round(srcW * scale));
            const h = Math.max(1, Math.round(srcH * scale));
            const canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext("2d", { willReadFrequently: true });
            ctx.drawImage(bmp, 0, 0, w, h);
            return { canvas, ctx, w, h };
        } finally {
            if (bmp && typeof bmp.close === "function") bmp.close();
            if (url) URL.revokeObjectURL(url);
        }
    }

    /** Estimate table/text skew in degrees (-10..+10) using projection-profile variance on dark pixels. */
    function estimateSkewAngle(gray, w, h) {
        const ptsX = [];
        const ptsY = [];
        const step = 4;
        const r = 16;
        for (let y = r; y < h - r && ptsX.length < 15000; y += step) {
            const rowOff = y * w;
            for (let x = r; x < w - r && ptsX.length < 15000; x += step) {
                const g = gray[rowOff + x];
                const bg = (gray[rowOff - r * w + x] + gray[rowOff + r * w + x] + gray[rowOff + x - r] + gray[rowOff + x + r]) * 0.25;
                if (g < bg - 18) {
                    ptsX.push(x);
                    ptsY.push(y);
                }
            }
        }
        if (ptsX.length < 150) return 0;

        const score = (deg) => {
            const t = Math.tan((deg * Math.PI) / 180);
            const bins = new Map();
            for (let i = 0; i < ptsX.length; i++) {
                const b = Math.round(ptsY[i] - ptsX[i] * t);
                bins.set(b, (bins.get(b) || 0) + 1);
            }
            let sum = 0;
            for (const c of bins.values()) sum += c * c;
            return sum;
        };

        let bestDeg = 0;
        let bestScore = -1;
        for (let deg = -10; deg <= 10.001; deg += 0.5) {
            const s = score(deg);
            if (s > bestScore) { bestScore = s; bestDeg = deg; }
        }
        let fineDeg = bestDeg;
        for (let deg = bestDeg - 0.6; deg <= bestDeg + 0.601; deg += 0.1) {
            const s = score(deg);
            if (s > bestScore) { bestScore = s; fineDeg = deg; }
        }
        return fineDeg;
    }

    /**
     * Deskew tilted photos, normalize shaded table rows and uneven lighting with adaptive thresholding, then
     * erase long horizontal and vertical table borders so Tesseract doesn't read them as '[', ']', '|', or '1'.
     */
    async function preprocessPhoto(file) {
        const { canvas, ctx, w, h } = await loadImageCanvas(file);
        let img = ctx.getImageData(0, 0, w, h);
        let data = img.data;
        const n = w * h;
        const gray = new Uint8Array(n);
        for (let i = 0, p = 0; i < n; i++, p += 4) {
            gray[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) | 0;
        }

        const angle = estimateSkewAngle(gray, w, h);
        if (Math.abs(angle) >= 0.4) {
            const rot = document.createElement("canvas");
            rot.width = w;
            rot.height = h;
            const rctx = rot.getContext("2d", { willReadFrequently: true });
            rctx.fillStyle = "#fff";
            rctx.fillRect(0, 0, w, h);
            rctx.translate(w / 2, h / 2);
            rctx.rotate((-angle * Math.PI) / 180);
            rctx.drawImage(canvas, -w / 2, -h / 2);
            ctx.drawImage(rot, 0, 0);
            img = ctx.getImageData(0, 0, w, h);
            data = img.data;
            for (let i = 0, p = 0; i < n; i++, p += 4) {
                gray[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) | 0;
            }
        }

        // 2D integral image for O(W*H) local mean.
        const stride = w + 1;
        const sat = new Float64Array(stride * (h + 1));
        for (let y = 0; y < h; y++) {
            let rowSum = 0;
            const yOff = y * w;
            const satRow = (y + 1) * stride;
            const satPrev = y * stride;
            for (let x = 0; x < w; x++) {
                rowSum += gray[yOff + x];
                sat[satRow + x + 1] = sat[satPrev + x + 1] + rowSum;
            }
        }

        const r = Math.max(15, Math.round(w / 60));
        const norm = new Uint8Array(n);
        const dark = new Uint8Array(n);
        for (let y = 0; y < h; y++) {
            const y0 = Math.max(0, y - r);
            const y1 = Math.min(h - 1, y + r);
            const rowOff = y * w;
            const s0 = y0 * stride;
            const s1 = (y1 + 1) * stride;
            for (let x = 0; x < w; x++) {
                const x0 = Math.max(0, x - r);
                const x1 = Math.min(w - 1, x + r);
                const area = (x1 - x0 + 1) * (y1 - y0 + 1);
                const mean = (sat[s1 + x1 + 1] - sat[s0 + x1 + 1] - sat[s1 + x0] + sat[s0 + x0]) / area;
                const v = (255 * gray[rowOff + x]) / Math.max(1, mean);
                const o = v <= 185 ? 0 : (v >= 240 ? 255 : (((v - 185) * 255) / 55) | 0);
                norm[rowOff + x] = o;
                if (o < 175) dark[rowOff + x] = 1;
            }
        }

        // Trace horizontal and vertical grid lines allowing +/-1px drift (handles perspective tilt).
        const grid = new Uint8Array(n);
        const minH = Math.max(120, Math.round(w * 0.08));
        const visH = new Uint8Array(n);
        for (let y = 0; y < h; y++) {
            const off = y * w;
            for (let x = 0; x < w; x++) {
                const idx = off + x;
                if (!dark[idx] || visH[idx]) continue;
                const pts = [[x, y]];
                let cx = x;
                let cy = y;
                let gap = 0;
                while (cx + 1 < w) {
                    cx++;
                    let found = -1;
                    for (const dy of [0, -1, 1]) {
                        const ny = cy + dy;
                        if (ny >= 0 && ny < h && dark[ny * w + cx]) { found = ny; break; }
                    }
                    if (found >= 0) {
                        cy = found;
                        gap = 0;
                        pts.push([cx, cy]);
                    } else if (gap < 3) {
                        gap++;
                    } else {
                        break;
                    }
                }
                if (pts.length >= minH) {
                    for (const [px, py] of pts) {
                        for (let dy = -2; dy <= 2; dy++) {
                            const ny = py + dy;
                            if (ny >= 0 && ny < h) {
                                const k = ny * w + px;
                                visH[k] = 1;
                                if (norm[k] < 235) grid[k] = 1;
                            }
                        }
                    }
                }
            }
        }

        const minV = Math.max(100, Math.round(h * 0.06));
        const visV = new Uint8Array(n);
        for (let x = 0; x < w; x++) {
            for (let y = 0; y < h; y++) {
                const idx = y * w + x;
                if (!dark[idx] || visV[idx]) continue;
                const pts = [[x, y]];
                let cx = x;
                let cy = y;
                let gap = 0;
                while (cy + 1 < h) {
                    cy++;
                    let found = -1;
                    for (const dx of [0, -1, 1]) {
                        const nx = cx + dx;
                        if (nx >= 0 && nx < w && dark[cy * w + nx]) { found = nx; break; }
                    }
                    if (found >= 0) {
                        cx = found;
                        gap = 0;
                        pts.push([cx, cy]);
                    } else if (gap < 3) {
                        gap++;
                    } else {
                        break;
                    }
                }
                if (pts.length >= minV) {
                    for (const [px, py] of pts) {
                        for (let dx = -2; dx <= 2; dx++) {
                            const nx = px + dx;
                            if (nx >= 0 && nx < w) {
                                const k = py * w + nx;
                                visV[k] = 1;
                                if (norm[k] < 235) grid[k] = 1;
                            }
                        }
                    }
                }
            }
        }

        for (let i = 0, p = 0; i < n; i++, p += 4) {
            const v = grid[i] ? 255 : norm[i];
            data[p] = data[p + 1] = data[p + 2] = v;
            data[p + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);
        return canvas;
    }

    /** OCR text with words grouped into visual rows and cells; returns { text, lowLines } (1-based line numbers under 70% confidence). */
    async function ocr(file) {
        const worker = await getWorker();
        const source = await preprocessPhoto(file).catch(() => file);
        // Sparse text finds every table cell independently instead of dropping middle columns on wide gaps.
        await worker.setParameters({ tessedit_pageseg_mode: "11", preserve_interword_spaces: "1" });
        const result = await worker.recognize(source, {}, { text: true, blocks: true });
        const lines = linesOf(result.data);
        const rawWords = [];
        for (const l of lines) {
            for (const w of l.words || []) {
                const txt = (w.text || "").trim();
                if (txt && w.bbox) rawWords.push(w);
            }
        }
        if (!rawWords.length) return { text: result.data.text || "", lowLines: [] };

        const heights = rawWords.map((w) => Math.max(1, w.bbox.y1 - w.bbox.y0)).sort((a, b) => a - b);
        const medianH = heights[(heights.length / 2) | 0];
        const words = rawWords.filter((w) => {
            const txt = (w.text || "").trim();
            if (/[0-9A-Za-z]/.test(txt)) return true;
            const h = Math.max(1, w.bbox.y1 - w.bbox.y0);
            return h >= medianH * 0.55 && (w.confidence || 0) >= 50;
        });
        if (!words.length) return { text: result.data.text || "", lowLines: [] };

        // Group words left-to-right following each row's slope so perspective tilt doesn't mix adjacent rows.
        words.sort((a, b) => a.bbox.x0 - b.bbox.x0);
        const rows = [];
        for (const w of words) {
            const cy = (w.bbox.y0 + w.bbox.y1) / 2;
            const h = Math.max(1, w.bbox.y1 - w.bbox.y0);
            let bestRow = null;
            let bestDist = Infinity;
            for (const row of rows) {
                const last = row[row.length - 1];
                const lastCy = (last.bbox.y0 + last.bbox.y1) / 2;
                const lastH = Math.max(1, last.bbox.y1 - last.bbox.y0);
                const dist = Math.abs(cy - lastCy);
                if (dist < Math.max(medianH, lastH, h) * 0.85 && dist < bestDist) {
                    bestDist = dist;
                    bestRow = row;
                }
            }
            if (bestRow) bestRow.push(w);
            else rows.push([w]);
        }
        rows.sort((a, b) => ((a[0].bbox.y0 + a[0].bbox.y1) / 2) - ((b[0].bbox.y0 + b[0].bbox.y1) / 2));

        const lowLines = [];
        const text = rows.map((row, i) => {
            row.sort((a, b) => a.bbox.x0 - b.bbox.x0);
            const avgConf = row.reduce((s, w) => s + (w.confidence || 0), 0) / row.length;
            if (avgConf < 70) lowLines.push(i + 1);
            let lineOut = "";
            for (let j = 0; j < row.length; j++) {
                const w = row[j];
                const txt = (w.text || "").trim();
                if (j === 0) {
                    lineOut = txt;
                    continue;
                }
                const prev = row[j - 1];
                const prevTxt = (prev.text || "").trim();
                const gap = w.bbox.x0 - prev.bbox.x1;
                const lineHeight = Math.max(prev.bbox.y1 - prev.bbox.y0, w.bbox.y1 - w.bbox.y0);
                const prevChars = Math.max(1, prevTxt.length);
                const avgCharWidth = (prev.bbox.x1 - prev.bbox.x0) / prevChars;
                let sep;
                if (/^\d+[*°]?$/.test(prevTxt) && /^\d+[*°]?$/.test(txt) && gap < avgCharWidth * 0.55) {
                    sep = "";
                } else if (gap > Math.max(lineHeight * 0.65, avgCharWidth * 1.8)) {
                    sep = "  ";
                } else {
                    sep = " ";
                }
                lineOut += sep + txt;
            }
            return lineOut;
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
            !await window.Obsidianscout.confirmDialog(t("import.confirm_replace", "Replace will remove {n} saved matches that aren't in the file. Continue?", { n: state.removed.length }), { danger: true })) return;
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
        // Admins only, the same as Add Match Manually: follow that button's visibility, plus the feature flag.
        let featureOn = Boolean(window.Obsidianscout && Obsidianscout.hasFeature && Obsidianscout.hasFeature("schedule_import"));
        const sync = () => btn.classList.toggle("hidden", !featureOn || addBtn.classList.contains("hidden"));
        new MutationObserver(sync).observe(addBtn, { attributes: true, attributeFilter: ["class"] });
        sync();
        const checkFeature = async () => {
            if (!(window.Obsidianscout && Obsidianscout.getMe)) {
                setTimeout(checkFeature, 100);
                return;
            }
            await Obsidianscout.getMe();
            featureOn = !Obsidianscout.hasFeature || Obsidianscout.hasFeature("schedule_import");
            sync();
        };
        checkFeature();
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
