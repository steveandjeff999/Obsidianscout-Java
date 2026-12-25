# Plan: bring the site's recent AI features to the app

**Status: all four phases built (December 25, 2026), with option A (native screens, tools in a hidden web view). Not
committed. The engine was run in the real Windows web view with made-up data. Not tried yet: Android, iOS and macOS
devices, and voice scouting with a real microphone.** Two things listed under "Not included" were added later:

- **On-device models**, in the same hidden web view. A short-lived pass lets it download `/models/` files without a session.
- **App control**, the app's version of Live Web UI Control. App pages open in a pane next to the chat
  (`lib/services/screen_control.dart`, `lib/widgets/agent/screen_control_panel.dart`). The app reads them through the
  accessibility tree. It asks for permission, highlights each target, and asks before saving or deleting. Approving a draft
  always asks, and signing out is blocked.

The rest of this file is the plan as approved.

Site paths are relative to `Site/Obsidianscout-Java/src/main/`. App paths are relative to `App/Obsidianscout-Java-App/`.
"Move" here means the app gains these features; nothing is removed from the site.

## What is being ported

| Site change | Commit | In the app today |
|---|---|---|
| External AI provider and key settings (Gemini, OpenAI, Anthropic and others) | `7d9ee69c`, `bc2ee8b7` (Dec 17) | Missing |
| Agent chat, synced threads, tool calls, proposal drafts | `3f0ae796` (Dec 18) | "Open Assistant in browser" button only |
| Assistant Reviews (approve, reject, withdraw) | `3f0ae796` | Missing |
| Automations | `3f0ae796` | Missing |
| Assistant Features page | `3f0ae796` | Missing |
| Team AI settings for admins | `3f0ae796` | Missing |
| Grouped tools, to stay under the 64-tool limit | `aa8e4b1a` (Dec 18) | Comes with the engine |
| Voice scouting and the saved voice log | `29dda1b3` (Dec 18) | Missing |

**Existing bug this fixes:** `lib/services/fcm_helper.dart` treats any push type it doesn't know as chat, so tapping a
"proposal needs review" notification opens the general chat.

## Main decision: how the agent runs in the app

The server makes the model call (`POST /api/agent/turn/stream`), but the tools it asks for run in the **browser**:
about 90 tools in `static/js/ai/`. The app needs something to run them.

| Option | For | Against |
|---|---|---|
| **A. Native screens, site's tool engine in a hidden web view (recommended)** | Native look; one copy of the tools; site tool fixes reach the app without a release | Needs a bridge and a small site page; no Linux |
| B. Rewrite the tools in Dart | Works everywhere | Thousands of lines to port, then two copies to keep in step |
| C. Show the site's `/assistant` page in a web view | Least work | Needs its own sign-in; doesn't match the app; no Linux |

With option A, the engine makes its server calls through `Obsidianscout.request` or `fetch`. The app replaces both, so
calls go through `ApiService` with the signed-in account. **The session cookie never enters the web view.**

## Phases

Each phase can ship by itself. Phases 1, 2 and 4 don't depend on the web view.

### Phase 1: Settings, reviews and notifications

- **Settings:** in `settings_screen.dart`, add AI Assistant on/off, provider, model, key, Test and Remove, using
  `/api/local-ai/external`. The key is sent to the server and never stored or cached on the device.
- **Team AI settings** for admins, using `/api/agent/team-settings`.
- **Reviews screen:** Needs review, My drafts and History tabs, with a pending count, using `/api/agent/proposals`.
  - Approve sends the `fingerprint` of the preview the person saw, so a changed draft can't be approved by mistake.
  - Approve and reject need a connection and are never queued offline.
  - Refreshes live on the `agent-proposals` topic.
- **Native previews** for all seven views: `assignment_grid`, `ranked_list_diff`, `document`, `notification`,
  `field_table`, `schedule_timeline`, `checklist_diff`. An unknown view shows its summary and warnings, and approval is
  left to the site.
- **Push taps:** `agent_proposal` and `agent_proposal_decided` open that proposal; `agent_digest` opens Automations.

New files: `lib/models/agent_models.dart`, `lib/services/agent_service.dart`, `lib/screens/agent_review_screen.dart`,
`lib/widgets/agent/proposal_card.dart`, `lib/widgets/agent/proposal_preview.dart`.

**Done when:** a draft made on the site can be opened from a push, checked and approved in the app, and shows as applied
on both.

### Phase 2: Automations

- List, create, edit, delete, turn on or off, run now, dry run and run history, using `/api/agent/automations`.
- Triggers come from `/api/agent/automations/triggers`, so new ones appear without an app update.
- Show daily times in both event time and UTC. Make Approval and Autonomous modes clearly different, with Approval as the
  default.

New file: `lib/screens/automations_screen.dart`.

**Done when:** an automation created in the app matches one created on the site, and a dry run shows its log.

### Phase 3: Agent chat

1. **Prototype first, on Android, iOS, macOS and Windows.** Load the engine, run one read tool and one draft tool, stream
   a reply and cancel it. Check that it keeps running while hidden. **If a platform fails, it keeps the browser button**
   and we revisit the choice for that platform.
2. **Site:** add a small `assistant-engine.html` and `js/ai/app-engine.js` that expose load event, ask, cancel, and answer
   a question. Raise the server API level so the app knows the page exists.
3. **App bridge:** `lib/services/assistant_engine.dart`.
   - Accepts only relative `/api/` paths from an allowlist, and only from the server's own origin.
   - Blocks navigation away from the engine page.
   - Resets on account, team or server change.
4. **Chat screen:** replace `assistant_screen.dart` with streaming text, stop, status, suggestions, agent mode, and threads
   shared with the site through `/api/assistant/threads`.
5. **Results as native widgets:** tables, charts (`fl_chart`), documents (`SimpleMarkdown`) and Phase 1's proposal cards.
6. **Assistant Features screen:** built from `/api/agent/kinds`, with "Try it" opening the chat.

**Done when:** the same question gives the same tools and tables in the app and on the site, and a thread started on one
continues on the other.

### Phase 4: Voice scouting

- Off by default, set per device, on the **match** scouting form only, as on the site.
- Get a one-time token from `/api/local-ai/external/voice-token`, then stream 16 kHz mono audio to Gemini Live with
  `web_socket_channel`. This needs a Gemini key.
- Port the four voice actions: set fields, switch phase, ask a question, resolve a question. Apply the form's own limits
  and choices, and list open questions below the form.
- Add `voiceLog` when the entry is built, not to `_formData`, because the form drops keys that aren't in the config.
  Clear it only after a save.
- Leave `voiceLog` out of QR codes, where up to 300 lines won't fit. Keep it for uploads and offline saves.
- Show the voice log in entry details in `all_data_screen.dart`.
- Stop the microphone on leaving the screen, backgrounding the app, or resetting the form.
- Add a recording package (`record` is the likely choice; check streaming on each platform first) and microphone
  permission on Android, iOS and macOS.

**Done when:** speaking values fills the form, the entry saves online and offline, and the log appears on both.

## Applies to every phase

- **Registration:** add the three new screens after index 59 in `shell_screen_registry.dart`, plus the drawer, sidebar,
  pages list and search. Existing indexes stay the same. Update the screen count in `new_features_test.dart`.
- **Access:** follow the site: hide the screens when the `agent_proposals` flag is off. The server decides who can approve.
- **Older servers:** hide what the server doesn't support and keep the browser button.
- **Languages:** copy the site's `agent.*` and `ai.*` text into the app's `en`, `es`, `he` and `tr` files. Voice text is
  only in the site's English file so far, so it needs translating.
- **Appearance:** check light, dark and poster styles, phone and desktop widths, and Hebrew right-to-left.

## Not included in the first version

- **On-device models.** They need WebGPU, so the browser button stays for people who use them.
- **Live Web UI control.** It drives the site's pages in a frame. The app won't offer those tools, but it will support the
  assistant's clarifying questions (`ask_user`), which currently share that code. This needs a small change on the site.
- **Linux chat.** There is no web view there. Reviews and Automations still work.

## Testing

- **Unit:** model parsing with missing and unknown fields, bridge allowlist, voice field updates and limits, push routing.
- **Widget:** each preview, review actions by role, stale drafts, offline state.
- **Existing suites:** `flutter analyze` and `flutter test` in the app; the assistant JavaScript tests on the site.
- **On devices:** the web view, microphone and push taps, which automated tests can't cover.

## Risks

| Risk | Response |
|---|---|
| A hidden web view is paused on some platform | Prototype before building the chat screen |
| Loading all scouting data is slow on phones or weak links | Load only when the chat opens; reuse the app's cache; measure on a large event |
| A site change breaks the app's engine | Version the bridge messages and add a site test for them |
| Voice sends audio to Google | Off by default, with a clear notice and a visible recording state |

## Decisions needed

1. **Agent approach:** option A, as recommended?
2. **Order:** 1, 2, 3, 4 as written, or voice scouting sooner? Voice doesn't depend on Phases 2 or 3.
