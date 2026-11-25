---
project: "Test Artifact Lifecycle"
description: "Owned fixture teardown, bounded integration scheduling, and startup-failure diagnostics."
status: complete
availability: "not-applicable"
availability_note: "Test-fixture maintenance only; no application, host configuration, or automatic artifact collector changes."
current: "Reviewed fixture teardown, bounded diagnostics and scheduling fixes passed complete acceptance and merged in combined PR #1091."
next: "Normal maintenance only; retain failure evidence and the qualified delivery context until the remaining combined release work settles."
updated: "2026-11-15"
---

# Project Test Artifact Lifecycle

## Scope and owner decisions

The owner authorized test-artifact cleanup prevention and a separate read-only Docker image audit,
then approved targeted CI repairs. Source maintenance covers the owned report-liveness harness,
two integration scheduling budgets, and bounded startup-failure diagnostics. It does not introduce
a general collector or grant permission to remove another run's files, active worktrees, failed
gate snapshots, historical receipts, or retired toolsets. The latter retain their explicit owner
inspection and retirement policy.

## Observable outcome

Both ordinary harness cleanup and initialization-error cleanup await the report executor before
closing its database resources and removing the harness's two freshly owned temporary roots.
While a consumer is still settling, its files remain available. Failed or unknown consumer shutdown
or database closure retains the roots and surfaces the error instead of unlinking live data.
Filesystem removal errors also propagate; removal of two roots is not an atomic transaction.
An initialization error remains observable even when teardown also fails.

Only test infrastructure changes. No application deployment, container pruning, service restart,
production data operation, new dependency, or global configuration change is part of this work.

## Evidence path

- Regression entrypoint: `npm test -- tests/report-liveness-harness-cleanup.test.js`.
- The regression covers deferred executor settlement, initialization failure after executor
  creation, teardown rejection with retained roots, and survival of an unrelated sibling canary.
- The existing harness entrypoint is exercised; a detached cleanup utility alone is insufficient.
- Complete pre-merge acceptance remains `npm run ci:all` with the controlled private toolset and
  a verified private disk-backed scratch parent. Focused borrowed-dependency runs are diagnostic only.
- The integration owner inspects the actual diff and independently reruns focused acceptance;
  independent review and normal source-delivery gates remain required.

## Limits

This is not a claim that every temporary-file producer or shared Jest cache is now bounded.
Intentionally retained failure workspaces, manual toolset retirement, and cache retention remain
separate policies; no stale-lock reclamation or automatic deletion is added. The Docker audit is
read-only and its host-specific inventory is kept outside the repository, not published as source.

## Maintenance milestone

The bounded source change shares one teardown path between normal cleanup and setup failure,
keeps executor ownership available to both paths, and no longer suppresses shutdown errors.
Regression coverage drives the public harness entrypoint with controlled executor settlement and
real synthetic sensor storage. Exact local acceptance and independent review remain mandatory
before this source-only milestone is merged; no application rollout is required.

## Diagnosed CI scheduling extension

The owner separately approved investigation and repair of verified CI blockers. The coordinator
and recovery-capture suites inherited Jest's five-second framework default despite performing real
Git/child-process execution, SQLite backup, hashing and durable filesystem work. The coordinator
suite even contains ten-second child-handshake guards, which are not meaningful inside an accidental
five-second outer envelope. Both suites now declare a bounded 30-second integration scheduling
budget. Their correctness assertions, injected expiry checks, child handshakes, abort/quota behavior,
production limits and the conditional native-engine case remain unchanged.

A corrected selected diagnostic explicitly used verification umask `022`, the existing expanded
Babel policy, seed 42 and four-worker cap. Its 96 ordinary cases passed without truncation; the
slowest completed in 1,310 ms and the p95 was 934 ms. The previous 4,702 ms measurement came from
a noncanonical invocation and is not qualified timing evidence. The existing
unqualified native-engine case stayed skipped, so the strict selected diagnostic correctly remained
incomplete and did not grant full acceptance. This timing evidence is not a full-load performance
guarantee, and observed worker concurrency was not established.

The full gate is still required for the revised integrated candidate; a scheduling budget is not
permission to retry until green or to weaken actual product timing contracts.

## Startup-failure diagnostics

The Ghost Edits timelapse journey now adds bounded context if its existing shell-readiness
assertion fails: splash state, document readiness, elapsed document time, and the fixture's
already-collected synthetic page/console errors. The same readiness assertion and default timeout
remain in force, and the original assertion is retained as the cause. Snapshot collection is
best-effort under a separate 750 ms Node-side ceiling, not a readiness timeout. Controlled
failed-markup, pending-probe and rejected-probe cases check rejection, bounded context, null
fallback and cause preservation, including a late rejected probe.

This diagnostic does not identify or fix the cause of the earlier intermittent application-shell
failure. No application startup behavior, retry policy, unload/draft guard, or browser expectation
has been relaxed. Corrected verification under umask `022` passes all 15 owning-file cases,
including the two probe regressions, within a 20-case, four-worker browser selection covering
the previous standalone failure scenarios. The final complete gate remains a pre-merge
acceptance requirement.

## Failure-evidence handoff

The bounded artifact store resolved by `git rev-parse --git-path ex02-gate-evidence` is distinct
from the safe diagnostic summary. It keeps last-success and last-failure slots, not unlimited
history. Copy required admitted artifacts before another failure replaces that slot; do not infer
artifact loss merely from a metadata-only summary or enlarge capture/privacy budgets blindly.

## Combined delivery scope

The owner requested one integration candidate with Daily Timelapse and BW-C08-a before the next
full gate, followed by independent review, source delivery and the approved application rollout.
This tracker owns only test maintenance; the other lanes retain their own feature and safety
contracts. Combining delivery does not authorize Docker image deletion, live recovery/key actions,
destination adoption, or any unrelated operational hold.

The composed candidate preserves the reviewed maintenance bytes. Independent integration review
approves the complete source; parent focused verification passes the cleanup regressions and all
15 Ghost Edits browser cases alongside the Timelapse/first-paint checks. The corrected probe still
uses the original readiness assertion, with a separate bounded diagnostic deadline. Final complete
acceptance, source delivery and the combined application rollout are not claimed by focused proof.

## First combined gate and bounded guard corrections

The first combined exact run, `14ce9131-8c8d-418f-a8ec-3365d10e0462`, remains **failed**: 22,408
Node cases pass, two integration guards fail and 36 existing skips remain; all eight browser/visual
commands are unstarted. The failures are a second stale active-smoke count and an 812-line CSS
partial against the existing 800-line cap. No acceptance or source delivery follows from that run.

The inventory now retains the exact 47-spec expectation and explicitly requires the new Timelapse
recovery spec. A cohesive CSS suffix moves into a consecutive partial without changing any source
bytes, cascade order or generated stylesheet. Parent passes all **58 cases in the three complete
guard suites**, build/bundle, CSS/JS lint, size and hygiene checks; independent review approves the
bounded corrections. The revised candidate still requires its own complete exact gate.

## Maintenance closeout (2026-11-15)

The final combined candidate `385df4f2c48182764c48dc6df77cc845e2c6f3a9`, tree
`e2c92824b0eb711f9ceea9085a60916ff2b32b7d`, passes all **43 canonical commands**, including
all four browser and all four visual commands, in exact run
`94270bf7-9c19-4b3d-a245-8c2bcd4dfb83`. Node reports **22,410 passing tests** and 1,231 passing
suites, with 36 existing test skips and nine skipped suites disclosed. The conditional native-engine
case remains outside this qualification; no skip or earlier failed run is relabeled as a pass.

Independent review approves the actual final source and its protected receipt without material
findings. Normal source delivery then merges **PR #1091**
as application revision `7699060a1a250b9b70656f820386719122e75996`, with the exact accepted tree
and sole parent `d597a8ed1aeeaa711fda9323eb64caa590d49907`. The fixture regression, scoped
scheduling envelopes and bounded diagnostics are delivered; this source-only maintenance project
requires no separate application rollout.

| Maintenance milestone | Final state | Evidence |
| --- | --- | --- |
| Await owned fixture shutdown | Complete | Public harness regressions and complete exact acceptance pass; failed shutdown retains its roots. |
| Bounded integration scheduling and diagnostics | Complete | Assertions, product timing contracts and native exclusions remain unchanged; pending/rejected probe cases pass. |
| Integration, review and source delivery | Complete | Exact 43-command run, independent receipt-bound review and verified PR #1091 merge. |

The related Timelapse Storage and Blue Whale trackers own their application rollout and remaining
acceptance; this closeout does not claim that deployment has occurred. Retained failure artifacts,
receipts, qualified delivery context and dirty or unmerged peer checkpoints remain preserved.
No automatic shared-cache collector, Docker image deletion, operational hold removal, or broader
test-producer cleanup is introduced or claimed.

## Native Jest fixture follow-up

- Run `2791ecda-72d8-48c7-a757-65796113bb23` on `942dadb7` failed only the native
  `public-cli-hook` Jest scenario (34 commands passed; eight did not start). The child exited 1
  before fixture entry, without a watchdog or registered group. Outer cleanup was clean; inner
  cleanup and the original cause remain unknown. Retain only an allowlisted startup stage and
  category in the existing witness. A passing selected cohort does not diagnose the old failure
  or grant a full receipt.
- For issue #1120, a disposable injected
  termination rejection reproduced a leaked supervisor socket in the old fixture. After the
  teardown correction, a deliberate assertion and termination failure exited naturally in three
  seconds without Jest's open-handle warning, and the restored focused suite passed all 39 cases.
  The historical two-hour hang's exact revision and cause were not established. The preexisting
  detached-sleeper registration window remains separate from this regression.
- The existing disposable full-gate test verifies that an interrupted coordinator records an
  aborted result, publishes no receipt, and removes its snapshot and both owned locks on confirmed
  cleanup. Use native background completion for long runs; no runner or timeout policy changed.
