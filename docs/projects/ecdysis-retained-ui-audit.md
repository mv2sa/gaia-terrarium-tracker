# Project Ecdysis: Retained-UI Audit (#593)

This document records the systematic design-system and usability audit of shipped user-facing
surfaces for Project Ecdysis milestone **EX-11 readiness** (GitHub issue #593), evaluating the application against
[`DESIGN.md`](../../DESIGN.md), `/style-guide`, feature-specific UI contracts, and representative
real-data/Arcadia states.

---

## 1. Context and Objective

Project Ecdysis establishes a deletion-first simplification of Gaia: shed low-value automated
analysis machinery, protect reliable environmental and care evidence, and add only bounded
keeper-facing capabilities that justify their operational complexity.

With the delivery of releases **2.2.0 through 2.8.6** (covering EX-01 through EX-10 and EX-12),
all feature and simplification milestones are deployed. Prior audits (such as Sensor Manage in
`BW-07-v10-manage-picasso`) revealed that automated geometry checks and functional test suites can
pass completely while shipped interfaces suffer from subtle Picasso violations: missing card
boundaries, text-like actions without button affordance, collapsed spacing, ambiguous control
states, and unstructured metadata.

Issue **#593** provides the final retained-UI audit required by **EX-11 / #635** before
integrated release candidate verification. Its objective is to proactively identify design-system,
accessibility, and interaction defects across all shipped surfaces, classify them into a
prioritized inventory, and remediate high-impact and release-blocking issues in bounded vertical slices.

---

## 2. Audit Scope and Surface Inventory

The audit covers all active user-facing interfaces across eight primary surface groups. Server-rendered
local authentication pages (`/login`, `/recover`, `/accept-invite`, `/reset-password`, `/reset-request`)
are governed by the Project Picasso/Amora auth contracts and are excluded from this audit.

### S1: App Shell & Global Chrome

- **Header & Navigation**: Gaia compact logo, title gradient, terrarium switcher button and glass popover (`#terrarium-picker-panel`), live connection/status indicator, header date picker.
- **Banners & Chrome**: Arcadia demo ribbon (`#demo-mode-ribbon`), shared issue banner (`#agy-issue-banner`) across critical, warning, and info priority tiers.
- **Sidebar & Tabs**: 4-tab sidebar navigation buttons (`tab-overview`, `tab-timeline`, `tab-trends`, `tab-settings`).
- **First Paint & Feedback**: First-paint critical dark canvas, `#app-loading-splash` brand spinner and fail-safe reload, notification toasts (`#toast-container`).

### S2: Overview Tab (`tab-overview`)

- **Multi-enclosure grid** (`.overview-grid`): multi-terrarium layout, responsive card wrapping.
- **Enclosure card** (`.overview-card`): hero thumbnail, status badges, mean metric displays (`.overview-mean-metric`).
- **Disclosures**: probe details disclosure (`<details class="overview-probe-disclosure">`), saved target ranges, camera thumbnail cards.
- **Checklist card**: `#onboarding-checklist-card` for first-run or unconfigured enclosures.

### S3: Timeline Tab (`tab-timeline`)

- **Filter bar**: Source filter buttons (`Camera`, `Uploads`, `Notes`) with `aria-pressed` states.
- **Observation cards**: Thumbnail framing, capture timestamp vs upload timestamp hierarchy, photo caption disclosures (`docs/features/retained-frontend.md`).
- **Evidence overlays**: Motion and resident sighting chips, confirmation prompt, false-positive resolution toast, neutral "➖ Dismiss" button.
- **Caretaker Log**: Caretaker log modal (`#caretaker-modal`), note text formatting, revision tags, inline error states with retry.
- **Lightbox**: Modal image inspection (`#lightbox`) with full-resolution display and recovery action.

### S4: Uploads Tab

- **Upload gallery**: Multi-image grid, upload dropzone/picker, upload provenance.
- **Analysis status**: Background analysis state indicators per card.
- **Curation chips**: Picture of the Month spotlight, photo award chips and warning/gold score badges.

### S5: Trends Tab (`tab-trends`)

- **Controls bar**: Date range chip strip (`24h`, `7d`, `30d`, `90d`, `1y`, `2y`), comparison selector dropdown, target bands switch, 24h environmental events switch.
- **Telemetry cards**: 4 primary telemetry cards (Temperature, Humidity, Gradient & Spread, Room Reference Delta).
- **Result states**: All six canonical chart plot states (`loading`, `refreshing`, `empty`, `unavailable`, `partial`, `error` with retry).
- **Insights grid**: Deterministic telemetry insight summary cards.

### S6: Settings Tab (`tab-settings`)

- **Subpage Navigation**: 6-category chip navigation (`setup-hardware`, `timelapse-capture`, `residents-care`, `environmental-setup`, `bioactive-inventory`, `data-support`).
- **Subpage 1 (Setup & Hardware)**: Setup Validation check rows, Dashboard Configuration (enclosure branding, units, time format, mean probe selection), Enclosure hardware and camera placement.
- **Subpage 2 (Timelapse & Sensors)**: Sensor Assignment (V9 read-only, V10 Manage dropdown, purpose review), Timelapse Configuration (Daily Best automatic mode, All Photos per-filter switches and sliders, date/time range, player shell, saved video selection).
- **Subpage 3 (Residents & Care)**: Residents roster, primary resident badge, identity-reference photos, Care Profiles, resident weight history and graph.
- **Subpage 4 (Environmental Setup)**: Target ranges, structured schedule rows for Lighting, UVB, Fogger/Misting, and Fans.
- **Subpage 5 (Bioactive Inventory)**: Non-destructive Bioactive toggle, Substrate & Soil, Clean Up Crew, Plant Inventory.
- **Subpage 6 (Data & Support)**: Data Report download, Historical analysis archive catalog and pagination, Backup & Restore dry-run/apply, Support & Diagnostics bundle generator, Account Management, Passkeys, Add/Remove Terrarium.

### S7: Modals, Dialogs & System Confirmations

- **System Dialogs**: Dynamic `#system-dialog-modal` via `showConfirmDialog()` and `showAlertDialog()` (destructive action warnings, acknowledgment checkboxes, scrollable review regions).
- **Specialized Modals**: `#resident-lifecycle-modal`, `#legacy-profile-modal`, `#overview-data-report-modal`, `#account-promotion-modal`, `#account-owner-action-modal`, `#account-reenable-modal`, `#onboarding-overlay` (3-step wizard).

### S8: Cross-Cutting Edge States

- **Data States**: Populated Arcadia synthetic fleet, empty states (`renderEmptyState()`), error states (`renderErrorState()`), capability-off (no-camera, no-sensors), pending/busy states (`aria-busy="true"`).
- **Content Variations**: Long resident names, long enclosure IDs, long caretaker notes (`overflow-wrap: anywhere`).
- **Form States**: Unsaved dirty tracking, `.field-invalid` danger outlines, `.field-error` inline messages, disabled controls.

---

## 3. Viewport and Interaction Matrix

Each surface is evaluated under five standardized viewports and four interaction conditions:

| Viewport Category | Resolution | Focus / Evaluation Intent |
| --- | --- | --- |
| **Desktop** | `1440×900` | Full layout, side-by-side cards, data visualization clarity, multi-column forms |
| **Tablet Portrait** | `768×1024` | 2-column to 1-column responsive collapse, navigation reachability, chart aspect ratios |
| **Mobile Standard** | `390×844` | Single-column cards, full-width charts, touch target sizes, floating action visibility |
| **Mobile Narrow** | `320×900` | Extreme narrow boundary: zero horizontal page overflow, text wrapping, chip non-clip |
| **Short Landscape** | `844×390` | Low vertical height: modal and dialog scroll containment, sticky action headers |

### Interaction & Accessibility Conditions

1. **Keyboard Focus**: Visible `:focus-visible` ring across all interactive controls; modal focus trapping and Escape key dismiss; no focus loss on dynamic content replacement.
2. **Reduced Motion**: Respects `@media (prefers-reduced-motion: reduce)`; animated transitions disabled or simplified; no infinite looping decorative motion.
3. **200% Zoom / Text Scaling**: Content reflows without overlapping, clipping, or breaking interactive affordances.
4. **Touch Targets**: Minimum 44×44px hit areas on touch viewports for buttons, switches, select triggers, and date chips.

---

## 4. Findings Classification Taxonomy

Findings are classified according to the taxonomy established in GitHub issue #593:

1. **Release-blocking regression**: Functional defect, data-loss risk, broken navigation, or visual collapse that breaks core keeper workflows.
2. **High-impact usability/accessibility defect**: Severe friction, missing keyboard focus, contrast failure, ambiguous interactive affordance, or misleading control state.
3. **Visual consistency debt**: Minor spacing/token drift, slight misalignment, non-canonical font sizes, or cosmetic inconsistencies that do not impede usage.
4. **Intentionally different and compliant**: Intentional design deviations documented in feature contracts (e.g. Settings cyan card headers, Oracle danger switches).

---

## 5. Consolidated Audit Findings Inventory

### Category 1: Release-Blocking Regressions

#### FINDING-002: Native browser `window.confirm()` used in timelapse video deletion

- **Surface**: S6 (`public/app/features/core/render-status.js:50-53`)
- **Classification**: Release-blocking regression
- **Observed Behavior**: Clicking `#btn-delete-timelapse` executes a native browser `window.confirm(`Delete generated video ${filename}? ...`)`.
- **Expected Picasso Rule**: `DESIGN.md:114` explicitly mandates: *"System confirmations and alerts must use `showConfirmDialog()` and `showAlertDialog()`, never browser-native dialogs. Destructive confirmations name the affected record and what remains unchanged; ... Cancel makes no destructive request."*
- **Remediation**: Replace `window.confirm` with `await showConfirmDialog({ title: 'Delete video?', message: 'Delete generated video ' + filename + '? Original photos will not be affected.', confirmLabel: 'Delete', cancelLabel: 'Cancel', variant: 'danger', icon: '🗑️' })`.

#### FINDING-003: Onboarding wizard layout blowout on short landscape viewports (`844×390`)

- **Surface**: S7 (`public/css/14-onboarding.css:16-24, 123-128`, `public/html/16-onboarding-wizard-scripts-close.html`)
- **Classification**: Release-blocking regression
- **Observed Behavior**: `.onboarding-modal` has `max-height: 90vh` (351px on 390px viewport height) but lacks `overflow: hidden`. `.onboarding-body` enforces `min-height: 480px`. In short landscape viewports (`844×390`), width is 844px (> 768px). The modal body expands to >= 480px, exceeding the card's `max-height: 90vh` and pushing `.onboarding-footer` (Back, Next, Create Enclosure buttons) completely off-screen, making the onboarding wizard uncompletable.
- **Expected Picasso Rule**: `DESIGN.md:116`: Dialogs must preserve viewport containment on short screens with content-bounded scrolling and reachable actions.
- **Remediation**: Add `overflow: hidden; display: flex; flex-direction: column;` to `.onboarding-modal`, and in `@media (max-height: 540px)`, reset `.onboarding-body` to `min-height: 0; max-height: calc(90vh - 120px); overflow-y: auto; overscroll-behavior: contain;`. **Resolved in Slice R2** (PR #730).

---

### Category 2: High-Impact Usability & Accessibility Defects

#### FINDING-001: Timelapse generation leaves controls editable and lacks cancel affordance

- **Surface**: S6 (Settings → Timelapse Configuration, `#timelapse-settings-section`)
- **Classification**: High-impact usability/accessibility defect
- **Observed Behavior**: During active timelapse video rendering (`renderState.status === 'rendering'`), only the Generate button is disabled (`🎬 Rendering Video...`). All other inputs—Mode selector, Output selector, Downscale switch, Cinematic cross-fade switch, per-filter enable switches, sensitivity sliders, and custom date/time fields—remain fully interactive. Changing sliders or toggles mid-render creates ambiguity about whether parameters affect the in-flight video. Furthermore, there is no cancel button to abort an unwanted or slow render.
- **Expected Picasso Behavior**: While generation is active, all render-input controls must be locked (`disabled`, `aria-disabled="true"`, muted appearance), and the container must expose `aria-busy="true"`. A prominent Cancel action must be available in the progress container. Clicking Cancel must open `showConfirmDialog()` to confirm intent before sending an abort request, safely cleaning up temporary scratch files and returning the UI to idle.
- **Remediation**: Scheduled as **Slice R1**.

#### FINDING-004: Overview Data Report modal missing Escape key handling, focus trap, and focus restoration

- **Surface**: S2 (`public/html/15-overlays-lightbox-photo-picker.html:86-146`, `public/app/features/overview/index.js:52-163`)
- **Classification**: High-impact usability/accessibility defect
- **Observed Behavior**:
  - Pressing `Escape` does not dismiss `#overview-data-report-modal`.
  - `Tab` key focus is not trapped within the modal; pressing Tab navigates into underlying background elements.
  - Opening the modal does not programmatically focus the modal container or initial interactive field.
  - Closing the modal does not return focus to the triggering `[data-overview-report]` button.
  - Clicking the backdrop overlay does not dismiss the modal.
- **Expected Picasso Rule**: `DESIGN.md:116`: *"Modal dialogs must trap keyboard focus while open, restore focus on close, and prevent Escape/Tab key handling from leaking to underlying UI."*
- **Remediation**: Add Escape key listener, Tab focus trap, initial focus, focus return to triggering button, and backdrop click handler in `setupOverviewReportModal()`.

#### FINDING-005: Lightbox modal missing dialog semantics, focus trap, and focus restoration

- **Surface**: S3 (`public/html/15-overlays-lightbox-photo-picker.html:5-15`, `public/app/core/ui-primitives.js:122-147`)
- **Classification**: High-impact usability/accessibility defect
- **Observed Behavior**:
  - `#lightbox` markup has `<div class="lightbox-modal" id="lightbox" hidden>` without `role="dialog"`, `aria-modal="true"`, or `aria-label`.
  - When `openImageLightbox()` opens `#lightbox`, keyboard focus is not moved into the modal or its close button.
  - There is no `Tab` key trap; tabbing cycles through the invisible page behind the backdrop.
  - When closed, focus is not restored to the invoking thumbnail button (`.evidence-image-button`), leaving focus on `<body>`.
- **Expected Picasso Rule**: `DESIGN.md:116`, `docs/features/overview-timeline.md:197`: Modal dialogs must trap keyboard focus while open and restore focus on close.
- **Remediation**: Add `role="dialog" aria-modal="true" aria-label="Photo viewer"`, Tab trap, Escape handling with `preventDefault()`, and focus restoration to the triggering thumbnail.

#### FINDING-006: Caretaker modal unscrollable on short viewports ($\le$ 400px height)

- **Surface**: S3 (`public/css/03-cards-header.css:93-115`, `public/html/07-tab-observations-uploads.html:22-42`)
- **Classification**: High-impact usability/accessibility defect
- **Observed Behavior**: `.caretaker-modal` has `position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;` with no `overflow-y: auto;`. `.caretaker-modal-card` has no `max-height` or internal scrolling container. On short viewports ($\le$ 400px height, e.g. landscape phone or when virtual keyboard activates), the modal card vertically centers and overflows the viewport boundaries at both top and bottom. The header and/or Save/Cancel actions become permanently clipped and cannot be scrolled into view.
- **Expected Picasso Rule**: `DESIGN.md:116`: Dialogs must provide viewport-bounded scroll regions with reachable actions on short screens.
- **Remediation**: Add `overflow-y: auto;` and `padding: var(--space-4);` to `.caretaker-modal`, and give `.caretaker-modal-card` `max-height: min(100%, 90vh);` with `overflow-y: auto;`.

#### FINDING-007: Resident Lifecycle modal scrolls entire card instead of inner body on short viewports

- **Surface**: S7 (`public/css/11-settings-residents-care.css:666-674, 687-691`, `public/html/15-overlays-lightbox-photo-picker.html:19-32`)
- **Classification**: High-impact usability/accessibility defect
- **Observed Behavior**: `.lifecycle-modal-card` applies `overflow-y: auto` to the entire card. When content overflows on short landscape (or with virtual keyboard open), the header scrolls out of view and the action buttons (`.lifecycle-modal-actions`) are placed at the bottom inside the scrolling card rather than being fixed outside the scroll area.
- **Expected Picasso Rule**: `DESIGN.md:116`: Title and action buttons must remain visible outside the viewport-bounded scroll region.
- **Remediation**: Set `overflow: hidden; display: flex; flex-direction: column;` on `.lifecycle-modal-card`, and set `overflow-y: auto; overscroll-behavior: contain; flex: 1;` on `.lifecycle-modal-body`.

#### FINDING-008: Sub-44px touch targets across dismiss, chip, and slider controls

- **Surface**: S1, S2, S5, S6
- **Classification**: High-impact usability/accessibility defect
- **Observed Behavior**:
  - `.btn-close` in `04-layout-sidebar-controls.css:239-249` measures ~19px × 19px.
  - `#trend-comparison-select.compact-select` in `09-trends.css:106` specifies `min-height: 32px`.
  - `.settings-subpage-chip` in `10-settings-layout-forms.css:109-119` measures ~32px rendered height.
  - `.custom-range` in `10-settings-layout-forms.css:322` specifies `min-height: 28px`.
  - `.form-check` in general settings cards (`10-settings-layout-forms.css:460-471`) measures ~18-20px rendered height.
  - `.btn-sm` in `11-settings-residents-care.css:527-530` measures ~24-26px rendered height.
  - `#btn-caretaker-toggle` in `07-tab-observations-uploads.html:9` has `.btn-sm` yielding ~22px height.
- **Expected Picasso Rule**: `DESIGN.md:20, 77`: All interactive touch targets must satisfy a minimum dimension of 44×44px (`--touch-target-min: 44px`).
- **Remediation**: Enforce `min-height: var(--touch-target-min)` / `min-width: var(--touch-target-min)` across interactive triggers, buttons, switches, chips, and sliders, scoped to touch-class viewports. **Resolved in Slice R3** (`@media (pointer: coarse), (max-width: 768px), (max-height: 540px)`), with geometry assertions in `tests/smoke/sensor-assignment-spacing.spec.js`.

#### FINDING-009: Missing drag-and-drop dropzone affordance on timeline file upload

- **Surface**: S4 (`public/html/07-tab-observations-uploads.html:7-8`, `public/app/features/uploads/index.js:72-102`)
- **Classification**: High-impact usability/accessibility defect
- **Observed Behavior**: Uploading is only triggered by clicking `<button id="btn-trigger-upload">`, which invokes a hidden `<input type="file">`. There is no visual drag-and-drop dropzone container, and neither `uploads/index.js` nor `timeline/index.js` attaches `dragover`/`drop` event listeners.
- **Expected Picasso Rule**: `docs/features/uploads.md`, `DESIGN.md:124`: Uploads must expose a clear upload dropzone/picker affordance supporting direct drag-and-drop file ingestion alongside button activation.
- **Remediation**: Implement visual dropzone styling (`.upload-dropzone` with dashed border and drag-over highlight) and bind `dragover`/`dragleave`/`drop` event handlers to stream dropped image files into `uploadFiles()`. **Resolved in Slice R5**, with a shared file-list upload path, keyboard activation, and a non-image skip message.

---

### Category 3: Visual Consistency Debt

- **FINDING-010: Untokenized emerald green literal `#10b981` in `.custom-range`** (`public/css/10-settings-layout-forms.css:322, 581`). Accent-color and progress-fill used undefined `--color-primary-base`, falling back to `#10b981` instead of canonical `--forest-light`. **Resolved in Slice R4a.**
- **FINDING-011: Untokenized magic numbers across shell, timeline, and trends CSS** (`03-cards-header.css`, `04-layout-sidebar-controls.css`, `08-overlays-toast-sighting.css`, `09-trends.css`). Replace raw pixel values (`10px`, `12px`, `15px`, `18px`, `20px`, `44px`, `60px`, `1800px`) with named tokens. **Resolved in Slice R4a** (value-preserving; `blur(10px)`/`blur(15px)` left because no equal-valued token exists and replacing them would change rendering).
- **FINDING-012: Inline `style="display: none;"` and inline `onclick` handlers in Settings HTML** (`11-tab-settings-sensors-sighting-timelapse.html:8, 155`, `14-tab-settings-data-protection-support-manage.html:367`, `13-tab-settings-environment-schedules-crew.html:69, 94, 115, 132, 164`). Replaced inline `display` with the `hidden` attribute (with `.hidden` JS toggles), and inline `onclick` with a delegated `[data-schedule-add]` listener. **Resolved in Slice R4b.**
- **FINDING-013: Destructive Terrarium Removal button styled as `.btn.secondary` instead of `.btn.danger`** (`public/html/14-tab-settings-data-protection-support-manage.html:374`). **Resolved in Slice R4a.**
- **FINDING-014: Overview Data Report modal download button styled as `.btn.secondary` instead of `.btn.primary`** (`public/html/15-overlays-lightbox-photo-picker.html:132`). **Resolved in Slice R4a.**
- **FINDING-015: `#settings-residents-section` missing direct-child `h3`, breaking collapsible card conversion** (`public/html/12-tab-settings-residents-hardware-camera-soil.html:8-13`). Marked with `data-collapsible="false"`. **Resolved in Slice R4b.**
- **FINDING-016: Lowercase & non-canonical environmental events switch copy** (`public/html/08-tab-trends.html:26` - `"show 24 hours weather events"` instead of `"24h environmental events"`). **Resolved in Slice R4a.**
- **FINDING-017: Partial CSS co-location pollution in `07-uploads-gallery.css` and orphaned `#uploads-gallery` DOM query** (`07-uploads-gallery.css:64-358`, `public/app/features/uploads/index.js:16`). Setup/restore/account rules moved to `10-settings-layout-forms.css`, onboarding-checklist rules to `14-onboarding.css`, and the orphaned gallery-rendering path (`renderUploads`/`fetchUploads`/`resetUploadsForTerrariumSwitch` and its wiring) removed in favour of the Timeline upload surface. **Resolved in Slice R4c.**

---

### Category 4: Intentionally Different and Compliant

- **FINDING-018: Settings section heading cyan and capability empty states** (`01-tokens-reset-base.css`, `10-settings-layout-forms.css:166-182`, `terrarium-manager/index.js:536`). `DESIGN.md:95` explicitly designates `.settings-section h3` as the tab's canonical cyan card header exception to the sitewide `--forest-light` rule. Capability-unavailable camera/sensor cards show compact explanatory empty states rather than leaving blank subpages (`docs/features/settings-and-demo.md:144`).
- **FINDING-019: Trends dimension-stable chart plot covers and single polite live region** (`chart-state.js:122-139`, `09-trends.css:381-474`, `08-tab-trends.html:28`). All 6 chart states render within stable card dimensions announced by a single polite live region without alert storms (`docs/features/chart-loading.md`, `DESIGN.md:217`).
- **FINDING-020: Timeline source filters and caption precedence** (`07-tab-observations-uploads.html:14-18`, `timeline/index.js:22-25`, `photo-caption.js:26-51`). Source filters use independent toggle buttons with `aria-pressed`. Captions strictly prioritize local camera capture clock over upload time (`DESIGN.md:159-195`).
- **FINDING-021: System dialogs and Redline form validation conformance** (`components.js:310-397`, `form-validation.js:1-218`). Custom dialogs trap focus with Tab/Shift+Tab, handle Escape, store `previousFocus`, and restore focus on dismissal. Form validation applies `.field-invalid` danger outlines, links inline `.field-error` with `aria-describedby`, and clears live on change (`DESIGN.md:116-156`).

---

## 6. Remediation Roadmap & Slices

The findings are grouped into four independently reviewable vertical remediation slices:

### Slice R1: Timelapse Generation Lock & Confirm-Dialog Cancel (High-Impact UX & Regression)

- **Addresses**: `FINDING-001` (In-progress timelapse controls lock & cancel dialog) and `FINDING-002` (Native browser `window.confirm()` in video deletion).
- **Deliverables**:
  - Lock all generation inputs (`#timelapse-mode`, `#timelapse-output`, `#timelapse-downscale-hd`, `#timelapse-crossfade`, filter switches, sliders, custom date/time inputs) while rendering.
  - Add neutral `.btn secondary` Cancel button in `#timelapse-progress-container`.
  - Wire Cancel button to `showConfirmDialog()` (*"Cancel timelapse generation? The partial video will be discarded."*).
  - Replace native `window.confirm()` in video deletion with `showConfirmDialog()`.
  - Implement `POST /api/timelapse/cancel` with per-terrarium `AbortController` mapping and clean process termination via `SIGKILL`.
  - Update frontend tests (`timelapse-filter-controls.vitest.js`, `timelapse-quality-status.vitest.js`) and server tests (`timelapse.test.js`, `timelapse-daily-best.test.js`).
  - Update `/style-guide` with locked-state example and `docs/features/retained-frontend.md`.

### Slice R2: Modal & Dialog Accessibility & Short-Landscape Containment (High-Impact Accessibility & Regression)

- **Addresses**: `FINDING-003` (Onboarding wizard short-landscape blowout), `FINDING-004` (Overview Data Report modal Escape/focus trap), `FINDING-005` (Lightbox dialog semantics/focus trap), `FINDING-006` (Caretaker modal short-viewport scroll), and `FINDING-007` (Lifecycle modal body scroll).
- **Deliverables**:
  - Contain dialog scrolling within modal bodies, preserving fixed headers and footers across short landscape viewports (`844×390`).
  - Implement Tab key focus trapping, Escape key dismiss, and focus restoration across Overview Data Report modal and Lightbox.
  - Add `role="dialog" aria-modal="true" aria-label="Photo viewer"` to `#lightbox`.
  - Add regression tests in `tests/frontend/overview-feature.vitest.js` and `tests/frontend/event-listeners-seam.vitest.js` (unit-level focus-trap/Escape coverage; no separate visual/smoke layer was required).

### Slice R3: Touch Target Sizing >= 44px (High-Impact Accessibility)

- **Addresses**: `FINDING-008` (Sub-44px touch targets on `.btn-close`, `#trend-comparison-select`, `.settings-subpage-chip`, `.custom-range`, `.form-check`, `.btn-sm`, `#btn-caretaker-toggle`).
- **Deliverables**:
  - Enforce `--touch-target-min: 44px` box sizing across dismiss buttons, subpage chips, form checks, compact selects, range sliders, and small buttons.
  - Add geometry assertions in `tests/smoke/sensor-assignment-spacing.spec.js`.

### Slice R4a: Visual Consistency & Token Hygiene (Consistency Debt)

- **Addresses**: `FINDING-010` (un-tokenized emerald literal), `FINDING-011` (untokenized magic numbers), `FINDING-013` (destructive button variant), `FINDING-014` (report download button variant), and `FINDING-016` (environmental events toggle copy).
- **Deliverables**:
  - Replace un-tokenized literals with CSS custom properties (`--forest-light`, `--space-*`, `--glass-blur`).
  - Update button variant classes (`#btn-remove-terrarium` to `.btn.danger`, `#btn-download-overview-report` to `.btn.primary`).
  - Standardize environmental events toggle copy to `"24h environmental events"`.

### Slice R4b: DOM Hygiene & Dead-Code Cleanup (Consistency Debt)

- **Addresses**: `FINDING-012` (inline `style="display: none;"` and inline `onclick` handlers), `FINDING-015` (`#settings-residents-section` direct-child `h3`), and `FINDING-017` (partial CSS co-location pollution and orphaned `#uploads-gallery` DOM query).
- **Deliverables**:
  - Replace inline `style="display: none;"` with the `hidden` attribute; replace inline `onclick` handlers with delegated event listeners and retire the corresponding inline-global bridge entries.
  - Restructure or mark `#settings-residents-section` with `data-collapsible="false"`.
  - Clean up dead CSS and the orphaned `#uploads-gallery` query in the uploads module.

### Slice R5: Timeline Drag-and-Drop Upload Dropzone (High-Impact Usability)

- **Addresses**: `FINDING-009` (missing drag-and-drop dropzone affordance on timeline file upload).
- **Deliverables**:
  - Add a visual `.upload-dropzone` affordance (dashed border, drag-over highlight) alongside the existing upload button/picker.
  - Bind `dragover`/`dragleave`/`drop` handlers that stream dropped image files into the existing `uploadFiles()` path, preserving the terrarium request-context guard.
  - Cover the new behavior with focused tests and synchronize `/style-guide` and `docs/features/uploads.md`.

---

## 7. Data Privacy and Evidence Protocol

- **Zero Private Data**: In compliance with repository contracts, real animal records, private photos, caretaker names, and host credentials are strictly prohibited from being committed.
- **Synthetic Testing**: All automated screenshots and visual regression runs use the deterministic, populated **Arcadia demo fleet** (`playwright.arcadia.config.js`) and isolated smoke test fixtures.
- **Human Review**: Visual inspection findings and review checkpoints are conducted directly by the keeper/owner via local browser sessions.

---

## 8. Remediation Progress Ledger

| Slice | Findings | Status | Evidence |
| --- | --- | --- | --- |
| R1 | FINDING-001, FINDING-002 | Merged | PR #729 (`3719c649`); timelapse generation lock and confirm-dialog cancel. |
| R2 | FINDING-003, FINDING-004, FINDING-005, FINDING-006, FINDING-007 | Merged | PR #730 (`38e8b567`); modal focus trapping, Escape dismiss, and short-landscape containment. Unit coverage in `tests/frontend/overview-feature.vitest.js` and `tests/frontend/event-listeners-seam.vitest.js`; full gate passed. |
| R3 | FINDING-008 | Merged | PR #731 (`ae8eccf3`); scoped touch-target sizing (`@media (pointer: coarse), (max-width: 768px), (max-height: 540px)`) with geometry assertions in `tests/smoke/sensor-assignment-spacing.spec.js`. |
| R4a | FINDING-010, FINDING-011, FINDING-013, FINDING-014, FINDING-016 | Merged | PR #732 (`e2785aef`); `--forest-light` token, spacing/layout literals tokenized, button variants, and canonical trends copy. |
| R4b | FINDING-012, FINDING-015 | Merged | PR #733 (`79203caf`); `hidden` attribute + `.hidden` toggles, delegated `[data-schedule-add]` listeners, and `data-collapsible="false"` on the residents section. |
| R4c | FINDING-017 | Merged | PR #735 (`a4d7888b`); orphaned uploads-gallery dead code removed and CSS partial co-location restored (`24-settings-support.css`). |
| R5 | FINDING-009 | Merged | PR #734 (`926b5705`); Timeline `.upload-dropzone` with shared file-list upload path, drag-over affordance, keyboard activation, and non-image skip message. |

All 21 findings are dispositioned: 17 resolved by Slices R1–R5 and 4 recorded as intentionally
different and compliant (FINDING-018 through FINDING-021). Every remediation slice merged to `master`
with the full 39-command gate passing. The audit is complete and hands off to EX-11 integrated
candidate verification; release reservation and deployment remain separately authorized.
