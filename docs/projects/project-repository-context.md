---
project: "Repository Context"
description: "Scoped agent guidance, source navigation, and tracker execution briefs."
status: complete
availability: "not-applicable"
availability_note: "Repository guidance/navigation engineering history, not an application capability."
current: "In-repo RC-01–04 complete in this delivery milestone; no app deployment; RC-05 separately owned and authorized outside app."
next: "Independent PR review, exact integrated full-gate acceptance, and merged-tree verification are required before delivery completion is accepted."
updated: "2026-10-27"
---

# Project Repository Context — Execution Tracker

> **Historical reference clarification — 2026-10-27.** References below to proposed Keeper AI
> describe the original navigation benchmark and planning snapshot. Current source implements
> deterministic Reports and optional Gemini review/follow-ups; retired CV remains retired. The
> original benchmark and execution record are preserved, not current feature-availability claims.

Reduce agent context cost and improve navigation through small, path-scoped guidance, a compact
source-navigation page, and current execution briefs in non-completed trackers. This tracker is the
canonical record for this work; it does not reopen any existing project's status, authorization, or
history.

## Current execution brief (2026-10-11)

**Status:** RC-01–RC-04 are complete in this delivery milestone as the intended merged-destination
tracker state. Accept completion only after the delivery PR has independent review, exact integrated
full-gate acceptance, and merged-tree verification. This branch metadata records intended destination
state; it does not claim that the current candidate passed its integrated gate or that its delivery PR
has merged. The final receipt belongs in the delivery PR and private evidence, not a recursive tracker
edit after the gate.

**Ownership:** a separate app session owns in-repo items 1–3 and RC-04's supporting doc-size budget
work. The original owner, session `ses_ed72d0472ffeHm8NwMYNivDAyz`, retains item 4 / RC-05 ownership
and progress reporting. Item 4's user-level authorization remains in force; this app tracker makes no
implementation, activation, or active-watchdog claim. No application runtime, schema, dependency,
configuration, visual, or baseline changes and no app deployment are in scope or performed.

- Pre-integration acceptance passed all 39 commands on candidate tree
  `fbcf0aa5e94f5afa0a4288c8cb7e8b79c4b4c6ce`, run
  `a6e11a78-de5e-4e08-a419-6e8fcc58120c`; the prior oracle review approved that pre-integration
  candidate. This receipt and review do not establish acceptance of the current integrated candidate.
- The former read-only review corrections were to remove stale Gaia Logo Navigation and Timelapse
  Stabilization briefs after those projects completed upstream as #914 and #915. Both briefs are
  withdrawn; the completed upstream trackers remain unchanged. No new external URLs are added.
- The serialized care handoff is satisfied: PR #918 merged source `683b6fadc61064105651a1b4f37e50fdbec26ea1`
  at merge `b5d51a39e09b6b3a0c2984dc63c1894526497714`, accepted/merged tree
  `4605ef51632ded2de6a6efcce56625f0255ec98d`; exact run
  `6e3d1674-e1a7-4578-8bae-9dd7e78323e0` passed 39/39 commands and merged-source verification passed
  33/33. Care metadata, history, and index landed first.
- No measured context-savings claim is made. The current exact candidate/base still requires its own
  integrated full gate, independent review, and merged-tree verification before this delivery is
  accepted.

- Actual decisions: root invariants stay in [`AGENTS.md`](../../AGENTS.md); scoped guides are routing
  pointers, not duplicated architecture; existing tracker history is preserved; the docs-size scoped
  tier preserves root caps, shrink-only ratchets, and the project-tracker exemption.
- Contracts: [`docs/projects/AGENTS.md`](AGENTS.md),
  [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md), and
  [`docs/README.md`](../README.md) routing.
- Focused checks: `node scripts/check-docs-size.js`, the focused Jest suites
  (`tests/check-docs-size.test.js`, `tests/check-project-docs.test.js`), and markdownlint. The
  pre-integration receipt is historical evidence only; final integrated acceptance remains required.

### Read-only navigation benchmark

Six grounded, read-only expectations for the navigation aid; this records expected landmarks, **not**
measured savings:

| # | Expected navigation result | Grounded path or historical hold |
| --- | --- | --- |
| 1 | Auth route → service → test chain | `routes/auth.js`, `lib/services/auth.js`, `tests/auth-server.test.js` |
| 2 | Camera-live chain | `routes/camera-live.js`, `tests/camera-live.test.js` |
| 3 | Sensor report → trends | `routes/sensor-trends.js`, `tests/sensor-report-telemetry.test.js` |
| 4 | Resident notes ledger → service → route | `lib/resident-note-ledger.js`, `lib/services/resident-notes.js`, `routes/resident-notes.js` |
| 5 | Resident measurements | `lib/resident-length-ledger.js`, `tests/resident-length-ledger.test.js` |
| 6 | Historical hold: retired CV vs proposed Keeper AI | [`project-mind-eye.md`](project-mind-eye.md) (retired CV runtime) vs [`project-keeper-ai.md`](project-keeper-ai.md) (proposed) |

## Approved items

1. Scoped guidance guides (`lib/AGENTS.md`, `routes/AGENTS.md`, `public/AGENTS.md`,
   `sensors/AGENTS.md`, `vision/AGENTS.md`, `docs/projects/AGENTS.md`) of 20–40 lines each, holding
   routing pointers rather than duplicated architecture. Root invariants stay in
   [`AGENTS.md`](../../AGENTS.md).
2. A body-only **Current execution brief** in non-completed trackers, drawn from current evidence and
   preserving historical text verbatim without changing prior status or authorization. Briefs were
   added to `project-amora-2.md`, `project-babylon.md`, `project-blue-whale.md`,
   `project-evergreen.md`, `project-keeper-ai.md`, `project-mugshot.md`,
   `project-picasso-yoga.md`, `project-silly-eye.md`, `project-stargate.md`, and this tracker.
   Gaia Logo Navigation and Timelapse Stabilization briefs were withdrawn after upstream completion
   as #914 and #915.
3. [`docs/agent/source-navigation.md`](../agent/source-navigation.md): about twelve domain rows that
   link the authoritative contract → current code/wiring → focused test command, and that distinguish
   generated output from editable partials and retired/AI stubs from the proposed Keeper AI work.
4. User-level orchestrator consolidation, watchdog qualification, and repair, **entirely outside this
   application repository**. User-level authorization remains in force; the original owner retains
   ownership and progress reporting. This app tracker makes no implementation or activation claim and
   does not track item 4 as an app-repo milestone.

Named optional scoped-instruction budgets in `scripts/check-docs-size.js` (soft target, hard budget)
support item 1. They preserve the root caps, the shrink-only ratchets, and the project-tracker
exemption.

## Milestone ledger

| Milestone | State | Evidence |
| --- | --- | --- |
| RC-01 Scoped guidance guides | Complete in this delivery milestone; PR acceptance required | Six guides added, each within the 40-line soft target of the scoped budget tier. |
| RC-02 Tracker execution briefs | Complete in this delivery milestone; PR acceptance required | Briefs added to the nine other non-completed trackers listed above and this tracker; completed upstream #914/#915 briefs withdrawn; historical text preserved. |
| RC-03 Source navigation | Complete in this delivery milestone; PR acceptance required | `docs/agent/source-navigation.md` linked from `docs/README.md` and `AGENTS.md`. |
| RC-04 Scoped doc-size budgets (support to RC-01) | Complete in this delivery milestone; PR acceptance required | `SCOPED_INSTRUCTIONS` tier plus focused tests; root caps, ratchets, and tracker exemption preserved. |
| RC-05 User-level orchestrator consolidation/qualification/repair | Separately owned outside this repo; user-level authorization retained | Original owner retains progress reporting; no app implementation, activation, or active-watchdog claim is made. |

## Contracts and checks

- [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) and
  [`docs/projects/README.md`](README.md) govern planning and tracker hygiene.
- [`docs/agent/source-navigation.md`](../agent/source-navigation.md) is the navigation entry point;
  [`docs/README.md`](../README.md) routes to it.
- Focused checks: `node scripts/check-docs-size.js`,
  `npx jest tests/check-docs-size.test.js tests/check-project-docs.test.js --coverage=false --runInBand`,
  and `node scripts/check-project-docs.js`. Independent review and exact integrated full-gate
  acceptance are required for the delivery PR; the final receipt will be recorded there and in
  private evidence.

## Holds

- No production application, runtime, schema, dependency, configuration, visual, or baseline change is
  in scope; no app deployment is required or performed.
- RC-01–RC-04 are complete in this delivery milestone, subject to independent review, exact integrated
  full-gate acceptance, and merged-tree verification; do not claim those delivery conditions have
  already passed.
- The care tracker/index landed first in PR #918. Its recorded handoff does not expand the app scope.
- Item 4 remains authorized at the user level and separately owned; the original owner retains progress
  reporting. Do not infer app implementation, activation, or active-watchdog status from this work.
- No measured context-savings claim is made.
- Do not weaken root budgets, ratchets, or the project-tracker exemption to make a check pass.
