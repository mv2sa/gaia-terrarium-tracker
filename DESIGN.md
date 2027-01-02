# Gaia Terrarium Tracker Design Guide

The [retained interface](docs/features/retained-frontend.md) defines Settings, clocks, drafts and care actions. [Overview and Timeline](docs/features/overview-timeline.md#ui-design-and-interaction) owns camera-first cards, cohorts, metadata and enclosure themes; [live camera](docs/features/live-camera.md#4-overview-interaction-contract) keeps Play on the idle preview and bold red text-only Stop in the Camera heading, leaving footage unobstructed without a separate controls row or Photo details disclosure. [Reports](docs/features/reports-workspace.md) owns manual snapshots, scoped weekly history, comparisons with recorded gaps, progress and downloads. [UI feedback refinements](docs/features/ui-feedback-refinements.md) defines scoped desktop corrections, 24-hour means and calmer lifecycle behavior. [Selective backup](docs/features/blue-whale-selective-backup.md) retains its isolation and explicit encryption choice; [Unified restore](docs/features/blue-whale-bw-c17-unified-restore-ux.md) owns first-run onboarding restore, single-CTA recovery/error/conflict banners and offline `BW-C14` media-merge preview; [Backup health & storage](docs/features/blue-whale-bw-c11-health-storage.md) owns read-only recovery-point age, schedule/key alerts, per-category source storage, non-summed per-pool headroom and explicit C13 camera-repository checks behind secondary actions; [C09 manual verified destinations](docs/features/blue-whale-bw-c09-verified-destinations.md) owns the one-source, one-target copy flow: lead with source, target, risk and one action; keep exact bindings and receipts in native disclosures while live holds and cancellation guidance stay visible. Readback and acknowledgement do not prove an independent fault domain. [Sensor recovery](docs/features/blue-whale-bw07-recovery.md#53-user-interface-and-dormant-status-notice) keeps its isolation and dormant-status contract. Preserve forest/glass design, unavailable states and accessibility.

Current surfaces use raw photos, manual records, sensor-only Trends and deterministic Reports. [Retention](docs/features/blue-whale-retention-storage-ui.md) separates confirmed backup deletion from read-only sensor proof review.
[Experimental switches](docs/features/experimental-features.md) reveal eligible surfaces. [Monitoring incidents](docs/features/buzz-monitoring-incidents.md) keeps shared coverage evidence, review, and optional privacy-safe browser and closed-tab Web Push alerts separate from animal-care outcomes. [Keeper AI review](docs/features/keeper-ai-review.md), [weekly AI synthesis](docs/features/weekly-reports.md#keeper-ai-weekly-synthesis-ka-03), [grounded care](docs/features/keeper-ai-provider-care-contract.md) and [grounded troubleshooter](docs/features/keeper-ai-troubleshooter.md) AI guidance require explicit AI enablement and confirmed consent.
Former automated analysis/report/care, detection, identity, awards and acceptance-gate design rules
are preserved in the [historical analysis design archive](docs/features/historical-analysis-design.md), not current requirements.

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
optional Keeper AI review (historical Oracle filename); reserved Mind Eye slot; Evergreen legacy profiles; Sensor Assignment
and its Technical details; grounded care profiles.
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
stylesheet owns native form controls. Approved Gaia sources generate full at 96px+ (128px for pending foreground Overview), compact at 72–88px in the header and 160px on the loading splash (previously 108px), and micro at 16px. Local Auth remains 40px; its inherited 64px reference is historical. The request-free inline splash is the compact exception above the full-mark threshold. Its nonshrinking card and scrollable, border-box overlay fit 320px and short landscape without clipping. See the [Gaia product identity contract](docs/features/evergreen-identity.md).

| Token family | Variables | Intent |
| --- | --- | --- |
| Surfaces | `--card-bg`, `--card-border`, `--glass-bg`, `--glass-border`, `--glass-blur` | Glassmorphism surfaces and borders must resolve through shared tokens, including legacy aliases used by cards and overlays. |
| Type | `--text-xs`, `--text-sm`, `--text-base`, `--text-md`, `--text-lg`, `--text-xl`, `--tracking-*`, plus icon/code aliases | `Outfit` (`--font-logo`) owns identity and `h1`/`h2`; `Inter` (`--font-family`) owns `h3`/`h4`, controls, charts, and tabular readings. UI glyphs use self-hosted Phosphor Regular (`.icon.ph.ph-*`) plus custom SVGs (`keeper-ai`, `residents`, `cleanup-crew`, `substrate`, `misting`, `vivarium`, `uv-rays`, `heat-lamp`, `water-pump`, `drops`) via `renderIcon()`; enclosure emoji remain keeper identity. |
| Spacing | `--space-*` aliases from hairline/fine spacing through large layout spacing | Prefer the 8-point rhythm for new layout spacing, but use existing fine-grained aliases when preserving an intentional legacy proportion. |
| Radius | `--radius-sm`, `--radius-input`, `--radius-md`, `--radius-card`, `--radius-lg`, `--radius-xl`, `--radius-pill`, `--radius-circle` | Small controls, inputs, standard buttons/cards, prominent panels, pills, and circular indicators. |
| Motion | `--duration-*` and `--ease-*` aliases | Keep interactions, ambient background motion, loading indicators, and shimmer/pulse animations named and centralized. |
| Layers | `--z-background`, `--z-background-overlay`, `--z-base`, `--z-content`, `--z-raised`, `--z-sticky`, `--z-dropdown`, `--z-overlay`, `--z-modal`, `--z-onboarding`, `--z-toast`, `--z-tooltip`, `--z-system-dialog` | Use semantic layers instead of ad hoc z-index values. Toasts sit above app overlays; tooltips (13025) sit above toasts; system dialogs sit above tooltips for modal-safe confirmations. |

Plan-scope CSS values must be tokenized: `font-size`, `border-radius`, `margin`, `padding`, `gap`, `z-index`, `transition`, and `animation` declarations should not introduce raw magic numbers outside `:root`. If a new value is genuinely needed, add a named token or semantic alias first and use that token at the call site.

## Accent semantics

| Variable | Meaning |
| --- | --- |
| `--accent-neon` | Active indicators, keyboard focus and live status. Primary buttons pair the theme’s forest fill (`--btn-primary-bg`) with `--btn-primary-text`. |
| `--accent-cyan` | Camera and resident-context features, not inferred presence or detection. |
| `--accent-warning` | Cautions and needs-attention states. |
| `--accent-danger` | Destructive actions and errors. |
| `--accent-info` | Neutral informational state that is not live/camera/resident-specific. |
| `--forest-light` | Section headings and neutral emphasis. |

Section headings use forest-toned neutral emphasis, not neon or resident/camera cyan. Settings card headings and disclosure titles (including specialized overrides) use `--section-heading-color`, a readable blend of `--forest-light` and primary text; nested empty/error headings stay `--text-primary`. Shared form focus uses `--control-focus-color` with the global keyboard ring retained. Timeline card edges use `--forest-light`; note edges keep informational styling. These tokens resolve per enclosure theme without changing chart-series or safety accents. See the [theme accent audit](docs/features/theme-accents.md) for role classifications.

## Buttons

`.btn` carries one of four roles — `.primary`, `.secondary`, `.tertiary` (ghost), or `.danger` — at
two size tiers: default (44px min-height on every viewport) and `.small` (36px on fine pointers,
44px on touch-class viewports). Keep one `.primary` CTA per view, never inline `background`,
`font-size`, or `padding`, and keep chrome actions neutral. Pair primary text and fill in each theme for at least 4.5:1 contrast through hover, press and keyboard focus. See [`docs/features/buttons.md`](docs/features/buttons.md).

### Diagnostic validation states

Seasonal Diagnostic narratives and their validation/provenance UI are retired; see the [historical rules](docs/features/historical-analysis-design.md#accent-semantics-and-diagnostic-validation-states). Current Reports retain explicit loading, unavailable and error states; optional review has its own [action-local feedback](docs/features/keeper-ai-review.md#setup-recovery-and-action-local-conversation-feedback). Use `.btn-close` for bare icon-only dismiss buttons.

## Modals, overlays, and components

Shared helpers live in `public/components.js`. Modals and overlays use the `hidden` attribute through `openModal(id)` and `closeModal(id)` instead of ad hoc `style.display` toggles. New reusable widgets should be represented in `/style-guide` before shipping. Anchored tooltips follow `docs/features/tooltip-help.md` and must not replace persistent safety/destructive copy.

The main app now loads `public/app.js` as a native ES-module entrypoint served directly from `public/`. It imports `public/components.js`, shared state from `public/app/app-state.js`, lifecycle/bridge helpers in `public/app/core/*`, and the extracted `public/app/domain/*`, `public/app/features/*`, and `public/app/features/core/*` modules; design-affecting module changes under `public/*.js|html`, `public/app/**/*.js`, plus `vite.config.mjs` and `vitest.config.mjs`, are covered by the design-drift gate. See `docs/frontend-architecture.md` before moving render helpers, action handlers, or shared UI utilities so component ownership, explicit browser-global bridges, and compatibility shims remain clear.

System confirmations and alerts must use `showConfirmDialog()` and `showAlertDialog()`, never browser-native dialogs. Destructive confirmations name the affected record and what remains unchanged; detaching an assignment and deleting its shared record are separate choices. Cancel makes no destructive request. See [unused care-profile actions](docs/features/retained-frontend.md#delete-unused-care-profiles).

Modal dialogs must trap keyboard focus while open, restore focus on close, and prevent Escape/Tab key handling from leaking to underlying UI. A confirmation belongs to the target shown when the dialog opened. If navigation changes that target, retire the confirmation rather than redirecting it. Long informed-consent reviews use structured headings in a focusable, viewport-bounded scroll region; preserve a content-sized card on tall screens while keeping the title and actions outside that scroll region.

## Focus and keyboard access

Keyboard focus must always be visible. The global `:focus-visible` ring in `public/index.css` is the default. Do not add `outline: none`; if an element needs a custom shape, override `:focus-visible` without removing visible focus.

## Forms

Forms are part of Picasso. Use the shared `.form-grid`, `.form-group`, `.form-field*`, `.form-label*`, `.form-control*`, `.form-check*`, `.custom-select`, `.custom-date-input`, `.custom-num-input`, and file-upload label patterns instead of inline styling. Sidebar/compact forms should use the compact variants (`.form-field-sm`, `.form-label-sm`, `.form-control-sm`) so Settings, onboarding, context dump, Reports, and utility controls share spacing, typography, focus, and theme behavior.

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
- Client validation mirrors write-boundary rules across all submitted Settings panels (including profile identity under the [form safety contract](docs/features/form-submission-safety.md)), single-emoji icon,
  known theme). It never invents husbandry policy such as environment min/max ordering — those stay
  server-side reconciliation concerns.
- Sensitive server responses (invalid credentials, expired tokens, non-enumerating reset requests)
  stay **form-level and generic**: they never mark a specific credential/token field invalid.

### Checkboxes and switches

Form checkboxes and switches keep native `<input type="checkbox">` controls. Independent Timeline
source filters are native toggle buttons with `aria-pressed`, not checkbox stand-ins; see the
[reviewed evidence UI contract](docs/features/overview-timeline.md#ui-design-and-interaction).

- [Selective backup](docs/features/blue-whale-selective-backup.md) uses native On/Off switches for
  independent inclusions in this backup only. Required and unavailable choices are locked.
  Keep encryption radios and explicit consent checkboxes distinct.
- **Standard checkboxes** for checklists, one-off consent and ordinary multi-selection use the
  high-contrast `input[type="checkbox"]` checkmark in `public/css/01-tokens-reset-base.css`.
  Checked uses `--forest-light`; disabled stays visible with reduced opacity and `not-allowed` cursor.
- **Binary settings/display controls** — a standing on/off configuration or display preference,
  such as Reports section inclusion, optional AI-review enablement, Trends display toggles,
  Setup/Onboarding capability flags (Has camera/Has sensors), and
  Timelapse options ([stabilization](docs/features/timelapse-media-quality.md#stabilization-ui-contract): enclosure-local, beside cross-fade, honest fallback) — use compact switches instead of square
  checkboxes. Add the `.switch-input` class plus `role="switch"` to the same native checkbox, keep
  an explicit descriptive label (the visible label text when it is already unique, or an
  `aria-label` naming the specific setting when the visible text repeats),
  and follow the input with `.switch-state` so `input.switch-input:checked ~ .switch-state` flips `::after`
  between `Off` and `On` purely in CSS — this stays correctly synced no matter how `.checked`
  changes (user click, programmatic assignment, or form reset), unlike a manually maintained text
  node. Dynamic chart controls (`public/app/features/trends/chart-controls.js`) use the same
  `.switch-input`/`role="switch"` pattern for per-series visibility toggles, but chart-series
  switches may omit `.switch-state` because the series name and legend already carry that
  meaning. Active/checked follows `--forest-light`; disabled is muted the same way as standard
  checkboxes.

Oracle-specific switch variants are retired; the [original rules](docs/features/historical-analysis-design.md#checkboxes-and-switches)
are historical. Current Keeper AI setup/review uses `17-oracle-settings-responsive.css` and
`10-tab-settings-system-engine-oracle.html`; reused filenames do not restore Oracle routing.

## Empty and error states

Use `renderEmptyState()` for confirmed empty results and `renderErrorState()` for failures. Explain how to get started or retry safely. Distinguish unavailable data from zero and an unconfirmed write from a failed one. Show success only for the requested record and operation; keep pending edits and recovery actions visible until confirmed.

Shared photo captions lead with capture date/time, keeping upload provenance secondary but fully accessible; no filenames appear. Preserve original timestamps and disclose missing timezones; upload time never substitutes for capture time. Missing/invalid capture timestamps remain visible under **Needs timestamp review**. See the [caption contract](docs/features/retained-frontend.md#module-boundary).

## Deterministic vision change review

Automated scene-change/baseline review and its replay UI are retired; the [original design](docs/features/historical-analysis-design.md#deterministic-vision-change-review)
is historical. Retained camera-status and local media quality do not infer resident presence or welfare.

## Local Auth surfaces

The interim Local Auth screen, first-admin setup, `/recover`, `/accept-invite`, `/reset-password`,
`/reset-request`, and the Auth v2 passkey enrollment/sign-in surfaces are all server-rendered peers
that share one dark forest/glass visual language, a strict per-response nonce-based CSP, no-store
cache headers, and one primary CTA. See [`docs/features/auth.md`](docs/features/auth.md) for the full
contract, including the shared brand mark, non-enumerating error copy, and the nonce-inlined
reproduction of "Forms → Validation and error indication" above.

## Data visualization

Trends are chart-first: each sensor chart gets one full-width row at every viewport, with insights in their own responsive grid. Data-viz polish must never hide welfare-relevant extremes, missing data, or context needed to interpret a reading.

Chart tooltips must be dismissible for touch users. Tapping away from a chart, tapping an active chart, or pressing Escape should clear stuck tooltip state without disabling normal hover behavior. Every chart keeps a permanent, dimension-stable shell and uses one workspace-level live region; opaque plot states cover pending or stale pixels until the current result is ready. See the detailed [chart loading and result-state contract](docs/features/chart-loading.md).

## Chart type rules

- Use **line charts** for continuous time-series values.
- Use **bar charts** for counts, ranked categories, and discrete/ordinal values.
- Use **donut/pie charts** only for selected-range percent snapshots or share-of-whole summaries. Do not use them for time-series, gradients, or ordinal averages such as soil wetness index.
- Any welfare-related percent snapshot must also show the absolute duration/count when available (for example, "6% out of target = 43h").

## Mobile and date ranges

- Date presets use one horizontal, non-wrapping strip: `24h`, `7d`, `30d`, `90d`, `1y`, `2y`; [today rolls over 24 hours](docs/features/trends-window.md).
- Trends charts and [downloads](docs/features/trends-export.md) cover sensor telemetry only, not photo-derived measurements, sightings or resident activity. The [former observation-chart policy](docs/features/historical-analysis-design.md#mobile-and-date-ranges) is historical.
- Sensor-telemetry charts need explicit server-provided aggregation subtitles, such as "hourly averages", "daily averages", or "monthly averages."
- Restored sensor telemetry from backup cache may render without live Pi access, but Trends must label it as restored/local cache, disclose live telemetry unavailability, mark partial cache coverage as an instrumentation gap, and clearly state when Room Reference/ambient comparison is unavailable.
- Temperature chart values and target-range setup inputs display in Celsius or Fahrenheit based on the keeper's display preference, but stored telemetry, server aggregation, and persisted target ranges remain Celsius. Axis titles, dataset labels, tooltips, and Settings labels/placeholders must reflect the selected display unit. Optional basking temperature targets follow the same conversion/storage rules and may appear as additional target context without replacing day/night target behavior. Humidity targets mirror temperature target structure: day/default humidity plus optional night humidity, with 24h charts using the enclosure lighting schedule to split target context when both are configured. Current Reports disclose their presentation unit; historical diagnostic narratives are not regenerated.
- Trends comparison overlays are optional prior-period sensor context, not targets or normal ranges. The comparison dropdown defaults to None and offers previous day/week/month/3mo/6mo/1y/2y windows subject to telemetry availability. Comparison series use `--chart-comparison` (including theme overrides), dashed 2px unfilled lines and small hollow points. Each has its own legend entry and independent series toggle with the compact offset (`-1d`, `-1w`, `-1mo`, `-3mo`, `-6mo`, `-1y`, `-2y`) plus series name; selectors and tooltips retain full period labels. These cues distinguish comparison from current-period data without color alone.
- Chart series visibility controls should be discoverable and keyboard-accessible; hidden-series state may persist as a personal display preference but must include a clear reset/show-all path. Each per-series control is a `.switch-input` with `role="switch"` (see Checkboxes and switches above); the series label is the descriptive label, so the switch may omit the `.switch-state` On/Off text. Comparison series use the same switch pattern with their compact offset label, toggle independently of their parent series with their own persisted visibility, and are included in the chart's Hide all/Show all control alongside every other series.
- Environmental timing should be subtle context, not dominant chart data. Keep telemetry plots visually clean; on 24h charts, environmental timing is hidden by default and, when enabled, renders immediately below relevant charts as one thin plot-aligned timeline row per category (lights, UVB, fog, mist/rain, fans) rather than inside the plot or inside a separate card. Labels sit under the thin timeline tracks in small text. For dense/long ranges, prefer readable schedule summaries over repeated event marks.
- Very short environmental events need a visible tick or minimum-width marker on their category timeline so brief fan, fog, mist/rain, or lighting inputs do not disappear at 24h scale.
- Environmental schedule settings should be structured event rows, not opaque timer text: label, start time, end time for duration events, action/state where applicable, max intensity where applicable, chart preview, and validation status. Lighting and UVB rows are active Start/End ranges with max intensity as a separate percent field defaulting to 100%; fan schedules also use max intensity. Rain/soak rows use Start and End timestamps for consistency with other duration schedules. Invalid rows may remain saved as notes, but charts must surface that they are not plotted.
- Derived insight cards should be deterministic summaries of visible telemetry context (coverage/gaps, target range time, gradient/spread, room-reference deltas). Saved care profiles and targets are keeper context, never authority for biological diagnosis.
- Reports present deterministic evidence with explicit scope, period, coverage, gaps, missing sources and qualified comparisons. Complete Markdown remains downloadable; details/disclosures keep the main summary compact. Optional Keeper AI report review interprets a bounded selected evidence projection only after explicit consent; it does not generate care changes or set targets. The [former daily-report suggestion policy](docs/features/historical-analysis-design.md#mobile-and-date-ranges) is retired.
- X-axis label density should adapt by range when data supports it: `24h` every few hours for sub-daily telemetry, `7d` daily, `30d` every few days, `90d` biweekly, `1y` monthly, and `2y` quarterly.
- Legends must be tappable/collapsible on touch devices and use at least `--chart-legend-min-height` for touch targets.

## Color, tokens, and accessibility

- Chart colors come from the `--chart-*` tokens in `public/index.css`; Chart.js should read CSS variables rather than hard-coding palette literals.
- Do not rely on color alone. Combine color with labels, line style, marker shape, or chart annotations when multiple series are present.
- Mixed-unit telemetry charts must use separate axes (for example, °C on the left and %RH on the right) so humidity scale does not flatten temperature signals. Optional benchmark charts, such as room-reference deltas, need an explicit empty/unavailable state when the benchmark source is not configured.
- Target bands are **target ranges**, not "safe" or "normal ranges" or confidence intervals. They sit behind data and use chart target-band tokens. Optional basking bands are husbandry context for species/enclosures with a defined basking zone; they must remain visually secondary, use a non-color cue such as dashed boundaries/labeling, avoid rescaling the telemetry axis by default, and must not imply every probe should sit inside that hotter range. Targets are keeper-entered context, not generated advice; the [former LLM-target policy](docs/features/historical-analysis-design.md#color-tokens-and-accessibility) is retired.
- Missing data should remain visible: do not connect across true gaps. Partial/offline data needs a visible state, lower opacity, dashed segment, or explicit copy.
- Every chart pattern needs an accessible text summary or care-record/table equivalent for key values.

## Sensor telemetry boundary

Sensor telemetry trends are server-aggregated before they reach Chart.js. Long-range 8+ probe telemetry must include bucket metadata, source cadence/aggregation labels, heater-cycle/fault exclusion counts, probe labels, coverage/gap context, ambient deltas when available, and eventually time-out-of-target summaries, event overlays, probe zone metadata, and care-record export. Do not ship 1y/2y raw sensor rows directly to a mobile Chart.js chart.

## Safety and confidence language

Use `docs/safety-confidence.md` as the canonical help target for reusable safety/confidence labels. App copy must distinguish confirmed keeper-reviewed evidence from candidates, uncertainty, unavailable data, and rejected false positives.

Historical detector values remain **detector scores**, not confidence percentages. Current raw-photo surfaces have no detection overlays or sighting-review chips. Retained image-quality metrics describe media only, not resident presence, health or welfare; statistics need measurement/sample context.

The old automated care/target/diagnostic/report generators and versioned safety/privacy acceptance gates are retired. Historical acceptance files remain protected from backup/restore import; there is no current withdrawal/reacceptance gate. `lib/safety-acceptance.js` and `lib/beta-privacy-consent.js` only locate historical state. Current deterministic Reports and optional Keeper AI assistance are monitoring support, not veterinary advice; keep the disclaimer/help link and explicit uncertainty visible.

Optional Keeper AI defaults off; Owner setup, matching key/model capability tests and explicit enablement
precede per-send consent. Care source presentation, draft staging and saved attribution follow the provider/care contract above; review citations, limitations and action-local failures follow the
[current review contract](docs/features/keeper-ai-review.md), not the [retired provenance/routing rules](docs/features/historical-analysis-design.md#safety-and-confidence-language).
No photos or private file paths are sent; notes require explicit report inclusion. Demo makes no provider calls. Provider selection is distinct from activation. Show the pinned recipient at send time, distinguish a local request-size cap from a token limit, and explain what remains available when a capability is unsupported.

Setup and restore copy must not imply certification. Avoid "verified safe," "certified," "guaranteed," "production-ready," "healthy range," "normal range," "safe range," "unsafe range," "animal is fine," "no issue detected," "confirmed absent," and diagnostic terms such as "diagnosed" for app-computed states.

Camera photos and local quality checks are not care analysis. Glare, fog and condensation filtering describe image quality, not biological wetness, resident activity or welfare. The [former placement-analysis rule](docs/features/historical-analysis-design.md#safety-and-confidence-language) is historical, not a current selector requirement.

## Photo awards and review media

Photo awards, report-photo selection, detection overlays and sighting confirmation are retired;
their [original rules](docs/features/historical-analysis-design.md#photo-awards-and-review-media) remain historical.
Current Timeline shows raw camera frames, keeper uploads and manual notes, with no analysis queue,
provider polling, scoring, inferred sightings or reanalysis controls. Shared source toggles,
capture-time captions, keyboard-accessible image buttons, unavailable previews and a focus-managed
original-image lightbox follow the [camera/uploads contract](docs/features/uploads.md).
Local timelapse quality selection and default-on stabilization are separate retained media tools.

## Resident roster

Show one empty state or retryable fault. Keep Retry clear of wrapped text. Follow [Retry focus guidance](docs/features/ui-feedback-refinements.md#transient-results).
[Settings](docs/features/settings-and-demo.md) supports up to five active residents, a primary resident, identity photos, Care Profiles and Environment Target reconciliation.
See [weight history](docs/features/resident-weights-ui.md) (optional labeled keeper-set target band, never a verdict) and [resident notes](docs/features/resident-notes.md).
Card actions are Measurements, Notes, then Archive (last); [Measurements](docs/features/resident-lengths-ui.md) opens Weight by default, with Length activated manually. Length history initially selects Total Length without fallback; entry classification stays blank. Dialogs protect drafts and privacy; Weight and selected-Length graphs connect chronological observations with straight segments and visible markers.

## Terrarium switcher

The header terrarium name is navigation. It should keep the calm title-style branding in the header while exposing a visible dropdown affordance, and it must support arbitrary terrariums; never hard-code a fixed Gaia/Ambient-style list. Tapping the title opens a custom glass popover rather than a native system dropdown. The popover lists animal enclosures with icon, name, and resident/species context only; avoid extra capability pills in this compact navigation surface. Reference/ambient zones stay out of the animal picker. The popover must use `hidden`, expose listbox/option semantics, support Escape/outside-click close, and preserve keyboard switching without bypassing unsaved-settings confirmation.

## Header layout

The header holds enclosure context, subtitle and a view-specific date picker (hidden in Overview/Reports), without a server-status badge. All copy centers on the page axis. At ≤1024px equal wings keep it beside the logo; only the smallest enlarged-text layouts put the centered mark above full-width copy. Date stays full-width below both. The compact **Gaia — Overview** link keeps its 72–88px size except where constrained width/enlarged text needs a smaller mark and slot, never below a 44px target. Long names ellipsize with full accessible names; subtitles stay readable. The name trigger has a readable minimum; its matching picker opens below it, including landscape, without forced scrolling. Tab reaches the next header control; Shift+Tab returns to the trigger. Sticky navigation follows measured height. On desktop its panel shares the header edges and the seam stays opaque. Preserve visible focus, report/draft guards, date/enclosure and Overview focus; Overview activation is a no-op. The mark is decorative; enclosure emoji stays distinct. Date retains its accessible name without a visible label. Workflow actions stay in their own surfaces. See [`docs/features/compact-header.md`](docs/features/compact-header.md). The footer below `<main>` shows only application version.

Timeline manual-note cards retain the compact glass-card rhythm without large blank image space or one-off inline styles. Source controls use existing compact button/chip language; Caretaker Log remains a focused compact modal, not a dropdown menu. Current raw-photo cards have no detection geometry, sighting-review controls or resident-activity summaries. The [former overlay/activity interaction rules](docs/features/historical-analysis-design.md#header-layout-and-timeline-interactions) are archived, not current UI requirements; manual resident notes and measurements remain available.

## Capability states

Capability-gated tabs stay clickable and show clear in-tab empty states. They should not look
disabled if clicking them is valid. Camera-only Settings sections are hidden entirely for
no-camera terrariums.

## Settings information architecture, data safety, and notifications

Grouped Settings controls retain independent save/dirty boundaries; [setup simplification](docs/features/setup-simplification.md) defines non-destructive Bioactive controls and retained structured records. The [retained Settings contract](docs/features/retained-frontend.md#data-report-and-timelapse)
covers unit configuration and expanded Timelapse Configuration with its optional custom range closed; [storage recovery](docs/features/timelapse-storage.md#action-local-recovery-ui) stays below Generate, and default [saved-video playback buffering](docs/features/timelapse-media-quality.md#saved-video-playback--1135) keeps its polite live status visually hidden at rest. **Clear quality cache** is secondary in both source modes, confirms the selected enclosure, and keeps feedback separate from rendering and saved playback.
Readiness follows current-scope saved data: stale responses cannot repaint, skipped loads resume after pending writes,
and failed reloads offer recovery without silently discarding drafts; discard requires a separate confirmation. [Smart Plug Sync](docs/features/smart-plug-sync.md) keeps bench-only guidance, collapsed setup steps, active-link controls, confirmed unlinked-plug removal, read-only plug electrical/health telemetry (explicitly framed as plug readback rather than proof of enclosure equipment health), a collapsible Owner operational audit & fault log, and one dirty-safe toggle per saved equipment schedule or [Environmental Hardware Card](docs/features/environmental-hardware.md) (including verified permanent On/Off for Always On cards, bounded Phase 2 sensor triggers, and bounded auto-expiring manual override with live countdown and Cancel/Resume). **Synced** means a schedule or relay state verified on the plug, not proof of enclosure conditions.
See [Settings and demo](docs/features/settings-and-demo.md) for Hydra navigation, Demo Mode/Arcadia, unsaved-edit protection, and retained notification surfaces. Backup & Restore keeps plain export the default and makes plaintext recovery-file custody explicit.

## Responsive intent

- Desktop: prioritize side-by-side monitoring and quick scanning.
- Tablet/mobile: preserve 44px touch targets, including [Settings disclosures](docs/features/settings-and-demo.md#settings-information-architecture), and prefer wrapped navigation over awkward empty grid slots. [Resident dialogs](docs/features/resident-weights-ui.md#recovery-scope-and-accessibility) keep one named × at top right beside status. Scroll the name, tabs and editor together beneath it and reveal validation focus.
- Native dates use dark controls and scalable text. Keep header dates free of visible labels at every breakpoint; preserve accessible naming with `aria-label`/`title` when layout changes.

## Visual regression workflow

`npm run test:visual` covers `/style-guide` at `1280x900`, `700x900` and `390x844`, including [deterministic Reports](docs/features/reports-workspace.md). Screenshot tolerances are `0.005` for style-guide suites and `0.02` for application suites.

`npm run test:smoke` runs functional dashboard journeys with Local Auth disabled and isolated per-worker data, failing on browser console/page errors. Screenshot comparisons run separately under single-worker visual configurations. Chart.js 4.6.3 is exact-pinned and served from `/vendor/chart.umd.min.js`; smoke uses that real runtime and stubs only external fonts. `npm run check:vendor-chart` verifies its bytes. Missing Chromium fails explicitly; prepare the controlled toolset rather than silently skipping coverage.

`npm run test:arcadia:browser` runs the authenticated populated-dashboard critical journey in a separate empty-mount server. It provisions Arcadia through the public lifecycle API, exercises Reports, Timeline, Uploads, Trends, Residents & Care, a sandbox mutation, and confirmed reset, while blocking non-local browser requests.

`npm run test:arcadia:visual` captures populated Arcadia observation, sensor-trend and resident surfaces at desktop and mobile widths using an isolated server. Trends baselines render the workspace's complete synthetic JSONL telemetry (all configured `(terrarium, label)` series and daily variation). The two earlier Arcadia report images remain historical references.

Husky pre-push requires the exact-candidate `npm run ci:all` gate or its valid receipt. All four visual commands (standard, Arcadia, Evergreen, settings) are blocking and single-worker; hosted CI only verifies receipts. Settings comparisons use `playwright.settings-visual.config.js`. Intentional baseline changes still require screenshot-diff review before pushing.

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
  Data Report, Local Auth/passkeys, and Settings/residents/capability/demo) that
  extend this guide.
- `public/style-guide.html` for reusable component states.
- `tests/visual/style-guide.spec.js-snapshots/` for intentional visual changes.
- Picasso/audit screenshots and planning assets in the Obsidian vault when available.
- Current app screenshots for user-facing layout changes.
