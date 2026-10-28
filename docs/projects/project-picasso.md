---
project: "Picasso"
description: "Design-system consistency, accessibility, and visual regression."
status: complete
availability: "not-applicable"
availability_note: "Shared design-system and visual-regression infrastructure; historical feature examples do not establish current feature availability."
current: "PB-01/PB-02 and PB-03 Phosphor Regular + 5 custom SVGs + typography role refinement deployed in 3.16.0 (0e8cab93); visual suites blocking."
next: "Maintain design tokens, iconography, typography, components, and blocking visual regression as living design infrastructure."
updated: "2026-10-27"
---

# Project Picasso — Tracker

> **STATUS: ✅ COMPLETE (MAINTENANCE) — PB-01 checkbox/toggle family and PB-02 button system shipped (PB-02 in release 3.5.0, PB-01 earlier); visual regression blocking since `de7d7daf` (2026-09-07).**
> Design tokens, components, and baselines are maintained as living infrastructure through `DESIGN.md`,
> `check:design`, and blocking visual regression suites. PB-01 and PB-02 evidence is recorded below.

Design cohesion and living style guide for the Terrarium Tracker dashboard. The goal was to make
the existing dark forest / glass morphism UI intentional, accessible, and reproducible across
arbitrary terrariums — not to redesign, but to systemize what was already working.

> **Origin:** A Playwright visual audit (June 2026) found no layout breakages or JS errors but
> surfaced accumulated inconsistencies — multiple overlapping font-size steps, button variants with
> inline style overrides, mixed border radii, and accent colors used without semantic rules. The
> app looked and felt great overall; Picasso made that quality **intentional** and **reproducible**.

## Delivered

### Step 1 — Design tokens in `index.css` ✅

All literal values promoted to CSS custom properties. No visual change — pure refactor.

- **Spacing:** 8-point grid scale (`--space-1` through `--space-10`); all layout margin/padding/gap
  values converted from magic `px` constants.
- **Type scale:** 6 named steps (`--text-xs` through `--text-xl`) replacing a 14-step sprawl.
  Tab nav labels raised to `--text-sm` minimum for mobile legibility.
- **Border radii:** `--radius-sm` / `--radius-md` / `--radius-lg` / `--radius-pill`.
- **Motion:** `--duration-fast` / `--duration-base` / `--duration-slow` with named easing curves
  (`--ease-standard`, `--ease-decelerate`, `--ease-snap`).
- **Z-index:** semantic scale (`--z-base` through `--z-onboarding`) replacing 10 ad-hoc values.
- **Button system:** `.btn.danger`, `.btn-close`, `.btn-sm`, `.btn-danger-sm` classes; zero inline
  `background` overrides.
- **Focus/keyboard:** global `:focus-visible` ring; all `outline: none` instances audited.
- **Accent color semantics:** documented and enforced — `--accent-neon` (active/primary),
  `--accent-cyan` (detection/camera), `--accent-warning` (AI/caution), `--accent-danger`
  (destructive), `--forest-light` (headings/neutral emphasis).

### Step 2 — Component extraction and style guide ✅

- Shared `public/components.js` with `openModal(id)` / `closeModal(id)` contract.
- All overlays/modals use the `hidden` attribute — zero `element.style.display` toggles.
- `renderEmptyState()` and `renderErrorState()` helpers for consistent feedback states.
- Live `/style-guide` page renders every component in every state including error/disabled.

### Step 3 — `DESIGN.md` ✅

Canonical design guide committed and referenced in `AGENTS.md` and `.github/copilot-instructions.md`.
Covers token tables, button hierarchy, accent semantics, focus rules, empty vs error state
distinction, terrarium switcher convention, form system, responsive breakpoints, and visual
regression workflow.

### Step 4 — Targeted UX fixes ✅

- Flex-wrap tab navigation (no asymmetric 3+2 grid).
- Capability-disabled tabs show in-tab empty state instead of dimmed half-state.
- Time-bucketed collapsible sections for observations.
- "Load more" pagination for uploads.
- Vertically centered empty states.
- Timelapse/sighting settings hidden when `has_camera: false`.
- Terrarium switcher `▾` navigation affordance.
- Chart.js legend sizing and mobile layout adjustments.

### Step 5 — Visual regression ✅

- `npm run test:visual` targets `/style-guide` at desktop `1280x900` and mobile `390x844`.
- Golden baselines committed to `tests/visual/style-guide.spec.js-snapshots/`.
- Non-gating in CI during the first pass (burn-in); pre-push hook available.
- Baseline update workflow documented in `DESIGN.md`.

## Complete — PB-01 Checkbox and toggle expansion

### Goal

Add a consistent, accessible checkbox and toggle switch family to the design system so forms
across arbitrary terrariums use the same states, keyboard behavior, and visual language as the
rest of the dashboard. The expansion is additive: it reuses existing tokens, does not redesign
already-shipped components, and leaves no ad-hoc checkbox/toggle styles in production forms.

### Non-goals

- Redesign buttons, modals, tabs, or other already-systemized components.
- Introducing a new form layout grid; PB-01 uses the existing `.form-grid` / `.form-field*` system.
- Adding switch animations that require new motion tokens or JS state machines.
- Changing Oracle prompts, CV behavior, sensor calibration, or terrarium data models.

### Confirmed decisions

| Decision | Accepted choice |
| --- | --- |
| Scope | Bounded checkbox and toggle switch component family only |
| Source of truth | `DESIGN.md` rules and `/style-guide` rendered states |
| Tokens | Reuse existing color, spacing, radius, motion, and focus tokens; no new ad-hoc values |
| States | Default, hover, focus-visible, checked, unchecked, and disabled; checked state uses the active terrarium theme |
| Accessibility | Native `<input type="checkbox">` with visually custom styling; full keyboard and screen-reader support |
| Toggle | A checkbox-backed switch with explicit `role="switch"`; visible labels and CSS-synced state text prevent stale state announcements |
| Form integration | Shared `.switch-input` / `.switch-state` variants integrate with existing form and control layouts |
| Visual regression | Add `/style-guide` states and commit desktop/mobile baselines before closing PB-01 |
| Rollout | Convert existing inline checkbox/toggle markup as part of PB-01, not a separate project |

### Milestone ledger

| ID | Deliverable | Primary ownership | Depends on | Exit gate |
| --- | --- | --- | --- | --- |
| PB-01 | Design and implement checkbox/toggle family | Frontend/CSS, `DESIGN.md` | Complete Phase 1-5 foundation | Complete — focused Vitest (35 tests), `check:design`, project-doc check, full visual suite, and lint gates passed |
| PB-02 | Button consistency polish (roles, two size tiers, one danger palette) | Frontend/CSS, `DESIGN.md`, `docs/features/buttons.md` | PB-01 complete; `/style-guide` and visual workflow in place | PB-02a foundation shipped with the `/style-guide` baseline refresh; PB-02b alias retirement shipped (canonical classes only, aliases and dead pill CSS removed, tests/docs migrated); PB-02c shipped (schedule-row height token + ellipsis truncation contract, `tests/visual/schedule-row-controls.spec.js`); PB-02d release evidence tracked below |

### Definition of done

- [x] CSS implements polished standard checkboxes and shared compact `.switch-input` / `.switch-state` variants without inline values.
- [x] `/style-guide` renders checked, unchecked, disabled, theme-aware checkbox/switch, chart-series, and Unlimited/Limited states.
- [x] `DESIGN.md` documents component rules, usage guidance, and accessibility requirements.
- [x] Visual regression baselines committed for new `/style-guide` states at desktop, tablet, and mobile.
- [x] Existing binary configuration/display controls use switches; selection, recorded-action, confirmation, and destructive-safeguard controls remain checkboxes.
- [x] Focused Vitest, `check:design`, project-doc check, build, lint, and full visual validation passed; dead-code check remains environment-blocked because `knip` is unavailable in this sandbox.
- [x] No private data, live resident/enclosure names, or real care records were added to docs or baselines.

## Complete — PB-02 Button consistency polish

### PB-02 goal

Make every button in the dashboard read as one intentional system: consistent roles, exactly two
size tiers, one danger palette, and a shared text scale. The reported defect is inverted sizing —
the "small" button (`.btn-sm`) rendered 44px on touch-class viewports while the base `.btn` was
about 36px — plus a second danger red and a missing low-emphasis (ghost) role.

The contract is canonical in [`docs/features/buttons.md`](../features/buttons.md); `DESIGN.md` keeps
a concise summary and pointer.

### PB-02 non-goals

- No visual redesign of already-systemized components beyond the button roles and tiers.
- No mass rename of call sites in PB-02a; compatibility aliases keep existing markup working.
- No backend, data-model, or copy changes.

### Locked decisions

| Decision | Accepted choice |
| --- | --- |
| Size tiers | Exactly two. Default is 44px min-height on every viewport. Small is 36px on fine pointers and 44px on touch-class viewports. The small tier is never taller than default. |
| Roles | `.btn.primary`, `.btn.secondary`, `.btn.tertiary` (new ghost/muted, borderless until hover/focus), `.btn.danger`. |
| Danger palette | One palette derived from `--accent-danger` for every tier; no second red, and context wrappers no longer recolor `.btn`. |
| Text scale | Explicit `line-height` on `.btn`; default tier `--text-sm`/500, small tier `--text-xs`/500; no 44px boxes around tiny glyphs. |
| Compatibility | Retired in PB-02b: the canonical classes are `.btn.small`, `.btn.danger.small`, and `.btn.tertiary.small`. The old `.btn-sm`/`.btn.compact`/`.btn-danger-sm`/`.btn-action-pill` aliases and their CSS are gone. |
| Chips | `.chart-range-chip`, `.timelapse-speed-btn`, and `.settings-subpage-chip` stay chip/segmented controls (not `.btn`), sharing tokens, focus, and the 44px target. |
| Evidence | `/style-guide` renders roles × tiers, disabled, and the chip control; a focused Playwright height assertion measures the section. |

### Milestone split

| Step | Scope | Status |
| --- | --- | --- |
| PB-02a | Foundation: canonical roles and two size tiers in `04-layout-sidebar-controls.css`, aliases, danger palette, speed control, `docs/features/buttons.md`, `DESIGN.md` summary, `/style-guide` section, focused Playwright height assertion, and the intentional `/style-guide` visual baseline refresh. | Shipped |
| PB-02b | Surface migration: rename call sites to the canonical roles/tiers and retire the compatibility aliases. | Shipped — PR #798, merge `915ede1f` |
| PB-02c | Adjacent input fixes: reconcile remaining input/select/chip control heights with the button tiers. | Shipped — PR #799, merge `df3d3a21` (schedule-row height token + ellipsis truncation, `tests/visual/schedule-row-controls.spec.js`) |
| PB-02d | Release evidence and tracker closeout: final cross-surface visual verification and release notes. | Shipped — release **3.5.0** at `df3d3a21` published to dual GHCR (index `sha256:d4bf89df33ad346e57de7b35ff441e942bad48a12c34ff7cf9b540064ff750f2`) and deployed app-only verified healthy (0 restarts, UID 10001, MTU 1280) |

### Release trail correction

Release **3.5.1** was published and deployed; **3.5.2** supersedes it. 3.5.1 is pinned to
`99e991f136bbb67546dec5a2c8c6ba42cb9a3505` and a published image exists (built 2026-09-25). It
could not carry the #787 tooltip phase-2 close-out because `scripts/release-ci/release-source.js`
requires the detached build worktree HEAD to equal the reserved revision, so its tree is fixed and
immutable. The reservation commit `b9035d8e` and the PR #806 body describe 3.5.1 as unpublished and
as the first unused ledger id; that is incorrect — 3.5.1 was published, and the ledger holds 82
entries. The ledger is append-only and is deliberately not edited.

## Residual / follow-up work (not blocking)

- **Visual regression CI promotion (completed):** Visual regression has been promoted to a
  blocking gate in CI (`.github/workflows/ci.yml`) and local CI across standard, Arcadia, and
  Evergreen suites (`test:visual`, `test:arcadia:visual`, `test:evergreen:visual`).
- **`tooltip-help` visual stability (investigated 2026-09-25):** the suspected `backdrop-filter`
  glass-card instability did not reproduce. Disabling `backdrop-filter` in the capture produced
  byte-identical baselines (all eight PNGs unchanged), and the committed baselines match at
  `maxDiffPixelRatio: 0` with `threshold: 0` across four repeats and four viewports. No test change
  was made; baselines remain stable under the blocking visual suite.
- **CSS partial bundling:** `public/index.css` is split into 16 partials bundled at build time
  (completed by Project Fat Suit). Further token extraction from individual partials is ongoing
  maintenance.
- **Form system expansion:** the `.form-grid` / `.form-group` / `.form-field*` system is
  established; new forms should use it rather than ad-hoc inline styling.

## Portfolio reconciliation (2026-10-02)

- **Status:** Complete (maintenance).
- **Delivered scope:** Design tokens, component extraction, living `/style-guide`, `DESIGN.md`, PB-01 checkbox/toggle family (shipped earlier), PB-02 canonical two-tier button system, alias retirement, and schedule-input height/truncation fixes shipped in release 3.5.0 (`df3d3a21`); visual regression promoted to a blocking gate across standard, Arcadia, and Evergreen suites since commit `de7d7daf` (2026-09-07).
- **Deferred / ongoing scope:** None blocking; living design infrastructure maintained through continuous design-token linting (`check:design`), component style guide, and blocking visual regression.
- **Next trigger:** Future major UI initiatives or maintenance requests.

## Complete — PB-03 Phosphor Regular + Custom SVG Iconography and Typography Role Refinement (2026-10-18)

- **Iconography:** Replaced hardcoded UI emoji across navigation, Settings headings, action buttons,
  dialogs, toasts, and empty/error states with self-hosted Phosphor Regular (`/assets/fonts/Phosphor.woff2`)
  and five owner-approved custom 256×256 16px-stroke SVGs (`residents` 1A4-3 diagonal climbing gecko,
  `cleanup-crew` 2A2 lateral pillbug, `substrate` 3A soil horizons, `misting` 4A2 dual-jet nozzle + fog
  plume, `vivarium` 5A planted glass vivarium) unified through `renderIcon()` in `public/components.js`.
  Keeper AI uses `ph-robot` across Reports, Settings, and `/style-guide`. Keeper-chosen enclosure
  identity emoji, theme fallback emoji, user-authored text, and native `<option>` text remain untouched.
- **Typography:** Clarified font roles so `Outfit` (`--font-logo`) owns brand identity and major page/modal
  headings (`h1`, `h2`) with `--tracking-display: -0.02em`, while `Inter` (`--font-family`) owns operational
  card headings (`h3`, `h4`), controls, Chart.js (`trendFontOptions()`), and tabular-numeral readings.

## Related documents

- [DESIGN.md](../../DESIGN.md) — canonical design guide (tokens, rules, visual regression workflow).
- [Project Fat Suit — Tracker](../fat-suit/project-fat-suit.md) — CSS/HTML partial split (Phase 3).
- [Project Sane Tiger — Tracker](project-sane-tiger.md) — Stylelint and html-validate lint gates.
- [Project Fat Suit — Final Report](../fat-suit/final-report.md) — architecture outcomes.

## Project definition of done

- [x] Design tokens replace all literal values in CSS.
- [x] Component extraction complete with shared open/close contract.
- [x] `/style-guide` renders all components in all states.
- [x] `DESIGN.md` committed and referenced in agent/review guidelines.
- [x] Targeted UX fixes shipped (tab layout, disabled states, empty states, pagination).
- [x] Visual regression baselines committed and `test:visual` available.
- [x] No private screenshots, live data, or real resident/enclosure names in repository docs.
