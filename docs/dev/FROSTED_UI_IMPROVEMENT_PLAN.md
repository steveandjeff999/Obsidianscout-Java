# Frosted (default) UI improvement plan

Covers the "Default" interface style added in `251a32cc` (2026-12-23): `css/base/frosted.css`,
`js/components/frosted-select.js`, and the wiring in `boot-theme.js`, `layout/theme.js` and `settings.js`.

Paths are relative to `src/main/resources/static/`.

**How it was reviewed:** the code was read, and the landing page, dashboard, settings, teams, scout and
my-assignments pages were rendered against a stub API with little or no data. Pages full of real data
(tables, graphs, match planning) still need a look in Phase 0.

## Status: done (2026-12-24)

All phases are implemented. What differs from the plan below:

- **Accent:** used even less than proposed. Violet marks only keyboard focus and the current page in the
  sidebar. Links, tabs and buttons are monochrome. `frosted-ui.test.mjs` fails if it spreads.
- **Slow Connection Mode** does not switch blur off: blur costs GPU time, not bandwidth, and only floating layers
  use it now. The system "reduce transparency" setting turns it off instead.
- **Dialogs** are solid, so nothing inside them can be trapped by a blurred parent.
- **ARIA** behaviour of the dropdown was checked in a browser; only its key handling has automated tests.
- Still to do: a look at graphs, match planning and scouting forms with real event data.

## Direction

Keep the black and white identity, the rounded shapes and the light/dark pair. Change three things:

1. **Fix what is unreadable or inaccessible first.** Some of it is on the public landing page.
2. **Use glass only for things that float.** Cards become solid; menus, dialogs and toasts stay frosted.
3. **Bring back one accent colour**, the violet from the logo, for "selected", "focused" and "link" only.
   White currently means primary button, active tab, link and heading all at once.

## What is wrong today

| # | Problem | Evidence |
|---|---|---|
| 1 | White text on white buttons in dark mode | `--accent` became near-white, but about 50 rules still hardcode white text on it. Seen on "Get Started" and "Sign in to your team" (`index.html:211`, `:244`), the Retry button (`components/widgets.css:239`) and the active tab in `my-assignments.html:194` |
| 2 | Colour-vision settings are mostly ignored | `frosted.css` loads later with equal or higher specificity than the `cb-*` rules in `variables.css`. Protanopia, deuteranopia, tritanopia and safe-alliance colours have no effect. High contrast keeps its status colours but loses its alliance colours. All work in Default (Old) |
| 3 | Custom dropdowns are worse than native ones for keyboard and screen readers | No arrow keys, Home/End or type-ahead; the trigger has no accessible name; a `<label>` points at the hidden select; `aria-expanded` stays `true` after picking an option. There are 201 selects across the HTML pages |
| 4 | Blur costs a lot and shows little | 32 blurred layers on the settings page, over a nearly flat background. Not reduced for Slow Connection Mode or low-end devices |
| 5 | Blur on cards breaks overlays | `backdrop-filter` makes a card the container for `position: fixed` children: a full-screen overlay inside the settings card measured 878x3341 instead of 1440x900. It also forces the `has-open-select` z-index workarounds |
| 6 | Page titles are boxed again | `design.css` makes the title card a plain header; frosted restores the box, pushing content down, most noticeably on phones |
| 7 | Mixed shapes | Square hero buttons beside pill buttons on the dashboard; a bordered input inside a bordered box in the sidebar search |
| 8 | Full width is only half applied | The settings card is still capped at 880px and left-aligned, leaving a large empty area |
| 9 | Missing translations | The six new `config.*` keys exist only in `en.json`, not `es`, `he` or `tr`. The "Appearance & UI" heading has no key |

## Phase 0: Baseline

- Capture dark, light and mobile screenshots of the main pages with real event data.
- Add any new defects to the table above.

## Phase 1: Fix the breakage (ship first)

- Replace hardcoded white with `var(--on-primary)` wherever the background is `--accent`, `--accent-2`,
  `--accent-3` or `--primary`, in CSS, inline page styles and JS templates.
- Check each result in Default (Old) and the poster styles, since the rules are shared.
- In `index.html`, stop hardcoding and toggling `theme-default` while frosted is active.
- Re-declare the colour-vision overrides so they win over frosted in both themes, and over "page colors off".
- Add the missing translations.

**Done when:** no accent-filled control has text below 4.5:1 contrast, and each colour-vision profile gives
the same status and alliance colours in frosted as in Default (Old).

## Phase 2: Dropdowns

- Use the native `<select>` on touch devices, where the system picker is faster for scouts.
- On desktop, keep the custom menu and add arrow keys, Home/End, Enter/Space, Escape, Tab and type-ahead.
- Name the trigger from its `<label>`, make label clicks focus it, and keep `aria-expanded` correct.
- Render the open menu in one layer on `<body>` so cards cannot clip it, then delete the
  `has-open-select` rules.
- Add a search box for long lists such as teams and matches.

**Done when:** every dropdown on Settings and Scout can be used without a mouse.

## Phase 3: Visual refinement

- **Surfaces:** solid cards with three clear levels (page, card, raised). Blur only on the dropdown menu,
  command palette, dialogs and toasts, and on nothing in Slow Connection Mode.
- **Sheen:** remove the diagonal gradient from cards and inputs; keep the thin top highlight.
- **Accent:** violet for the active sidebar item, selected tabs, focus ring and links. Primary buttons stay
  white on dark and black on light. Team themes from the theme editor still override it.
- **Headers:** unbox page titles, with the actions on the same row.
- **Shapes:** one button shape, one input radius, one card radius, all from tokens.
- **Sidebar:** single-border search field.
- **Width:** full width for tables, graphs and dashboards; a centred readable column for settings and forms.
- **Phones:** tighter card padding so the first action or field sits higher.

**Done when:** the Phase 0 pages have been compared before and after, in dark, light and mobile.

## Phase 4: Keep it from regressing

- Test that fails when a rule pairs an accent background with hardcoded white text.
- Test that colour-vision overrides win in every interface style.
- Keyboard and ARIA tests for the dropdown.
- Run the JS tests in CI. `theme-mode.test.mjs` passes today and catches none of the problems above.

## Order

Phase 1 is independent and should ship alone. Phase 2 and Phase 3 both edit `frosted.css`, so do them in
sequence. Write each Phase 4 test alongside the fix it protects.

## Decision needed

**Accent colour.** Recommended: violet for selected, focused and link states only. The alternative is to stay
strictly black and white, which then needs another cue for "selected", such as an underline or a side bar.

## Out of scope

Poster styles, Default (Old), and the behaviour of the command palette, next-match toast and team hover card.
