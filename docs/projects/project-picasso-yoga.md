---
project: "Picasso Yoga"
description: "Fluid responsive layout and viewport regression coverage."
status: complete
availability: "not-applicable"
availability_note: "Owner withdrew the standalone audit before start; per-PR responsive and visual gates remain enforced."
current: "Standalone audit retired on 2026-12-11."
next: "None; standalone audit retired while per-PR responsive and visual gates remain enforced."
updated: "2026-12-11"
---

# Project Picasso Yoga — Tracker

## Retirement notice (2026-12-11)

The Owner withdrew the standalone audit before start. Per-PR responsive and visual gates remain
enforced.

## Current execution brief (2026-10-10)

**Status:** paused. **Authorized scope:** none started — the full-site inventory remains deferred
until release-blocking Amora 2.0 UI is substantially complete. **Holds:** the PY-00 site-wide fluid
layout pass; it resumes only when authorized after UI stabilization. **Next allowed action:** resume
the site-wide pass when the Amora 2.0 UI surface stabilizes.

- Actual decisions: this is a final responsive/accessibility/visual-regression pass, not a redesign —
  the dark-forest/glass-morphism language stays intact; visual suites are now blocking (promoted in
  `de7d7daf`, 2026-09-07); interim no-debt checks apply to every release-blocking feature PR while the
  project is deferred. Long system/informed-consent dialogs must keep their title, scrollable review
  body, and both actions reachable at phone, tablet, desktop, and short/mobile-landscape sizes; a
  generic "modal opens" test is not sufficient.
- Contracts: [`DESIGN.md`](../../DESIGN.md) and the design-token/component foundation from
  [Project Picasso](project-picasso.md).
- Focused tests: `npm run test:visual` for the style-guide smoke; frontend Vitest coverage with
  `npm run test:coverage:frontend`.

Project Picasso established the design-token, component, and style-guide foundation. Picasso Yoga
is the final site-wide responsive, fluid-layout, accessibility, and visual-regression pass over the
**complete shipped [Amora 2.0](project-amora-2.md) surface**, including every subordinate project
UI that has actually landed. It is not a redesign: the existing dark-forest/glass-morphism visual
language stays intact. The goal is a finite, documented, fluid layout contract that this and future
projects can build on without accumulating device-specific patches.

## Current status and clean handoff

- No Picasso Yoga milestone has started. The full-site inventory remains intentionally deferred
  until release-blocking Amora 2.0 UI is substantially complete.
- A2-11.4 privacy-consent work produced the first concrete interim no-debt failure: its
  six-section informed-consent dialog can exceed a short/mobile-landscape viewport, leaving review
  text or Accept/Cancel actions unreachable. The section headings are also insufficiently
  distinct.
- That finding is a **must-fix in A2-11.4**, not work to defer into PY-04. The local A2-11.4
  worktree must add a bounded scrolling pattern, structured headings, and real viewport evidence
  before it is committed.
- Existing visual suites remain WARN-only. The known Arcadia desktop Trends drift of 11,862 pixels
  reproduces on unchanged parent branches and is not attributed to the current backend/release
  stacks. *(Update: Visual suites were subsequently promoted to blocking in commit `de7d7daf` on
  2026-09-07; any visual drift is now covered by blocking gate).*

### Interim requirement added from A2-11.4

Every long system/informed-consent dialog must keep its title, scrollable review body, and actions
reachable at phone, tablet, desktop, and short/mobile-landscape sizes. Tests/evidence must prove
that keyboard users can traverse all sections and reach both the primary and cancel actions
without page-scroll lock or clipped content. Structured section headings must remain visually and
semantically distinguishable. A generic "modal opens" test is not sufficient evidence.

## Problem and proposed approach

Amora 2.0 adds several new UIs in parallel (Silly Eye camera setup, Blue Whale backup/storage,
Stargate invitations/recovery, optional Mugshot icon cropping) on top of existing dense surfaces
(schedules, trends, report workspace, uploads gallery). Auditing once at the very end against a
moving target would either block on unfinished feature work or immediately go stale against the
next merged feature. Auditing continuously per-feature would fragment ownership of the shared
breakpoint/grid contract and reintroduce the ad hoc `max-width` sprawl Picasso already reduced once.

The approach is therefore two-part:

1. **Interim no-debt checks**, enforced on every release-blocking feature PR while Picasso Yoga
   itself is deferred: each new UI must pass a minimal no-overflow, keyboard, focus,
   screen-reader-semantics, and phone/tablet/desktop smoke review before merge, so it does not add
   new responsive debt for Picasso Yoga to inherit later.
2. **One final full-site pass**, started only after every release-blocking feature project's UI is
   substantially complete, that inventories, unifies, and blocking-gates the whole shipped site,
   including any optional project (Mugshot) only if it has actually landed by then.

This sequencing avoids auditing an obsolete UI, avoids blocking Amora 2.0 closure on an optional
project, and keeps the fluid-layout contract as one owned artifact instead of five independent ones.

## Current breakpoint, grid, and visual gaps

Findings below are from the current `master` tree and existing test/CI configuration, not
speculation, and must be re-verified against the tree at Picasso Yoga start (`PY-00`):

### Breakpoint fragmentation

- `public/css/*.css` currently declares ad hoc `max-width` breakpoints at `480px`, `600px`,
  `640px`, `720px`, `768px`, `900px`, and `1024px` across at least eleven separate partials
  (for example `06-observations-timeline.css`, `07-uploads-gallery.css`,
  `11-settings-residents-care.css`, `13-reports-editing-themes.css`,
  `17-oracle-settings-responsive.css`). No shared breakpoint token or documented rationale ties
  these values together; each partial picked its own threshold independently.
- `DESIGN.md` documents only qualitative "Responsive intent" (desktop side-by-side vs.
  tablet/mobile wrapped navigation), not a canonical breakpoint set, grid floor, or table-transform
  pattern. `docs/frontend-architecture.md` lists which partials contain "responsive overrides" but
  does not define a contract for them.
- Zero `@container` container-query usage exists anywhere in `public/css/`. All responsive behavior
  is viewport-width media queries, which cannot adapt a component (for example a card inside a
  narrower sidebar vs. full-width) independently of the page breakpoint.

### Grid and dense-table risk

- Dense tabular/card surfaces most likely to fail a 320px overflow check have no shared
  mobile-transform pattern: schedules, benchmark tables, storage/backup summaries (once Blue Whale
  lands), and auth/user tables (once Auth v2 lands) each currently implement or will implement their
  own narrow-width handling.
- `04-layout-sidebar-controls.css` fixes the sidebar breakpoint at `1024px`, which does not align
  with the canonical `1024x768` tablet-landscape or `768x1024` tablet-portrait entries below; the two
  concepts (page layout breakpoint vs. canonical test viewport) are currently conflated.

### Visual-regression coverage gaps

- `tests/visual/style-guide.spec.js` captures `/style-guide` at `1280x900` (desktop), `700x900`
  (labeled "tablet"), and `390x844` (mobile) — three ad hoc viewports, none of which match the
  canonical matrix below.
- `tests/arcadia-browser/arcadia-visual.spec.js` captures the populated Arcadia dashboard at
  `1440x1000` (desktop) and `390x844` (mobile) only. There is **no tablet-portrait or
  tablet-landscape Arcadia baseline today**, confirming Amora 2.0 finding #13.
- `tests/visual/oracle-settings-layout.spec.js` adds a third, independently named desktop/tablet/
  mobile set scoped to one settings surface, duplicating viewport constants rather than sharing a
  fixture.
- `.github/workflows/ci.yml` runs `test:visual` and `test:arcadia:visual` with
  `continue-on-error: true` (both standard and Arcadia suites are still non-blocking burn-in); no
  accessibility scanner (`@axe-core/playwright` or equivalent) is installed or wired into any suite.
  *(Historical note: visual suites subsequently graduated to blocking gates in commit `de7d7daf` on
  2026-09-07).*
- `playwright.config.js` and `playwright.arcadia.config.js` each hard-code their own viewport
  values inline; there is no shared viewport-fixture module either config or spec file can import.

### No-debt gate gap

- No pre-commit/pre-push/CI check currently blocks a new ad hoc breakpoint, grid `minmax()` value,
  or missing mobile table pattern. `check-design-drift.js` covers token/component drift, not
  layout/breakpoint drift. Until `PY-01` lands the interim no-debt tooling, every release-blocking
  feature project can freely add new device-specific patches that Picasso Yoga would otherwise have
  to unwind later.

## Sequencing

Release-blocking feature projects (Silly Eye, Blue Whale, Stargate, and the Auth v2/diagnostics/
installer surfaces owned directly by [Amora 2.0](project-amora-2.md)) land first. Each of those
projects' UI milestones must independently pass the interim no-debt checks below before merge, so
that by the time Picasso Yoga starts its full-site pass, remediation is additive polish rather than
a backlog of new debt:

- no horizontal overflow at a 320px minimum width;
- basic keyboard operability and visible focus for every new interactive element;
- screen-reader semantics for new controls (labeled inputs, button roles, no keyboard traps);
- a phone/tablet/desktop smoke look at the new surface before merge.

Mugshot (optional, non-blocking for Amora 2.0 closure per the Amora 2.0 decision log) is audited by
Picasso Yoga **only if it has landed** by the time the full-site pass (`PY-00`) starts inventory.
If Mugshot has not landed, its UI remains an explicit tracked follow-up in this tracker and is not a
Picasso Yoga exit blocker.

Picasso Yoga's own full-site pass, Arcadia visual matrix, accessibility gate, and blocking CI
promotion happen last in the Amora 2.0 program, immediately before the self-service beta closes
Amora 2.0 (see [Amora 2.0 — `A2-18`](project-amora-2.md)).

## Canonical viewport matrix

Every audited surface is checked against this finite, documented set. New ad hoc viewports require
an explicit justification recorded in this tracker rather than a silent addition to a spec file:

| Viewport | Purpose |
| --- | --- |
| 320px minimum width | Horizontal-overflow assertion only (no screenshot budget spent here) |
| 360x800 | Phone |
| 768x1024 | Tablet portrait |
| 1024x768 | Tablet landscape |
| 1440x900 | Desktop |

This matrix replaces the ad hoc `1280x900`/`700x900`/`390x844`/`1440x1000` values currently spread
across `playwright.config.js`, `playwright.arcadia.config.js`, and individual spec files. `PY-01`
introduces one shared viewport-fixture module that every visual suite imports so the matrix cannot
drift silently per spec file again.

## Layout, grid, container, and table contract

This is a systemization of the existing visual language, not a redesign. No component should look
different at any viewport it already rendered acceptably at; the contract only replaces brittle,
duplicated device-specific patches with a documented, fluid, shared set of primitives:

- Define the canonical viewport matrix above as the only supported test set; any exception (for
  example a print stylesheet or a genuinely component-local threshold) must be documented inline
  and in `DESIGN.md`.
- Prefer fluid Grid/Flex layouts, `minmax(min(..., 100%), 1fr)` grid tracks, and `clamp()` for
  fluid type/spacing over additional fixed-pixel `max-width` breakpoints. Introduce `@container`
  queries where a component's layout should respond to its container (sidebar vs. full width)
  rather than the viewport.
- Create shared layout bands and grid floors (documented spacing/column tokens) rather than each
  partial inventing its own `minmax()` value; consolidate the eleven-plus independent `max-width`
  thresholds identified above into the canonical set or an explicitly justified exception.
- Define **one** mobile table/card transformation pattern (a reusable CSS/component pattern for
  turning a dense table into stacked cards or a scrollable region below the grid floor) and apply
  it uniformly to schedules, benchmark tables, storage/backup summaries, auth/user tables, and any
  other dense surface, rather than each surface solving narrow widths independently.
- Preserve existing colors, spacing tokens, typography, and component visual language; this pass
  changes layout mechanics and breakpoints, not the design system Picasso already established.
- Use Arcadia's deterministic populated data (not sparse smoke fixtures) as the real-app baseline
  source so screenshots reflect realistic content density (long labels, wrapped text, full charts).
- Apply the 320px overflow check broadly across every inventoried surface; use full-page or
  targeted screenshots only where risk-based selection (see below) justifies the added runtime and
  maintenance cost.

## Milestone ledger

Each milestone is one small, independently reviewable PR unless noted otherwise.

| ID | Milestone | Main surfaces | Acceptance |
| --- | --- | --- | --- |
| PY-00 | Final responsive inventory | Tracker audit table covering every route/tab/dialog/state and prior project UI | Every surface assigned risk, owner, and test tier |
| PY-01 | Responsive contract/tooling | `DESIGN.md`, review guide, frontend instructions, breakpoint/grid checker, shared viewport helpers, style guide | New ad hoc breakpoints/grids are blocked or explicitly justified |
| PY-02 | Shell/auth/onboarding | Header, nav, sidebar, login, setup, onboarding, demo ribbon | Canonical matrix and keyboard/touch checks pass |
| PY-03 | Reports/Timeline/Uploads/Trends | Charts, cards, galleries, report workspace, evidence overlays | No overflow; fluid grids; accessible chart summaries and controls |
| PY-04 | Settings and landed project surfaces | Schedules, residents, Oracle, Mind Eye, Blue Whale, Silly Eye, Stargate, landed Mugshot UI, modals | Dense tables/cards and every shipped flow pass matrix; absent optional projects remain tracked follow-ups |
| PY-05 | Arcadia visual matrix | Shared viewport fixture and risk-based snapshots | Phone/tablet-portrait/tablet-landscape/desktop baselines stabilize |
| PY-06 | Accessibility/performance gate | axe burn-in, touch targets, reduced motion, bundle/layout performance | Critical/serious axe findings block after burn-in; budgets remain green |
| PY-07 | User in-depth visual audit | Review build, findings ledger, targeted remediation | User findings resolved or explicitly deferred before freeze |
| PY-08 | Blocking promotion and close | CI visual gate, docs/review assets, project status | Canonical visual suites block locally and when automatic CI returns |

### Dependency graph

| Milestone | Direct dependencies |
| --- | --- |
| PY-00 | All release-blocking feature UI substantially complete (see [Amora 2.0](project-amora-2.md) Wave 8) |
| PY-01 | PY-00 |
| PY-02 | PY-01 |
| PY-03 | PY-01 |
| PY-04 | PY-01 |
| PY-05 | PY-02, PY-03, PY-04 |
| PY-06 | PY-05 |
| PY-07 | PY-06 |
| PY-08 | PY-07 |

PY-02, PY-03, and PY-04 are independent once PY-01 freezes the shared contract; see the fleet
ownership section below. PY-05 only starts once all three lanes have merged into one baseline.

## Three-lane PY-02/03/04 fleet ownership

After `PY-01` freezes the shared breakpoint/grid/table contract and viewport-fixture module, three
disjoint UI workers may proceed concurrently. Each lane owns a distinct set of HTML partials, CSS
partials, and Playwright specs; none may edit another lane's owned surfaces or the shared files
listed below:

| Lane | Owned surfaces | Must not edit |
| --- | --- | --- |
| PY-A | PY-02: shell/auth/onboarding/header/navigation (login, setup, onboarding, demo ribbon, sidebar, header) | Report/Timeline/Uploads/Trends and Settings/project partials |
| PY-B | PY-03: Reports/Timeline/Uploads/Trends (charts, cards, galleries, report workspace, evidence overlays) | Shell/auth partials and Settings/project partials |
| PY-C | PY-04: Settings and landed project surfaces (schedules, residents, Oracle, Mind Eye, Blue Whale, Silly Eye, Stargate, landed Mugshot UI, modals) | Shell/auth partials and core content-tab partials |
| Integration owner | Shared viewport-fixture module, `DESIGN.md`, review/frontend instructions, generated CSS/HTML, shared snapshots, baseline promotion, tracker/index | All three lanes' owned surfaces are read-only to the integration owner until each lane's PR is ready for review |

The three lanes may develop concurrently but merge sequentially, each rebasing on the previous
Picasso Yoga merge before its own final validation, per the shared-file ownership rule in the
[Amora 2.0](project-amora-2.md) implementation protocol. A lane that discovers it needs to touch a
shared file (for example a genuinely new grid token) stops and hands the change to the integration
owner rather than editing it directly.

## Risk-based Arcadia visual coverage

Screenshot count stays risk-based rather than capturing every state at every canonical viewport:

- Prioritize surfaces with the highest overflow/regression risk from the inventory (`PY-00`): dense
  tables, chart-heavy Trends, the report workspace, and any newly landed feature UI.
- Use Arcadia's deterministic populated data so screenshots reflect realistic content density
  (long resident/plant names, full chart series, wrapped report text) rather than sparse smoke
  fixtures.
- Reuse the shared canonical-matrix viewport fixture from `PY-01` across the standard style-guide
  suite and the Arcadia suite so viewport values cannot drift independently per spec file again.
- Add the missing tablet-portrait and tablet-landscape Arcadia baselines identified in the current
  gaps above; do not silently drop the existing desktop/mobile coverage while doing so.
- Broad 320px overflow assertions remain cheap and are applied to every inventoried surface; full
  visual screenshots are reserved for the risk-prioritized subset to control CI runtime and
  baseline-maintenance cost.

## Accessibility gate: axe burn-in then blocking

- Add `@axe-core/playwright` to the existing browser/visual test stack; introduce no new test
  runner or framework.
- Run axe scans against a selected set of deterministic journeys (Arcadia populated dashboard
  tabs, the style guide, and the highest-risk `PY-04` dense surfaces) as a **non-blocking burn-in**
  first, following the same burn-in-then-promote pattern already used for `test:visual` and
  `test:arcadia:visual` in `.github/workflows/ci.yml`.
- Promote axe to blocking only for **critical and serious** violations once the burn-in proves
  stable across the CI runner environment; moderate/minor findings remain tracked follow-ups so the
  gate does not become noisy enough to get disabled.
- Cover keyboard operability, focus restoration after modal close, touch-target sizing, chart
  summaries/legends/tooltip accessibility, modal focus traps, loading/empty/error state semantics,
  `prefers-reduced-motion` behavior, and color-independent status signals (never color alone for a
  pass/fail or warning state) as part of the same gate, consistent with the existing
  `--accent-warning`/`--accent-danger` semantics already documented in `DESIGN.md`.

## Design guide, style guide, review instruction, and gate changes

`PY-01` updates the following shared references and tooling; the integration owner is the sole
editor of these files for the duration of the three-lane fleet pass:

- `DESIGN.md`: replace the current qualitative "Responsive intent" section with the canonical
  viewport matrix, the fluid grid/container/table contract, the shared viewport-fixture reference,
  and an explicit exception-recording process for any future ad hoc breakpoint.
- `docs/agent/review-planning-guide.md`: extend the 🎨 Designer persona's "Current requirements"
  with the finite breakpoint set and mobile table/card pattern as enforceable review rules,
  alongside the existing button/modal/token rules.
- `.github/instructions/frontend-design.instructions.md`: reference the new breakpoint/grid
  contract alongside the existing token/component/`hidden`-attribute rules.
- A new `scripts/check-breakpoint-drift.js` (or equivalent), following the existing
  `check-design-drift.js` naming and pre-commit-gate convention, that flags a new `max-width`/
  `min-width` media query or `minmax()` literal outside the documented canonical set or an inline
  justification comment.
- `public/style-guide.html` and its Playwright suite: add representative dense-table/mobile-card
  examples so the new shared pattern is visible and testable in one place, consistent with the
  existing "new components appear at `/style-guide` before shipping" rule.
- A shared viewport-fixture module importable by `playwright.config.js`, `playwright.arcadia.config.js`,
  and any future visual config, replacing the three currently duplicated inline viewport value sets.

## User in-depth visual audit — hard pause

`PY-07` is an explicit hard pause consistent with the [Amora 2.0](project-amora-2.md) hard-pause
list. Autopilot/fleet execution must stop here and cannot self-approve this checkpoint:

1. Produce a review build covering the full inventoried surface at the canonical viewport matrix.
2. The user performs an in-depth visual audit against that build.
3. Record every finding in a findings ledger in this tracker (surface, viewport, description,
   severity).
4. Classify each finding as **must-fix now** or **explicit deferred follow-up**, following the
   scope-control rule in `docs/agent/review-planning-guide.md`; do not silently expand scope.
5. Land targeted remediation PRs only for accepted must-fix findings.
6. Only after the user confirms remaining findings are resolved or explicitly deferred does
   `PY-08` blocking promotion proceed.

No private screenshots, live animal/resident data, or real host paths are captured, stored, or
attached to this tracker or the findings ledger; use sanitized Arcadia data and redacted paths only,
consistent with the repository's non-negotiable data-handling contracts.

## Local and master CI promotion

Following the same posture already used for `test:visual`/`test:arcadia:visual` in
`.github/workflows/ci.yml`:

- `PY-01` through `PY-06` run the canonical visual and axe suites as **non-blocking burn-in** in
  both the local orchestrator (once [Amora 2.0 `A2-03`](project-amora-2.md) lands the complete
  local-CI entry point) and the automatic `master` CI, exactly as `test:visual` currently is
  (`continue-on-error: true`).
- Husky's pre-push hook (`test:browser:pre-push`) is extended to include the new canonical visual
  suites once they are stable, matching the existing blocking-local/burn-in-CI split described in
  `DESIGN.md`'s "Visual regression workflow" section.
- `PY-08` removes `continue-on-error` from the standard and Arcadia visual jobs and adds the axe
  critical/serious gate as blocking, for both the manual PR-CI path and the automatic `master` CI
  path described in the Amora 2.0 local-CI/Actions-budget-mode design.
- Any intentional baseline change still requires reviewing the screenshot diff before commit, per
  the existing `DESIGN.md` baseline-update workflow; Picasso Yoga does not relax that rule.

## Validation plan

- `npm run lint:css`, `npm run lint:html`, and `npm run check:design` after every layout/contract
  change.
- `npm run test:visual`, `npm run test:arcadia:visual`, and `npm run test:smoke` locally before
  every PY-02/03/04/05 PR; run with `--update-snapshots` only for an intentionally reviewed baseline
  change.
- New `@axe-core/playwright` journeys run locally before merge once added in `PY-06`.
- `npm run test:browser:pre-push` (Husky pre-push) as the blocking local gate throughout, consistent
  with the current repository posture.
- Full inspection of the diff and self-review through all seven review personas
  (`docs/agent/review-planning-guide.md`) before every PR, plus a read-only code-review agent pass.
- `npm run check:project-docs` / `npm run update:project-index` whenever this tracker's frontmatter
  or milestone status changes.

## Performance, bundle, and accessibility budgets

- Any new shared CSS/JS (viewport fixture, breakpoint checker, mobile table pattern) must pass the
  existing `npm run check:bundle` and `npm run check:size` gates; extracting a helper
  module is preferred over growing an existing near-cap file.
- Layout changes must not regress Lighthouse-class layout/paint performance on the report workspace
  or Trends charts; record before/after evidence for any surface where the fluid-grid rewrite
  touches chart-heavy content.
- Reduced-motion and touch-target budgets are part of the `PY-06` accessibility gate, not a
  separate performance-only pass, so they cannot be silently dropped from scope.
- `check-bundle-size.js` and `check-file-size.js` remain the source of truth for size regressions;
  Picasso Yoga does not introduce a parallel size-checking tool.

## Baseline governance

- Never hand-edit screenshots.
- Record why each changed baseline is expected in the PR description and, for a milestone-level
  change, in this tracker's milestone ledger notes.
- Burn in new viewports (the canonical matrix replacing the current ad hoc values) before blocking
  them in CI.
- Promote both the standard style-guide suite and the Arcadia suite to blocking together at `PY-08`,
  not independently, so one suite cannot silently mask regressions the other would have caught.
- Keep screenshot count risk-based (see above) rather than capturing every state at every viewport.

## Rollback

Picasso Yoga is additive and non-breaking by construction:

- `PY-01`'s breakpoint/grid checker starts in warn-only/report mode before it can block anything;
  disabling it reverts to today's unchecked state with no functional change.
- Layout/grid/container changes preserve existing visual language; a regression can be reverted per
  CSS partial without affecting unrelated surfaces, consistent with the existing partial-file
  architecture.
- Axe and canonical-visual CI promotion (`PY-08`) can be reverted independently by restoring
  `continue-on-error: true` on the affected job(s) without touching the underlying suites,
  mirroring how the current burn-in was introduced.
- No data migration, schema change, or persisted-data rewrite is part of this project; rollback
  never risks `*-observations.jsonl` or other persisted content.

## Decision log

| Decision | Rationale |
| --- | --- |
| Defer the full-site pass until release-blocking feature UI lands | Auditing a moving target would immediately go stale; interim no-debt checks prevent new debt in the meantime |
| Audit Mugshot only if it has landed | Mugshot is optional/non-blocking for Amora 2.0; it must not gate or be gated by Picasso Yoga |
| Canonical viewport matrix replaces all ad hoc values | Existing `1280x900`/`700x900`/`390x844`/`1440x1000` values are undocumented and drift independently per spec file |
| Fluid grid/container contract over more fixed breakpoints | Reduces future device-specific patching without a visual redesign |
| One shared mobile table/card pattern | Prevents each dense surface from re-solving narrow-width table layout independently |
| Three disjoint fleet lanes for PY-02/03/04 | Shell, content, and Settings/project surfaces do not overlap and can proceed concurrently once PY-01 freezes the contract |
| axe burn-in before blocking | Matches the existing burn-in-then-promote pattern already proven for `test:visual`/`test:arcadia:visual` |
| Blocking critical/serious axe findings only | Moderate/minor findings would make the gate noisy enough to risk being disabled; they remain tracked follow-ups |
| User in-depth visual audit is a hard pause | Autopilot cannot self-approve final visual/UX acceptance; matches the Amora 2.0 hard-pause list |
| Promote standard and Arcadia visual suites to blocking together | Prevents one suite from masking regressions the other would catch |
| Long system dialogs require bounded scrolling and reachable actions before merge | A2-11.4 proved that deferring dialog overflow to the final site-wide pass can make a required consent action unusable |

## Risk register

| Risk | Mitigation |
| --- | --- |
| Full-site pass targets an obsolete UI | Start `PY-00` only after release-blocking feature UI is substantially complete; re-verify the inventory at `PY-00` start |
| New feature PRs add responsive debt while Picasso Yoga is deferred | Interim no-debt checks (320px overflow, keyboard/focus/screen-reader smoke) are required on every feature UI PR before Picasso Yoga starts |
| Responsive audit creates a snapshot-count explosion | Tiered/risk-based baselines; broad 320px overflow checks; Arcadia deterministic fixtures reused instead of one-off fixtures per surface |
| Mugshot blocks or is blocked by Picasso Yoga closure | Mugshot is audited only if landed; its absence is a tracked follow-up, never a blocker |
| Three fleet lanes conflict on a shared file | Integration owner is the sole editor of shared viewport fixture, `DESIGN.md`, generated assets, and baseline promotion; lanes merge sequentially with rebase |
| axe gate becomes noisy and gets disabled | Burn in first; block only critical/serious; moderate/minor remain explicit follow-ups |
| Canonical visual suites stay burn-in forever | `PY-08` is an explicit milestone with acceptance "canonical visual suites block locally and when automatic CI returns"; Amora 2.0 will not close without it |
| User audit surfaces late, large-scope findings | Findings are classified must-fix vs. deferred before remediation starts; deferred items are recorded rather than silently expanding scope |
| New breakpoint checker false-positives on a legitimate exception | Checker supports an inline justification comment rather than a hard block with no escape hatch |

## Follow-up ledger

| Follow-up | Trigger to revisit |
| --- | --- |
| Mugshot UI audit (PY-02/03/04 scope extension) | Mugshot lands before or during the Picasso Yoga full-site pass |
| Moderate/minor axe findings remediation | After critical/serious blocking promotion (`PY-08`) stabilizes and capacity allows a follow-up pass |
| `@container` query adoption beyond the initial contract surfaces | `PY-01` contract proves useful; broader adoption is evaluated as ordinary maintenance, not re-opening Picasso Yoga |
| Deferred user-audit findings from `PY-07` | Recorded individually in the `PY-07` findings ledger at audit time; each carries its own trigger |

## Definition of done

- [ ] `PY-00` inventory covers every route/tab/dialog/state, including landed optional projects,
      with an assigned risk, owner, and test tier.
- [ ] `PY-01` responsive contract and tooling (canonical matrix, fluid grid/table pattern,
      breakpoint checker, shared viewport fixture, `DESIGN.md`/review-guide/instruction updates) is
      merged and enforced on new PRs.
- [ ] `PY-02`, `PY-03`, and `PY-04` each pass the canonical matrix and keyboard/touch/screen-reader
      checks for their owned surfaces.
- [ ] `PY-05` Arcadia visual matrix covers phone, tablet-portrait, tablet-landscape, and desktop
      with stable, risk-based baselines.
- [ ] `PY-06` axe burn-in is complete and critical/serious findings block on selected deterministic
      journeys; reduced-motion, touch-target, and bundle/layout performance budgets stay green.
- [ ] `PY-07` user in-depth visual audit is complete; every finding is resolved or explicitly
      deferred with a recorded trigger.
- [ ] `PY-08` standard and Arcadia canonical visual suites, plus the axe critical/serious gate,
      block both local pre-push and automatic `master` CI.
- [ ] `DESIGN.md`, the review-planning guide, frontend instructions, and `/style-guide` reflect the
      finished contract.
- [ ] No private screenshots, live animal/resident data, or real host paths were captured or
      committed during the audit.
- [ ] This tracker's frontmatter, milestone ledger, and the project index are updated to `complete`
      (or the appropriate closing status) before Amora 2.0 Stage 4 closes.

## Related documents

- [Project Amora 2.0](project-amora-2.md) — program tracker, hard-pause list, and Stage 4 exit gate
  that depends on this project.
- [Project Picasso](project-picasso.md) — design-token, component, and style-guide foundation this
  project builds on.
- [Project Arcadia](project-arcadia.md) — deterministic populated-dashboard fixture used as the
  real-app visual baseline source.
- [`DESIGN.md`](../../DESIGN.md) — canonical design guide; updated by `PY-01` and `PY-08`.
- [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) — Designer persona
  rules extended by `PY-01`.
- [`docs/frontend-architecture.md`](../frontend-architecture.md) — CSS partial map referenced by the
  breakpoint-fragmentation findings above.

## Portfolio reconciliation (2026-10-02)

- **Status:** Paused.
- **Delivered scope:** Recorded interim no-debt review criteria; A2-11.4 bounded scrolling dialog pattern fix merged in PR #219; visual regression suites promoted to blocking gates (commit `de7d7daf`, 2026-09-07) across standard, Arcadia, and Evergreen suites.
- **Deferred / paused scope:** The full-site fluid-layout and responsive audit (PY-00 through PY-08) remains paused and deferred until feature UI stabilizes; future Yoga plan remains historical/deferred with no tooling changes.
- **Next trigger:** Explicit owner authorization to start PY-00 full-site responsive pass following feature UI stabilization.
