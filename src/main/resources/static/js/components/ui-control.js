/**
 * Live same-origin Web UI controller for the assistant.
 * Opens an inline <iframe> split-pane after explicit user permission, highlights elements before acting,
 * pauses on write/destructive clicks when confirmWrites is enabled, and supports instant Stop / Revoke.
 */

const INTERACTIVE_SELECTOR = 'button, a[href], input, textarea, select, [role="button"], [role="tab"], [contenteditable="true"]';
const MAIN_AREA_SELECTOR = 'main, .main-content, .page-content, [role="main"], .container, form';
const NAV_CHROME_SELECTOR = 'nav, aside, .sidebar, .nav-sidebar, .topbar, header.site-header';
const MODAL_SELECTOR = '[role="dialog"], .modal, .dialog';
const WRITE_CLICK_RE = /\b(?:save|delete|remove|reset|clear|submit|apply|publish|send|purge|confirm|create|import)\b/i;

function formatElementLine(el) {
    if (!el || !el.ref) return "";
    const tag = el.type && el.type !== el.tag ? `${el.tag}:${el.type}` : el.tag;
    const parts = [`${el.ref} [${tag}] "${el.label || ""}"`];
    if (typeof el.checked === "boolean") {
        parts.push(el.checked ? "[checked]" : "[unchecked]");
    } else if (el.value !== undefined && el.value !== "") {
        parts.push(`= "${el.value}"`);
    }
    if (el.href) parts.push(`href=${el.href}`);
    if (el.disabled) parts.push("[disabled]");
    if (Array.isArray(el.options) && el.options.length) {
        const opts = el.options.slice(0, 16).map((o) => {
            const text = o && o.text !== undefined ? o.text : String(o || "");
            const val = o && o.value !== undefined ? o.value : "";
            return val && val !== text ? `${text} (${val})` : text;
        }).filter(Boolean).join(", ");
        if (opts) parts.push(`| options: ${opts}`);
    }
    return parts.join(" ");
}

export function formatSnapshotForAgent(snap) {
    if (!snap || typeof snap !== "object") return "";
    const lines = [`Page: ${snap.path || "/"} — ${snap.title || ""}`.trim()];
    if (Array.isArray(snap.headings) && snap.headings.length) {
        lines.push(`Headings: ${snap.headings.join(" | ")}`);
    }
    if (Array.isArray(snap.text) && snap.text.length) {
        lines.push("Text on the page:");
        snap.text.forEach((line) => lines.push(`  - ${line}`));
    }
    if (Array.isArray(snap.rows) && snap.rows.length) {
        lines.push(`Table rows (${snap.rows.length}):`);
        snap.rows.forEach((r) => lines.push(`  - ${r}`));
    }
    const elements = Array.isArray(snap.elements) ? snap.elements : [];
    const mainEls = [];
    const navEls = [];
    if (Array.isArray(snap.navLinks) && snap.navLinks.length) {
        elements.forEach((el) => mainEls.push(el));
        snap.navLinks.slice(0, 25).forEach((el) => navEls.push(el));
    } else {
        elements.forEach((el) => {
            if (el && el.isNav) navEls.push(el);
            else mainEls.push(el);
        });
    }
    if (mainEls.length) {
        lines.push("Visible controls:");
        mainEls.forEach((el) => {
            const line = formatElementLine(el);
            if (line) lines.push(`  ${line}`);
        });
    } else {
        lines.push("Visible controls: (none)");
    }
    if (navEls.length) {
        lines.push("Navigation links:");
        navEls.slice(0, 25).forEach((el) => {
            const line = formatElementLine(el);
            if (line) lines.push(`  ${line}`);
        });
    }
    return lines.join("\n");
}

export function isSafeSameOriginPath(raw) {
    const s = String(raw || "").trim();
    if (!s || !s.startsWith("/") || s.startsWith("//") || s.includes("\\")) return null;
    if (/^[a-z]+:/i.test(s)) return null;
    try {
        const origin = typeof window !== "undefined" && window.location ? window.location.origin : "http://localhost";
        const u = new URL(s, origin);
        if (u.origin !== origin) return null;
        if (/^\/logout(?:\b|[/?#])/i.test(u.pathname) || /^\/api\//i.test(u.pathname)) return null;
        return s;
    } catch (_) {
        return null;
    }
}

function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const doc = el.ownerDocument;
    const win = doc && doc.defaultView;
    if (win) {
        const style = win.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
}

function labelFor(el) {
    const doc = el.ownerDocument;
    const aria = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    if (aria.trim()) return aria.trim().slice(0, 80);
    if (el.id && doc) {
        const lbl = doc.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl && lbl.textContent.trim()) return lbl.textContent.trim().slice(0, 80);
    }
    const wrapLabel = el.closest("label");
    if (wrapLabel && wrapLabel.textContent.trim()) return wrapLabel.textContent.trim().slice(0, 80);
    const txt = (el.textContent || el.value || el.getAttribute("placeholder") || el.getAttribute("name") || "").replace(/\s+/g, " ").trim();
    const base = txt.slice(0, 80) || el.tagName.toLowerCase();
    if (/^(?:edit|delete|remove|open|view|select|manage|reset|toggle|copy|save)$/i.test(base)) {
        const row = el.closest("tr, li, [data-user-id], [data-id]");
        if (row) {
            const cells = row.tagName === "TR"
                ? Array.from(row.cells || []).slice(0, 2).map((c) => c.textContent.replace(/\s+/g, " ").trim()).filter(Boolean).join(" ")
                : (row.textContent || "").replace(/\s+/g, " ").trim();
            const ctxText = cells.slice(0, 45).trim();
            if (ctxText && ctxText.toLowerCase() !== base.toLowerCase()) return `${base} (${ctxText})`;
        }
    }
    return base;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createUiControl({
    workspaceEl,
    paneEl,
    frameEl,
    urlEl,
    statusEl,
    promptEl,
    logEl,
    stopBtn,
    closeBtn,
    onPermissionPrompt,
    onQuestionPrompt
}) {
    let active = false;
    let confirmWrites = true;
    let refMap = new Map();
    let pendingReject = null;

    const setStatus = (text) => {
        if (statusEl) statusEl.textContent = text || "";
    };

    const appendLog = (text) => {
        if (!logEl) return;
        const li = document.createElement("li");
        const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        li.textContent = `${time} — ${text}`;
        logEl.appendChild(li);
        logEl.scrollTop = logEl.scrollHeight;
    };

    const clearHighlight = () => {
        try {
            const doc = frameEl && frameEl.contentDocument;
            const box = doc && doc.getElementById("os-agent-highlight");
            if (box) box.remove();
        } catch (_) { /* ignore cross-origin or unloaded frame */ }
    };

    const showPane = (open) => {
        if (paneEl) paneEl.classList.toggle("hidden", !open);
        if (workspaceEl) workspaceEl.classList.toggle("ui-control-open", !!open);
    };

    let pendingCleanup = null;
    const cancelPending = (msg) => {
        if (pendingCleanup) {
            try { pendingCleanup(); } catch (_) {}
            pendingCleanup = null;
        }
        if (pendingReject) {
            const rej = pendingReject;
            pendingReject = null;
            rej(new Error(msg));
        }
    };

    const stop = (reason = "Control stopped by user.") => {
        active = false;
        clearHighlight();
        if (promptEl) {
            promptEl.innerHTML = "";
            promptEl.classList.add("hidden");
        }
        setStatus("Stopped");
        appendLog(reason);
        cancelPending(reason);
    };

    const close = () => {
        stop("UI control closed.");
        showPane(false);
    };

    if (stopBtn) stopBtn.addEventListener("click", () => stop("Control revoked by user."));
    if (closeBtn) closeBtn.addEventListener("click", () => close());

    const ensureActive = () => {
        if (!active) throw new Error("Web UI control is not active. Call request_ui_control first.");
        const doc = frameEl && frameEl.contentDocument;
        if (!doc) throw new Error("The live page is not loaded yet.");
        return doc;
    };

    const highlightElement = async (el, badgeText) => {
        const doc = el && el.ownerDocument;
        if (!doc || !doc.body) return;
        try {
            el.scrollIntoView({ block: "center", behavior: "smooth" });
        } catch (_) { /* ignore */ }
        await wait(120);
        const rect = el.getBoundingClientRect();
        let box = doc.getElementById("os-agent-highlight");
        if (!box) {
            box = doc.createElement("div");
            box.id = "os-agent-highlight";
            box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #3ccfc0;background:rgba(60,207,192,0.14);border-radius:6px;box-shadow:0 0 0 3px rgba(60,207,192,0.22);transition:all .15s ease;";
            const tag = doc.createElement("span");
            tag.className = "os-agent-highlight-tag";
            tag.style.cssText = "position:absolute;top:-22px;left:0;background:#111116;color:#3ccfc0;font:600 11px/1.3 system-ui,sans-serif;padding:2px 6px;border-radius:4px;white-space:nowrap;border:1px solid #3ccfc0;";
            box.appendChild(tag);
            doc.body.appendChild(box);
        }
        box.style.left = `${Math.max(0, rect.left - 3)}px`;
        box.style.top = `${Math.max(0, rect.top - 3)}px`;
        box.style.width = `${Math.max(12, rect.width + 6)}px`;
        box.style.height = `${Math.max(12, rect.height + 6)}px`;
        const tag = box.querySelector(".os-agent-highlight-tag");
        if (tag) tag.textContent = badgeText || "Agent";
        await wait(250);
    };

    const waitForPageReady = async (maxMs = 2400) => {
        const started = Date.now();
        while (Date.now() - started < maxMs) {
            if (!active) return;
            const elapsed = Date.now() - started;
            try {
                const doc = frameEl && frameEl.contentDocument;
                if (doc && doc.body) {
                    const mainRoot = doc.querySelector(MAIN_AREA_SELECTOR);
                    const mainHasVisible = mainRoot
                        ? Array.from(mainRoot.querySelectorAll(INTERACTIVE_SELECTOR)).some(isVisible)
                        : false;
                    const bodyHasVisible = doc.readyState === "complete"
                        && Array.from(doc.body.querySelectorAll(INTERACTIVE_SELECTOR)).some(isVisible);
                    if (elapsed >= 250 && (mainHasVisible || bodyHasVisible)) return;
                }
            } catch (_) { /* ignore */ }
            await wait(150);
        }
    };

    const snapshot = () => {
        const doc = ensureActive();
        refMap = new Map();
        const visibleNodes = Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR)).filter(isVisible);
        const mainNodes = [];
        const navNodes = [];
        visibleNodes.forEach((el) => {
            const inModal = !!el.closest(MODAL_SELECTOR);
            const inNav = !inModal && !!el.closest(NAV_CHROME_SELECTOR);
            if (inNav) navNodes.push(el);
            else mainNodes.push(el);
        });
        const orderedNodes = [...mainNodes.slice(0, 70), ...navNodes.slice(0, 25)];
        const elements = [];
        const mainItems = [];
        const navItems = [];
        orderedNodes.forEach((el, idx) => {
            const ref = `e${idx + 1}`;
            refMap.set(ref, el);
            const tag = el.tagName.toLowerCase();
            const isNav = !el.closest(MODAL_SELECTOR) && !!el.closest(NAV_CHROME_SELECTOR);
            const item = { ref, tag, label: labelFor(el), ...(isNav ? { isNav: true } : {}) };
            if (tag === "input" || tag === "textarea" || tag === "select") {
                item.type = el.getAttribute("type") || tag;
                if (item.type === "checkbox" || item.type === "radio") item.checked = !!el.checked;
                else if (String(item.type).toLowerCase() === "password") item.value = el.value ? "[redacted]" : "";
                else item.value = String(el.value || "").slice(0, 120);
            }
            if (tag === "select") {
                item.options = Array.from(el.options).slice(0, 16).map((o) => ({
                    value: String(o.value || ""),
                    text: String(o.textContent || "").replace(/\s+/g, " ").trim()
                }));
            }
            if (el.disabled) item.disabled = true;
            if (tag === "a" && el.getAttribute("href")) item.href = el.getAttribute("href").slice(0, 120);
            elements.push(item);
            if (isNav) navItems.push(item);
            else mainItems.push(item);
        });
        const headings = Array.from(doc.querySelectorAll("h1, h2, h3, .toast, .alert, [role='alert'], .notice, .status-msg"))
            .filter(isVisible)
            .map((h) => h.textContent.replace(/\s+/g, " ").trim())
            .filter(Boolean)
            .slice(0, 15);
        const rows = Array.from(doc.querySelectorAll("table tbody tr"))
            .filter(isVisible)
            .slice(0, 15)
            .map((tr) => Array.from(tr.cells || []).map((c) => c.textContent.replace(/\s+/g, " ").trim()).filter(Boolean).join(" | ").slice(0, 120))
            .filter(Boolean);
        let path = "/";
        try {
            path = `${frameEl.contentWindow.location.pathname}${frameEl.contentWindow.location.search}`;
        } catch (_) { /* ignore */ }
        if (urlEl) urlEl.textContent = path;
        const elementsText = formatSnapshotForAgent({
            path,
            title: doc.title || "",
            headings,
            rows,
            elements: mainItems,
            navLinks: navItems
        });
        return { path, title: doc.title || "", headings, ...(rows.length ? { rows } : {}), elements, elementsText };
    };

    const navigate = async (rawPath) => {
        if (!active) throw new Error("Web UI control is not active. Call request_ui_control first.");
        const safePath = isSafeSameOriginPath(rawPath);
        if (!safePath) throw new Error(`Blocked unsafe or external path: ${rawPath}. Only same-origin ObsidianScout paths starting with "/" are allowed.`);
        setStatus(`Loading ${safePath}...`);
        appendLog(`Navigate -> ${safePath}`);
        if (urlEl) urlEl.textContent = safePath;
        await new Promise((resolve, reject) => {
            pendingReject = reject;
            const timer = setTimeout(() => {
                frameEl.removeEventListener("load", onLoad);
                pendingCleanup = null;
                pendingReject = null;
                resolve();
            }, 8000);
            const onLoad = () => {
                clearTimeout(timer);
                frameEl.removeEventListener("load", onLoad);
                pendingCleanup = null;
                pendingReject = null;
                resolve();
            };
            pendingCleanup = () => {
                clearTimeout(timer);
                frameEl.removeEventListener("load", onLoad);
            };
            frameEl.addEventListener("load", onLoad);
            frameEl.src = safePath;
        });
        if (!active) throw new Error("Web UI control was stopped.");
        await waitForPageReady(2400);
        if (!active) throw new Error("Web UI control was stopped.");
        setStatus("Connected");
        return snapshot();
    };

    const resolveTarget = (target) => {
        const doc = ensureActive();
        const raw = String(target || "").trim();
        if (!raw) throw new Error("Target is required.");
        if (refMap.has(raw)) {
            const el = refMap.get(raw);
            if (el && el.isConnected) return el;
        }
        const candidates = Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR)).filter(isVisible);
        const low = raw.toLowerCase();
        const exact = candidates.find((el) => labelFor(el).toLowerCase() === low);
        if (exact) return exact;
        const sub = candidates.find((el) => labelFor(el).toLowerCase().includes(low));
        if (sub) return sub;
        try {
            const byCss = doc.querySelector(raw);
            if (byCss && isVisible(byCss)) return byCss;
        } catch (_) { /* invalid selector */ }
        throw new Error(`Could not find "${raw}" on the current page. Call ui_snapshot to see available refs.`);
    };

    const confirmWriteClick = (label) => new Promise((resolve, reject) => {
        if (!promptEl) return resolve(true);
        pendingReject = reject;
        promptEl.classList.remove("hidden");
        promptEl.innerHTML = "";
        const msg = document.createElement("span");
        msg.textContent = `Confirm click on "${label}"?`;
        const yes = document.createElement("button");
        yes.type = "button";
        yes.className = "btn btn-sm";
        yes.textContent = "Confirm click";
        const skip = document.createElement("button");
        skip.type = "button";
        skip.className = "btn ghost btn-sm";
        skip.textContent = "Skip";
        const done = (ok) => {
            pendingReject = null;
            promptEl.innerHTML = "";
            promptEl.classList.add("hidden");
            resolve(ok);
        };
        yes.addEventListener("click", () => done(true));
        skip.addEventListener("click", () => done(false));
        promptEl.append(msg, yes, skip);
    });

    const click = async (target) => {
        const el = resolveTarget(target);
        const label = labelFor(el);
        if (/\b(?:logout|log\s*out|sign\s*out)\b/i.test(label)) {
            throw new Error("Blocked click on sign-out action.");
        }
        if (el.tagName && el.tagName.toLowerCase() === "a") {
            const href = el.getAttribute("href");
            if (href && !href.startsWith("#") && !isSafeSameOriginPath(href)) {
                throw new Error(`Blocked click on unsafe or external link: ${href}`);
            }
        }
        await highlightElement(el, `Click: ${label}`);
        if (!active) throw new Error("Web UI control was stopped.");
        const isWrite = WRITE_CLICK_RE.test(label) || el.classList.contains("danger");
        if (confirmWrites && isWrite) {
            setStatus(`Waiting for confirmation: ${label}`);
            const ok = await confirmWriteClick(label);
            if (!ok) {
                appendLog(`Skipped click on "${label}"`);
                setStatus("Connected");
                return { clicked: false, skipped: true, target: label };
            }
        }
        appendLog(`Click -> ${label}`);
        setStatus(`Clicking ${label}...`);
        el.click();
        await wait(350);
        setStatus("Connected");
        return { clicked: true, target: label, snapshot: snapshot() };
    };

    const type = async (target, text, clear = true) => {
        const el = resolveTarget(target);
        const label = labelFor(el);
        const val = String(text ?? "");
        await highlightElement(el, `Type: ${label}`);
        if (!active) throw new Error("Web UI control was stopped.");
        el.focus();
        if (el.isContentEditable) {
            el.textContent = clear ? val : `${el.textContent}${val}`;
        } else {
            const proto = el.tagName === "TEXTAREA" ? el.ownerDocument.defaultView.HTMLTextAreaElement.prototype : el.ownerDocument.defaultView.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            const next = clear ? val : `${el.value || ""}${val}`;
            if (setter) setter.call(el, next);
            else el.value = next;
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        appendLog(`Type into "${label}": ${val.slice(0, 40)}`);
        return { typed: true, target: label, value: val };
    };

    const select = async (target, value) => {
        const el = resolveTarget(target);
        if (el.tagName !== "SELECT") throw new Error(`"${labelFor(el)}" is not a dropdown (<select>).`);
        const label = labelFor(el);
        const raw = String(value ?? "").trim();
        const q = raw.toLowerCase();
        const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const qNorm = norm(raw);
        const options = Array.from(el.options);
        const opt = options.find((o) => o.value.toLowerCase() === q)
            || options.find((o) => o.textContent.trim().toLowerCase() === q)
            || (qNorm && options.find((o) => norm(o.value) === qNorm || norm(o.textContent) === qNorm))
            || options.find((o) => o.textContent.trim().toLowerCase().includes(q))
            || (qNorm && options.find((o) => norm(o.textContent).includes(qNorm) || norm(o.value).includes(qNorm)));
        if (!opt) throw new Error(`Option "${value}" not found in "${label}". Options: ${options.map((o) => `${o.textContent.trim()} (${o.value})`).slice(0, 16).join(", ")}`);
        await highlightElement(el, `Select: ${opt.textContent.trim()}`);
        if (!active) throw new Error("Web UI control was stopped.");
        el.value = opt.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        appendLog(`Select "${label}" -> ${opt.textContent.trim()}`);
        await wait(200);
        return { selected: opt.textContent.trim(), value: el.value, snapshot: snapshot() };
    };

    const waitFor = async (ms) => {
        ensureActive();
        const clamped = Math.min(3000, Math.max(200, Number(ms) || 800));
        setStatus("Waiting for page...");
        await wait(clamped);
        if (!active) throw new Error("Web UI control was stopped.");
        setStatus("Connected");
        return { waited_ms: clamped, snapshot: snapshot() };
    };

    const requestControl = async ({ reason, startPath }) => {
        const safe = startPath ? isSafeSameOriginPath(startPath) : "/dashboard";
        if (startPath && !safe) throw new Error(`Invalid start_path: ${startPath}`);
        const res = onPermissionPrompt
            ? await onPermissionPrompt({ reason: String(reason || "Interact with ObsidianScout pages"), startPath: safe })
            : { granted: false };
        if (!res || !res.granted) {
            appendLog("UI control denied by user.");
            return { granted: false };
        }
        active = true;
        confirmWrites = res.confirmWrites !== false;
        showPane(true);
        if (logEl) logEl.innerHTML = "";
        appendLog(`Permission granted (${confirmWrites ? "ask before Save/Delete" : "hands-free"}).`);
        const snap = await navigate(safe || "/dashboard");
        return { granted: true, confirmWrites, snapshot: snap };
    };

    const askUser = async ({ question, options }) => {
        setStatus("Waiting for your answer...");
        appendLog(`Asked user: ${String(question || "").slice(0, 80)}`);
        const res = onQuestionPrompt
            ? await onQuestionPrompt({ question: String(question || ""), options: Array.isArray(options) ? options : [] })
            : { cancelled: true };
        setStatus(active ? "Connected" : "");
        return res;
    };

    return {
        isActive: () => active,
        requestControl,
        navigate,
        snapshot,
        click,
        type,
        select,
        waitFor,
        askUser,
        stop,
        close
    };
}
