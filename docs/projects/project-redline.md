---
project: "Redline"
description: "Accessible, consistent form validation error indication across all forms."
status: complete
availability: "current"
availability_note: "Accessible inline validation, invalid-field indication and focus/error feedback remain in current form controls."
current: "RL-03 Local Auth field-level validation shipped; all three milestones merged"
next: "Maintain via DESIGN.md, /style-guide, and the design/visual regression gates"
updated: "2026-10-27"
---

# Project Redline — Tracker

> **STATUS: ✅ SHIPPED — issue #286 form error-handling overhaul complete (PRs #330, #332, #334).**
> Delivers a single, accessible, Picasso-consistent validation-indication contract across every
> user-facing form: red field outline, field-specific inline errors, first-invalid focus, live
> clearing, and deliberately generic handling for sensitive server-auth failures.

Issue #286 ("Picasso: forms error handling needs better indication, e.g. red outline, auto focus").
Terrarium Tracker forms currently indicate validation failures inconsistently: Enclosure Care marks
only its first failing field and hides its error text visually; Oracle limits have per-field inline
errors but no first-field focus; Dashboard Configuration leans on native browser bubbles; onboarding
shows a shared banner without marking or focusing the offending field; the server-rendered Local
Auth pages funnel everything into one form-level message. This project makes the indication uniform
and accessible without inventing new husbandry/validation policy.

## Scope and confirmed decisions

Audited every user-facing form surface:

- **App-shell forms:** Dashboard Configuration (`terrarium-branding-form`), System Engine
  (`config-form`), Enclosure Care (`baseline-form` incl. dynamic schedule/resident rows), Oracle
  limits, and the onboarding wizard (button-driven, multi-step).
- **Server-rendered Local Auth:** `/login` + first-run setup, `/recover`, `/accept-invite`,
  `/reset-password`, `/reset-request`.

Owner decisions (locked):

1. **Audit all** user-facing forms.
2. **Inline errors on each invalid field** — no separate form-level error summary.
3. **Focus only the first** invalid field.
4. **Hidden Settings fields:** navigate to the subpage, expand the section, focus the first failure.
5. **Validate on failed submit/Next and on blur**; clear each field's indication live on
   `input`/`change` once it becomes valid.
6. **Cross-field rules** attach the inline error only to the field the keeper must change
   (confirmation / maximum), keeping any form message generic.
7. **Align client validation with existing server rules** (e.g. required onboarding species,
   Dashboard icon/theme) — improve indication *and* close the missing client checks the server
   already enforces. Do **not** invent new environment min/max ordering policy.
8. **Sensitive server-auth failures stay generic and form-level** — invalid credentials, expired
   tokens, and non-enumerating reset responses never mark a specific field invalid.

## Peer-review amendments (folded into the plan)

1. **CSP delivery (Local Auth):** the strict per-response nonce CSP (`default-src 'none'`) forbids
   an external validation module on auth pages. Auth-page validation stays a **nonce-inlined**
   `<script nonce>` string (the existing `passwordFieldsValidationScript` pattern in
   `lib/services/auth.js`). A shared source constant may exist for test/dev, but the deployed
   artifact is the inlined string — never a `public/app/**` import.
2. **Baseline is a refactor, not a rewrite:** `baseline.js` already implements `aria-invalid`,
   `aria-describedby` token-preserving merge, subpage navigation, section expansion, first-field
   focus, and schedule-specific messages. Adopt these into the shared utility and keep
   `clearBaselineValidationError()` / `validateBaselineFormFields()` / `validateBaselineScheduleRows()`
   call-site behavior and their `enclosure-settings-save.vitest.js` contract green.
3. **Oracle is a deliberate migration:** preserve `.oracle-limit-error`, its `role="alert"` live
   announcement, the `[data-oracle-limit-field][aria-invalid="true"]` CSS, and live `input`/`change`
   validation while routing it through the shared presentation/clearing contract.
4. **`novalidate` audit:** add `novalidate` to `terrarium-branding-form` (native bubbles would
   otherwise collide with inline errors); confirm `baseline-form` and `config-form` already have it;
   audit remaining forms.
5. **Scoped validation:** the utility exposes a scope option so the onboarding wizard validates only
   the active step's pane, not hidden steps.
6. **`/reset-request` minimal treatment:** it has one non-enumerating field — apply only
   required-field client feedback; response stays generic.
7. **Announcement strategy:** inline field errors combine `aria-describedby` with a live-region
   (`role="alert"`/`aria-live="polite"`) so errors are announced on submit, not only on refocus.
8. **`/style-guide`:** add invalid-field and inline-error component states; required by `check:design`
   and DESIGN.md before shipping.
9. **Dynamic fields:** validation scans the live DOM at submit time (baseline already does), so
   dynamically added schedule/resident rows participate without a registration step.
10. **Build + drift gates:** HTML/CSS partial edits require `npm run build:frontend`, then
    `check:html-drift`, `check:design`, `check:size`, lint, jest, and frontend Vitest.
11. **No invented ordering policy:** an explicit test asserts the utility does NOT reject `min > max`
    for temperature/humidity targets, preserving server-side-only reconciliation.

## Milestone ledger

| ID | Milestone | PR | Status |
| --- | --- | --- | --- |
| RL-01 | Plan tracker + index | #330 | ✅ Merged |
| RL-02 | Shared app-shell validation utility + Picasso CSS + `/style-guide`; migrate Dashboard Config, Enclosure Care (refactor), Oracle (migrate), onboarding (scoped); `novalidate` audit; app-shell DESIGN section; Vitest/design/drift gates | #332 | ✅ Merged |
| RL-03 | Local Auth nonce-inlined field validation across all five auth surfaces (generic server errors preserved); auth CSS invalid states; DESIGN.md Local Auth contract; jest coverage | #334 | ✅ Merged |

## Verification contract

Per PR (proportionate): `lint`, `jest` (`npm test`), frontend Vitest
(`test:coverage:frontend`), and the drift gates (`check:design`, `check:html-drift`, `check:size`).
Playwright smoke/visual runs only on PRs that change rendered UI, regenerating intended baselines.
Each PR is reviewed and approved before squash-merge to `master`; branches and worktrees are removed
in the same session the PR merges.

## Risks

- **Data integrity:** validation is presentational and must never alter append-only observation
  writes or the baseline save payload shape.
- **Accessibility regression:** focus management and live-region announcements must not double-speak
  or trap focus; keyboard focus visibility must survive the danger outline.
- **Auth security:** field-level marking must never leak which credential/token was wrong; the
  nonce-only CSP and no-secret rendering contract stay intact.
