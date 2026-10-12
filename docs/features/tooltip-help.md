# Tooltip and Contextual Help System

Feature-specific UI, accessibility, and interaction contract for issue #589 (unified accessible tooltip and contextual-help system). This extends [`DESIGN.md`](../../DESIGN.md); use its tokens, semantic layers, focus rules, and safety language.

## 1. Decision matrix

Contextual guidance in Gaia Terrarium Tracker must balance scannability, accessibility, touch ergonomics, and animal welfare integrity. Never use tooltips as a catch-all dumping ground for essential information.

| Mechanism | Content / Scope | Primary trigger | Accessibility & Placement |
| --- | --- | --- | --- |
| **Tooltip** | Supplementary short explanation (1-2 sentences). Non-essential context, definitions, or capability rationale. | Hover, keyboard focus, or explicit touch affordance. | Transient overlay (`role="tooltip"`), floating adjacent to trigger, linked via `aria-describedby`. |
| **Persistent help text** | Essential instructions, format requirements, field constraints, or animal-welfare guidance. | None (always visible). | Static inline DOM text (`.form-help`, `.field-note`), linked via `aria-describedby`. |
| **Alert / Inline error** | Validation failures, hardware/communication errors, or critical runtime warnings. | Dynamic error state or user submission. | Persistent or live region (`role="alert"` or `aria-live="polite"`), high contrast. |
| **Confirmation dialog** | Destructive actions, safety-critical changes, or informed-consent reviews. | User action click / activation. | Modal focus trap (`showConfirmDialog()`), requiring explicit keeper choice. |
| **No explanation** | Standard controls with self-evident, unambiguous labels. | User interaction. | Standard accessible naming via visible label or button text. |

### Core rules

- **Short supplementary explanation only:** Tooltips provide concise contextual clarification (1–2 sentences maximum). If an explanation requires more than two sentences, structured markup, or links, it must use persistent help text or a dedicated review dialog.
- **Never hover-only:** Every tooltip must be discoverable and operable via keyboard focus and explicit touch interaction. Desktop hover must never be the only path to open or read a tooltip.
- **Never the sole accessible name:** Tooltips must never supply an interactive control's only accessible name. An interactive element must have its own visible label or `aria-label`. The tooltip provides supplementary description linked via `aria-describedby`, never replacing `aria-label` or visible text.
- **Never hide safety-critical or destructive information:** Safety-critical telemetry constraints, destructive action warnings, animal-welfare cautions, consent requirements, and validation errors must remain permanently visible in the primary layout. Never collapse these behind a tooltip.
- **Disabled controls and capability gating:** Disabled native form controls do not emit keyboard focus or pointer events in browsers. When explaining why a control is disabled (e.g. missing camera hardware, locked topology), visible copy is preferred and linked via `aria-describedby`. When an anchored tooltip is used on a disabled control, the control must be enclosed in a focusable wrapper trigger (e.g. `<span tabindex="0" class="tooltip-trigger-wrapper">`) with appropriate `aria-disabled="true"` semantics.
- **Action controls on touch devices:** Actionable controls (buttons, navigation links, toggle switches) must execute their action on a single tap. They must never require a double tap or tap-toggle to view help. On touch devices, actionable controls receive an inline help affordance (a small glyph with a >=44x44px effective hit area) rather than hijacking the control's primary touch event.

## 2. Interaction contract

The tooltip system provides consistent, non-intrusive, and predictable behavior across desktop and touch viewports.

### Authoring contract

Declarative attributes and DOM patterns govern tooltip integration across all views:

- **`data-tooltip="short text"`:** Attaches supplementary contextual text to any element. The content is rendered strictly via `textContent` (never `innerHTML`) to prevent XSS.
- **`data-tooltip-placement="top|bottom|left|right|auto"`:** Specifies the preferred placement (`top`, `bottom`, `left`, `right`, or `auto`, which defaults to top-first). If the preferred side lacks space in the viewport, the positioning engine falls back automatically to an orientation that fits.
- **`data-tooltip-touch="toggle"`:** Opt-in attribute that enables tap-toggle interaction exclusively for display-only triggers (status chips, informational badges, disabled controls with wrapper). This attribute must never be placed on an actionable control.
- **`button.help-trigger` affordance:** An inline hint paired with actionable controls or dense settings. It sits on the same line as the text or control it explains and reads as a small, quiet glyph (`--text-base`, muted `--text-secondary`, no border or filled disc) — never a standalone circle or an extra stacked row — so it adds no row or line height. Its visual box stays text-sized (`inline-size`/`block-size: 1em`); the minimum 44x44px **effective** touch target is an invisible `::after` overlay sized with `var(--touch-target-min)` that extends the hit area without bloating the box. Because the overlay is anchored at the glyph and extends toward the **trailing edge**, keep trailing whitespace there or place the hint last on its line — never place it immediately before another control. No ancestor may gain an `overflow: auto`/`hidden` scroll region, which would clip the effective target. Requires `data-tooltip="…"` and an `aria-label` explicitly naming what it explains (e.g. `aria-label="About Remove assignment"`), uses `type="button"`, is keyboard-operable and touch-toggleable (`data-tooltip-touch="toggle"`), never carries `title`, and performs no action other than toggling contextual help. Focus shows the global `:focus-visible` ring.
- **Focusable wrapper for disabled controls:** Native disabled form elements (`button[disabled]`, `input[disabled]`) suppress pointer and focus events. When providing tooltips for disabled controls, wrap the element in a focusable trigger container (e.g. `<span tabindex="0" data-tooltip="…" role="group" aria-disabled="true">`) so keyboard and touch users can discover why the action is disabled.
- **Title attribute deduplication:** If a trigger element carries both a native `title` attribute and `data-tooltip`, the runtime removes `title` as soon as the tooltip is shown, preventing duplicate browser-native tooltip rendering.

### Triggers and dismissal

- **Hover:** Entering the trigger element displays the tooltip immediately on pointerover (`pointerType !== 'touch'`). Leaving the trigger dismisses it immediately, unless keyboard focus is still on the trigger (focus and pointer each hold the tooltip open independently).
- **Keyboard focus:** Receiving focus via Tab displays the tooltip immediately without delay. Moving focus away (blur) immediately dismisses the tooltip, unless the mouse pointer is still hovering over the trigger. Focus is never trapped or moved into the tooltip; keyboard navigation continues down the document tree naturally.
- **Touch interaction:** On touch devices, focusing a non-toggle trigger (including tap focus) shows the tooltip. Triggers carrying `data-tooltip-touch="toggle"` toggle open and closed on tap. Actionable controls (buttons, links, inputs) must not use `data-tooltip-touch="toggle"` and must use an adjacent help affordance (`button.help-trigger`) so their single tap still performs the primary action.
- **Dismissal:** Pressing `Escape` while a tooltip is visible dismisses it immediately. When open, `Escape` is consumed by the tooltip (`event.preventDefault()`, `event.stopImmediatePropagation()`) and does not reach an enclosing dialog. Tapping or clicking outside the tooltip and trigger (outside-press) immediately dismisses the tooltip. Scrolling the containing page or viewport that causes the trigger to exit view dismisses the tooltip. Escape and outside-press release both the pointer and focus holds, so the tooltip stays dismissed until it is requested again.
- **Single active instance:** At most one tooltip node is created on `document.body`, and at most one tooltip may be visible across the application at any time. Activating any tooltip immediately dismisses any previously visible tooltip.

### Motion and accessibility

- **Reduced motion:** When the user enables `prefers-reduced-motion: reduce`, all transition durations, fades, and scale animations are disabled. Tooltips appear and dismiss instantaneously.
- **DOM hosting and clipping containment:** The single tooltip DOM node is hosted on `document.body` unconditionally, including when triggers reside inside an open modal dialog (`[aria-modal="true"]`). Because `--z-tooltip` (13025) paints above `--z-modal` (1001) and `--z-onboarding` (12000), tooltips remain visibly layered above dialog backdrops and modal content. Unconditional body hosting guarantees the tooltip cannot be offset by a modal card's filter or transform containing block, nor clipped by an ancestor's `overflow: hidden` or `overflow: auto`. Because `aria-describedby` resolves IDs across document subtrees, screen readers associate the supplementary description without requiring the tooltip node to live inside the modal container.
- **Opaque, legible surface:** The tooltip surface must be effectively opaque so underlying page content can never read through and double with the copy (a translucent `--card-bg` plus `backdrop-filter` does not guarantee legibility). It keeps the dark-forest glass tint by layering the translucent card tint over a solid base — `background-color: var(--forest-dark); background-image: linear-gradient(var(--card-bg), var(--card-bg))` — and the caret shares that surface with `background: inherit`. The existing `--card-border` border is retained. Body text (`--text-primary`) holds roughly 15:1 contrast against the composited surface regardless of what is behind the bubble, comfortably above the WCAG AA 4.5:1 floor. `backdrop-filter` is intentionally not used: an opaque surface makes it a no-op and it never guaranteed legibility.
- **Semantic layer hierarchy:** Tooltip overlays render on the semantic layer `--z-tooltip` (z-index: 13025). This positions tooltips above toasts (`--z-toast`: 13000) and below modal-safe system dialogs (`--z-system-dialog`: 13050).

## 3. Mobile contract

Contextual help must work reliably on narrow mobile viewports down to 320px width without breaking layouts or interfering with critical touch targets.

- **Display-only elements:** Non-interactive or display-only elements (e.g. status chips, metric labels, static icons, disabled controls with wrapper) can opt into `data-tooltip-touch="toggle"` to toggle the tooltip on tap. Tapping again or tapping outside dismisses it.
- **Actionable controls:** Interactive buttons, links, inputs, and switches preserve their primary single-tap execution. They must never carry `data-tooltip-touch="toggle"`. Contextual help is provided by placing an inline dedicated help affordance (`button.help-trigger`) whose text-sized glyph keeps a minimum 44x44px effective hit area (`::after` overlay). Tapping the hint reveals the tooltip without triggering the primary action. On touch devices, focusing a non-toggle trigger (including tap focus) shows the tooltip.
- **Responsive sizing and wrapping:** Tooltip sizing uses `max-width: min(16rem, calc(100vw - 2 * var(--space-3)))` with `font-size: var(--text-sm)`, so the bubble reads as a small inline note. There is no minimum width. Text wraps naturally (`white-space: normal`, `overflow-wrap: anywhere`) with no horizontal overflow at 320px minimum viewport width. Padding is `var(--space-2) var(--space-2-5)` and reduces to `var(--space-1-5) var(--space-2)` at viewport widths below 480px.
- **Trigger visibility and viewport clamping:** The positioning engine defaults to top-anchored or bottom-anchored placement with collision detection against all four viewport edges to keep the trigger visible during normal browsing. However, in degenerate viewports (such as extremely small heights or heavily zoomed displays where space on all sides is insufficient), viewport boundary clamping prioritizes keeping the tooltip on-screen and readable, which can force the tooltip to partially overlap the trigger.
- **Viewport tracking:** Tooltip position recalculates dynamically on scroll, window resize, and `visualViewport` geometry changes (such as virtual keyboard appearance or pinch-zoom). When the triggering element scrolls out of the visible viewport, the tooltip automatically dismisses.

## 4. Current-pattern inventory (pre-migration state)

Prior to Issue #589, contextual help relied on fragmented, desktop-biased implementations with zero unified `role="tooltip"` usage:

- **Native `title` attributes:**
  - `public/html/03-ambient-header.html:34`: Native `title="Select date"` on `#date-select` date input in the ambient header.
  - `public/app/features/terrarium-manager/index.js:450,539`: Dynamic capability titles in `setControlCapability()`, setting `el.title` on disabled controls when camera or sensor capabilities are missing.
  - `public/app/features/residents/roster.js:99,102`: Locked action controls setting native `title` on disabled primary resident radios and disabled resident remove buttons.
  - `public/app/features/trends/event-timeline.js:95`: Event timeline markers rendering `<i>` tags with native `title` describing event labels and timestamps.
  - `public/app/domain/photo-caption.js:36-40`: Photo capture timestamps, upload timestamps, and truncated filenames rendering native `title` attributes on `<time>` and `<p>` tags (since removed).
- **Native `title` shortcomings:** Inaccessible on mobile/touch devices, inaccessible to screen-magnifier users, inconsistent across screen readers, slow/unconfigurable browser hover delays, unstyled, and unclampable.
- **Existing `aria-describedby` help blocks:** Form validation errors and static field hints exist across Settings and Onboarding forms, but lacked a floating, transient pattern for compact utility bars and table actions.
- **Chart.js trend tooltips:** Chart canvas tooltips rendered in Trends (`public/app/features/trends/`) use Chart.js canvas drawing callbacks. These are a separate canvas-based interaction contract and are strictly out of scope for the DOM tooltip component.

## 5. Migrated surfaces

These surfaces now use the contract above; the native `title` attributes inventoried for them were removed. The Trends event-marker `title` (section 4) was also removed, but deliberately **not** replaced with a tooltip: those markers render inside `.chart-event-track`, which is `aria-hidden="true"` and 3px tall, so a tooltip trigger there would be unreachable by assistive technology and untappable on touch. The track is treated as decorative and the timing is read from the Data Report instead.

1. **Sensor Manage tray actions (`public/app/features/settings/sensors-summary.js`):** one inline `button.help-trigger` hint per manageable row, on the Manage control's line and outside the `role="menu"` tray, explains Rename vs Reassign vs Remove assignment without disturbing menu/menuitem semantics.
2. **Sensor logical-series flows (`public/app/domain/sensor-logical-series.js`, `public/app/features/settings/sensors/logical-action.js`, `public/app/features/settings/sensors-summary.js`):** the rename field and each control of the new-series/reassign form link persistent `aria-describedby` help for the handoff and calibration consequences; a tooltip covers only the "logical series" term. The new-series help is linked **per control**, not to the `.sensor-logical-form-grid` wrapper: a group-level `aria-describedby` is announced once on group entry, so a screen-reader user who tabs straight to a field never hears the consequence. The wrapper keeps `role="group"` for structure but stays undescribed, otherwise the same sentence is announced twice. This matches the rename form's existing per-field pattern. Form validation adds its inline `.field-error` as an **additional** `aria-describedby` token (`applyFieldValidity` in `public/app/core/form-validation.js` tokenizes and appends), so the persistent help survives a validation failure instead of being replaced by the error id.
3. **Timelapse disabled-control capability titles (`public/app/features/terrarium-manager/index.js`):** native `title` writes are gone; disabled controls link the already-visible capability message through `aria-describedby` (with exact token restore on re-enable), because disabled controls emit no focus or pointer events.
4. **Photo captions (`public/app/domain/photo-caption.js`, `public/app/features/evidence/caption.js`):** timestamps keep the machine-readable instant in `datetime` and their full meaning in announced text — `photoCaption()` in a visually-hidden span, the evidence caption in its own caption text — so a caption never becomes a tab stop for a seconds-only tooltip. The old CSS-truncated filename tooltip was **removed rather than migrated**: no served timeline item carries a `filename` (the camera, upload, and note sources in `lib/timeline-sources.js` never forward one), so the branch was unreachable dead code that would have rendered a keyboard tab stop with nothing to reveal. Filenames are deliberately kept out of timeline captions entirely, as documented in [`overview-timeline.md`](overview-timeline.md). Re-adding one is a product and privacy decision about serving stored filenames, not a rendering fix.
5. **Header date input and locked resident actions (`public/html/03-ambient-header.html`, `public/app/features/residents/roster.js`):** the redundant date-input `title` is removed, and locked resident controls keep their persistent topology note instead of a hover-only tooltip.

## 6. Non-goals and evidence commands

### Non-goals

- **Chart.js canvas tooltips:** Telemetry and trend chart tooltips are drawn inside HTML5 `<canvas>` elements by Chart.js. They operate under independent touch and canvas dismissal rules (documented in [`DESIGN.md`](../../DESIGN.md#data-visualization)) and are not replaced by this component.
- **Replacing persistent safety copy:** Tooltips must never replace visible, persistent copy for animal welfare ranges, destructive warnings, or safety disclosures.
- **Replacing form validation summaries:** Form validation errors remain inline DOM elements linked via `aria-describedby` and `aria-invalid` (documented in [`DESIGN.md`](../../DESIGN.md#validation-and-error-indication)).
- **Replacing modal dialogs:** Multi-step workflows, forms, or confirmations with interactive choices must use dialogs or inline panels, not tooltips.

### Decisions

- **Screen-reader verification is a stated limitation:** announcement *timing* for `aria-describedby` cannot be verified headlessly; it needs real assistive technology and a human. The DOM/ARIA wiring stays unit-tested in `tests/frontend/tooltip.vitest.js`, and real screen-reader verification is a known limitation, not a blocker.

### Evidence commands

Verification and regression gates for tooltip component and documentation changes:

- `npx vitest run --config vitest.config.mjs --configLoader native tests/frontend/tooltip.vitest.js tests/frontend/tooltip-geometry.vitest.js`: unit coverage for the trigger lifecycle, ARIA wiring, dismissal, and placement geometry.
- `npx playwright test --config=playwright.smoke.config.js tests/smoke/tooltip-help.spec.js`: browser smoke for hover, keyboard, touch, Escape, outside-press, 320px containment, and the modal-hosted case.
- `npx playwright test --config=playwright.config.js tests/visual/tooltip-help.spec.js`: visual baselines for the stand and the open tooltip at desktop, tablet, 390px, and 320px.
- `npm run check:design`: Design drift guard verifying alignment with `DESIGN.md` tokens and guidelines.
- `npm run ci:all`: Full continuous integration suite verifying all structure, lint, Node, frontend, Python, browser, and visual stages pass.
