# Frontend architecture and componentization

This document is the handoff for browser refactors: where modules live, the non-obvious seams that
protect terrarium data, and the tests that guard them. Historical componentization evidence lives
in the [Fat Suit tracker](fat-suit/project-fat-suit.md); [EX-01's retained contract](features/retained-frontend.md) supersedes retired source-map entries below.

`public/app.js` is the bootstrap/orchestrator; feature logic belongs under `public/app/features/*`
and pure logic under `public/app/domain/*`. Every `call('NAME')`, dependency, and action must be
registered on `appContext` or resolved by `callWindowUi`; every inline handler must be bridged to
`window`. Missing registration is a silent runtime no-op, guarded by
`tests/frontend/seam-registration-contract.vitest.js` and
`tests/frontend/global-bridge-contract.vitest.js`.

## Current loading model

The dashboard now serves a native ES-module browser UI directly from `public/`:

```html
<script src="/vendor/chart.umd.min.js"></script>
<script type="module" src="app.js"></script>
```

`public/app.js` is the live runtime module. It imports `public/components.js`,
`public/app/app-state.js`, `public/app/core/events.js`,
`public/app/core/browser-compatibility.js`, and the extracted
`public/app/domain/*`, `public/app/features/*`, and
`public/app/features/core/*` modules with browser-valid relative paths. Express
still serves these files from `public/` with no-store app-shell headers, so
native ESM works without a bundler or asset manifest.

The old CommonJS/Jest delegation seam is gone. Browser code, Vitest, and the
Vite build use the same ES-module implementations; there are no separate inline
fallback copies in `public/app.js` for helpers that live under `public/app/`.
`public/app/module-entry.js` remains only as a secondary import-graph smoke for
extracted modules, while `npm run build:frontend` builds the real `public/app.js`
entry.

CSS follows the same single-served-asset constraint: `public/index.html` still
loads only `index.css`, but `public/index.css` is generated from contiguous,
numeric-prefixed partials under `public/css/`. `scripts/build-css.js` discovers
`*.css` partials, concatenates them in numeric prefix order, and minifies the result
with the pinned Lightning CSS version before Vite runs. Keep `public/index.css`
committed for the static server/Docker path, and use the Jest CSS drift guard to
catch any divergence between the committed generated bundle and the source partials.

`public/index.html` itself follows the same generated-from-partials pattern:
the committed document is assembled byte-for-byte from contiguous,
numeric-prefixed fragments under `public/html/` by `scripts/build-html.js`,
which runs before the CSS build in `npm run build:frontend`. Edit the partials,
never `public/index.html` directly — the Jest HTML drift guard
(`tests/html-build-drift.test.js`) rebuilds the committed file from source and
fails on any divergence, and the build itself refuses to run if a partial is
missing its numeric prefix, shares a prefix with another partial, or leaves a
gap in the sequence. The brand generator keeps compact markup between the splash's marker comments
in sync with `lib/generated/gaia-inline-mark.js`; see the [Gaia identity contract](features/auth.md#gaia-identity-assets).

## Source map

| Area | Files | Responsibility |
| --- | --- | --- |
| Core events | `public/app/core/events.js`, `public/app/core/module-smoke.js` | ES-module delegated `data-action` router and low-level compatibility action installer, plus the smoke helper. |
| Shared app state | `public/app/app-state.js` | Owns the mutable app-state bag (active terrarium, caches, dirty flags, chart instances, modal/lightbox state) and creates the `ctx = { state, deps, actions }` object passed into stateful feature modules. |
| Browser compatibility lifecycle | `public/app/core/browser-compatibility.js` | Feature-module proof of the lifecycle convention: `init(ctx)` installs explicit inline-handler globals from `ctx.actions`, while `installScopedFetch(ctx, window)` uses `ctx.state` and `ctx.deps` to preserve terrarium-aware fetch scoping. |
| Domain helpers | `public/app/domain/*.js` | Pure logic shared across features: temperature conversion, environment target normalization, schedule parsing, sensor assignment data shaping and least-permissive V10 capability/request parsing, chart options, target bands, safety language. |
| Feature modules | `public/app/features/*.js`, `public/app/features/{report,observations,uploads,trends,settings,residents}/*.js` | Feature-specific helpers plus stateful `init(ctx)`/`bind(ctx)`/`render(ctx, data)` modules. Report, observation timeline, uploads/gallery, trends/chart orchestration, Settings forms/subpages, Residents & Care, and the split sensor lifecycle/summary/Purpose flow live in their feature folders; pure helpers remain alongside them for focused Vitest coverage. |
| Core feature helpers | `public/app/features/core/*.js` | Boot-adjacent pure helpers: tab/URL state, timelapse URL/meta helpers, onboarding validation, lightbox state, focus-trap decisions. |
| Runtime shell | `public/app.js` | Native ES-module bootstrap/orchestrator: imports feature modules, populates `ctx.deps`/`ctx.actions`, calls feature lifecycle hooks, installs terrarium-scoped fetch, and bridges compatibility globals for existing inline handlers. |
| Shared components | `public/components.js` | ES-module design-system helpers for modals, empty/error states, and system dialogs; also installs `window.TerrariumUI`/legacy helper globals for compatibility. |

## CSS source map

| Order | Partial | Responsibility |
| --- | --- | --- |
| 1 | `public/css/01-tokens-reset-base.css` | Design tokens, reset, global base, focus defaults. |
| 2 | `public/css/02-ambient-background.css` | Dynamic ambient background, canopy, sunbeam, and animation layers. |
| 3 | `public/css/03-cards-header.css` | Typography, glass cards, header, terrarium switcher, and page banners. |
| 4 | `public/css/04-layout-sidebar-controls.css` | Main layout, sidebar sections, buttons, compact controls, upload drop zone (the retired Oracle provider settings are gone). |
| 5 | `public/css/05-tabs-report.css` | Tab shells, sidebar navigation, and report-view basics. |
| 6 | `public/css/06-observations-timeline.css` | Raw camera/upload images, capture-time captions and manual-note cards; no detection overlays. |
| 7 | `public/css/07-uploads-gallery.css` | Timeline upload drop zone and upload controls; no sighting feedback. |
| 8 | `public/css/08-overlays-toast-sighting.css` | Lightbox, system dialogs, toasts and spinners; historical filename does not imply last-sighting UI. |
| 9 | `public/css/09-trends.css` | Trends charts, sensor telemetry cards, and trend style-guide samples. |
| 10 | `public/css/10-settings-layout-forms.css` | Settings shell, subpage nav, form primitives, and basic controls. |
| 11 | `public/css/11-settings-residents-care.css` | Resident roster, care profiles, reconciliation, schedules, and compact Settings actions. |
| 12 | `public/css/12-report-workspace.css` | [Deterministic Reports](features/reports-workspace.md) controls, summary cards, evidence tables and disclosures. |
| 13 | `public/css/13-reports-editing-themes.css` | Report workspace/archive layout, editing controls, multi-terrarium theming, responsive overrides. |
| 14 | `public/css/14-onboarding.css` | Onboarding wizard and demo callout. |
| 15 | `public/css/15-modals-utilities.css` | Large content modal shell, file-upload utilities, responsive wizard utilities, and diagnostics. |
| 16 | `public/css/16-style-guide.css` | Static `/style-guide` presentation helpers. |
| 17 | `public/css/17-oracle-settings-responsive.css` | Optional Gemini review and setup styles; historical filename, not the retired Oracle provider UI. |
| 18 | `public/css/18-mind-eye.css` | Reserved cascade slot; the retired automated image review (Mind Eye) styles were removed in EX-01. |
| 19 | `public/css/19-evergreen-legacy-profile.css` | Archived-resident legacy profile and protected export/restore flows. |
| 20–24 | `public/css/20-sensor-assignment.css`, `public/css/21-sensor-technical-details.css`, `public/css/22-overview-timeline.css`, `public/css/23-resident-weights.css`, `public/css/24-settings-support.css` | Sensor assignment/technical details, retained Overview/Timeline, resident weights, and settings setup/validation, restore, and account-management support. |

When changing styles, edit the relevant partial and run `npm run build:frontend` so the committed
`public/index.css` stays in sync. Do not add imports or links; the browser must load one stylesheet.

## HTML source map

| Order | Partial | Responsibility |
| --- | --- | --- |
| 1 | `public/html/01-doctype-head.html` | Doctype and `<head>`: charset/viewport/color-scheme meta, title, preconnects, and the `index.css` stylesheet link. |
| 2 | `public/html/02-body-loading-splash.html` | `<body>` open, the critical first-paint loading splash, and its inline fail-safe script. |
| 3 | `public/html/03-ambient-header.html` | Ambient background decor layers and the app `<header>`. |
| 4 | `public/html/04-banners-sidebar-nav.html` | Demo ribbon, `<main>`/`<aside>` open, branding, and tab navigation. |
| 5 | `public/html/05-sidebar-panels.html` | Closes the sidebar `<aside>` (last-sighting and Data Report panels moved into the Reports tab). |
| 6 | `public/html/06-tab-report.html` | Main content/tab-contents open, fleet Overview and the on-demand deterministic Reports workspace. |
| 7 | `public/html/07-tab-observations-uploads.html` | Observations and Uploads tab panes. |
| 8 | `public/html/08-tab-trends.html` | Trends tab pane. |
| 9 | `public/html/09-tab-settings-shell-setup-dashboard.html` | Settings tab open, settings shell, setup validation, and dashboard configuration subpage. |
| 10 | `public/html/10-tab-settings-system-engine-oracle.html` | Optional Gemini review setup, key/model/test and enablement controls; historical filename, not Oracle routing. |
| 11 | `public/html/11-tab-settings-sensors-sighting-timelapse.html` | Sensor assignment and timelapse configuration; historical filename does not imply sighting detection. |
| 12 | `public/html/12-tab-settings-residents-hardware-camera-soil.html` | Settings form open, residents, care profiles, hardware, camera setup, and soil subpages. |
| 13 | `public/html/13-tab-settings-environment-schedules-crew.html` | Environment targets, lighting, water cycles, fans, cleanup crew, plant inventory, general instructions, and save/export actions; closes the settings form. |
| 14 | `public/html/14-tab-settings-data-protection-support-manage.html` | Data protection, support & diagnostics, and manage-terrariums subpages; closes the settings container and tab pane. |
| 15 | `public/html/15-overlays-lightbox-photo-picker.html` | Closes `<main>`; version footer; lightbox/photo-picker modals and toast. |
| 16 | `public/html/16-onboarding-wizard-scripts-close.html` | Onboarding wizard modal, closing `<script>` tags, and the closing `</body></html>`. |

Partials are HTML fragments, not standalone documents — several intentionally
open or close tags across a partial boundary (for example, `<aside>` opens in
partial 4 and closes in partial 5). `npm run lint:html` keeps its recursive
`public/**/*.html` scope for complete documents, while `.htmlvalidateignore`
excludes only the `public/html/` source-fragment directory.

## Module dependency sketch

```mermaid
graph TD
  Index[public/index.html] --> Chart[Local pinned Chart.js]
  Index --> App[public/app.js native ESM]
  App --> Components[public/components.js ESM]
  App --> AppState[public/app/app-state.js ESM]
  App --> Events[public/app/core/events.js ESM]
  App --> BrowserCompat[public/app/core/browser-compatibility.js ESM]
  App --> Domain[public/app/domain/* ESM]
  App --> Features[public/app/features/* ESM]
  App --> CoreFeatures[public/app/features/core/* ESM]
  ModuleEntry[public/app/module-entry.js smoke] --> Domain
  ModuleEntry --> AppState
  ModuleEntry --> BrowserCompat
  ModuleEntry --> Features
  ModuleEntry --> CoreFeatures
  Vitest[tests/frontend/*.vitest.js] --> App
  Vitest --> Components
  Vitest --> Domain
  Vitest --> Features
  Vitest --> CoreFeatures
  Jest[npm test] --> Backend[server/routes/lib non-frontend]
```

The important point: **production browser runtime and frontend tests now share
one ES-module implementation**. Jest no longer imports frontend files; frontend
browser/jsdom coverage lives in Vitest.

## Non-obvious connections to preserve

### Terrarium-aware fetch scoping

`public/app.js` creates `appContext = createAppContext({ state: appState })`,
sets `appContext.deps.apiPathForTerrarium`, then calls
`installScopedFetch(appContext, window)` so bare `/api/*` string calls receive
`?terrarium=<activeTerrarium>`. This remains a data-integrity guardrail:
removing or partially replacing it can write settings, observations, feedback,
or baseline data to the wrong enclosure.

Rules:

- Keep the global wrapper until every bare app fetch has been migrated to a single API client.
- Preserve the current exclusions: non-string/absolute inputs pass through,
  `/api/terrariums*`, `/api/backup/*`, `/api/demo`, `/api/demo/*`, already scoped
  URLs, and missing active terrarium are not rewritten.
- Keep `tests/frontend/fetch-scope-contract.vitest.js` green before changing the
  wrapper or extracting an API client.

### Native module runtime and tests

All frontend helpers under `public/app/`, `public/components.js`, and
`public/app.js` are ES modules. When changing extracted helpers:

- Update the module under `public/app/` and import it from `public/app.js` if the runtime needs it.
- Keep browser compatibility exports explicit; top-level declarations in ES modules are not implicit `window` globals.
- Put frontend jsdom coverage in `tests/frontend/*.vitest.js`; do not add new Jest `require()` tests for frontend files.

### Shared state and lifecycle module convention

Stateful feature modules should accept one context object instead of capturing
their own mutable singletons or threading long argument lists:

```js
export function init(ctx) {}
export function bind(ctx) {}
export function render(ctx, data) {}
```

The context shape is `{ state, deps, actions }`. `state` is the shared
`appState` object from `public/app/app-state.js`; `deps` contains imported
helpers or environment-specific services the module needs; and `actions`
contains app callbacks that must remain owned by the shell. Modules may expose a
smaller API when they only need one lifecycle step (for example
`browser-compatibility.js` exports `init(ctx)` and `installScopedFetch(ctx,
window)`), but they must receive the context explicitly and avoid duplicating
app state.

Feature controls follow explicit ownership and frozen port contracts. Central
`event-listeners.js` retains only shell routing (date, tabs, popstate, lightbox
trap). Feature controls (timelapse, caretaker, settings, terrarium, onboarding,
backup, residents) own their DOM events and validate frozen ports at init via
`requirePorts()`. Extracted Settings, Residents, and control lifecycle contracts
are detailed in the [retained frontend contract](features/retained-frontend.md#settings-and-residents-lifecycle-state).
`public/app.js` coordinates composition-root binding via `bindAppControls(ctx)`,
with moved event listeners scoped to the abort signal while module contexts remain.

### Inline handler migration

The app is moving from inline `onclick=""` strings toward delegated `data-action` listeners. Current rules:

- Migrate inline handlers only for the surface being touched.
- Keep compatibility globals until all call sites are removed.
- Settings repeaters still generate/static inline handlers. `addLightsRow`,
  `addDescRow`, `addMistRow`, `removeSensorProbe`, and
  `toggleCardDetectionOverlay` are bridged via `appContext.actions` so
  `browser-compatibility.js` installs the required `window.*` functions.
- Keep `tests/frontend/global-bridge-contract.vitest.js` green; it enumerates generated/static inline `on*=` handlers and `components.js` globals and verifies every required bridge exists on `window`.
- Use one delegated listener per stable container where possible; generated cards/report sections are often rebuilt with `innerHTML`.
- Treat destructive actions (`delete`, `reanalyze`, sensor history purge) as data-integrity-sensitive and keep confirmation/error behavior unchanged.

DOM orchestration and feature modules import `createActionRouter()` from `public/app/core/events.js` directly. `events.js` also installs `window.TerrariumEvents` for temporary compatibility, but new code should use imports rather than relying on script-tag order.

### Sensor history identity

Sensor history is keyed by `(terrarium, label)`, not by multiplexer channel. The frontend sensor assignment module must keep these invariants:

- History reuse warnings compare normalized `(terrarium, label)` pairs.
- Unchanged channel assignments do not warn.
- Reusing a label merges with canonical history; a separate series requires a new label, and assignment saves never purge history.

### Chart and target semantics

Chart target bands are keeper-reviewed target ranges, not diagnoses or "normal" ranges. Basking targets are secondary context and must not flatten the telemetry axis. Missing data must remain visible; do not connect across true gaps without explicit design.

Environment Targets use day/night symmetry for both temperature and humidity:

- `temperature_day`, `temperature_night`, optional `temperature_basking`
- `humidity_day`, optional `humidity_night`
- legacy `humidity` remains accepted as a day/default compatibility alias

Trend helpers split day/night target context only when the selected range has enough timing context (currently the 24h view). Longer ranges should avoid implying a single aggregate bucket can be both day and night.

### Settings dirty state

`public/app/domain/dirty-tracking.js` owns pure Settings snapshot comparison; `features/settings/state.js` owns snapshots and discard confirmation. Feature providers describe semantic drafts, not presentation state. The named unload registry coordinates native protection; the shell owns navigation and context wiring. See the [dirty-state contract](features/dirty-state.md) for normalization, hydration, independent-operation protection and privacy-safe attribution.

### URL Query Parameter State Contract

See the [URL Query Parameter State Contract](features/url-state.md) for parameter definitions and synchronization lifecycles.

## Testing and coverage

| Command | Purpose |
| --- | --- |
| `npm run build:frontend` | Checks committed Gaia brand derivatives, rebuilds `public/index.html` from ordered HTML partials, rebuilds `public/index.css` from ordered CSS partials, then runs the Vite build of the real native-module app entry (`public/app.js`) and its imports. |
| `npm run test:smoke` | Playwright dashboard smoke: boots the real server, loads the browser app, checks critical tabs, and fails on console/page errors. This is the behavior-preservation gate for frontend runtime flips. |
| `npm run test:arcadia:browser` | Authenticated populated-dashboard Playwright journey: provisions Arcadia on empty mounts, checks every showcase surface, persists a sandbox mutation, resets it, and blocks non-local browser requests. |
| `npm run test:arcadia:visual` | Populated desktop/mobile baselines; all three visuals block. The [candidate policy](agent/validation-evidence.md) uses explicit prepared browsers and CI=1 to prevent server reuse; integration remains under review. |
| `npm run test:browser:pre-push` | Focused one-worker browser/visual convenience command; the hook requires the exact full gate, not this subset alone. |
| `npm run test:coverage:frontend` | Vitest/jsdom coverage for frontend ES modules, `public/components.js`, and the migrated `public-app` behavior tests under `tests/frontend/*.vitest.js`. |
| `npm test` | Jest backend/non-frontend gate; frontend ESM files are not collected by Jest. |
| `npm run test:coverage:python` | Production sensor Python coverage gate; excludes `sensors/test_sensors.py`. |
| `npm run check:design` | Design drift guard. `public/*.js \| html`, `public/app/**/*.js`, `vite.config.mjs`, and `vitest.config.mjs` are design-affecting surfaces. |
| `npm run check:size` | File-size ratchet for large code files, including the shrinking `public/app.js` module shell. |
| `npm run check:deadcode` | Blocking knip ratchet. Existing CommonJS namespace-access false positives are grandfathered in `.knip-baseline.json`; new findings fail. |
| `npm run test:visual` | Playwright style-guide visual smoke; useful, but it does not cover the full app UI. |

## Reusability guidelines

Prefer these homes:

- `core/`: generic helpers with no terrarium domain assumptions.
- `domain/`: pure terrarium/app domain logic reusable across multiple features.
- `features/`: feature-specific view models or transforms that should not become generic prematurely.
- `features/core/`: boot-adjacent helpers that are reusable but still tied to app shell behavior.

Before adding a helper, ask:

1. Is this pure data logic, DOM rendering, API orchestration, or state mutation?
2. Does another feature already need it?
3. Does it depend on mutable app state? If yes, pass state in explicitly or keep it in `app.js` for now.
4. Does it duplicate `components.js` or another extracted module?
5. Would extracting it make a data-destructive path harder to reason about?

Avoid moving code just to move it. A module with hidden global state is still a monolith; it is just harder to debug.

## Remaining refactor direction

The Phase 2 flip established the native-ESM runtime and deleted the CommonJS seam/fallback duplication for extracted helpers. Phase 6 B0 added the shared `appState`/`ctx` lifecycle seam and proved it with the browser-compatibility module. Future cleanup should focus on:

- Moving more generated action surfaces from inline `onclick` strings to delegated `data-action` handlers, then removing the temporary compatibility globals.
- Reconciling duplicate HTML escaping helpers between `components.js` and app modules.
- Moving DOM-heavy feature code into `init(ctx)` / `bind(ctx)` / `render(ctx, data)` modules without adding hidden per-module state.
- Extracting additional DOM-heavy rendering/orchestration from `public/app.js` only when it can stay behavior-preserving and covered by Vitest/smoke tests.
- Introducing a single terrarium-aware API client only when all bare fetch call sites are ready for atomic migration.
- Continuing to shrink `public/app.js` toward a thinner app shell without weakening the smoke-test behavior gate.
