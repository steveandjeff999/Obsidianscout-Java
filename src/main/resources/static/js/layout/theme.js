/**
 * Layout Theme Module - ObsidianScout
 * Theme initialization, light/dark mode toggling, and dynamic CSS custom property injection.
 */

import { safeGetItem, safeSetItem } from '../base/storage.js';
import { t } from '../base/i18n.js';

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

export function applyCustomTheme(themeOrSettings) {
    if (!themeOrSettings) return;
    
    let theme = themeOrSettings;
    if (themeOrSettings.theme !== undefined) {
        theme = themeOrSettings.theme || {};
        safeSetItem("obsidian-custom-theme-config", JSON.stringify(theme));
    }
    
    const isDark = document.body.classList.contains("theme-dark");
    console.log("[Theme] Applying custom theme. Mode:", isDark ? "dark" : "light", "Custom theme object:", theme);
    const target = document.body;
    if (!target) return;
    
    const isExplicitDefault = (theme.name === "Default" || !theme.name) &&
        !theme.darkCard && !theme.lightCard &&
        (!theme.darkBg || theme.darkBg === "#09090b" || theme.darkBg === "#000000" || theme.darkBg === "#0a0c10") &&
        (!theme.lightBg || theme.lightBg === "#ffffff" || theme.lightBg === "#f8fafc");

    let activeRadius = isDark
        ? (theme.darkRadius || theme.btnRadius)
        : (theme.lightRadius || theme.btnRadius);
    // 999px was the shipped default, so on the Default preset it means "never chose"
    // and the site's own corners apply. Any other preset keeps the corners it picked.
    const isDefaultPreset = theme.name === "Default" || !theme.name;
    if (isDefaultPreset && activeRadius && parseInt(activeRadius) >= 999) activeRadius = null;
    if (activeRadius) target.style.setProperty('--btn-radius', activeRadius);
    else target.style.removeProperty('--btn-radius');
    // Chips and badges follow a preset that picks fully round corners.
    if (activeRadius && parseInt(activeRadius) >= 999) target.style.setProperty('--radius-pill', '999px');
    else target.style.removeProperty('--radius-pill');

    if (isExplicitDefault) {
        // Cleanly restore default card & surface styles for standard Default preset
        target.style.removeProperty('--card-radius');
        target.style.removeProperty('--radius');
        target.style.removeProperty('--radius-sm');
        target.style.removeProperty('--surface');
        target.style.removeProperty('--surface-1');
        target.style.removeProperty('--surface-2');
        target.style.removeProperty('--surface-3');
        target.style.removeProperty('--card-bg');
        target.style.removeProperty('--bg-card');
        target.style.removeProperty('--card-hover-bg');
        target.style.removeProperty('--surface-glass');
        target.style.removeProperty('--border-glass');
        target.style.removeProperty('--border');
        target.style.removeProperty('--border-subtle');
        target.style.removeProperty('--border-color');
        target.style.removeProperty('--primary');
        target.style.removeProperty('--on-primary');
        target.style.removeProperty('--accent-glow');
    } else {
        // Custom theme active: style cards and surfaces harmoniously
        const cardRadius = computeCardRadius(activeRadius);
        target.style.setProperty('--card-radius', cardRadius);
        // Every container and control reads --radius / --radius-sm, so the
        // theme's corner choice reaches the whole UI, not just cards.
        if (activeRadius) {
            const cardPx = parseInt(cardRadius) || 0;
            target.style.setProperty('--radius', cardPx + 'px');
            target.style.setProperty('--radius-sm', Math.round(cardPx * 0.6) + 'px');
        } else {
            target.style.removeProperty('--radius');
            target.style.removeProperty('--radius-sm');
        }

        if (isDark) {
            let surfaceColor = null;
            if (theme.darkCard) {
                surfaceColor = parseHexColor(theme.darkCard);
            }
            if (!surfaceColor) {
                const bgParsed = parseHexColor(theme.darkBg);
                if (bgParsed) {
                    // Elevate dark background by blending with 8% white and subtle accent tint
                    let elevated = blendRgb(bgParsed, { r: 255, g: 255, b: 255 }, 0.04);
                    const accParsed = parseHexColor(theme.darkAccent);
                    if (accParsed) {
                        // Keep surfaces clean without clashing accent tint
                    // elevated = blendRgb(elevated, accParsed, 0.02);
                    }
                    surfaceColor = elevated;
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
            }
        } else {
            // Light mode custom theme
            let surfaceColor = null;
            if (theme.lightCard) {
                surfaceColor = parseHexColor(theme.lightCard);
            }
            if (!surfaceColor) {
                surfaceColor = { r: 255, g: 255, b: 255 };
            }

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
    }
    
    if (isDark) {
        if (theme.darkAccent) {
            target.style.setProperty('--accent', theme.darkAccent);
            target.style.setProperty('--primary', theme.darkAccent);
            target.style.setProperty('--on-primary', getContrastColor(theme.darkAccent));
            const accParsed = parseHexColor(theme.darkAccent);
            if (accParsed) {
                target.style.setProperty('--accent-glow', `rgba(${accParsed.r}, ${accParsed.g}, ${accParsed.b}, 0.35)`);
            }
        } else {
            target.style.removeProperty('--accent');
            target.style.removeProperty('--primary');
            target.style.removeProperty('--on-primary');
            target.style.removeProperty('--accent-glow');
        }
        
        if (theme.darkAccent2) target.style.setProperty('--accent-2', theme.darkAccent2);
        else target.style.removeProperty('--accent-2');
        
        if (theme.darkAccent3) target.style.setProperty('--accent-3', theme.darkAccent3);
        else target.style.removeProperty('--accent-3');
        
        if (theme.darkInk) {
            target.style.setProperty('--ink', theme.darkInk);
            target.style.color = theme.darkInk;
        } else {
            target.style.removeProperty('--ink');
            target.style.color = '';
        }
        
        if (theme.darkMuted) target.style.setProperty('--muted', theme.darkMuted);
        else target.style.removeProperty('--muted');
        
        if (theme.darkBg) target.style.setProperty('--bg', theme.darkBg);
        else target.style.removeProperty('--bg');
    } else {
        if (theme.lightAccent) {
            target.style.setProperty('--accent', theme.lightAccent);
            target.style.setProperty('--primary', theme.lightAccent);
            target.style.setProperty('--on-primary', getContrastColor(theme.lightAccent));
            const accParsed = parseHexColor(theme.lightAccent);
            if (accParsed) {
                target.style.setProperty('--accent-glow', `rgba(${accParsed.r}, ${accParsed.g}, ${accParsed.b}, 0.25)`);
            }
        } else {
            target.style.removeProperty('--accent');
            target.style.removeProperty('--primary');
            target.style.removeProperty('--on-primary');
            target.style.removeProperty('--accent-glow');
        }
        
        if (theme.lightAccent2) target.style.setProperty('--accent-2', theme.lightAccent2);
        else target.style.removeProperty('--accent-2');
        
        if (theme.lightAccent3) target.style.setProperty('--accent-3', theme.lightAccent3);
        else target.style.removeProperty('--accent-3');
        
        if (theme.lightInk) {
            target.style.setProperty('--ink', theme.lightInk);
            target.style.color = theme.lightInk;
        } else {
            target.style.removeProperty('--ink');
            target.style.color = '';
        }
        
        if (theme.lightMuted) target.style.setProperty('--muted', theme.lightMuted);
        else target.style.removeProperty('--muted');
        
        if (theme.lightBg) target.style.setProperty('--bg', theme.lightBg);
        else target.style.removeProperty('--bg');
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

export function initTheme() {
    const saved = safeGetItem("obsidian-theme") || "light";
    const isDark = saved === "dark";
    document.body.classList.toggle("theme-dark", isDark);
    console.log("[Theme] Initialized theme:", saved, "| body classList has theme-dark:", document.body.classList.contains("theme-dark"));
    applyColorblindSettings();
    applyCustomFont();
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
        console.error("[Theme] Error in initTheme custom theme apply:", e);
    }
}

export function toggleThemeMode() {
    console.log("[Theme] Toggle theme button clicked! Current theme-dark before toggle:", document.body.classList.contains("theme-dark"));
    const isDark = document.body.classList.toggle("theme-dark");
    const newThemeStr = isDark ? "dark" : "light";
    safeSetItem("obsidian-theme", newThemeStr);
    console.log("[Theme] Toggled theme to:", newThemeStr, "| body classList has theme-dark:", document.body.classList.contains("theme-dark"));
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
    } catch (err) {
        console.error("[Theme] Error in click toggle custom theme apply:", err);
    }
}

export function bindThemeToggleButtons(root = document) {
    root.querySelectorAll("[data-action='toggle-theme']").forEach((button) => {
        if (button.dataset.themeToggleBound === "true") return;
        button.dataset.themeToggleBound = "true";
        button.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleThemeMode();
        });

        const parent = button.parentElement;
        if (parent && !parent.querySelector("[data-action='open-a11y-settings']")) {
            const label = t("config.cb_title", "Color Vision & Accessibility");
            const a11yBtn = document.createElement("button");
            a11yBtn.type = "button";
            // Strip the theme-toggle marker class so theme-only styling and i18n don't touch it.
            a11yBtn.className = button.className.replace(/theme-toggle-btn/, "").trim();
            a11yBtn.setAttribute("data-action", "open-a11y-settings");
            a11yBtn.setAttribute("title", label);
            a11yBtn.setAttribute("aria-label", label);
            const inlineStyle = button.getAttribute("style");
            if (inlineStyle) a11yBtn.setAttribute("style", inlineStyle);
            if (button.querySelector("svg")) {
                // Icon toggle: match it with an icon, plus a text label when the toggle has one
                // (full sidebar), so the two buttons look alike in every nav layout.
                a11yBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"></path></svg>`;
                const toggleText = button.querySelector("span");
                if (toggleText) {
                    const span = document.createElement("span");
                    span.className = toggleText.className;
                    span.setAttribute("data-i18n", "config.cb_title");
                    span.textContent = label;
                    a11yBtn.appendChild(span);
                }
            } else {
                // Text toggle (account dropdown): match it with a text label.
                a11yBtn.textContent = label;
            }
            a11yBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                openColorblindModal();
            });
            button.insertAdjacentElement("afterend", a11yBtn);
        }
    });
}

export function wireThemeToggle(root = document) {
    bindThemeToggleButtons(root);

    if (window._themeToggleDelegated) return;
    window._themeToggleDelegated = true;
    console.log("[Theme] Registered global click handler for [data-action='toggle-theme']");

    document.addEventListener("click", (e) => {
        const toggle = e.target.closest("[data-action='toggle-theme']");
        if (!toggle || toggle.dataset.themeToggleBound === "true") return;

        e.preventDefault();
        toggleThemeMode();
    });
}
