import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.resolve(here, "../../main/resources/static");
const read = (file) => readFileSync(path.join(staticDir, file), "utf8");
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const { stepIndex, firstIndex, lastIndex, pageIndex, typeaheadIndex, filterItems } =
    await import(pathToFileURL(path.join(staticDir, "js/components/select-keys.js")).href);

function filesUnder(dir, ext) {
    return readdirSync(path.join(staticDir, dir), { recursive: true })
        .map((f) => path.join(dir, String(f)))
        .filter((f) => f.endsWith(ext));
}

/** `[selector, declarations]` for every innermost rule. */
function rules(css) {
    return [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]]);
}

function tokens(declarations) {
    return Object.fromEntries([...declarations.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

/** Specificity of the simple `body`/`:root` token selectors: :where() counts for nothing. */
function specificity(selector) {
    let s = selector;
    while (/:where\((?:[^()]|\([^()]*\))*\)/.test(s)) s = s.replace(/:where\((?:[^()]|\([^()]*\))*\)/g, "");
    const classes = (s.match(/\.[\w-]+/g) || []).length + (s.match(/:root/g) || []).length;
    const types = /^(body|html)/.test(s) ? 1 : 0;
    return classes * 10 + types;
}

/** Whether a body-level token selector applies to a body carrying these classes. */
function applies(selector, classes) {
    if (!selector.startsWith("body")) return false;
    const negated = [...selector.matchAll(/:not\(\.([\w-]+)\)/g)].map((m) => m[1]);
    const required = [...selector.replace(/:not\([^)]*\)/g, "").matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
    return required.every((c) => classes.includes(c)) && !negated.some((c) => classes.includes(c));
}

/** Resolves body-level tokens the way the cascade would. */
function resolveTokens(classes) {
    const won = {};
    let order = 0;
    for (const file of ["css/base/variables.css", "css/base/frosted.css"]) {
        for (const [selectorList, body] of rules(read(file))) {
            order++;
            for (const selector of selectorList.split(/,(?![^(]*\))/).map((s) => s.trim())) {
                if (!applies(selector, classes)) continue;
                for (const [name, raw] of Object.entries(tokens(body))) {
                    const important = raw.includes("!important") ? 1 : 0;
                    const rank = [important, specificity(selector), order];
                    const best = won[name];
                    const beats = !best || rank.reduce((r, v, i) => r || Math.sign(v - best.rank[i]), 0) >= 0;
                    if (beats) won[name] = { value: raw.replace("!important", "").trim(), rank };
                }
            }
        }
    }
    return Object.fromEntries(Object.entries(won).map(([k, v]) => [k, v.value]));
}

function luminance(hex) {
    const n = hex.replace("#", "");
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

test("nothing puts hardcoded white text on an accent background", () => {
    const accentBg = /background(?:-color)?:[^;]*var\(--(?:accent|accent-2|accent-3|primary)\b/;
    const whiteText = /(?<![-\w])color:\s*(?:#fff(?:fff)?|white)\b/i;
    const files = [
        ...filesUnder("css", ".css").filter((f) => !f.endsWith("poster.css")),
        ...filesUnder("js", ".js"),
        ...readdirSync(staticDir).filter((f) => f.endsWith(".html"))
    ];
    const offenders = [];
    for (const file of files) {
        const text = read(file);
        const blocks = [
            ...text.matchAll(/\{([^{}]*)\}/g),
            ...(file.endsWith(".css") ? [] : text.matchAll(/style="([^"]*)"/g))
        ];
        for (const block of blocks) {
            if (accentBg.test(block[1]) && whiteText.test(block[1])) {
                offenders.push(`${file}:${text.slice(0, block.index).split("\n").length}`);
            }
        }
    }
    assert.deepEqual(offenders, [], "use color: var(--on-primary) on accent backgrounds");
});

test("default style text and button colours meet 4.5:1 in dark and light", () => {
    for (const mode of [["theme-dark"], []]) {
        const t = resolveTokens(["ui-frosted", ...mode]);
        const pairs = [["--on-primary", "--primary"], ["--on-primary", "--accent"], ["--on-primary", "--accent-2"]];
        for (const surface of ["--bg", "--surface", "--surface-2"]) {
            for (const text of ["--ink", "--muted", "--success", "--warning", "--danger"]) pairs.push([text, surface]);
        }
        for (const [fg, bg] of pairs) {
            const ratio = contrast(t[fg], t[bg]);
            assert.ok(ratio >= 4.5, `${mode[0] || "light"}: ${fg} on ${bg} is ${ratio.toFixed(2)}`);
        }
    }
});

test("colour-vision profiles give the same colours in the default style as in Default (Old)", () => {
    // What each profile promises to change; anything else may follow the interface style.
    const status = ["--success", "--warning", "--danger", "--danger-surface"];
    const alliance = ["--alliance-red", "--alliance-blue", "--alliance-red-surface", "--alliance-blue-surface"];
    const profiles = {
        "cb-protanopia": status,
        "cb-deuteranopia": status,
        "cb-tritanopia": [...status, ...alliance],
        "cb-high-contrast": [...status, ...alliance],
        "cb-safe-alliances": alliance
    };
    for (const [profile, names] of Object.entries(profiles)) {
        for (const mode of [["theme-dark"], []]) {
            const old = resolveTokens([...mode, profile]);
            for (const extra of [[], ["no-page-colors"]]) {
                const now = resolveTokens(["ui-frosted", ...extra, ...mode, profile]);
                for (const name of names) {
                    assert.equal(now[name], old[name], `${profile} ${mode[0] || "light"} ${extra[0] || ""} ${name}`);
                }
            }
        }
    }
});

test("the accent colour marks only keyboard focus and the current page", () => {
    const users = rules(read("css/base/frosted.css"))
        .filter(([, body]) => /var\(--signal\)/.test(body))
        .map(([selector]) => selector.replace(/\s+/g, " "));
    assert.equal(users.length, 2, `--signal is used by: ${users.join(" | ")}`);
    assert.ok(users.some((s) => s.endsWith(":focus-visible")));
    assert.ok(users.some((s) => s.endsWith(".sidebar-link.active::before")));
});

test("only floating layers are blurred, never cards", () => {
    const blurred = rules(read("css/base/frosted.css"))
        .filter(([, body]) => /(?:^|[^-])backdrop-filter:\s*blur/.test(body))
        .map(([selector]) => selector);
    assert.equal(blurred.length, 1);
    assert.doesNotMatch(blurred[0], /\.card\b|\.panel\b|\.sidebar\b|\.table-wrap\b|\.modal/);
});

test("the service worker caches the dropdown modules", () => {
    const sw = read("sw.js");
    for (const asset of ["/js/components/frosted-select.js", "/js/components/select-keys.js", "/css/base/frosted.css"]) {
        assert.ok(sw.includes(`'${asset}'`), asset);
    }
});

test("interface style settings are translated in every language", () => {
    const keys = ["config.next_match_toast", "config.next_match_toast_tip", "config.next_match_toast_hint",
        "config.page_colors", "config.page_colors_hint", "config.ui_style_frosted", "config.ui_style_old",
        "config.appearance_ui", "common.search", "common.no_matches_found"];
    for (const lang of readdirSync(path.join(staticDir, "i18n")).filter((f) => f.endsWith(".json"))) {
        const bundle = JSON.parse(read(`i18n/${lang}`));
        for (const key of keys) assert.ok(bundle[key], `${lang} is missing ${key}`);
    }
});

/* ---------- Dropdown keyboard rules ---------- */

const items = (...texts) => texts.map((text) => ({ text: text.replace("!", ""), disabled: text.startsWith("!") }));

test("arrow keys, Home and End skip disabled options and stop at the ends", () => {
    const list = items("!Select team", "111", "!222", "254", "!999");
    assert.equal(firstIndex(list), 1);
    assert.equal(lastIndex(list), 3);
    assert.equal(stepIndex(list, 1, 1), 3);
    assert.equal(stepIndex(list, 3, -1), 1);
    assert.equal(stepIndex(list, 3, 1), 3);
    assert.equal(stepIndex(list, 1, -1), 1);
    assert.equal(stepIndex(list, -1, 1), 1);
    assert.equal(firstIndex(items("!a", "!b")), -1);
    assert.equal(lastIndex([]), -1);
});

test("page keys move several options and clamp", () => {
    const list = items(..."abcdefghijkl");
    assert.equal(pageIndex(list, 0, 1), 8);
    assert.equal(pageIndex(list, 8, 1), 11);
    assert.equal(pageIndex(list, 3, -1), 0);
});

test("typing jumps to a match, wraps, and cycles on a repeated letter", () => {
    const list = items("Auto", "Red", "Blue", "Right", "!Rust");
    assert.equal(typeaheadIndex(list, "r", 0), 1);
    assert.equal(typeaheadIndex(list, "r", 1), 3);
    assert.equal(typeaheadIndex(list, "rr", 3), 1);
    assert.equal(typeaheadIndex(list, "ri", 1), 3);
    assert.equal(typeaheadIndex(list, "rust", 0), -1);
    assert.equal(typeaheadIndex(list, "", 0), -1);
});

test("search matches every word in any order", () => {
    const list = items("254 Cheesy Poofs", "1678 Citrus Circuits", "2540 Other");
    assert.deepEqual(filterItems(list, "254").map((i) => i.text), ["254 Cheesy Poofs", "2540 Other"]);
    assert.deepEqual(filterItems(list, "circ 16").map((i) => i.text), ["1678 Citrus Circuits"]);
    assert.equal(filterItems(list, "  "), list);
    assert.deepEqual(filterItems(list, "zzz"), []);
});
