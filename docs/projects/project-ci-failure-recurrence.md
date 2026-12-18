---
project: "CI Failure Recurrence"
description: "Bounded local evidence and coordinator response for recurring full-gate failures."
status: "active"
current: "#1146, #1159 and #1165 merged. Scoped CI preflight guidance and read-only flakiness inspection landed in e743cff."
next: "Investigate #1140, #1144 and #1145 independently and measure first-attempt success before claiming recurrence improvement."
updated: "2026-12-17"
availability: "not-applicable"
availability_note: "Contributor and coordinator tooling only; no application deployment is involved."
---

# CI Failure Recurrence

## Goal and boundaries

Make recurring full-gate failures visible and actionable without weakening acceptance or adding an
automated merge gate. The coordinator practice is documented in
[local testing](../operations/testing.md#recurring-full-gate-failures). Confirmed product or safety
regressions require a first-occurrence fix, not a recurrence threshold.

The implementation retains minimized, private, bounded history for the last 30 observed executed
full gates in the Git common directory shared by linked worktrees. It does not retain raw logs.
Jest is the first case-level reporter; other runners remain command-only. The
`npm run delivery -- gate status` surface is read-only and advisory: it does not alter a receipt,
run, lock, gate selection or merge decision. No extra gate, hosted execution or deployment is in
scope. Preserve privacy, concurrency safety, run identity and unknown/incomplete evidence rather
than inferring a pass.

## Milestones and evidence

| Milestone | Status | Evidence / remaining work |
| --- | --- | --- |
| Coordinator policy and bounded history design | Focused verified | The operations guide defines triage, escalation, closure and evidence gaps without an automatic merge gate. |
| Local history, Jest evidence and status reporting | Focused verified | Eleven suites passed (206 cases), including the real Node CLI, source-ownership and closeout qualification canaries. Two linked worktrees produce one case recurrence without a receipt or raw titles. |
| Integrated acceptance and source delivery | Pending | Requires exact independent review, serialized native qualification and stock full gate, then verified remote merge. |

## Acceptance contract

- Preserve run, candidate and case-or-command evidence on first failure; classify case failure
  versus infrastructure/unknown. Diagnostic scoped runs cannot erase a full-gate failure.
- At a second distinct full-gate run in the 30-run local window for the same stable case or
  clearly related command/infrastructure incident, before requeue of affected work, maintain one
  deduplicated tracking item with named owner, prior mitigation, differentiated hypothesis/action
  and evidence. Use private tracking absent authorization for external posting. Other lanes continue.
- Cross-commit recurrence is not proof of a shared cause or flake. Suspected nondeterminism needs
  matching comparable candidate, toolset, configuration, environment and seed with case-level
  pass/fail. Independent run IDs count once; receipt reuse and targeted repeats do not inflate the
  count. Missing, skipped, truncated and incompatible evidence never imply green.
- Recurrence after a fix reopens the same item and requires a new approach. Manual closure needs
  a demonstrable fix under relevant conditions plus five normal comparable post-fix case passes;
  missing or expired evidence leaves it unproven. Command-only incidents need scoped infrastructure
  proof, not invented case passes.
- Prefer actual event synchronization over another similar timeout; do not refresh snapshots by
  default. When the case is unknown, improve reporting or gather scoped infrastructure evidence.

## Pre-gate review findings

Reuse the existing bounded Git runner instead of adding a new child-process call. Include the real
recurrence producer in the existing native Node fixture. The optional sidecar stays outside
blocking artifact retention and its budget. Comparing case evidence includes the pinned comparison
base; a failed run with case evidence must still match its source and tool identity while the
coordinator holds admission. Otherwise only the command-level observation is retained. Focused
checks cover these boundaries, including unsafe sidecars and comparison-base or recapture drift.

## #1140 native startup transport

The independent synthetic proof observed both in-process and worker Jest delivery of one fixed
secondary line, with the original failure and deliberate nonzero Jest exit preserved. This did
not qualify the native fixture. The combined candidate projects only the two reviewed native
parent cases after their existing terminal witness append and effective close. It adds no witness
I/O or budget. D1: the same-UID witness is cooperative advisory evidence, not authenticated writer
identity and not settlement, release, or re-entry authority.

The outer coordinator recognizes only the exact suite, assertion, source, and disposable snapshot
binding and independently fences candidate identity before snapshot retirement. Missing or unsafe
raw reports and unclosed, saturated, drifted, cancelled, or uncertain observations never contribute.
Native observations are advisory, separate from Jest flips and command failures, and count only on
distinct executed full-gate runs. Old v1 rows remain readable. The recurrence-only predecessor
refuses a shared history containing new native rows rather than overwriting it; there is no migration.

Independent static review accepted the full-gate path but found that the single-file diagnostic
deleted the raw report before any readout could preserve the observation. The correction writes
only the enum-only advisory into the [existing private summary](../operations/testing.md#recurring-full-gate-failures),
for that exact mode and prior to raw cleanup. The diagnostic never writes history. The original
incidents, admission, cleanup, receipts and queue order remain unchanged. The separately admitted
single-file native profile and the ordinary full gate are still owed on the exact reviewed successor.

## #1140 isolated terminal successor

The isolated diagnostic successor pairs a typed, safe transport for normal failures with a separate
cooperative seal from an unprivileged delegate. Independent verification covered only the scoped
components: 129 focused JavaScript cases, 14 synthetic Python cases, and four inert controls using
real processes. The private reader template was verified separately with 47 cases. The exact
delegate launch, fork and exec are covered by the executable source-ownership inventory and its
focused gate. No actual native diagnostic or stock full gate ran, and the successor has not been
adopted or published.

## 2026-11-29 — #1140 fixture dependency correction

Diagnostic `38e6609a-47ab-45d5-86f2-6fcb629239b3` on tree `edba55c9` failed before public
validation: `public-cli-hook` and `closeout-reconnect` both recorded an incomplete `fixture/unknown`
body failure, exit 1, no fatal or deadline flags, and confirmed cleanup. The run was independently
retired and released without a receipt. The other failed case is unidentified; earlier startup-only
failures remain unexplained.

The pinned source independently reproduced a deterministic blocker in both fixture source selection
and production checker closure. The qualification profile imported the Node test runner just to read
exit code `86`, pulling in two loaders the checker rejects. The isolated fix moves the constant into
the profile. Both checks pass after the change, the loader rejection controls still fail closed, and
97 focused tests passed independently. Command identities, timing limits, checks and cleanup are
unchanged.

Source review is in progress. Native qualification and the stock full gate are pending on the exact
integrated candidate, in the ordinary serialized sequence before reviewed source delivery. No merge
or deployment has occurred; #1140 stays open.

## 2026-12-01 — source follow-up

Pull requests #1146 and #1159 have merged. The fixture correction above is historical, not the present delivery
status. Historical native startup, cold-composition and Reports yield incidents remain unresolved;
neither a shared cause nor one fix is established. The combined scoped source slice, including
bounded preflight guidance and read-only flakiness inspection, is pending exact-candidate review
and acceptance. First-attempt success remains a future measurement, not a completed metric.
Issues #1140, #1144 and #1145 remain open.

In this session the native push was terminal and released, and the exact owner and remote ref were
verified read-only; a missing wrapper PID projected unknown liveness, not contrary native evidence.
