/*
 * Managing guest links, on the Users page and in Admin Settings (#guest-links-root). Someone with a link can scout for
 * the team without an account; see docs/dev/GUEST_LINKS_PLAN.md. Hidden while the guest_links flag is off.
 */
(function () {
    const FORMS = [["match", "guest_links.form_match", "Match form"], ["pit", "guest_links.form_pit", "Pit form"], ["qual", "guest_links.form_qual", "Qualitative form"]];
    const ROLES = [
        ["SCOUT", "guest_links.role_scout", "Scouting forms only"],
        ["ANALYTICS", "guest_links.role_analytics", "Scouting forms and all analysis pages"],
        ["CUSTOM", "guest_links.role_custom", "Scouting forms and the pages you pick"]
    ];
    const PAGE_LABELS = {
        "match-data": "Match Data", "pit-data": "Pit Data", "qual-data": "Qual Data", "all-data": "All Data", "team": "Team", "graphs": "Graphs",
        "analytics": "Analytics", "compare": "Compare Teams", "custom-analytics": "Custom Analytics", "rankings": "Rankings",
        "projected-rankings": "Projected Rankings", "predictor": "Match Predictor", "event-predictor": "Event Predictor"
    };

    let data = null;
    let fields = null;
    let error = "";

    function t(key, fallback, values) {
        let text = (window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t(key, fallback) : fallback;
        Object.entries(values || {}).forEach(([k, v]) => { text = text.split(`{${k}}`).join(String(v)); });
        return text;
    }
    const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const toast = (message, tone) => Obsidianscout.showToast(message, tone);
    const localize = (label) => (typeof Obsidianscout.localize === "function" ? Obsidianscout.localize(label) : label);
    const pageLabel = (page) => t(`public.page.${page}`, PAGE_LABELS[page] || page);
    const linkUrl = (link) => `${window.location.origin}/guest#${link.token}`;
    const root = () => document.getElementById("guest-links-root");
    const formLabel = (form) => { const f = FORMS.find(([id]) => id === form); return f ? t(f[1], f[2]) : form; };

    // ---- The list ------------------------------------------------------------------------------------------------

    function statusOf(link) {
        if (link.revoked) return t("guest_links.status_off", "Turned off");
        if (new Date(link.expiresAt) <= new Date()) return t("guest_links.status_ended", "Ended {date}", { date: new Date(link.expiresAt).toLocaleDateString() });
        if (!link.active) return t("guest_links.status_paused", "Not working");
        return t("guest_links.status_until", "Works until {date}", { date: new Date(link.expiresAt).toLocaleString() });
    }

    function rowHtml(link) {
        const role = ROLES.find(([id]) => id === link.role) || ROLES[0];
        const details = [
            link.forms.map(formLabel).join(", "),
            link.role === "SCOUT" ? "" : link.role === "CUSTOM" ? link.pages.map(pageLabel).join(", ") : t(role[1], role[2]),
            link.hasPin ? t("guest_links.has_pin", "PIN on") : t("guest_links.no_pin", "No PIN"),
            link.qrOnly ? t("guest_links.qr_only_short", "QR codes only") : "",
            link.entryCount === 1 ? t("guest_links.entries_one", "1 entry") : t("guest_links.entries", "{count} entries", { count: link.entryCount }),
            t("guest_links.made_by", "Made by {name}", { name: link.createdBy })
        ].filter(Boolean).join(" · ");
        const button = (action, label, tone = "ghost") => `<button type="button" class="btn ${tone}" data-guest-link="${action}" data-id="${esc(link.id)}">${esc(label)}</button>`;
        return `<li class="guest-link${link.active ? "" : " guest-link-off"}">
            <div><strong>${esc(link.title)}</strong><div class="form-note">${esc(statusOf(link))}</div><div class="form-note">${esc(details)}</div></div>
            <div class="row gap-8 wrap">
                ${link.active ? button("copy", t("guest_links.copy", "Copy link"), "secondary") + button("qr", t("guest_links.show_qr", "QR code")) : ""}
                ${link.revoked ? "" : button("edit", t("guest_links.edit", "Edit")) + button("revoke", t("guest_links.revoke", "Turn off"))}
                ${link.entryCount ? button("delete-entries", t("guest_links.delete_entries", "Delete its entries")) : ""}
            </div>
        </li>`;
    }

    function render() {
        const target = root();
        if (!target || !(data || error)) return;
        target.dataset.filled = "1";
        const box = target.closest("[data-guest-links-box]");
        if (box) box.hidden = false;
        const tab = document.getElementById("tab-guest-links");
        if (tab) tab.classList.remove("hidden");
        target.innerHTML = `
            <h3>${esc(t("guest_links.title", "Let someone scout without an account"))}</h3>
            <p class="notice">${esc(t("guest_links.intro", "Create a guest link. Anyone who has it can scout for your team, so only give it to people you know. Guests can't type text, take photos or see who is on your team, and their entries are marked as guest entries."))}</p>
            ${error ? `<p class="notice" role="alert">${esc(error)}</p>` : `
                <button type="button" class="btn" data-guest-link="create">${esc(t("guest_links.create", "Create a guest link"))}</button>
                ${data.links.length ? `<ul class="guest-link-list">${data.links.map(rowHtml).join("")}</ul>` : ""}`}`;
    }

    async function load() {
        try {
            data = await Obsidianscout.request("/api/guest-links", { noCache: true });
            error = "";
        } catch (e) {
            // Nobody who can't manage links needs to know about them.
            if (e.status === 403 || e.status === 404) return;
            error = e.message;
        }
        render();
    }

    // ---- Dialogs ---------------------------------------------------------------------------------------------------

    function dialog(title, html) {
        const opener = document.activeElement;
        const backdrop = document.createElement("div");
        backdrop.className = "modal-backdrop";
        backdrop.setAttribute("role", "dialog");
        backdrop.setAttribute("aria-modal", "true");
        backdrop.setAttribute("aria-label", title);
        backdrop.innerHTML = `<div class="modal-container">
            <div class="modal-header"><h2 class="modal-title">${esc(title)}</h2><button type="button" class="modal-close" data-close aria-label="${esc(t("qr.close", "Close"))}">&times;</button></div>
            ${html}</div>`;
        const close = () => {
            document.removeEventListener("keydown", onKey);
            backdrop.remove();
            if (opener && opener.isConnected) opener.focus();
        };
        const onKey = (event) => { if (event.key === "Escape") close(); };
        document.addEventListener("keydown", onKey);
        backdrop.addEventListener("click", (event) => { if (event.target.closest("[data-close]")) close(); });
        document.body.appendChild(backdrop);
        backdrop.classList.add("show");
        const first = backdrop.querySelector("input, select, button:not(.modal-close)");
        if (first) first.focus();
        return { backdrop, close };
    }

    function randomPin() {
        const bytes = crypto.getRandomValues(new Uint32Array(1));
        return String(bytes[0] % 1000000).padStart(6, "0");
    }

    const check = (name, value, label, checked, attrs = "") =>
        `<label class="guest-check"><input type="checkbox" name="${name}" value="${esc(value)}" ${checked ? "checked" : ""} ${attrs}> <span>${esc(label)}</span></label>`;

    /** The form's fields as a guest gets them. Options are listed because they can be a list of people. */
    function fieldsHtml(form, excluded) {
        const list = (fields && fields[form]) || [];
        return `<fieldset data-fields-of="${form}"><legend>${esc(formLabel(form))}</legend>
            ${list.filter((f) => f.available).map((f) => {
                const options = f.options.map(localize).join(", ");
                return check(`field-${form}`, f.id, localize(f.label) + (options ? ` (${options})` : ""), !excluded.includes(f.id));
            }).join("") || `<p class="form-note">${esc(t("guest_links.no_fields", "Guests can't answer any field on this form."))}</p>`}
            ${list.some((f) => !f.available) ? `<p class="form-note">${esc(t("guest_links.never_shown", "Never open to guests: {fields}", { fields: list.filter((f) => !f.available).map((f) => localize(f.label)).join(", ") }))}</p>` : ""}
        </fieldset>`;
    }

    async function edit(link) {
        try {
            fields = await Obsidianscout.request("/api/guest-links/fields", { noCache: true });
        } catch (e) {
            return toast(e.message, "error");
        }
        const role = link ? link.role : "SCOUT";
        const excluded = (form) => (link && link.excludedFields[form]) || [];
        const { backdrop, close } = dialog(link ? t("guest_links.edit_title", "Edit guest link") : t("guest_links.create", "Create a guest link"), `
            <form class="form-grid guest-link-form" data-no-loading="true" novalidate>
                <div class="field"><label for="gl-title">${esc(t("guest_links.name", "Name"))}</label>
                    <input id="gl-title" maxlength="120" value="${esc(link ? link.title : "")}" placeholder="${esc(t("guest_links.name_hint", "For example: Saturday volunteers"))}"></div>
                ${link ? "" : `<div class="field"><label for="gl-role">${esc(t("guest_links.role", "What guests can open"))}</label>
                    <select id="gl-role">${ROLES.map(([id, key, label]) => `<option value="${id}">${esc(t(key, label))}</option>`).join("")}</select></div>`}
                <fieldset data-pages class="${role === "CUSTOM" ? "" : "hidden"}"><legend>${esc(t("guest_links.pages", "Analysis pages"))}</legend>
                    ${data.pages.map((page) => check("page", page, pageLabel(page), Boolean(link) && link.pages.includes(page))).join("")}</fieldset>
                <fieldset><legend>${esc(t("guest_links.forms", "Forms"))}</legend>
                    ${FORMS.map(([id, key, label]) => check("form", id, t(key, label), link ? link.forms.includes(id) : true)).join("")}</fieldset>
                <div class="field"><label for="gl-pin">${esc(t("guest_links.pin", "PIN (6 to 12 digits)"))}</label>
                    <input id="gl-pin" inputmode="numeric" maxlength="12" autocomplete="off" value="${link ? "" : randomPin()}">
                    <p class="form-note">${esc(link
                        ? (link.hasPin ? t("guest_links.pin_keep", "Leave empty to keep the current PIN. A new PIN makes everyone open the link again.") : t("guest_links.pin_add", "This link has no PIN. Adding one makes everyone open the link again."))
                        : t("guest_links.pin_note", "Give it to guests separately from the link. Leave empty for no PIN."))}</p>
                    ${link && link.hasPin ? check("remove-pin", "1", t("guest_links.pin_remove", "Remove the PIN"), false) : ""}</div>
                <div class="field"><label for="gl-days">${esc(link ? t("guest_links.days_more", "Days from now until it ends") : t("guest_links.days", "Days it works"))}</label>
                    <input id="gl-days" type="number" min="1" max="${data.maxDays}" value="${link ? "" : data.defaultDays}" ${link ? `placeholder="${esc(t("guest_links.days_keep", "No change"))}"` : ""}></div>
                <div class="field">${check("qr-only", "1", t("guest_links.qr_only", "QR codes only: guests can't upload, a team member scans each entry"), Boolean(link && link.qrOnly))}</div>
                <h3>${esc(t("guest_links.fields_title", "What guests will be asked"))}</h3>
                <p class="form-note">${esc(t("guest_links.fields_note", "Untick anything guests shouldn't see, above all lists with people's names."))}</p>
                ${FORMS.map(([id]) => fieldsHtml(id, excluded(id))).join("")}
                ${check("confirmed", "1", t("guest_links.confirm", "I checked these fields. None of them asks for a person's name or other personal details."), false)}
                <p class="guest-link-error" role="alert"></p>
                <div class="modal-footer"><button type="button" class="btn ghost" data-close>${esc(t("common.cancel", "Cancel"))}</button>
                    <button type="submit" class="btn">${esc(link ? t("guest_links.save", "Save") : t("guest_links.create_short", "Create"))}</button></div>
            </form>`);
        const form = backdrop.querySelector("form");
        const values = (name) => Array.from(form.querySelectorAll(`[name="${name}"]:checked`)).map((el) => el.value);
        const roleSelect = form.querySelector("#gl-role");
        const sync = () => {
            const picked = values("form");
            form.querySelectorAll("[data-fields-of]").forEach((el) => el.classList.toggle("hidden", !picked.includes(el.dataset.fieldsOf)));
            form.querySelector("[data-pages]").classList.toggle("hidden", (roleSelect ? roleSelect.value : role) !== "CUSTOM");
        };
        form.addEventListener("change", sync);
        sync();
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            const say = (message) => { form.querySelector(".guest-link-error").textContent = message; };
            say("");
            if (!values("confirmed").length) return say(t("guest_links.confirm_first", "Check the fields and tick the box above first."));
            const pin = form.querySelector("#gl-pin").value.trim();
            if (pin && !/^[0-9]{6,12}$/.test(pin)) return say(t("guest_links.pin_wrong", "The PIN must be 6 to 12 digits."));
            const days = form.querySelector("#gl-days").value;
            const body = {
                title: form.querySelector("#gl-title").value.trim() || t("guest_links.default_name", "Guest link"),
                forms: values("form"),
                pages: values("page"),
                excludedFields: Object.fromEntries(FORMS.map(([id]) => [id, Array.from(form.querySelectorAll(`[name="field-${id}"]:not(:checked)`)).map((el) => el.value)])),
                qrOnly: values("qr-only").length > 0,
                confirmedNoPersonalDetails: true
            };
            if (days) body.expiresInDays = Number(days);
            if (link) {
                if (pin) body.pin = pin;
                else if (values("remove-pin").length) body.pin = "";
                if (link.role !== "CUSTOM") delete body.pages;
            } else {
                body.role = roleSelect.value;
                if (pin) body.pin = pin;
            }
            const button = form.querySelector("[type=submit]");
            button.disabled = true;
            try {
                const saved = await Obsidianscout.request(link ? `/api/guest-links/${link.id}` : "/api/guest-links", { method: link ? "PUT" : "POST", json: body });
                close();
                await load();
                if (link) toast(t("guest_links.saved", "Guest link saved"), "success");
                else share(saved, pin);
            } catch (e) {
                say(e.message);
                button.disabled = false;
            }
        });
    }

    function loadQrLibrary() {
        if (typeof window.QRCode !== "undefined") return Promise.resolve(true);
        return new Promise((resolve) => {
            const script = document.createElement("script");
            script.src = "/vendor/qrcode.min.js";
            script.onload = () => resolve(true);
            script.onerror = () => resolve(false);
            document.head.appendChild(script);
        });
    }

    async function copy(text) {
        try {
            await navigator.clipboard.writeText(text);
            toast(t("guest_links.copied", "Link copied"), "success");
        } catch (e) {
            toast(t("guest_links.copy_failed", "Couldn't copy. Select the link and copy it yourself."), "warning");
        }
    }

    /** The link and its QR code, drawn on this device so the link isn't sent to anyone. */
    async function share(link, pin) {
        const url = linkUrl(link);
        const { backdrop } = dialog(link.title, `
            <div class="field"><label for="gl-url">${esc(t("guest_links.link", "Guest link"))}</label><input id="gl-url" readonly value="${esc(url)}"></div>
            <button type="button" class="btn secondary mt-12" data-copy>${esc(t("guest_links.copy", "Copy link"))}</button>
            ${pin ? `<p class="mt-12">${esc(t("guest_links.pin_once", "PIN: {pin}. Write it down, it can't be shown again.", { pin }))}</p>` : ""}
            <div class="guest-link-qr"></div>`);
        backdrop.querySelector("[data-copy]").addEventListener("click", () => copy(url));
        backdrop.querySelector("#gl-url").addEventListener("focus", (event) => event.target.select());
        if (await loadQrLibrary()) new QRCode(backdrop.querySelector(".guest-link-qr"), { text: url, width: 240, height: 240, correctLevel: QRCode.CorrectLevel.M });
    }

    async function onClick(event) {
        const button = event.target.closest("[data-guest-link]");
        if (!button || !data) return;
        const link = data.links.find((item) => item.id === button.dataset.id);
        const action = button.dataset.guestLink;
        if (action === "create") return edit(null);
        if (!link) return;
        if (action === "copy") return copy(linkUrl(link));
        if (action === "qr") return share(link, null);
        if (action === "edit") return edit(link);
        let path, method, question;
        if (action === "revoke") {
            question = t("guest_links.revoke_confirm", "Turn off \"{title}\" for good? It stops working right away. Entries already sent stay.", { title: link.title });
            [method, path] = ["POST", `/api/guest-links/${link.id}/revoke`];
        } else {
            question = t("guest_links.delete_confirm", "Delete all {count} entries sent with \"{title}\"? This can't be undone.", { count: link.entryCount, title: link.title });
            [method, path] = ["DELETE", `/api/guest-links/${link.id}/entries`];
        }
        if (!await Obsidianscout.confirmDialog(question, { danger: true })) return;
        button.disabled = true;
        try {
            const result = await Obsidianscout.request(path, { method });
            toast(action === "revoke" ? t("guest_links.revoked", "Guest link turned off") : t("guest_links.deleted", "{count} entries deleted", { count: result.deleted }), "success");
        } catch (e) {
            toast(e.message, "error");
        }
        await load();
    }

    document.addEventListener("click", onClick);
    window.addEventListener("obsidianscout:languagechange", render);

    async function start() {
        if (!root() && !document.querySelector(".main-content")) return;
        const me = await Obsidianscout.getMe().catch(() => null);
        if (!me || !Obsidianscout.hasFeature("guest_links")) return;
        await load();
        // Admin Settings swaps its content for a fresh copy of the page, which brings an empty box back.
        new MutationObserver(() => { const target = root(); if (target && !target.dataset.filled) render(); })
            .observe(document.querySelector(".main-content"), { childList: true, subtree: true });
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
})();
