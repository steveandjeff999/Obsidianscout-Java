/**
 * Layout Theme Module - ObsidianScout
 * Theme initialization, Default/Dark/Light mode cycling, and dynamic CSS custom property injection.
 */

import { safeGetItem, safeSetItem } from '../base/storage.js';

export const THEME_MODES = ["default", "dark", "light"];

const THEME_ICON_SVG_INNER = {
    default: '<circle cx="12" cy="12" r="9"></circle><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"></path>',
    dark: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>',
    light: '<circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>'
};

export function normalizeThemeMode(mode) {
    if (mode === "dark" || mode === "light") return mode;
    return "default";
}

/* Interface style is separate from the colour theme. "standard" is the normal UI; the two poster styles
   (css/base/poster.css) are a 1950s/60s printed look that always sits on a light base, so the theme's dark
   classes are left off while one is on. The inline bootstrap in each page reads the same key. */
export const POSTER_PRINTS = {
    "poster-sheet": { slug: "sheet", tone: "light" },
    "poster-soda": { slug: "soda", tone: "light" },
    "poster-diner": { slug: "diner", tone: "light" },
    "poster-blueprint": { slug: "blueprint", tone: "light" },
    "poster-jazz": { slug: "jazz", tone: "dark" }
};
export const UI_STYLES = ["frosted", "standard", ...Object.keys(POSTER_PRINTS)];
const UI_STYLE_KEY = "obsidian-ui-style";
const PAGE_COLORS_KEY = "obsidianscout:enable_page_colors";

export function normalizeUiStyle(style) {
    return UI_STYLES.includes(style) ? style : "frosted";
}

export function getUiStyle() {
    return normalizeUiStyle(safeGetItem(UI_STYLE_KEY));
}

export function isFrostedUi(style = getUiStyle()) {
    return normalizeUiStyle(style) === "frosted";
}

export function isPosterUi(style = getUiStyle()) {
    return Object.prototype.hasOwnProperty.call(POSTER_PRINTS, style);
}

export function isPageColorsEnabled() {
    return safeGetItem(PAGE_COLORS_KEY) !== "0";
}

export function syncPageColorsClass(enabled = isPageColorsEnabled()) {
    if (typeof document === "undefined") return;
    [document.documentElement, document.body].forEach((el) => {
        if (!el || !el.classList) return;
        el.classList.toggle("no-page-colors", !enabled);
    });
}

export function setPageColorsEnabled(enabled, { persist = true } = {}) {
    const next = Boolean(enabled);
    if (persist) safeSetItem(PAGE_COLORS_KEY, next ? "1" : "0");
    syncPageColorsClass(next);
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("obsidian:page-colors-changed", { detail: { enabled: next } }));
    }
    return next;
}

function syncUiStyleClasses(style) {
    if (typeof document === "undefined") return;
    const normalized = normalizeUiStyle(style);
    const meta = isPosterUi(normalized) ? POSTER_PRINTS[normalized] : null;
    const poster = Boolean(meta);
    const frosted = normalized === "frosted";
    const printClasses = Object.values(POSTER_PRINTS).map((entry) => `poster-print-${entry.slug}`);
    [document.documentElement, document.body].forEach((el) => {
        if (!el || !el.classList) return;
        el.classList.toggle("ui-poster", poster);
        el.classList.toggle("ui-frosted", frosted);
        el.classList.remove(...printClasses);
        if (meta) {
            el.classList.add(`poster-print-${meta.slug}`);
            el.setAttribute("data-poster-print", meta.slug);
            el.setAttribute("data-poster-tone", meta.tone);
        } else {
            el.removeAttribute("data-poster-print");
            el.removeAttribute("data-poster-tone");
        }
    });
}

export function setUiStyle(style, { persist = true } = {}) {
    const next = normalizeUiStyle(style);
    if (persist) safeSetItem(UI_STYLE_KEY, next);
    syncUiStyleClasses(next);
    syncRootTheme(getThemeMode());
    applyStoredCustomTheme();
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("obsidian:ui-style-changed", { detail: { style: next, poster: isPosterUi(next) } }));
    }
    return next;
}

export function getThemeMode() {
    return normalizeThemeMode(safeGetItem("obsidian-theme"));
}

export function getNextThemeMode(current = getThemeMode()) {
    const normalized = normalizeThemeMode(current);
    if (isFrostedUi()) {
        return normalized === "light" ? "dark" : "light";
    }
    const idx = THEME_MODES.indexOf(normalized);
    return THEME_MODES[(idx + 1) % THEME_MODES.length];
}

function translateTheme(key, fallback) {
    if (typeof window !== "undefined" && window.Obsidianscout && typeof window.Obsidianscout.t === "function") {
        return window.Obsidianscout.t(key, fallback);
    }
    return fallback;
}

function getThemeDisplayName(mode) {
    if (mode === "dark") return translateTheme("theme.mode_dark", "Dark");
    if (mode === "light") return translateTheme("theme.mode_light", "Light");
    return translateTheme("theme.mode_default", "Default");
}

function parseHexColor(str) {
    if (!str || typeof str !== 'string') return null;
    const match = str.match(/#(?:[0-9a-fA-F]{3,8})/);
    if (!match) return null;
    let hex = match[0].replace('#', '');
    if (hex.length === 3) {
        hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    }
    if (hex.length >= 6) {
        return {
            r: parseInt(hex.substring(0, 2), 16),
            g: parseInt(hex.substring(2, 4), 16),
            b: parseInt(hex.substring(4, 6), 16)
        };
    }
    return null;
}

function rgbToHex(r, g, b) {
    const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
    const toHex = (v) => clamp(v).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function blendRgb(c1, c2, weight) {
    return {
        r: c1.r * (1 - weight) + c2.r * weight,
        g: c1.g * (1 - weight) + c2.g * weight,
        b: c1.b * (1 - weight) + c2.b * weight
    };
}

export function getContrastColor(hexColor) {
    const rgb = parseHexColor(hexColor);
    if (!rgb) return '#ffffff';
    const yiq = (rgb.r * 299 + rgb.g * 587 + rgb.b * 114) / 1000;
    return yiq >= 165 ? '#09090b' : '#ffffff';
}

function computeCardRadius(radiusStr) {
    if (!radiusStr) return '6px';
    const clean = radiusStr.trim();
    if (clean === '0px') return '0px';
    if (clean === '6px') return '8px';
    if (clean === '8px') return '12px';
    if (clean === '12px') return '16px';
    const num = parseInt(clean);
    if (isNaN(num)) return '6px';
    if (num >= 999) return '20px';
    return Math.min(24, Math.max(0, num)) + 'px';
}

const DEFAULT_DARK_VALUES = {
    accent: new Set(["", "#3ccfc0", "#7065a2"]),
    accent2: new Set(["", "#f2a353", "#968cc9"]),
    accent3: new Set(["", "#6aa2ff", "#b4acdc"]),
    ink: new Set(["", "#f4f2ed", "#f2f1f6"]),
    muted: new Set(["", "#c3bfb8", "#b5b3c2"]),
    card: new Set(["", "#111116", "#2b2c32"]),
    bg: new Set(["", "#222327"])
};

const DEFAULT_LIGHT_VALUES = {
    accent: new Set(["", "#0b8f88", "#5b4ec7"]),
    accent2: new Set(["", "#f28b35", "#7065a2"]),
    accent3: new Set(["", "#255a9c", "#7d71dc"]),
    ink: new Set(["", "#1d1a17", "#1b1a17"]),
    muted: new Set(["", "#5f5b55", "#6e6b64"]),
    card: new Set(["", "#ffffff"]),
    bg: new Set(["", "#f6f1e8", "#f5f4f0"])
};

/* What each interface style looks like with no custom theme, for the theme editor. Mirrors the tokens in
   css/base/frosted.css and css/base/variables.css (test/js/theme-mode.test.mjs keeps them in step).
   A theme stores "" for a field left at its default, so it follows whichever interface style is on. */
const STYLE_DEFAULTS = {
    frosted: {
        light: { accent: "#0c0c0e", accent2: "#3f3f46", accent3: "#000000", ink: "#0c0c0e", muted: "#62626b", card: "#ffffff", bg: "#f4f4f5", radius: "10px", cardRadius: "16px" },
        dark: { accent: "#f4f4f5", accent2: "#d4d4d8", accent3: "#ffffff", ink: "#f4f4f5", muted: "#9c9ca5", card: "#0f0f11", bg: "#060607", radius: "10px", cardRadius: "16px" }
    },
    standard: {
        light: { accent: "#5b4ec7", accent2: "#7065a2", accent3: "#7d71dc", ink: "#1b1a17", muted: "#6e6b64", card: "#ffffff", bg: "#f5f4f0", radius: "4px", cardRadius: "6px" },
        dark: { accent: "#7065a2", accent2: "#968cc9", accent3: "#b4acdc", ink: "#f2f1f6", muted: "#b5b3c2", card: "#2b2c32", bg: "#222327", radius: "4px", cardRadius: "6px" }
    }
};

export function getThemeDefaults(style = getUiStyle()) {
    return normalizeUiStyle(style) === "standard" ? STYLE_DEFAULTS.standard : STYLE_DEFAULTS.frosted;
}

/** The "Default" preset used to be saved with the old palette written out in full; those values mean "default".
    Themes saved since then leave btnRadius blank and store "" for defaults, so every colour in them is deliberate. */
export function hasLegacyDefaults(theme) {
    return (!theme.name || theme.name === "Default") && theme.btnRadius !== "";
}

/** The stored value of one colour (accent, accent2, accent3, ink, muted, card, bg), or "" when it is the default. */
export function getThemeOverride(theme, mode, field) {
    const key = mode + field.charAt(0).toUpperCase() + field.slice(1);
    const defaults = mode === "dark" ? DEFAULT_DARK_VALUES : DEFAULT_LIGHT_VALUES;
    return resolveThemeField(theme[key], hasLegacyDefaults(theme), defaults[field]) || "";
}

/** The stored button radius, or "" when it is the default. */
export function getThemeRadiusOverride(theme, mode) {
    return resolveThemeRadius(theme[`${mode}Radius`] || theme.btnRadius, hasLegacyDefaults(theme)) || "";
}

const FROSTED_PROPS = [
    '--frosted-input-bg',
    '--frosted-overlay',
    '--frosted-chip',
    '--frosted-active',
    '--border-focus'
];

const SURFACE_PROPS = [
    '--surface',
    '--surface-1',
    '--surface-2',
    '--surface-3',
    '--card-bg',
    '--bg-card',
    '--card-hover-bg',
    '--surface-glass',
    '--border-glass',
    '--border',
    '--border-subtle',
    '--border-color'
];

function resolveThemeField(value, isDefaultPreset, defaultSet) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (isDefaultPreset && defaultSet.has(trimmed.toLowerCase())) return null;
    return trimmed;
}

function resolveThemeRadius(value, isDefaultPreset) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (isDefaultPreset && (trimmed === '4px' || parseInt(trimmed) >= 999)) return null;
    return trimmed;
}

function clearSurfaceInlineStyles(target) {
    SURFACE_PROPS.forEach((prop) => target.style.removeProperty(prop));
}

/** Carries the theme into the tokens only the frosted style has: fields, floating menus, chips and selected states. */
function applyFrostedTokens(target, isDark, ink) {
    FROSTED_PROPS.forEach((prop) => target.style.removeProperty(prop));
    if (!isFrostedUi()) return;

    const surface = parseHexColor(target.style.getPropertyValue('--surface'));
    if (surface) {
        // The style's own hairline borders and solid surfaces work on any card colour.
        ['--border', '--border-subtle', '--border-color', '--border-glass', '--surface-glass']
            .forEach((prop) => target.style.removeProperty(prop));
        const input = isDark ? blendRgb(surface, { r: 0, g: 0, b: 0 }, 0.3) : surface;
        const overlay = isDark ? blendRgb(surface, { r: 255, g: 255, b: 255 }, 0.04) : surface;
        target.style.setProperty('--frosted-input-bg', rgbToHex(input.r, input.g, input.b));
        target.style.setProperty('--frosted-overlay',
            `rgba(${Math.round(overlay.r)}, ${Math.round(overlay.g)}, ${Math.round(overlay.b)}, ${isDark ? 0.82 : 0.86})`);
    }

    const inkRgb = parseHexColor(ink);
    if (inkRgb) {
        const tint = (alpha) => `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, ${alpha})`;
        target.style.setProperty('--frosted-chip', tint(isDark ? 0.055 : 0.04));
        target.style.setProperty('--frosted-active', tint(isDark ? 0.11 : 0.075));
        target.style.setProperty('--border-focus', tint(isDark ? 0.36 : 0.42));
    }
}

export function applyCustomTheme(themeOrSettings) {
    if (!themeOrSettings || typeof document === "undefined") return;
    
    let theme = themeOrSettings;
    if (themeOrSettings.theme !== undefined) {
        theme = themeOrSettings.theme || {};
        safeSetItem("obsidian-custom-theme-config", JSON.stringify(theme));
    }
    
    const target = document.body;
    if (!target) return;
    const isDark = target.classList.contains("theme-dark");
    const mode = isDark ? "dark" : "light";
    console.log("[Theme] Applying custom theme. Mode:", isDark ? "dark" : "light", "Custom theme object:", theme);

    const effectiveRadius = getThemeRadiusOverride(theme, mode);
    const effectiveCard = getThemeOverride(theme, mode, "card");
    const effectiveBg = getThemeOverride(theme, mode, "bg");
    const effectiveAccent = getThemeOverride(theme, mode, "accent");
    const effectiveAccent2 = getThemeOverride(theme, mode, "accent2");
    const effectiveAccent3 = getThemeOverride(theme, mode, "accent3");
    const effectiveInk = getThemeOverride(theme, mode, "ink");
    const effectiveMuted = getThemeOverride(theme, mode, "muted");

    if (effectiveRadius) {
        const cardRadius = computeCardRadius(effectiveRadius);
        const cardPx = parseInt(cardRadius) || 0;
        target.style.setProperty('--btn-radius', effectiveRadius);
        target.style.setProperty('--card-radius', cardRadius);
        target.style.setProperty('--radius', cardPx + 'px');
        target.style.setProperty('--radius-sm', Math.round(cardPx * 0.6) + 'px');
        if (parseInt(effectiveRadius) >= 999) target.style.setProperty('--radius-pill', '999px');
        else target.style.removeProperty('--radius-pill');
    } else {
        target.style.removeProperty('--btn-radius');
        target.style.removeProperty('--radius-pill');
        target.style.removeProperty('--card-radius');
        target.style.removeProperty('--radius');
        target.style.removeProperty('--radius-sm');
    }

    const shouldOverrideSurfaces = Boolean(effectiveCard) || (isDark && Boolean(effectiveBg));
    if (shouldOverrideSurfaces) {
        if (isDark) {
            let surfaceColor = effectiveCard ? parseHexColor(effectiveCard) : null;
            if (!surfaceColor && effectiveBg) {
                const bgParsed = parseHexColor(effectiveBg);
                if (bgParsed) {
                    surfaceColor = blendRgb(bgParsed, { r: 255, g: 255, b: 255 }, 0.04);
                }
            }
            if (surfaceColor) {
                const surfaceHex = rgbToHex(surfaceColor.r, surfaceColor.g, surfaceColor.b);
                const surface2 = blendRgb(surfaceColor, { r: 255, g: 255, b: 255 }, 0.06);
                const surface2Hex = rgbToHex(surface2.r, surface2.g, surface2.b);
                const surface3 = blendRgb(surfaceColor, { r: 255, g: 255, b: 255 }, 0.12);
                const surface3Hex = rgbToHex(surface3.r, surface3.g, surface3.b);

                target.style.setProperty('--surface', surfaceHex);
                target.style.setProperty('--surface-1', surfaceHex);
                target.style.setProperty('--card-bg', surfaceHex);
                target.style.setProperty('--bg-card', surfaceHex);
                target.style.setProperty('--surface-2', surface2Hex);
                target.style.setProperty('--card-hover-bg', surface2Hex);
                target.style.setProperty('--surface-3', surface3Hex);

                const glassBg = `rgba(${Math.round(surfaceColor.r)}, ${Math.round(surfaceColor.g)}, ${Math.round(surfaceColor.b)}, 0.85)`;
                target.style.setProperty('--surface-glass', glassBg);
                const subtleBorder = 'rgba(255, 255, 255, 0.12)';
                target.style.setProperty('--border', subtleBorder);
                target.style.setProperty('--border-subtle', 'rgba(255, 255, 255, 0.07)');
                target.style.setProperty('--border-color', subtleBorder);
                target.style.setProperty('--border-glass', subtleBorder);
            } else {
                clearSurfaceInlineStyles(target);
            }
        } else {
            const surfaceColor = (effectiveCard ? parseHexColor(effectiveCard) : null) || { r: 255, g: 255, b: 255 };
            const surfaceHex = rgbToHex(surfaceColor.r, surfaceColor.g, surfaceColor.b);
            const surface2 = blendRgb(surfaceColor, { r: 15, g: 23, b: 42 }, 0.03);
            const surface2Hex = rgbToHex(surface2.r, surface2.g, surface2.b);
            const surface3 = blendRgb(surfaceColor, { r: 15, g: 23, b: 42 }, 0.06);
            const surface3Hex = rgbToHex(surface3.r, surface3.g, surface3.b);

            target.style.setProperty('--surface', surfaceHex);
            target.style.setProperty('--surface-1', surfaceHex);
            target.style.setProperty('--card-bg', surfaceHex);
            target.style.setProperty('--bg-card', surfaceHex);
            target.style.setProperty('--surface-2', surface2Hex);
            target.style.setProperty('--card-hover-bg', surface2Hex);
            target.style.setProperty('--surface-3', surface3Hex);
            target.style.setProperty('--surface-glass', 'rgba(255, 255, 255, 0.8)');
            target.style.setProperty('--border', 'rgba(148, 163, 184, 0.22)');
            target.style.setProperty('--border-subtle', 'rgba(148, 163, 184, 0.12)');
            target.style.setProperty('--border-color', 'rgba(148, 163, 184, 0.22)');
            target.style.setProperty('--border-glass', 'rgba(255, 255, 255, 0.4)');
        }
    } else {
        clearSurfaceInlineStyles(target);
    }

    if (effectiveAccent) {
        target.style.setProperty('--accent', effectiveAccent);
        target.style.setProperty('--primary', effectiveAccent);
        target.style.setProperty('--signal', effectiveAccent);
        target.style.setProperty('--on-primary', getContrastColor(effectiveAccent));
        const accParsed = parseHexColor(effectiveAccent);
        // The frosted style has no glow.
        if (isFrostedUi()) {
            target.style.removeProperty('--accent-glow');
        } else if (accParsed) {
            target.style.setProperty('--accent-glow', `rgba(${accParsed.r}, ${accParsed.g}, ${accParsed.b}, ${isDark ? 0.35 : 0.25})`);
        }
    } else {
        target.style.removeProperty('--accent');
        target.style.removeProperty('--primary');
        target.style.removeProperty('--signal');
        target.style.removeProperty('--on-primary');
        target.style.removeProperty('--accent-glow');
    }

    if (effectiveAccent2) target.style.setProperty('--accent-2', effectiveAccent2);
    else target.style.removeProperty('--accent-2');

    if (effectiveAccent3) target.style.setProperty('--accent-3', effectiveAccent3);
    else target.style.removeProperty('--accent-3');

    if (effectiveInk) {
        target.style.setProperty('--ink', effectiveInk);
        target.style.color = effectiveInk;
    } else {
        target.style.removeProperty('--ink');
        target.style.color = '';
    }

    applyFrostedTokens(target, isDark, effectiveInk);

    if (effectiveMuted) target.style.setProperty('--muted', effectiveMuted);
    else target.style.removeProperty('--muted');

    if (effectiveBg) {
        target.style.setProperty('--bg', effectiveBg);
        document.documentElement.style.setProperty('--bg', effectiveBg);
    } else {
        target.style.removeProperty('--bg');
        document.documentElement.style.removeProperty('--bg');
    }
}

const FONT_STACKS = {
    "ibm-plex-sans-devanagari": "'IBM Plex Sans Devanagari', -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, Arial, sans-serif",
    "ibm-plex-sans": "'IBM Plex Sans', -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, Arial, sans-serif",
    "roboto": "'Roboto', -apple-system, BlinkMacSystemFont, \"Segoe UI\", Arial, sans-serif",
    "system": "-apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, \"Helvetica Neue\", Arial, sans-serif",
    "newsreader": "'Newsreader', Georgia, \"Times New Roman\", serif",
    "ibm-plex-mono": "'IBM Plex Mono', ui-monospace, \"Cascadia Mono\", Consolas, monospace"
};

export function sanitizeFontName(name) {
    if (!name || typeof name !== "string") return "";
    return name.replace(/['";{}\\]/g, "").trim();
}

export function applyCustomFont(preset, customName) {
    const root = document.documentElement;
    if (!root) return;
    const p = preset || safeGetItem("obsidian-font-preset") || "default";
    const c = customName !== undefined ? customName : (safeGetItem("obsidian-custom-font") || "");
    if (p === "default") {
        root.style.removeProperty("--font-sans");
        root.style.removeProperty("--font-serif");
        return;
    }
    let stack = FONT_STACKS[p] || null;
    if (p === "custom") {
        const safe = sanitizeFontName(c);
        if (safe) {
            const stripped = safe.replace(/\s+(?:Regular|Normal|Book|Roman|Medium|Semi\s*Bold|Demi\s*Bold|Extra\s*Bold|Ultra\s*Bold|Bold|Black|Heavy|Extra\s*Light|Ultra\s*Light|Light|Thin|Italic|Oblique)+$/i, "").trim();
            const familyList = stripped && stripped.toLowerCase() !== safe.toLowerCase()
                ? `"${safe}", "${stripped}"`
                : `"${safe}"`;
            stack = `${familyList}, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif`;
        }
    }
    if (stack) {
        root.style.setProperty("--font-sans", stack);
        root.style.setProperty("--font-serif", stack);
    } else {
        root.style.removeProperty("--font-sans");
        root.style.removeProperty("--font-serif");
    }
}

const CB_PROFILE_KEY = "obsidian-cb-profile";
const CB_ALLIANCES_KEY = "obsidian-cb-alliances";
const CB_PATTERNS_KEY = "obsidian-cb-patterns";
const CB_PROFILE_CLASSES = ["cb-protanopia", "cb-deuteranopia", "cb-tritanopia", "cb-high-contrast"];

export function getColorblindSettings() {
    const profile = safeGetItem(CB_PROFILE_KEY) || "off";
    const safeAlliances = safeGetItem(CB_ALLIANCES_KEY) === "true";
    const patterns = safeGetItem(CB_PATTERNS_KEY) === "true";
    return { profile, safeAlliances, patterns };
}

export function applyColorblindSettings(settings = getColorblindSettings()) {
    const body = document.body;
    if (!body) return;
    CB_PROFILE_CLASSES.forEach((cls) => body.classList.remove(cls));
    if (settings.profile && settings.profile !== "off") {
        const cls = `cb-${settings.profile.replace(/_/g, "-")}`;
        body.classList.add(cls);
    }
    body.classList.toggle("cb-safe-alliances", Boolean(settings.safeAlliances));
    body.classList.toggle("cb-patterns", Boolean(settings.patterns));
    window.dispatchEvent(new CustomEvent("obsidian:colorblind-changed", { detail: settings }));
}

export function setColorblindSettings(partial) {
    const current = getColorblindSettings();
    const next = { ...current, ...partial };
    safeSetItem(CB_PROFILE_KEY, next.profile || "off");
    safeSetItem(CB_ALLIANCES_KEY, String(Boolean(next.safeAlliances)));
    safeSetItem(CB_PATTERNS_KEY, String(Boolean(next.patterns)));
    applyColorblindSettings(next);
    return next;
}

export function openColorblindModal() {
    let modal = document.getElementById("obsidian-a11y-modal");
    if (!modal) {
        modal = document.createElement("div");
        modal.id = "obsidian-a11y-modal";
        modal.setAttribute("role", "dialog");
        modal.setAttribute("aria-modal", "true");
        modal.setAttribute("aria-labelledby", "obsidian-a11y-title");
        modal.style.cssText = "position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,0.55);padding:16px;";
        modal.innerHTML = `
            <div style="background:var(--surface);color:var(--ink);border:1px solid var(--border);border-radius:var(--radius,8px);max-width:440px;width:100%;padding:20px;box-shadow:var(--shadow-hover);">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
                    <h3 id="obsidian-a11y-title" style="margin:0;font-size:1.05rem;" data-i18n="config.cb_title">Color Vision &amp; Accessibility</h3>
                    <button type="button" id="a11y-close-btn" aria-label="Close" style="background:transparent;border:1px solid var(--border);color:var(--ink);border-radius:var(--radius-sm,4px);padding:4px 9px;cursor:pointer;">&times;</button>
                </div>
                <div style="display:flex;flex-direction:column;gap:14px;">
                    <label style="display:flex;flex-direction:column;gap:6px;font-size:0.9rem;">
                        <span style="font-weight:600;display:inline-flex;align-items:center;gap:4px;"><span data-i18n="config.cb_profile">Color Vision Profile</span> <span class="material-symbols-outlined recency-tip" tabindex="0" role="img" title="Adapts status colors (success/warning/danger) and chart palettes for this device." data-i18n-title="config.cb_profile_tip">info</span></span>
                        <select id="a11y-profile-select" style="padding:8px 10px;border-radius:var(--radius-sm,4px);border:1px solid var(--border);background:var(--surface-2);color:var(--ink);">
                            <option value="off" data-i18n="config.cb_profile_off">Standard (Off)</option>
                            <option value="protanopia" data-i18n="config.cb_profile_protanopia">Protanopia (Red-Weak)</option>
                            <option value="deuteranopia" data-i18n="config.cb_profile_deuteranopia">Deuteranopia (Green-Weak)</option>
                            <option value="tritanopia" data-i18n="config.cb_profile_tritanopia">Tritanopia (Blue-Yellow)</option>
                            <option value="high-contrast" data-i18n="config.cb_profile_high_contrast">High Contrast</option>
                        </select>
                    </label>
                    <label style="display:flex;align-items:center;justify-content:space-between;gap:12px;cursor:pointer;font-size:0.9rem;">
                        <span>
                            <strong style="display:inline-flex;align-items:center;gap:4px;"><span data-i18n="config.cb_safe_alliances">Colorblind-Safe Alliance Colors</span> <span class="material-symbols-outlined recency-tip" tabindex="0" role="img" title="Uses high-contrast Orange and Blue instead of Red and Blue for alliance badges and predictions." data-i18n-title="config.cb_safe_alliances_tip">info</span></strong>
                            <small style="color:var(--muted);display:block;" data-i18n="config.cb_safe_alliances_hint">Uses high-contrast Orange &amp; Blue instead of Red &amp; Blue for alliance badges.</small>
                        </span>
                        <input type="checkbox" id="a11y-safe-alliances" />
                    </label>
                    <label style="display:flex;align-items:center;justify-content:space-between;gap:12px;cursor:pointer;font-size:0.9rem;">
                        <span>
                            <strong style="display:inline-flex;align-items:center;gap:4px;"><span data-i18n="config.cb_patterns">Always Show Symbols &amp; Patterns</span> <span class="material-symbols-outlined recency-tip" tabindex="0" role="img" title="Adds R/B labels, dashed vs. solid borders, status icons, and distinct chart markers so meaning never relies on color alone." data-i18n-title="config.cb_patterns_tip">info</span></strong>
                            <small style="color:var(--muted);display:block;" data-i18n="config.cb_patterns_hint">Adds dashed borders, status icons, and R/B cues alongside colors.</small>
                        </span>
                        <input type="checkbox" id="a11y-patterns" />
                    </label>
                    <div id="a11y-preview-strip" style="display:flex;flex-wrap:wrap;gap:6px;padding-top:6px;border-top:1px solid var(--border-subtle);">
                        <span style="padding:3px 9px;border-radius:var(--radius-pill,5px);background:var(--alliance-red-surface);color:var(--alliance-red);border:1px solid var(--alliance-red);font-size:0.8rem;font-weight:600;" data-i18n="config.cb_preview_red">Red</span>
                        <span style="padding:3px 9px;border-radius:var(--radius-pill,5px);background:var(--alliance-blue-surface);color:var(--alliance-blue);border:1px solid var(--alliance-blue);font-size:0.8rem;font-weight:600;" data-i18n="config.cb_preview_blue">Blue</span>
                        <span style="padding:3px 9px;border-radius:var(--radius-pill,5px);color:var(--success);border:1px solid var(--success);font-size:0.8rem;font-weight:600;" data-i18n="config.cb_preview_ok">OK</span>
                        <span style="padding:3px 9px;border-radius:var(--radius-pill,5px);color:var(--warning);border:1px solid var(--warning);font-size:0.8rem;font-weight:600;" data-i18n="config.cb_preview_warn">Warn</span>
                        <span style="padding:3px 9px;border-radius:var(--radius-pill,5px);color:var(--danger);border:1px solid var(--danger);font-size:0.8rem;font-weight:600;" data-i18n="config.cb_preview_alert">Alert</span>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        const close = () => { modal.style.display = "none"; };
        modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
        modal.querySelector("#a11y-close-btn").addEventListener("click", close);

        const profileSel = modal.querySelector("#a11y-profile-select");
        const safeChk = modal.querySelector("#a11y-safe-alliances");
        const patChk = modal.querySelector("#a11y-patterns");

        profileSel.addEventListener("change", () => setColorblindSettings({ profile: profileSel.value }));
        safeChk.addEventListener("change", () => setColorblindSettings({ safeAlliances: safeChk.checked }));
        patChk.addEventListener("change", () => setColorblindSettings({ patterns: patChk.checked }));
    }

    const cur = getColorblindSettings();
    modal.querySelector("#a11y-profile-select").value = cur.profile === "high_contrast" ? "high-contrast" : cur.profile;
    modal.querySelector("#a11y-safe-alliances").checked = cur.safeAlliances;
    modal.querySelector("#a11y-patterns").checked = cur.patterns;
    if (window.Obsidianscout && typeof window.Obsidianscout.applyTranslations === "function") {
        window.Obsidianscout.applyTranslations();
    }
    modal.style.display = "flex";
}

function syncRootTheme(mode) {
    if (typeof document === "undefined") return;
    const normalized = normalizeThemeMode(mode);
    const poster = isPosterUi();
    const frosted = isFrostedUi();
    const isDark = !poster && normalized !== "light";
    const isDefault = !poster && !frosted && normalized === "default";
    const root = document.documentElement;
    if (root) {
        root.classList.toggle("theme-dark", isDark);
        root.classList.toggle("theme-default", isDefault);
    }
    if (document.body) {
        document.body.classList.toggle("theme-dark", isDark);
        document.body.classList.toggle("theme-default", isDefault);
    }
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
        const posterMeta = poster ? POSTER_PRINTS[getUiStyle()] : null;
        const posterDark = Boolean(posterMeta && posterMeta.tone === "dark");
        meta.content = (isDark || posterDark) ? "dark" : "light";
    }
}

/** Called on every page: drawing the same icon again would repaint it. */
const drawnIcons = new WeakMap();

export function updateThemeToggleButtons(mode = getThemeMode(), root = (typeof document !== "undefined" ? document : null)) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    const current = normalizeThemeMode(mode);
    const next = getNextThemeMode(current);
    const themeWord = translateTheme("theme.label", "Theme");
    const currentLabel = getThemeDisplayName(current);
    const nextLabel = getThemeDisplayName(next);
    const buttonText = `${themeWord}: ${currentLabel}`;
    const hintText = translateTheme("theme.switch_to", "Theme: {current} — Switch to {next}")
        .replace("{current}", currentLabel)
        .replace("{next}", nextLabel);
    const iconMarkup = THEME_ICON_SVG_INNER[current] || THEME_ICON_SVG_INNER.default;

    root.querySelectorAll("[data-action='toggle-theme']").forEach((button) => {
        button.dataset.themeMode = current;
        button.setAttribute("title", hintText);
        button.setAttribute("aria-label", hintText);
        const svg = button.querySelector("svg");
        if (svg && drawnIcons.get(svg) !== current) {
            drawnIcons.set(svg, current);
            svg.innerHTML = iconMarkup;
        }
        const span = button.querySelector("span");
        if (span) {
            if (span.textContent !== buttonText) span.textContent = buttonText;
            return;
        }
        if (!svg && !button.classList.contains("btn-theme-toggle") && !button.classList.contains("theme-toggle-btn")) {
            if (button.textContent !== buttonText) button.textContent = buttonText;
        }
    });
}

function applyStoredCustomTheme() {
    try {
        const cachedTheme = safeGetItem("obsidian-custom-theme-config");
        if (cachedTheme) {
            applyCustomTheme(JSON.parse(cachedTheme));
        } else {
            const cachedText = safeGetItem("cache:/api/settings");
            if (cachedText) {
                const parsed = JSON.parse(cachedText);
                applyCustomTheme(parsed.settings || parsed);
            }
        }
    } catch (e) {
        console.error("[Theme] Error in custom theme apply:", e);
    }
}

export function setThemeMode(mode, { persist = true } = {}) {
    const nextMode = normalizeThemeMode(mode);
    if (typeof document !== "undefined") {
        const root = document.documentElement;
        if (root) {
            root.classList.remove("theme-loading");
            root.style.backgroundColor = "";
            root.style.colorScheme = "";
            root.style.removeProperty("--bg");
        }
    }
    syncRootTheme(nextMode);
    if (persist) {
        safeSetItem("obsidian-theme", nextMode);
    }
    applyStoredCustomTheme();
    updateThemeToggleButtons(nextMode);
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("obsidian:theme-changed", {
            detail: { mode: nextMode, isDark: !isPosterUi() && nextMode !== "light", isDefault: !isPosterUi() && nextMode === "default" }
        }));
    }
    return nextMode;
}

export function initTheme() {
    const mode = getThemeMode();
    syncUiStyleClasses(getUiStyle());
    syncPageColorsClass(isPageColorsEnabled());
    syncRootTheme(mode);
    if (typeof document !== "undefined" && document.body) {
        console.log("[Theme] Initialized theme:", mode, "| body classList:", Array.from(document.body.classList).join(" "));
    }
    applyColorblindSettings();
    applyCustomFont();
    applyStoredCustomTheme();
    updateThemeToggleButtons(mode);

    if (typeof window !== "undefined" && !window._obsidianThemeStorageSync) {
        window._obsidianThemeStorageSync = true;
        window.addEventListener("storage", (e) => {
            if (e.key === UI_STYLE_KEY) {
                setUiStyle(e.newValue, { persist: false });
                return;
            }
            if (e.key !== "obsidian-theme") return;
            setThemeMode(normalizeThemeMode(e.newValue), { persist: false });
        });
    }
}

export function toggleThemeMode() {
    const current = getThemeMode();
    const next = getNextThemeMode(current);
    console.log("[Theme] Toggle theme button clicked! Switching", current, "->", next);
    return setThemeMode(next, { persist: true });
}

export function bindThemeToggleButtons(root = (typeof document !== "undefined" ? document : null)) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    root.querySelectorAll("[data-action='toggle-theme']").forEach((button) => {
        if (button.dataset.themeToggleBound === "true") return;
        button.dataset.themeToggleBound = "true";
        button.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleThemeMode();
        });
    });
    updateThemeToggleButtons(getThemeMode(), root);
}

export function wireThemeToggle(root = (typeof document !== "undefined" ? document : null)) {
    bindThemeToggleButtons(root);

    if (typeof window === "undefined" || typeof document === "undefined" || window._themeToggleDelegated) return;
    window._themeToggleDelegated = true;
    console.log("[Theme] Registered global click handler for [data-action='toggle-theme']");

    document.addEventListener("click", (e) => {
        const toggle = e.target.closest("[data-action='toggle-theme']");
        if (!toggle || toggle.dataset.themeToggleBound === "true") return;

        e.preventDefault();
        toggleThemeMode();
    });
}
