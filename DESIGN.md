# Gaia Terrarium Tracker Design Guide

The [retained interface](docs/features/retained-frontend.md) defines Settings, clocks, drafts and care actions. [Overview and Timeline](docs/features/overview-timeline.md#ui-design-and-interaction) owns cohorts, metadata and enclosure themes; [Reports](docs/features/reports-workspace.md) owns enclosure-bound saved summaries, qualified comparisons, cumulative progress and complete Markdown downloads. [Selective backup](docs/features/blue-whale-selective-backup.md) uses native choices and staged-byte confirmation; [sensor recovery](docs/features/blue-whale-bw07-recovery.md#53-user-interface-and-dormant-status-notice) names installation scope and dormant counts, never browser activation. Preserve forest/glass design, unavailable states and accessibility.

## Philosophy

Gaia Terrarium Tracker should feel like a calm monitoring station for living enclosures: dark forest glass, soft natural highlights, and clear signals when animal care needs attention. Visual polish must never hide care-relevant data, camera evidence, sensor warnings, or caretaker notes.

## Tokens

The canonical token source is the `:root` block in the first CSS partial,
`public/css/01-tokens-reset-base.css`. The served `public/index.css` remains the single
browser-loaded stylesheet, but it is generated and minified by `node scripts/build-css.js` from
ordered, contiguous partials in `public/css/`.

Keep partials numeric-prefixed in `public/css/`; `scripts/build-css.js` discovers `*.css`
there and sorts by prefix so cascade order stays identical:
tokens/reset/base; ambient background; cards/header; layout/sidebar controls; tabs/report;
observations; uploads; overlays/toasts/sighting; trends; Settings forms and resident/care
cards; report workspace/editing/theme overrides; onboarding; modals/utilities; style guide;
Oracle responsive controls; Mind Eye keeper review; Evergreen legacy profiles; Sensor Assignment
and its Technical details.
Run `npm run build:frontend` to regenerate `public/index.css`, and rely on the Jest CSS drift
guard to fail when the committed bundle diverges from the partials.

The committed `public/index.html` app shell is generated the same way from ordered,
numeric-prefixed fragments under `public/html/`. Edit those fragments rather than the generated
document, then run `npm run build:frontend`; the HTML drift guard requires byte-for-byte parity.

## First paint: critical canvas and app-shell splash

Every first-party document shell must establish a dark canvas before a stylesheet, font, or
script can block. Immediately after charset and viewport metadata, put the exact compact
contract below before titles or external resources:

```html
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#050d05">
<style>html,body{background:#050d05;color:#f1f8f1}</style>
```

`#050d05` is the canonical darkest forest canvas from the base body rule and `#f1f8f1` is the
canonical primary text color. This intentionally tiny treatment is the **generic critical
canvas**: server-rendered Local Auth/setup and `/style-guide` retain it only, because those pages
already render useful content immediately. The design gate validates its exact placement in every
changed static shell and the server-rendered local-auth shell, so redirects cannot reveal a
default light browser canvas.

The main `public/index.html` app shell adds a separate, inline, system-font-only **loading
splash** immediately after `<body>`. It is the complete first frame while fonts, `index.css`, and
the native app module are pending: canonical forest background, generated inline compact Gaia mark
**Gaia Terrarium Tracker** branding and `Preparing your enclosure…`
copy. It covers 320px through desktop without external images, component CSS, fonts, or framework.
The splash has `role="status"` with a polite announcement, sufficient contrast, no focus trap, and
honours `prefers-reduced-motion`; it is hidden from the accessibility tree after handoff. The card
is biased above true vertical center (two flex spacers around the card, weighted so the lower
spacer grows more than the upper one) rather than dead-centered, which reads better on tall
viewports; the failed state drops both spacers and top-anchors instead.

`public/app/core/loading-splash.js` owns the explicit handoff contract. The bootstrap dispatches
`terrarium-app-shell-ready` only after it has opened mandatory onboarding or established the
terrarium switcher and initial shell state; slow reports, images, and other nonessential fetches
must not delay it. It dispatches `terrarium-app-shell-failed` on initialization rejection. A normal
successful handoff keeps the splash visible for at least 1.5 seconds total (measured from the
inline fail-safe script's own start, not from `terrarium-app-shell-ready`) so the brand moment
never flashes away instantly on a fast connection; error/fail-safe handoff stays immediate and
never waits out that minimum. An early inline, approximately ten-second fail-safe reveals the
shell, changes the splash to an accessible failure message, and exposes a reload control without
swallowing the console error. The design gate treats the main-app critical style, splash markup,
and early fail-safe as a blocking contract; other first-party shells remain canvas-only. The base
stylesheet owns native form controls. Approved Gaia sources generate full at 96px+ (128px for pending foreground Overview), compact at 48px in the header and 160px on the loading splash (previously 108px), and micro at 16px. Local Auth remains 40px; its inherited 64px reference is historical. The request-free inline splash is the compact exception above the full-mark threshold. Its nonshrinking card and scrollable, border-box overlay fit 320px and short landscape without clipping. See the [Gaia product identity contract](docs/features/evergreen-identity.md).

| Token family | Variables | Intent |
| --- | --- | --- |
| Surfaces | `--card-bg`, `--card-border`, `--glass-bg`, `--glass-border`, `--glass-blur` | Glassmorphism surfaces and borders must resolve through shared tokens, including legacy aliases used by cards and overlays. |
| Type | `--text-xs`, `--text-sm`, `--text-base`, `--text-md`, `--text-lg`, `--text-xl`, `--tracking-*`, plus icon/code aliases | `Outfit` (`--font-logo`) owns identity and `h1`/`h2`; `Inter` (`--font-family`) owns `h3`/`h4`, controls, charts, and tabular readings. UI glyphs use self-hosted Phosphor Regular (`.icon.ph.ph-*`) plus custom SVGs (`keeper-ai`, `residents`, `cleanup-crew`, `substrate`, `misting`, `vivarium`) via `renderIcon()`; enclosure emoji remain keeper identity. |
| Spacing | `--space-*` aliases from hairline/fine spacing through large layout spacing | Prefer the 8-point rhythm for new layout spacing, but use existing fine-grained aliases when preserving an intentional legacy proportion. |
| Radius | `--radius-sm`, `--radius-input`, `--radius-md`, `--radius-card`, `--radius-lg`, `--radius-xl`, `--radius-pill`, `--radius-circle` | Small controls, inputs, standard buttons/cards, prominent panels, pills, and circular indicators. |
| Motion | `--duration-*` and `--ease-*` aliases | Keep interactions, ambient background motion, loading indicators, and shimmer/pulse animations named and centralized. |
| Layers | `--z-background`, `--z-background-overlay`, `--z-base`, `--z-content`, `--z-raised`, `--z-sticky`, `--z-dropdown`, `--z-overlay`, `--z-modal`, `--z-onboarding`, `--z-toast`, `--z-tooltip`, `--z-system-dialog` | Use semantic layers instead of ad hoc z-index values. Toasts sit above app overlays; tooltips (13025) sit above toasts; system dialogs sit above tooltips for modal-safe confirmations. |

Plan-scope CSS values must be tokenized: `font-size`, `border-radius`, `margin`, `padding`, `gap`, `z-index`, `transition`, and `animation` declarations should not introduce raw magic numbers outside `:root`. If a new value is genuinely needed, add a named token or semantic alias first and use that token at the call site.

## Accent semantics

| Variable | Meaning |
| --- | --- |
| `--accent-neon` | Active state, primary action, live/realtime data. |
| `--accent-cyan` | Resident presence, detection, camera-related features. |
| `--accent-warning` | AI flags, cautions, needs attention. |
| `--accent-danger` | Destructive actions and errors. |
| `--accent-info` | Neutral informational state that is not live/camera/resident-specific. |
| `--forest-light` | Section headings and neutral emphasis. |

Section headings use forest-toned neutral emphasis, not neon or resident/camera cyan. Settings card headings and disclosure titles (including specialized overrides) use `--section-heading-color`, a readable blend of `--forest-light` and primary text; nested empty/error headings stay `--text-primary`. Shared form focus uses `--control-focus-color` with the global keyboard ring retained. Timeline card edges use `--forest-light`; note edges keep informational styling. These tokens resolve per enclosure theme without changing chart-series or safety accents. See the [theme accent audit](docs/features/theme-accents.md) for role classifications.

## Buttons

`.btn` carries one of four roles — `.primary`, `.secondary`, `.tertiary` (ghost), or `.danger` — at
two size tiers: default (44px min-height on every viewport) and `.small` (36px on fine pointers,
44px on touch-class viewports). Keep one `.primary` CTA per view, never inline `background`,
`font-size`, or `padding`, and keep chrome actions neutral. See [`docs/features/buttons.md`](docs/features/buttons.md).

### Diagnostic validation states

Seasonal Diagnostic reports use the existing `chart-state-card` pattern for a legacy, future, or malformed validation contract. Legacy copy must say it predates validation and is not classified unsafe; future/malformed copy asks the keeper to review conclusions. A rejected AI narrative uses the existing danger diagnostic badge and deterministic provenance pill; do not add a second alert surface. Use `.btn-close` for bare icon-only dismiss buttons.

## Modals, overlays, and components

Shared helpers live in `public/components.js`. Modals and overlays use the `hidden` attribute through `openModal(id)` and `closeModal(id)` instead of ad hoc `style.display` toggles. New reusable widgets should be represented in `/style-guide` before shipping. Anchored tooltips follow `docs/features/tooltip-help.md` and must not replace persistent safety/destructive copy.

The main app now loads `public/app.js` as a native ES-module entrypoint served directly from `public/`. It imports `public/components.js`, shared state from `public/app/app-state.js`, lifecycle/bridge helpers in `public/app/core/*`, and the extracted `public/app/domain/*`, `public/app/features/*`, and `public/app/features/core/*` modules; design-affecting module changes under `public/*.js|html`, `public/app/**/*.js`, plus `vite.config.mjs` and `vitest.config.mjs`, are covered by the design-drift gate. See `docs/frontend-architecture.md` before moving render helpers, action handlers, or shared UI utilities so component ownership, explicit browser-global bridges, and compatibility shims remain clear.

System confirmations and alerts must use `showConfirmDialog()` and `showAlertDialog()`, never browser-native dialogs. Destructive confirmations name the affected record and what remains unchanged; detaching an assignment and deleting its shared record are separate choices. Cancel makes no destructive request. See [unused care-profile actions](docs/features/retained-frontend.md#delete-unused-care-profiles).

Modal dialogs must trap keyboard focus while open, restore focus on close, and prevent Escape/Tab key handling from leaking to underlying UI. This applies to custom system dialogs and larger app modals. Long informed-consent reviews use structured headings in a focusable, viewport-bounded scroll region; preserve a content-sized card on tall screens while keeping the title and actions outside that scroll region.

## Focus and keyboard access

Keyboard focus must always be visible. The global `:focus-visible` ring in `public/index.css` is the default. Do not add `outline: none`; if an element needs a custom shape, override `:focus-visible` without removing visible focus.

## Forms

Forms are part of Picasso. Use the shared `.form-grid`, `.form-group`, `.form-field*`, `.form-label*`, `.form-control*`, `.form-check*`, `.custom-select`, `.custom-date-input`, `.custom-num-input`, and file-upload label patterns instead of inline styling. Sidebar/compact forms should use the compact variants (`.form-field-sm`, `.form-label-sm`, `.form-control-sm`) so Settings, onboarding, context dump, report edit, and utility controls share spacing, typography, focus, and theme behavior.

Inline `style` on `input`, `select`, `textarea`, or `label` is blocked by `npm run check:design`. Inline button `background`, `font-size`, or `padding` remains blocked as before; use `.btn` variants or a named CSS class.

### Whitespace normalization

Ordinary text inputs and textareas normalize leading/trailing ASCII whitespace (space, tab, CR, LF) on `focusout`/blur and at review/submit boundaries. Internal spaces, tabs, and line breaks are preserved verbatim; keystrokes never mutate values. Password/passphrase fields, autocomplete password inputs, API keys/tokens (`data-dirty-ignore="true"`), file inputs, readonly/disabled controls, non-text structured inputs, and explicit `data-preserve-whitespace="true"` controls are excluded and remain byte-exact on blur. Review and submit boundaries normalize ordinary fields before validation, render the exact normalized value in review cards, and submit that same value. Whitespace-only required fields normalize to empty and fail validation.

### Validation and error indication

Form validation indication is one shared contract (Project Redline, issue #286), implemented for
app-shell forms by `public/app/core/form-validation.js` and styled in
`public/css/10-settings-layout-forms.css`. Server-rendered Local Auth pages reproduce the same
visual/ARIA contract with their own nonce-inlined script because their strict CSP forbids importing
an app module.

- A failing control gets `aria-invalid="true"` and the `.field-invalid` class (red outline via
  `--accent-danger`), plus its own inline `.field-error` message linked to the field with
  `aria-describedby` (existing `aria-describedby` tokens are preserved).
- On a failed submit/Next, **every** invalid field is marked but only the **first** is focused. In
  Settings, focusing navigates to the field's sub-page and expands its section first so a hidden
  failure is revealed, not silently marked.
- Fields are (re)validated on blur and their indication **clears live on input/change** once valid.
- Cross-field rules (password confirmation, min/max) attach the inline error only to the field the
  keeper must change; any accompanying toast/status message stays generic.
- Keyboard focus stays visible on an invalid field: the danger outline is layered with a focus ring,
  never replaced.
- Client validation mirrors existing server rules (e.g. required name/species, single-emoji icon,
  known theme). It never invents husbandry policy such as environment min/max ordering — those stay
  server-side reconciliation concerns.
- Sensitive server responses (invalid credentials, expired tokens, non-enumerating reset requests)
  stay **form-level and generic**: they never mark a specific credential/token field invalid.

### Checkboxes and switches

Form checkboxes and switches keep native `<input type="checkbox">` controls. Independent Timeline
source filters are native toggle buttons with `aria-pressed`, not checkbox stand-ins; see the
[reviewed evidence UI contract](docs/features/overview-timeline.md#ui-design-and-interaction).

- **Standard checkboxes** (checklist items, one-off confirmations, multi-item selection lists such
  as the Daily Caretaker Log or context-dump categories) are polished with a high-contrast
  checkmark drawn from `input[type="checkbox"]` in `public/css/01-tokens-reset-base.css`. Checked
  uses `--forest-light`; disabled is muted (reduced opacity, `not-allowed` cursor) rather than
  hidden.
- **Binary settings/display controls** — a standing on/off configuration or display preference,
  such as Project Oracle's Enabled toggles and timeline batching, Trends overlay display toggles,
  Setup/Onboarding capability flags (Has camera/Has sensors), Require Sighting Confirmation, and
  Timelapse options ([stabilization](docs/features/timelapse-media-quality.md#stabilization-ui-contract): enclosure-local, beside cross-fade, honest fallback) — use compact switches instead of square
  checkboxes. Add the `.switch-input` class plus `role="switch"` to the same native checkbox, keep
  an explicit descriptive label (the visible label text when it is already unique, or an
  `aria-label` naming the specific provider/task when the visible text repeats, such as each
  Oracle provider's "Enabled" toggle), and pair it with a `.switch-state` span placed after the
  input in markup so `input.switch-input:checked ~ .switch-state` can flip its `::after` content
  between `Off` and `On` purely in CSS — this stays correctly synced no matter how `.checked`
  changes (user click, programmatic assignment, or form reset), unlike a manually maintained text
  node. Dynamic chart controls (`public/app/features/trends/chart-controls.js`) use the same
  `.switch-input`/`role="switch"` pattern for per-series visibility toggles, but chart-series
  switches may omit `.switch-state` because the series name and legend already carry that
  meaning. Active/checked follows `--forest-light`; disabled is muted the same way as standard
  checkboxes.

Project Oracle's settings card adds two domain-specific switch variants (accent-danger `Off`
treatment on Enabled/connection switches, and a `.switch-state-unlimited` On/Off wording swap for
daily-cap controls) on top of this shared pattern — see
[Oracle-specific switches](docs/features/oracle.md#oracle-specific-switches) in
`docs/features/oracle.md`.

## Empty and error states

Use `renderEmptyState()` for "nothing here yet" and `renderErrorState()` for failures. Empty states explain what will appear and how to get there. Error states should be visually distinct and include a retry action when the operation can be retried.

Shared photo captions lead with capture date/time, keeping upload provenance secondary but fully accessible; no filenames appear. Preserve original timestamps and disclose missing timezones; upload time never substitutes for capture time. Missing/invalid capture timestamps remain visible under **Needs timestamp review**. See the [caption contract](docs/features/retained-frontend.md#module-boundary).

## Deterministic vision change review

Project Mind Eye review lives at the top of Reports as a fleet-level, keeper-visible summary of
scene-change and anomaly evidence, with an explicit "quiet" state that is never allowed to read as
a safety verdict. See [`docs/features/evidence-review.md`](docs/features/evidence-review.md) for the
full baseline, decision, coverage, and camera-status contract.

## Local Auth surfaces

The interim Local Auth screen, first-admin setup, `/recover`, `/accept-invite`, `/reset-password`,
`/reset-request`, and the Auth v2 passkey enrollment/sign-in surfaces are all server-rendered peers
that share one dark forest/glass visual language, a strict per-response nonce-based CSP, no-store
cache headers, and one primary CTA. See [`docs/features/auth.md`](docs/features/auth.md) for the full
contract, including the shared brand mark, non-enumerating error copy, and the nonce-inlined
reproduction of "Forms → Validation and error indication" above.

## Data visualization

Trends are mobile-first and chart-first: on mobile, each chart gets a full-width card. Data-viz polish must never hide welfare-relevant extremes, missing data, or context needed to interpret a reading.

Chart tooltips must be dismissible for touch users. Tapping away from a chart, tapping an active chart, or pressing Escape should clear stuck tooltip state without disabling normal hover behavior. Every chart keeps a permanent, dimension-stable shell and uses one workspace-level live region; opaque plot states cover pending or stale pixels until the current result is ready. See the detailed [chart loading and result-state contract](docs/features/chart-loading.md).

## Chart type rules

- Use **line charts** for continuous time-series values.
- Use **bar charts** for counts, ranked categories, and discrete/ordinal values.
- Use **donut/pie charts** only for selected-range percent snapshots or share-of-whole summaries. Do not use them for time-series, gradients, or ordinal averages such as soil wetness index.
- Any welfare-related percent snapshot must also show the absolute duration/count when available (for example, "6% out of target = 43h").

## Mobile and date ranges

- Date preset controls use a single horizontal, non-wrapping chip strip: `24h`, `7d`, `30d`, `90d`, `1y`, `2y`.
- Observation-derived Trends averages are fixed-camera-only. Manual phone uploads must not contribute to comparable trend averages because their variable angle, proximity, lighting, and keeper-selected subject matter can skew time-series signals; however, upload-derived concerns/sightings may appear as clearly separate keeper-flagged welfare series.
- Current observation-derived Trends charts use hourly buckets for the `24h` preset and daily buckets for longer ranges; subtitles should disclose the active aggregation and fixed-camera source policy.
- Sensor-telemetry charts need explicit server-provided aggregation subtitles, such as "hourly averages", "daily averages", or "monthly averages."
- Restored sensor telemetry from backup cache may render without live Pi access, but Trends must label it as restored/local cache, disclose live telemetry unavailability, mark partial cache coverage as an instrumentation gap, and clearly state when Room Reference/ambient comparison is unavailable.
- Temperature chart values and target-range setup inputs display in Celsius or Fahrenheit based on the keeper's display preference, but stored telemetry, server aggregation, and persisted target ranges remain Celsius. Axis titles, dataset labels, tooltips, and Settings labels/placeholders must reflect the selected display unit. Optional basking temperature targets follow the same conversion/storage rules and may appear as additional target context without replacing day/night target behavior. Humidity targets mirror temperature target structure: day/default humidity plus optional night humidity, with 24h charts using the enclosure lighting schedule to split target context when both are configured. Saved/generated diagnostic narratives remain Celsius and need a visible disclosure when chart displays are set to Fahrenheit.
- Trends comparison overlays are optional historical context, not targets or normal ranges. The comparison dropdown defaults to None and may overlay previous day/week/month/3mo/6mo/1y/2y windows across observation, sensor, and resident activity charts. Comparison series always render in the shared `--chart-comparison` token color (with theme overrides alongside the other derived `--chart-*` tokens) as dashed (2px), unfilled lines with small hollow points, so a comparison line is never mistaken for current-period data by color alone. Comparison series get their own legend entry and series-control toggle labeled with a compact offset — `-1d`, `-1w`, `-1mo`, `-3mo`, `-6mo`, `-1y`, or `-2y` — followed by the series name (for example "-1mo Green %"); the comparison selector and chart tooltips keep the full period label ("Previous month") so keepers always know exactly which window they're comparing against.
- Chart series visibility controls should be discoverable and keyboard-accessible; hidden-series state may persist as a personal display preference but must include a clear reset/show-all path. Each per-series control is a `.switch-input` with `role="switch"` (see Checkboxes and switches above); the series label is the descriptive label, so the switch may omit the `.switch-state` On/Off text. Comparison series use the same switch pattern with their compact offset label, toggle independently of their parent series with their own persisted visibility, and are included in the chart's Hide all/Show all control alongside every other series.
- Environmental timing should be subtle context, not dominant chart data. Keep telemetry plots visually clean; on 24h charts, environmental timing is hidden by default and, when enabled, renders immediately below relevant charts as one thin plot-aligned timeline row per category (lights, UVB, fog, mist/rain, fans) rather than inside the plot or inside a separate card. Labels sit under the thin timeline tracks in small text. For dense/long ranges, prefer readable schedule summaries over repeated event marks.
- Very short environmental events need a visible tick or minimum-width marker on their category timeline so brief fan, fog, mist/rain, or lighting inputs do not disappear at 24h scale.
- Environmental schedule settings should be structured event rows, not opaque timer text: label, start time, end time for duration events, action/state where applicable, max intensity where applicable, chart preview, and validation status. Lighting and UVB rows are active Start/End ranges with max intensity as a separate percent field defaulting to 100%; fan schedules also use max intensity. Rain/soak rows use Start and End timestamps for consistency with other duration schedules. Invalid rows may remain saved as notes, but charts must surface that they are not plotted.
- Derived insight cards should be deterministic summaries of visible telemetry context (coverage/gaps, target range time, gradient/spread, room-reference deltas). They must not imply biological diagnosis without care-sheet/baseline targets.
- Report metadata cards should stay compact and evidence-first: show source lineage, evidence counts, sensor-only/camera availability, previous-period deltas, and fallback state without competing with the narrative. Metadata is the audit substrate for reports; prose is the keeper-facing presentation layer and should not disappear just because the report is data-driven. Daily reports may include concise, evidence-backed keeper-review suggestions (for example, reviewing fan intensity or an extra mist cycle) only when deterministic recent evidence supports them; these suggestions must be phrased as review-only and must never imply settings were changed automatically. Evidence drilldowns should be collapsed by default and use tables/lists for source files and counts so audit detail is available without overwhelming the report.
- X-axis label density should adapt by range when data supports it: `24h` every few hours for sub-daily telemetry, `7d` daily, `30d` every few days, `90d` biweekly, `1y` monthly, and `2y` quarterly.
- Legends must be tappable/collapsible on touch devices and use at least `--chart-legend-min-height` for touch targets.

## Color, tokens, and accessibility

- Chart colors come from the `--chart-*` tokens in `public/index.css`; Chart.js should read CSS variables rather than hard-coding palette literals.
- Do not rely on color alone. Combine color with labels, line style, marker shape, or chart annotations when multiple series are present.
- Mixed-unit telemetry charts must use separate axes (for example, °C on the left and %RH on the right) so humidity scale does not flatten temperature signals. Optional benchmark charts, such as room-reference deltas, need an explicit empty/unavailable state when the benchmark source is not configured.
- Target/safe bands are **target ranges**, not "normal ranges" or confidence intervals. They sit behind data and use chart target-band tokens. Optional basking bands are husbandry context for species/enclosures with a defined basking zone; they must remain visually secondary, use a non-color cue such as dashed boundaries/labeling, avoid rescaling the telemetry axis by default, and must not imply every probe should sit inside that hotter range. LLM-generated target ranges are allowed only as keeper-reviewable suggestions; the generation endpoint must not persist them until the keeper saves Environment Targets, and any generated warnings should use the existing info/warning feedback language so the keeper knows to review before saving.
- Missing data should remain visible: do not connect across true gaps. Partial/offline data needs a visible state, lower opacity, dashed segment, or explicit copy.
- Every chart pattern needs an accessible text summary or care-record/table equivalent for key values.

## Sensor telemetry boundary

Sensor telemetry trends are server-aggregated before they reach Chart.js. Long-range 8+ probe telemetry must include bucket metadata, source cadence/aggregation labels, heater-cycle/fault exclusion counts, probe labels, coverage/gap context, ambient deltas when available, and eventually time-out-of-target summaries, event overlays, probe zone metadata, and care-record export. Do not ship 1y/2y raw sensor rows directly to a mobile Chart.js chart.

## Safety and confidence language

Use `docs/safety-confidence.md` as the canonical help target for reusable safety/confidence labels. App copy must distinguish confirmed keeper-reviewed evidence from candidates, uncertainty, unavailable data, and rejected false positives.

Raw detector values are **detector scores**, not confidence percentages. Compact camera overlays and review chips should say `detector score 65%` or use evidence-tier labels; only calibrated statistics with sample context may use confidence percentages.

Provider-generated care sheets, target suggestions, diagnostics, and reports were retired with the AI/provider runtime; no surface may silently generate or activate them. Surfaces that summarize telemetry should include compact not-veterinary-advice language or link to the safety/confidence help target when space is limited. Safety-language acceptance remains local to the install and excluded from backup/restore so a restored archive cannot silently import a prior acceptance; withdrawing acceptance re-blocks the surfaces it governs until the keeper reviews and accepts again. The beta privacy and data-flow consent gate and its propagation rules are retired: no AI route is gated on it, no proactive re-consent banner exists, and `lib/beta-privacy-consent.js` now only locates the historical private state so backup/restore continues to exclude it.

Every newly generated user-visible AI artifact carries a compact generation provenance pill, and
Project Oracle's provider-routing Settings surface (routing, connections, budgets/quality,
fallback chain, and role assignment) lives inside System Engine Settings. See
[`docs/features/oracle.md`](docs/features/oracle.md) for the full provenance-pill and Oracle Settings
UI contract.

Setup and restore copy must not imply certification. Avoid "verified safe," "certified," "guaranteed," "production-ready," "healthy range," "normal range," "safe range," "unsafe range," "animal is fine," "no issue detected," "confirmed absent," and diagnostic terms such as "diagnosed" for app-computed states.

Camera Setup includes a structured Camera Placement selector in addition to model/mount notes. Placement is care-analysis context: inside-enclosure cameras can produce glare, IR/night-vision washout, and internal-surface highlights that must not be styled or described as glass condensation unless humidity/schedule evidence and visible droplets/film support it.

## Photo awards and review media

Upload photo award scores are curation aids for Picture of the Month/Quarter/Year, not welfare measurements. Score chips should use warning/gold styling, keep rationale text visible in the Uploads tab or photo picker, and never make care-unsafe/staged images look like recommended winners. Manual overrides remain available because keeper judgment is the source of truth for report hero photos. Monthly report hero media should show a compact Photo of the Month spotlight with source, selection reason, timestamp when available, and care-safe/review status so the chosen image never feels arbitrary. Uploaded photos are analyzed in the background, so the Uploads gallery must always state where that analysis stands rather than rendering a bare "not found"; see [`docs/features/uploads.md`](docs/features/uploads.md) for the per-card status, announcement, and bounded-polling contract.

Photo evidence overlays are confirmation aids, not automatic truth. Timeline cards may keep
overlays hidden behind the existing Show overlay control. Pending-confirmation thumbnails start
clean so boxes do not obscure the sighting; a confirmation-surface overlay control is optional and
must be accessible if provided. Lightbox views may show available evidence labels by default so
keepers can compare motion, resident, and cleanup-crew context in detail. Labels must distinguish
deterministic motion from semantic AI evidence: motion uses camera/CV styling, resident labels use
resident/camera accent semantics with the resident name and confidence when known, and
cleanup-crew/feeder labels use natural/supporting-context styling. If CUC activity is known only
from notes and has no bounding box, render it as an unlocalized label/callout rather than drawing
a fake box.

Timeline overlays render only localized, meaningful evidence. The nine fixed positional
measurement quadrants are analysis geometry, never visual annotations; generic measurement-grid
regions must be filtered even when mixed with real motion or semantic evidence. A routine
`Measured` sharpness badge is also omitted because it adds no keeper action.

Timeline sighting feedback resolves in place. A successful false-positive decision shows a toast,
hides the resolved controls, updates the local card state, preserves scroll, and moves focus
without scrolling to the resolved status; it must not reload or re-fetch the Timeline. A failed
decision keeps the controls and current focus available and adds a distinct inline alert so the
keeper can retry.

Sighting confirmation supports a neutral Dismiss outcome alongside Confirm and Reject across both the Reports queue and Timeline prompts. See [`docs/features/evidence-review.md#sighting-confirmation`](docs/features/evidence-review.md#sighting-confirmation) for the full queue, batch action, and settings toggle contracts.

## Resident roster

Settings supports up to five active residents, a primary resident, identity photos, Care Profiles and
Environment Target reconciliation. See [Settings](docs/features/settings-and-demo.md), [weight history](docs/features/resident-weights-ui.md)
(optional labeled keeper-set target band, never a verdict) and [resident notes](docs/features/resident-notes.md).
Card actions are Measurements, Notes, then Archive (last); [Measurements](docs/features/resident-lengths-ui.md) opens Weight by default, with Length activated manually. Length history initially selects Total Length without fallback; entry classification stays blank. Dialogs protect drafts and privacy; Weight and selected-Length graphs connect chronological observations with straight segments and visible markers.

## Terrarium switcher

The header terrarium name is navigation. It should keep the calm title-style branding in the header while exposing a visible dropdown affordance, and it must support arbitrary terrariums; never hard-code a fixed Gaia/Ambient-style list. Tapping the title opens a custom glass popover rather than a native system dropdown. The popover lists animal enclosures with icon, name, and resident/species context only; avoid extra capability pills in this compact navigation surface. Reference/ambient zones stay out of the animal picker. The popover must use `hidden`, expose listbox/option semantics, support Escape/outside-click close, and preserve keyboard switching without bypassing unsaved-settings confirmation.

## Header layout

The header is for enclosure context and global state: title/switcher, subtitle, server status, and date picker. The 48px Gaia compact mark is a native **Gaia — Overview** link, outside the enclosure picker with visible focus and no added header height. It shares sidebar report/draft guards, preserves date and enclosure, and focuses Overview after navigation; activating it on Overview is a no-op. Its image stays decorative and the enclosure emoji remains distinct enclosure identity. The date picker has no visible "Date" label; retain its accessible label. Workflow actions belong in their own surfaces rather than a catch-all header menu. See [`docs/features/compact-header.md`](docs/features/compact-header.md) for historical review decisions and excluded alternatives, including Upload Photo in Uploads, camera analysis/recheck and Daily Caretaker Log in Timeline. The global app-shell footer sits below `<main>` and quietly identifies the deployed application using only the version string; it does not expose revision, uptime, or enclosure-specific state.

Timeline system-event cards, such as caretaker log or baseline-setting events, should use the same compact glass-card rhythm as image observations. They should not add large empty vertical space or one-off inline styles just because they have no image column. Timeline controls should remain a compact action strip using existing button/chip language. Image-specific affordances, such as detection overlays, belong on the image card that has detection geometry rather than in a global toolbar card. Motion/detection overlays should reveal boxes over the currently rendered image without changing the image scale, aspect sizing, or thumbnail/card layout; boxes must align to the visible cropped image geometry rather than forcing the thumbnail into a different fit mode. Resident-specific sighting review should appear as compact chips on the observation card; confirmation, uncertainty, false-positive, wrong-resident, and missed-sighting actions belong in a small progressive-disclosure panel rather than as always-visible card buttons. Resident activity summaries should sit above Timeline buckets as a compact glass-card with one card per active/observed resident, show confirmed/candidate counts without implying absence, and provide chip filters for All, Needs review, and individual residents. Model abstentions are reviewable uncertain rows, not negative sightings: label and count them separately while retaining the existing compact chips and warning-state treatment. Resident activity charts should stay evidence-tiered: confirmed means keeper-reviewed, candidates remain visibly separate even when model confidence is high, rejected/uncertain rows do not count as activity, and zero values must be framed as "no sighting recorded" rather than animal absence. Caretaker Log is a focused form flow and should open as a compact modal, not as a dropdown menu.

## Capability states

Capability-gated tabs stay clickable and show clear in-tab empty states. They should not look
disabled if clicking them is valid. Camera-only Settings sections are hidden entirely for
no-camera terrariums.

## Settings information architecture, data safety, and notifications

Grouped Settings controls retain independent save/dirty boundaries; [setup simplification](docs/features/setup-simplification.md) defines non-destructive Bioactive controls and retained structured records. The [retained Settings contract](docs/features/retained-frontend.md#data-report-and-timelapse)
covers unit configuration and expanded Timelapse Configuration with its optional custom range closed.
Readiness follows current-scope saved data: stale responses cannot repaint, skipped loads resume after pending writes,
and failed reloads offer recovery without silently discarding drafts; discard requires a separate confirmation.
See [Settings and demo](docs/features/settings-and-demo.md) for Hydra navigation, Demo Mode/Arcadia, unsaved-edit protection, and the retained notification surfaces.

## Responsive intent

- Desktop: prioritize side-by-side monitoring and quick scanning.
- Tablet/mobile: keep controls reachable, avoid tiny tab labels, and prefer wrapped navigation over awkward empty grid slots.
- Header date controls keep the visible label removed at every breakpoint; preserve accessible naming with `aria-label`/`title` when layout changes.

## Visual regression workflow

`npm run test:visual` targets `/style-guide` at desktop `1280x900` and mobile `390x844`. It is non-gating in the first Picasso pass.

`npm run test:smoke` runs the dashboard critical-tab Playwright smoke with Local Auth disabled and isolated `tests/.tmp/smoke` data directories. It checks the live dashboard tabs — Reports, Timeline, Uploads, Trends, and Settings — with functional selectors and fails on browser console errors or page errors. Chart.js 4.5.1 is exact-pinned and served from `/vendor/chart.umd.min.js`; smoke tests use that real local runtime and stub only external fonts. `npm run check:vendor-chart` verifies the committed browser bundle is byte-identical to the installed package. If Chromium is unavailable, the smoke self-skips and should be rerun after `npx playwright install chromium`.

`npm run test:arcadia:browser` runs the authenticated populated-dashboard critical journey in a separate empty-mount server. It provisions Arcadia through the public lifecycle API, exercises Reports, Timeline, Uploads, Trends, Residents & Care, a sandbox mutation, and confirmed reset, while blocking non-local browser requests.

`npm run test:arcadia:visual` uses the same isolated server and captures populated Arcadia report, observation, sensor-trend, and resident surfaces at desktop and mobile widths. Trends baselines must render the session workspace's complete synthetic JSONL telemetry (all configured `(terrarium, label)` series and daily variation), not a sparse live/Pi fallback. It runs in the non-blocking visual burn-in job until its baselines demonstrate the same stability as the semantic journey.

Husky's pre-push hook runs `npm run test:browser:pre-push`, which serializes the smoke, Arcadia browser, standard visual, and Arcadia visual suites with one worker. This provides a blocking local browser and screenshot gate while CI visual regression remains in burn-in; intentional baseline changes still require reviewing the screenshot diff before pushing.

When a visual change is intentional and the local Playwright stack runs successfully:

```bash
npm run test:visual -- --update-snapshots
```

Review the screenshot diff before committing baseline updates.

## Keeping this guide current

Design guidance is part of the product, not after-the-fact documentation. Any commit that changes UI structure, visual behavior, reusable components, style tokens, dialogs, navigation, empty/error states, or style-guide baselines must consider this file before commit.

The pre-commit hook runs `npm run check:design` before tests. When design-affecting files are staged, the guard blocks the commit unless `DESIGN.md` is staged with the design-intent update, or `DESIGN_REVIEWED=1` is set after confirming this guide, `/style-guide`, visual baselines, and relevant external design assets are already current.

Related assets to consider when UI changes:

- `DESIGN.md` for intent and rules.
- `docs/features/*.md` for feature-specific design/UI contracts (Reports workspace, Keeper AI review,
  Data Report, Local Auth/passkeys, Oracle UI, and Settings/residents/capability/demo) that
  extend this guide.
- `public/style-guide.html` for reusable component states.
- `tests/visual/style-guide.spec.js-snapshots/` for intentional visual changes.
- Picasso/audit screenshots and planning assets in the Obsidian vault when available.
- Current app screenshots for user-facing layout changes.
