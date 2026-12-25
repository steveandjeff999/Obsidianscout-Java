# Plan: debug file with a user's team and user settings

**Status: all three phases are built for the website and the app (December 24, 2026).**

- Server: `admin/DebugConfigService.kt`, routes in `routes/SelectedFeatureRoutes.kt`, server API level 6.
- Website: `js/components/debug-config.js` (download, Settings) and `js/components/debug-import.js` (loader, Data Sharing).
- App: `lib/services/debug_config_service.dart` and `lib/widgets/debug_config_card.dart`, on the same two pages.
- A new team setting, browser storage key or app preference must be put on an "include" or "leave out" list in those
  files. Tests fail until it is.
- Scouting forms can carry their own API keys (`tba_key`, `first_username`, `first_key`), so those are removed from forms.

Site paths are relative to `Site/Obsidianscout-Java/src/main/`. App paths are relative to `App/Obsidianscout-Java-App/`.

## Goal

A user with a problem you can't reproduce presses **Download debug file** in Settings and sends you the file. You load
it into a test team and see the same setup they have.

The file holds settings only: no scouting entries, chat, photos of robots, or logs. It is separate from **Export my
data**, which is a personal data zip and contains none of the team's setup.

## Where each part comes from

| Part of the file | From the website | From the app |
|---|---|---|
| `team` | Server | Server (saved copy if offline) |
| `user` (settings saved to the account) | Server | Server (saved copy if offline) |
| `device` (settings saved on the device) | That browser's `localStorage` | That device's `SharedPreferences` |
| `client` (versions, screen, platform) | Browser | App |

The site and app store device settings separately, under different names, so a file describes **only the place it was
downloaded from**. If the problem is in the app, the user must download it from the app. The card says this.

## What goes in the file

One readable JSON file, such as `obsidianscout-debug-app-5454-20261224-1530.json`:

```json
{
  "format": "obsidianscout-debug",
  "formatVersion": 1,
  "source": "web | app",
  "createdAt": "...",
  "server": { "version": "", "apiLevel": 6, "features": [] },
  "team":   { "number": 0, "program": "FRC", "settings": {}, "effective": {}, "configs": {}, "gamepadProfiles": [] },
  "user":   { "username": "", "role": "", "preferences": {} },
  "device": { "settings": {}, "unlistedKeys": [] },
  "client": {},
  "problems": []
}
```

**Team**
- The team's own settings: event, timezone, stat sources, recency weighting, page access per role, themes, switches.
- The settings **in effect**, because an active alliance can replace the event.
- Match, pit and qualitative forms in effect, each marked `team`, `alliance` or `default`. If an alliance form is in
  use, the team's own form is included too.
- Images placed on canvas forms, up to 10 MB in total. The form only stores a link to your server, so they'd be missing
  on a test server. Any that don't fit are listed in `problems`.
- Controller profiles.
- Team AI provider and model.

**User**
- Username, role, custom pages (for a custom role), notification choice, bug report choice, AI and extra-tools switches,
  tour progress, pinned pages, Slack notification choice, own AI provider and model.

**Device**

| Setting | Website key | App key |
|---|---|---|
| Theme | `obsidian-theme` | `obsidianscout_theme_mode` |
| Interface style | `obsidian-ui-style` | `obsidianscout_ui_style` |
| Page colors | `obsidianscout:enable_page_colors` | `obsidianscout_enable_page_colors` |
| Font | `obsidian-font-preset`, `obsidian-custom-font` | `obsidianscout_font_preset`, `obsidianscout_custom_font_name` |
| Color vision | `obsidian-cb-profile`, `obsidian-cb-alliances`, `obsidian-cb-patterns` | `obsidianscout_color_vision_profile`, `obsidianscout_safe_alliance_colors`, `obsidianscout_show_cb_patterns` |
| Language | `obsidianscout:lang` | `obsidianscout_locale` |
| Low bandwidth | `obsidianscout:low_bandwidth_mode` | `obsidianscout_low_bandwidth_mode` |
| Form style | `obsidian-scout-form-style` | `scout_form_style` |
| Review before submit | `obsidianscout:review_before_submit` | `obsidianscout_review_before_submit` |
| Keep screen on | `obsidianscout:keep_screen_on` | `obsidianscout_keep_screen_on_scouting` |
| Auto-advance assignments | `obsidianscout:auto_advance_assignments` | `obsidianscout_auto_advance_assignments` |
| Next match pop-up | `obsidianscout:next_match_toast` | `obsidianscout_next_match_toast` |
| QR code size | `obsidianscout:qr_max_chunk_size` | `obsidianscout:qr_max_chunk_size` |
| Controller | `obsidian_gamepad_profiles_v1`, `obsidian_gamepad_active_id_v1` | `obsidian_gamepad_all_profiles_v1`, `obsidian_gamepad_active_profile_v1` |
| Only on one side | menu layout, haptics, team name display, tutorial mode, local AI tier and CPU mode, voice scouting, agent mode, saved table views | phone or desktop layout, desktop tabs, team theme on/off, request timeout, server address |

`client` adds app or browser version, operating system, screen size, online state, and the **number** of unsent entries
(not their contents).

## What never goes in the file

- Passwords, session cookies, sign-in tokens, passkeys, the team secret key, push and widget tokens, device ID.
- API keys and the FIRST username. The file says only whether each one is set: `team`, `shared`, `alliance` or `none`.
  `/api/settings` hides the keys but **does** return the team's FIRST username, so its response can't be copied as is.
- AI and Slack keys, including the shortened key hints.
- Email address, profile picture, the member list, and other members' custom pages. Many users are students.
- Sign-in details inside a custom Statbotics or Match 13 address.

Both clients copy from a **list of allowed keys**, never "everything except secrets", so a new secret can't slip in
later. The app never reads secure storage. Keys not on the list are reported by name only, with event keys and IDs
removed, which shows you when the list needs updating.

## Who can download it

Any signed-in user. They can already see these settings and forms through the site, apart from the new source labels.
Extra details follow existing access:

- Pit groups and assignment shifts need access to the Assignments page. Member IDs become `member-1`, `member-2`.
- Public data visitors can't download it.

## Phases

### Phase 1: Server and website

1. **`kotlin/com/obsidianscout/admin/DebugConfigService.kt` (new):** builds the `server`, `team` and `user` parts with its
   own data classes, not by serializing `ApiSettings`, which holds the real keys.
   - Own settings: `SettingsService.getSettingsRaw`. In effect: `AllianceService.getEffectiveSettings`.
   - Add a helper in `ConfigService` that reports where a form came from. `getConfigJson` returns only the form.
2. **`GET /api/user/debug-config`** in `routes/SelectedFeatureRoutes.kt`: signed-in, not public view, `no-store`, with a
   small rate limit. It is a quick read, so it doesn't need the background job Export my data uses.
3. Raise `ApiCompat.API_LEVEL` to 6 so the app can tell the server supports it. Leave `MIN_APP_API_LEVEL` alone.
4. **`static/js/components/debug-config.js` (new):** holds the allowed keys, adds `device` and `client`, saves the file.
5. A card in `static/config.html` under Export my data, with a short list of what is and isn't included.
6. Add the script to `sw.js`, text to all four `i18n` files, and the route to `openapi.json` and
   `MOBILE_API_SERVER_DOCS.md`.

If the server can't be reached, the file is still made with the device part, and `problems` says what's missing.

**Done when:** a scout and an admin can each download a file, and a search of it finds none of the secrets above.

### Phase 2: App

1. **`lib/services/debug_config_service.dart` (new):** gets the server part with `ApiService.requestJson`, then adds
   `device` from `SharedPreferences` using the app's own list.
2. **Offline:** use the saved copies (`cache_settings`, `cache_config`, `cache_pit_config`, `cache_qual_config`), remove
   the FIRST username, and mark the part `"from": "app-cache"`. This matters because many app problems happen at events
   with no connection.
3. **`lib/widgets/debug_config_card.dart` (new)** in `settings_screen.dart` under `UserExportCard`. It saves through
   `downloadOrSaveBytes`, which already handles Android, iOS and desktop, and shows where the file went.
4. On servers below API level 6, build the file from the saved copies in the same way.

**Done when:** it works on Android, iOS and Windows, online and in airplane mode.

### Phase 3: Loading a file (recommended)

Without this you would re-enter everything by hand, and page access, themes and forms are slow to copy.

1. **`POST /api/admin/debug-config/import`**, superadmin only, with a **Load debug file** card on `backup.html`.
2. Show a preview first: team, role, versions, event, form names, and anything that differs from your server.
3. Load into a test team number **you choose**. Refuse team 0, a team in an active alliance, and a team that already has
   users or entries, unless it was made by an earlier debug import.
4. Write through the existing `updateSettings`, `updateConfig`, `updatePitConfig`, `updateQualitativeConfig` and
   `saveProfile`, so the normal checks run. The settings and forms **in effect** become the test team's own.
5. Create a test user with the same role and preferences. You set the password.
6. Always change these on the test team: public data off, registration locked, assignment reminders off.
7. Never applied, only listed: API keys (add your own or use shared keys), feature flags that differ, server version,
   and alliance membership.
8. **Apply device settings:** for a website file, a button sets the allowed keys in your browser and keeps a copy of your
   own so you can undo it. For an app file, a superadmin-only button in the app does the same.

Treat the file as untrusted, since anyone can edit it: limit its size, check `formatVersion`, ignore unknown keys, and
rely on the existing form checks.

**Done when:** a file from a customized team loads into a test team, and a new file from that team matches the first
apart from the items in steps 6 and 7.

## Tests

- **Secrets (server):** fill every secret field with a marker value, build the file as each role, and fail if any marker
  appears.
- **New settings:** fail when a field is added to `ApiSettings` until someone marks it included or left out.
  `UserDataExportService` already does this for tables.
- **New device keys:** a test on each side scans the code for setting keys and fails on one not marked included or left
  out.
- **Alliance:** the file shows both the team's own event and form and the alliance's.
- **App:** offline file, older server, and no secure storage values in the output.
- **Import:** refused for non-superadmins, team 0 and teams in use; broken and oversized files are rejected.

## Limits

- It copies settings, not data. A problem caused by one particular entry or match still needs that data.
- The user must be signed in. Someone who can't sign in can't make the file.
- Old values aren't included, so a setting changed after the problem started will show its new value.

## Order and decisions

Build in order: phase 1, 2, 3. Phases 1 and 2 are enough to start collecting files.

1. **Include phase 3?** Recommended.
2. **Whose user settings?** Planned: only the person who downloads the file. Including every member would expose other
   people's details, so an affected scout should send their own file.
3. **Username and team number?** Planned: included, so you can match the file to the person who reported the problem.
