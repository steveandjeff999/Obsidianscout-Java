/**
 * Live Web UI control and interactive question tools for the assistant.
 * Same-origin only: opens an inline <iframe> in the assistant workspace after explicit user permission.
 */

export const UI_TOOL_KINDS = {
    request_ui_control: "__ui__",
    ui_navigate: "__ui__",
    ui_snapshot: "__ui__",
    ui_click: "__ui__",
    ui_type: "__ui__",
    ui_select: "__ui__",
    ui_wait: "__ui__",
    close_ui_control: "__ui__"
};

const NO_UI = "Live Web UI control is only available on the web assistant page with an External API model.";

function ui(ctx) {
    return ctx && ctx.uiControl ? ctx.uiControl : null;
}

export const UI_TOOLS = {
    request_ui_control: {
        description: "Ask the user for permission to open the live ObsidianScout web interface in a side-by-side iframe so they can watch you navigate and click through pages. Always call this before using ui_* tools.",
        params: {
            reason: "short explanation of what you want to do in the web UI",
            start_path: "same-origin ObsidianScout path to open first, e.g. /match-checklist, /pick-list, /assignments (default /dashboard)"
        },
        async run(ctx, args) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { error: NO_UI } };
            const res = await ctrl.requestControl({
                reason: String(args.reason || "Open the ObsidianScout web interface"),
                startPath: args.start_path || "/dashboard"
            });
            if (!res || !res.granted) {
                return { facts: { granted: false, note: "The user denied Web UI control. Ask how they would like to proceed or use read/proposal tools instead." } };
            }
            return { facts: { granted: true, confirm_writes: !!res.confirmWrites, snapshot: res.snapshot } };
        }
    },

    ui_navigate: {
        description: "Navigate the live web UI iframe to a same-origin ObsidianScout path (e.g. /match-checklist, /pick-list) and return a snapshot of interactive elements.",
        params: { path: "same-origin path starting with /" },
        async run(ctx, args) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { error: NO_UI } };
            const snap = await ctrl.navigate(args.path);
            return { facts: { navigated: true, snapshot: snap } };
        }
    },

    ui_snapshot: {
        description: "Read the current page's visible headings and interactive elements (buttons, links, inputs, selects with refs e1, e2, ...) from the live web UI iframe.",
        params: {},
        async run(ctx) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { error: NO_UI } };
            return { facts: { snapshot: await ctrl.snapshot() } };
        }
    },

    ui_click: {
        description: "Click a button, link, tab, or checkbox in the live web UI iframe (by ref like 'e4', visible label, or CSS selector). Pauses for user confirmation on Save/Delete clicks if enabled.",
        params: { target: "element ref (e.g. e4), visible text/label, or CSS selector" },
        async run(ctx, args) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { error: NO_UI } };
            const res = await ctrl.click(args.target);
            return { facts: res };
        }
    },

    ui_type: {
        description: "Type text into an input or textarea in the live web UI iframe (by ref like 'e7', label, placeholder, or CSS selector).",
        params: {
            target: "element ref, label, placeholder, or CSS selector",
            text: "the text to enter",
            clear: "true to replace existing text (default true)"
        },
        async run(ctx, args) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { error: NO_UI } };
            const res = await ctrl.type(args.target, args.text, args.clear !== false);
            return { facts: res };
        }
    },

    ui_select: {
        description: "Choose an option in a <select> dropdown in the live web UI iframe.",
        params: {
            target: "select ref, label, or CSS selector",
            value: "option value or visible label"
        },
        async run(ctx, args) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { error: NO_UI } };
            const res = await ctrl.select(args.target, args.value);
            return { facts: res };
        }
    },

    ui_wait: {
        description: "Wait briefly (default 800ms, max 3000ms) for dynamic content in the live web UI iframe to finish loading, then return a fresh snapshot.",
        params: {
            ms: "milliseconds to wait (200-3000, default 800)"
        },
        async run(ctx, args) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { error: NO_UI } };
            const res = await ctrl.waitFor(args.ms);
            return { facts: res };
        }
    },

    ask_user: {
        description: "Pause the current multi-step task to ask the user a clarifying question (with optional quick-choice buttons) and wait for their answer before continuing.",
        params: {
            question: "the question to ask the user",
            options: "optional list of 2-5 short quick-reply choices"
        },
        async run(ctx, args) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { error: "Interactive questions are only available on the web assistant page." } };
            const res = await ctrl.askUser({ question: args.question, options: args.options });
            return { facts: res };
        }
    },

    close_ui_control: {
        description: "Close the live web UI iframe pane when finished.",
        params: {},
        async run(ctx) {
            const ctrl = ui(ctx);
            if (!ctrl) return { facts: { closed: true } };
            ctrl.close();
            return { facts: { closed: true } };
        }
    }
};

export const UI_GUIDE = {
    request_ui_control: {
        use: "request permission to open the live ObsidianScout web UI in an iframe so the user can watch you work",
        shows: "permission card + live iframe",
        tags: "web interface browser ui control iframe watch open page click interact",
        example: ["use the web interface to check our match checklist", { reason: "Open the checklist page to inspect and update it live.", start_path: "/match-checklist" }]
    },
    ui_navigate: { use: "navigate the live web UI iframe to a page", shows: "live iframe", tags: "navigate open goto page url", example: null },
    ui_snapshot: { use: "inspect the current page's buttons, inputs, and headings in the live iframe", shows: "nothing (reads DOM)", tags: "snapshot inspect dom elements buttons inputs", example: null },
    ui_click: { use: "click a button, tab, or link in the live iframe", shows: "live iframe", tags: "click press button tab link", example: null },
    ui_type: { use: "type into an input or textarea in the live iframe", shows: "live iframe", tags: "type input fill text form", example: null },
    ui_select: { use: "select an option from a dropdown in the live iframe", shows: "live iframe", tags: "select dropdown option", example: null },
    ui_wait: { use: "wait for dynamic content in the live iframe to finish loading and refresh snapshot", shows: "nothing (reads DOM)", tags: "wait loading pause refresh snapshot", example: null },
    ask_user: {
        use: "pause and ask the user a clarifying question mid-task before continuing",
        shows: "inline question prompt",
        tags: "ask question clarify confirm pause choice",
        example: ["ask which list to add it to", { question: "Which checklist should I add that item to?", options: ["Pre-Match", "On the Field"] }]
    },
    close_ui_control: { use: "close the live web UI iframe when done", shows: "nothing", tags: "close stop exit ui", example: null }
};
