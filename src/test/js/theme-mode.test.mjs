import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.resolve(here, "../../main/resources/static");

const {
    THEME_MODES,
    normalizeThemeMode,
    getThemeMode,
    getNextThemeMode,
    setThemeMode,
    initTheme,
    toggleThemeMode,
    updateThemeToggleButtons,
    applyCustomTheme,
    getThemeDefaults,
    getThemeOverride
} = await import(pathToFileURL(path.join(staticDir, "js/layout/theme.js")).href);

function createClassList(initial = []) {
    const set = new Set(initial);
    return {
        add(...tokens) {
            tokens.forEach((t) => set.add(t));
        },
        remove(...tokens) {
            tokens.forEach((t) => set.delete(t));
        },
        toggle(token, force) {
            if (force === undefined) {
                if (set.has(token)) {
                    set.delete(token);
                    return false;
                }
                set.add(token);
                return true;
            }
            if (force) set.add(token);
            else set.delete(token);
            return Boolean(force);
        },
        contains(token) {
            return set.has(token);
        },
        [Symbol.iterator]() {
            return set.values();
        }
    };
}

function createStyle() {
    const props = new Map();
    return {
        backgroundColor: "",
        colorScheme: "",
        color: "",
        setProperty(name, value) {
            props.set(name, String(value));
        },
        removeProperty(name) {
            props.delete(name);
        },
        getPropertyValue(name) {
            return props.get(name) || "";
        }
    };
}

function createAttributes() {
    const attrs = new Map();
    return {
        setAttribute(k, v) {
            attrs.set(k, String(v));
        },
        getAttribute(k) {
            return attrs.has(k) ? attrs.get(k) : null;
        },
        hasAttribute(k) {
            return attrs.has(k);
        },
        removeAttribute(k) {
            attrs.delete(k);
        }
    };
}

function createButton({ withSvg = true, withSpan = true, textContent = "" } = {}) {
    const attrs = new Map();
    const svg = withSvg ? { innerHTML: "" } : null;
    const span = withSpan ? { textContent } : null;
    const classList = createClassList();
    return {
        dataset: {},
        classList,
        textContent,
        setAttribute(k, v) {
            attrs.set(k, String(v));
        },
        getAttribute(k) {
            return attrs.get(k) ?? null;
        },
        querySelector(sel) {
            if (sel === "svg") return svg;
            if (sel === "span") return span;
            return null;
        },
        _svg: svg,
        _span: span
    };
}

function withMockDom(initialStorage = {}, fn) {
    const store = new Map(Object.entries(initialStorage));
    const listeners = new Map();
    const dispatched = [];

    const mockLocalStorage = {
        get length() {
            return store.size;
        },
        getItem(k) {
            return store.has(k) ? store.get(k) : null;
        },
        setItem(k, v) {
            store.set(k, String(v));
        },
        removeItem(k) {
            store.delete(k);
        },
        key(i) {
            return Array.from(store.keys())[i] ?? null;
        }
    };

    const meta = { content: "dark" };
    const sidebarBtn = createButton({ withSvg: true, withSpan: true, textContent: "Theme: Default" });
    const textBtn = createButton({ withSvg: false, withSpan: false, textContent: "Toggle theme" });
    const buttons = [sidebarBtn, textBtn];

    const documentElement = {
        classList: createClassList(["theme-loading"]),
        style: createStyle(),
        ...createAttributes()
    };
    documentElement.style.backgroundColor = "#222327";
    documentElement.style.colorScheme = "dark";
    documentElement.style.setProperty("--bg", "#222327");

    const body = {
        classList: createClassList(),
        style: createStyle(),
        ...createAttributes()
    };

    const mockDocument = {
        documentElement,
        body,
        querySelector(sel) {
            if (sel === 'meta[name="color-scheme"]') return meta;
            return null;
        },
        querySelectorAll(sel) {
            if (sel === "[data-action='toggle-theme']") return buttons;
            return [];
        },
        addEventListener() {}
    };

    const mockWindow = {
        addEventListener(type, cb) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(cb);
        },
        dispatchEvent(ev) {
            dispatched.push(ev);
            const cbs = listeners.get(ev.type) || [];
            cbs.forEach((cb) => cb(ev));
        }
    };

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevStorage = globalThis.localStorage;

    globalThis.window = mockWindow;
    globalThis.document = mockDocument;
    globalThis.localStorage = mockLocalStorage;

    try {
        return fn({
            store,
            meta,
            documentElement,
            body,
            sidebarBtn,
            textBtn,
            dispatched,
            emitStorage(key, newValue) {
                mockWindow.dispatchEvent({ type: "storage", key, newValue });
            }
        });
    } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
        if (prevStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = prevStorage;
    }
}

test("THEME_MODES, normalizeThemeMode, and getNextThemeMode follow default -> dark -> light cycle", () => {
    assert.deepEqual(THEME_MODES, ["default", "dark", "light"]);
    assert.equal(normalizeThemeMode(null), "default");
    assert.equal(normalizeThemeMode(undefined), "default");
    assert.equal(normalizeThemeMode(""), "default");
    assert.equal(normalizeThemeMode("invalid"), "default");
    assert.equal(normalizeThemeMode("default"), "default");
    assert.equal(normalizeThemeMode("dark"), "dark");
    assert.equal(normalizeThemeMode("light"), "light");

    // The three-way cycle belongs to the standard interface style.
    withMockDom({ "obsidian-ui-style": "standard" }, () => {
        assert.equal(getNextThemeMode("default"), "dark");
        assert.equal(getNextThemeMode("dark"), "light");
        assert.equal(getNextThemeMode("light"), "default");
        assert.equal(getNextThemeMode(null), "dark");
    });
});

test("frosted (the default interface style) toggles only light <-> dark and never applies theme-default", () => {
    withMockDom({}, ({ documentElement, body }) => {
        assert.equal(getNextThemeMode("default"), "light");
        assert.equal(getNextThemeMode("dark"), "light");
        assert.equal(getNextThemeMode("light"), "dark");

        initTheme();
        assert.equal(body.classList.contains("ui-frosted"), true);
        assert.equal(documentElement.classList.contains("ui-frosted"), true);
        assert.equal(body.classList.contains("theme-dark"), true);
        assert.equal(body.classList.contains("theme-default"), false);
        assert.equal(documentElement.classList.contains("theme-default"), false);

        setThemeMode("light");
        assert.equal(body.classList.contains("theme-dark"), false);
        assert.equal(body.classList.contains("theme-default"), false);
    });
});

test("unset localStorage initializes to default mode with dark-grey classes and dark color-scheme", () => {
    withMockDom({ "obsidian-ui-style": "standard" }, ({ store, meta, documentElement, body, sidebarBtn, textBtn }) => {
        initTheme();

        assert.equal(getThemeMode(), "default");
        assert.equal(store.has("obsidian-theme"), false);
        assert.equal(documentElement.classList.contains("theme-dark"), true);
        assert.equal(documentElement.classList.contains("theme-default"), true);
        assert.equal(body.classList.contains("theme-dark"), true);
        assert.equal(body.classList.contains("theme-default"), true);
        assert.equal(meta.content, "dark");

        assert.equal(sidebarBtn.dataset.themeMode, "default");
        assert.equal(sidebarBtn._span.textContent, "Theme: Default");
        assert.ok(sidebarBtn._svg.innerHTML.includes("M12 3a9 9 0 0 1 0 18z"));
        assert.equal(sidebarBtn.getAttribute("aria-label"), "Theme: Default — Switch to Dark");
        assert.equal(textBtn.textContent, "Theme: Default");
    });
});

test("saved dark and light preferences initialize cleanly without losing user choice", () => {
    withMockDom({ "obsidian-theme": "dark" }, ({ meta, documentElement, body, sidebarBtn }) => {
        initTheme();
        assert.equal(getThemeMode(), "dark");
        assert.equal(documentElement.classList.contains("theme-dark"), true);
        assert.equal(documentElement.classList.contains("theme-default"), false);
        assert.equal(body.classList.contains("theme-dark"), true);
        assert.equal(body.classList.contains("theme-default"), false);
        assert.equal(meta.content, "dark");
        assert.equal(sidebarBtn._span.textContent, "Theme: Dark");
        assert.ok(sidebarBtn._svg.innerHTML.includes("12.79"));
    });

    withMockDom({ "obsidian-theme": "light" }, ({ meta, documentElement, body, sidebarBtn }) => {
        initTheme();
        assert.equal(getThemeMode(), "light");
        assert.equal(documentElement.classList.contains("theme-dark"), false);
        assert.equal(documentElement.classList.contains("theme-default"), false);
        assert.equal(body.classList.contains("theme-dark"), false);
        assert.equal(body.classList.contains("theme-default"), false);
        assert.equal(meta.content, "light");
        assert.equal(sidebarBtn._span.textContent, "Theme: Light");
    });
});

test("toggleThemeMode cycles default -> dark -> light -> default, updating DOM, storage, buttons, and events", () => {
    withMockDom({ "obsidian-ui-style": "standard" }, ({ store, meta, documentElement, body, sidebarBtn, textBtn, dispatched }) => {
        initTheme();

        const first = toggleThemeMode();
        assert.equal(first, "dark");
        assert.equal(store.get("obsidian-theme"), "dark");
        assert.equal(documentElement.classList.contains("theme-dark"), true);
        assert.equal(documentElement.classList.contains("theme-default"), false);
        assert.equal(body.classList.contains("theme-dark"), true);
        assert.equal(body.classList.contains("theme-default"), false);
        assert.equal(meta.content, "dark");
        assert.equal(sidebarBtn._span.textContent, "Theme: Dark");
        assert.equal(textBtn.textContent, "Theme: Dark");

        const second = toggleThemeMode();
        assert.equal(second, "light");
        assert.equal(store.get("obsidian-theme"), "light");
        assert.equal(documentElement.classList.contains("theme-dark"), false);
        assert.equal(documentElement.classList.contains("theme-default"), false);
        assert.equal(body.classList.contains("theme-dark"), false);
        assert.equal(body.classList.contains("theme-default"), false);
        assert.equal(meta.content, "light");
        assert.equal(sidebarBtn._span.textContent, "Theme: Light");
        assert.equal(textBtn.textContent, "Theme: Light");

        const third = toggleThemeMode();
        assert.equal(third, "default");
        assert.equal(store.get("obsidian-theme"), "default");
        assert.equal(documentElement.classList.contains("theme-dark"), true);
        assert.equal(documentElement.classList.contains("theme-default"), true);
        assert.equal(body.classList.contains("theme-dark"), true);
        assert.equal(body.classList.contains("theme-default"), true);
        assert.equal(meta.content, "dark");
        assert.equal(sidebarBtn._span.textContent, "Theme: Default");

        const themeEvents = dispatched.filter((e) => e.type === "obsidian:theme-changed");
        assert.equal(themeEvents.length, 3);
        assert.deepEqual(themeEvents.map((e) => e.detail), [
            { mode: "dark", isDark: true, isDefault: false },
            { mode: "light", isDark: false, isDefault: false },
            { mode: "default", isDark: true, isDefault: true }
        ]);
    });
});

test("setThemeMode switches directly, clears loading overrides, and storage event syncs without persisting", () => {
    withMockDom({ "obsidian-ui-style": "standard" }, ({ store, meta, documentElement, body, sidebarBtn, emitStorage }) => {
        initTheme();

        setThemeMode("light");
        assert.equal(documentElement.classList.contains("theme-loading"), false);
        assert.equal(documentElement.style.backgroundColor, "");
        assert.equal(documentElement.style.colorScheme, "");
        assert.equal(documentElement.style.getPropertyValue("--bg"), "");
        assert.equal(store.get("obsidian-theme"), "light");
        assert.equal(meta.content, "light");
        assert.equal(body.classList.contains("theme-dark"), false);

        setThemeMode("default");
        assert.equal(store.get("obsidian-theme"), "default");
        assert.equal(body.classList.contains("theme-dark"), true);
        assert.equal(body.classList.contains("theme-default"), true);

        // Cross-tab storage update should apply classes without mutating storage back
        store.set("obsidian-theme", "dark");
        emitStorage("obsidian-theme", "dark");
        assert.equal(body.classList.contains("theme-dark"), true);
        assert.equal(body.classList.contains("theme-default"), false);
        assert.equal(sidebarBtn._span.textContent, "Theme: Dark");

        updateThemeToggleButtons("light");
        assert.equal(sidebarBtn._span.textContent, "Theme: Light");
    });
});

test("variables.css defines :root.theme-default with dark grey surfaces and #7065a2 accent", () => {
    const css = readFileSync(path.join(staticDir, "css/base/variables.css"), "utf8");
    assert.ok(css.includes(":root.theme-default"), "Expected :root.theme-default selector in variables.css");
    assert.ok(css.includes("#7065a2"), "Expected #7065a2 accent in variables.css");
    assert.ok(css.includes("#222327"), "Expected #222327 dark grey background in variables.css");
    const themeDefaultPos = css.indexOf(":root.theme-default,\nbody.theme-default") !== -1
        ? css.indexOf(":root.theme-default,\nbody.theme-default")
        : css.indexOf(":root.theme-default,\r\nbody.theme-default");
    const cbPos = css.indexOf("body.cb-protanopia");
    assert.ok(themeDefaultPos > 0 && cbPos > themeDefaultPos, "theme-default block must precede colorblind overrides");
});

test("all i18n bundles contain valid JSON and the new theme keys", () => {
    const requiredKeys = [
        "config.theme_mode",
        "config.theme_mode_tip",
        "config.theme_mode_hint",
        "config.theme_mode_saved",
        "shared_viewer.default_theme",
        "theme.label",
        "theme.mode_default",
        "theme.mode_dark",
        "theme.mode_light",
        "theme.mode_default_option",
        "theme.mode_dark_option",
        "theme.mode_light_option",
        "theme.switch_to"
    ];

    for (const lang of ["en", "es", "he", "tr"]) {
        const json = JSON.parse(readFileSync(path.join(staticDir, `i18n/${lang}.json`), "utf8"));
        for (const key of requiredKeys) {
            assert.equal(typeof json[key], "string", `Missing key ${key} in ${lang}.json`);
            assert.ok(json[key].length > 0, `Empty key ${key} in ${lang}.json`);
        }
    }
});

test("no static HTML file uses legacy obsidianscout-theme typo or defaults to light mode", () => {
    const htmlFiles = readdirSync(staticDir).filter((f) => f.endsWith(".html"));
    for (const file of htmlFiles) {
        const content = readFileSync(path.join(staticDir, file), "utf8");
        assert.ok(!content.includes("obsidianscout-theme"), `${file} contains obsidianscout-theme typo`);
        assert.ok(!content.includes('localStorage.getItem("obsidian-theme") || "light"'), `${file} still defaults to light`);
        assert.ok(!content.includes("localStorage.getItem('obsidian-theme') || 'light'"), `${file} still defaults to light`);
    }
});

test("applyCustomTheme overrides per-field only when customized and leaves unchanged Default fields to CSS theme", () => {
    const legacyUntouchedDefault = {
        theme: {
            name: "Default",
            darkAccent: "#3ccfc0",
            darkAccent2: "#f2a353",
            darkAccent3: "#6aa2ff",
            darkCard: "#111116",
            darkBg: "",
            lightAccent: "#0b8f88"
        }
    };

    withMockDom({ "obsidian-ui-style": "standard", "obsidian-custom-theme-config": JSON.stringify(legacyUntouchedDefault.theme) }, ({ documentElement, body }) => {
        initTheme();

        // 1. Legacy untouched Default preset leaves inline overrides empty in default & dark modes
        assert.equal(body.classList.contains("theme-default"), true);
        assert.equal(body.style.getPropertyValue("--accent"), "");
        assert.equal(body.style.getPropertyValue("--surface"), "");
        assert.equal(body.style.getPropertyValue("--bg"), "");
        assert.equal(documentElement.style.getPropertyValue("--bg"), "");

        setThemeMode("dark");
        assert.equal(body.style.getPropertyValue("--accent"), "");
        assert.equal(body.style.getPropertyValue("--surface"), "");
        assert.equal(body.style.getPropertyValue("--bg"), "");

        // 2. Partially customized Default preset overrides ONLY the changed field
        setThemeMode("default");
        const partialDefault = {
            theme: {
                ...legacyUntouchedDefault.theme,
                darkAccent: "#e11d48"
            }
        };
        applyCustomTheme(partialDefault);
        assert.equal(body.style.getPropertyValue("--accent"), "#e11d48");
        assert.equal(body.style.getPropertyValue("--primary"), "#e11d48");
        assert.equal(body.style.getPropertyValue("--on-primary"), "#ffffff");
        assert.ok(body.style.getPropertyValue("--accent-glow").includes("225, 29, 72"));
        assert.equal(body.style.getPropertyValue("--surface"), "");
        assert.equal(body.style.getPropertyValue("--bg"), "");

        // 3. Named custom preset overrides all configured fields in both default and dark modes
        const customNamed = {
            theme: {
                name: "Team Red",
                darkAccent: "#dc2626",
                darkCard: "#1f1215",
                darkBg: "#12080a"
            }
        };
        applyCustomTheme(customNamed);
        assert.equal(body.style.getPropertyValue("--accent"), "#dc2626");
        assert.equal(body.style.getPropertyValue("--surface"), "#1f1215");
        assert.equal(body.style.getPropertyValue("--bg"), "#12080a");
        assert.equal(documentElement.style.getPropertyValue("--bg"), "#12080a");

        setThemeMode("dark");
        assert.equal(body.style.getPropertyValue("--accent"), "#dc2626");
        assert.equal(body.style.getPropertyValue("--surface"), "#1f1215");
        assert.equal(body.style.getPropertyValue("--bg"), "#12080a");

        // 4. Intentional #ffffff dark accent, #09090b dark bg, and #ffffff light bg are NOT blocked on Default preset
        setThemeMode("default");
        applyCustomTheme({
            theme: {
                name: "Default",
                darkAccent: "#ffffff",
                darkBg: "#09090b",
                lightBg: "#ffffff"
            }
        });
        assert.equal(body.style.getPropertyValue("--accent"), "#ffffff");
        assert.equal(body.style.getPropertyValue("--primary"), "#ffffff");
        assert.equal(body.style.getPropertyValue("--on-primary"), "#09090b");
        assert.equal(body.style.getPropertyValue("--bg"), "#09090b");
        assert.equal(documentElement.style.getPropertyValue("--bg"), "#09090b");

        setThemeMode("light");
        assert.equal(body.style.getPropertyValue("--bg"), "#ffffff");
        assert.equal(documentElement.style.getPropertyValue("--bg"), "#ffffff");
    });
});

test("the theme editor's defaults match each interface style's own tokens", () => {
    const block = (file, selector) => {
        const css = readFileSync(path.join(staticDir, file), "utf8").replace(/\r\n/g, "\n");
        const start = css.indexOf(selector);
        assert.ok(start >= 0, `${selector} missing from ${file}`);
        const body = css.slice(css.indexOf("{", start), css.indexOf("}", start));
        return (name) => body.match(new RegExp(`\\s--${name}:\\s*([^;]+);`))?.[1];
    };
    const sources = [
        ["frosted", "light", block("css/base/frosted.css", ":root:where(.ui-frosted:not(.theme-dark))")],
        ["frosted", "dark", block("css/base/frosted.css", ":root:where(.ui-frosted).theme-dark")],
        ["standard", "light", block("css/base/variables.css", ":root {")],
        ["standard", "dark", block("css/base/variables.css", ":root.theme-default,\nbody.theme-default")]
    ];
    const names = { accent: "accent", accent2: "accent-2", accent3: "accent-3", ink: "ink", muted: "muted", card: "surface", bg: "bg" };
    for (const [style, mode, token] of sources) {
        for (const [field, name] of Object.entries(names)) {
            assert.equal(getThemeDefaults(style)[mode][field], token(name), `${style} ${mode} ${field}`);
        }
    }
});

test("a custom theme reaches the frosted style's own tokens, and a reset theme leaves none behind", () => {
    withMockDom({ "obsidian-theme": "dark" }, ({ body }) => {
        initTheme();
        const value = (name) => body.style.getPropertyValue(name);

        applyCustomTheme({ theme: { name: "Team", btnRadius: "", darkRadius: "0px", darkAccent: "#7065a2", darkCard: "#102040", darkInk: "#ffeecc" } });
        assert.equal(value("--primary"), "#7065a2");
        assert.equal(value("--signal"), "#7065a2");
        assert.equal(value("--btn-radius"), "0px");
        assert.equal(value("--frosted-input-bg"), "#0b162d");
        assert.ok(value("--frosted-overlay").startsWith("rgba("));
        assert.equal(value("--frosted-active"), "rgba(255, 238, 204, 0.11)");
        assert.equal(value("--border"), "", "the frosted hairline border is kept");

        const reset = { name: "Team", btnRadius: "", lightRadius: "", darkRadius: "", darkAccent: "", darkCard: "", darkInk: "" };
        applyCustomTheme({ theme: reset });
        for (const name of ["--primary", "--signal", "--accent", "--btn-radius", "--radius", "--surface", "--ink", "--bg",
            "--frosted-input-bg", "--frosted-overlay", "--frosted-chip", "--frosted-active", "--border-focus"]) {
            assert.equal(value(name), "", name);
        }
    });
});

test("old palette values mean default only in a Default preset saved in the old format", () => {
    const purple = { name: "Default", darkAccent: "#7065a2" };
    assert.equal(getThemeOverride({ ...purple, btnRadius: "4px" }, "dark", "accent"), "");
    assert.equal(getThemeOverride({ ...purple, btnRadius: "" }, "dark", "accent"), "#7065a2");
});
