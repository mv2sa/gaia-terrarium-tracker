---
project: "Roadrunner II"
description: "Shorten uncached full CI through deterministic scheduling and isolated browser work."
status: active
availability: "not-applicable"
availability_note: "Local validation tooling; workstation timings are not application performance guarantees."
current: "RR2-03: verified historical command policies and recovered the PR #51 handoff with owner approval."
next: "Owner: benchmark three uncached runs on the reference host. Keep visuals serial pending pixel-equivalence and flake checks."
updated: "2026-12-14"
---

# Project Roadrunner II

## Acceptance

The reference Intel run `2d042c8c` took 4,672 seconds, including 2,668 seconds for Jest,
266 seconds for Reports liveness and 1,639 seconds for browser and visual work. The owner
will benchmark on that host. Target each of three forced runs below 3,600 seconds; 42–45 minutes
is a stretch goal. Development-host checks establish correctness, not a speedup on the reference host.

Keep every blocking command, assertion, coverage policy, lint rule and visual tolerance. Validate
with `npm run check:local-ci-parity` and the full `npm run ci:all` on the exact candidate. Coordinate
merges with an idle queue and synchronize its service checkout immediately after coordinator changes.

## Milestones

### RR2-01 — Full Jest scheduling

- Cold discovery on `fea843a` ranked the reservation suite 294th among 1,444 suites. Separate its
  two native cases from each other and the synthetic cases. A move check compared the 19 original
  declarations, including parameter tables, callback bodies and deadlines (24 expanded cases).
  The two moved cases start new file-bound recurrence histories.
- The full sequencer places the positive admission case first, then other long process suites.
  Discovery retained all original paths plus the two extracted suites. Ranking uses source paths
  and sizes, never retained evidence. One instrumented invocation still owns aggregate coverage.
- Use six workers for the full run; selected and diagnostic runs keep four. Drain frontend and
  Python before Reports liveness, including the Node stage's failure-summary path. Keep the
  `maxReceiptGapMs` predicate intact. Five focused suites passed (132 tests).
- On the first development gate, all reservation and Reports cases passed. The Compose fixture
  exceeded the Unix socket path limit under nested scratch. Use a short, unreachable daemon
  address independent of scratch depth. All 16 real Compose config checks passed in a deeper
  directory with the same assertions.
- PR #50: `npm run ci:all` passed twice on the development host, including the exact rebased
  `b697b4c` candidate on `f96da9a` (run `4ee720ff`, 44 blocking commands, 27,142 Jest tests
  passed, six Reports checks passed and all 53 visual cases executed).

### RR2-02 — Browser scheduling

- Run smoke first with up to six isolated servers. Validate the browser cohort against the same
  configured limit while keeping actual worker observations distinct.
- Arcadia, Evergreen and Evergreen Owner use separate servers (3305, 3307 and 3308), fixture
  trees, temporary directories and Playwright outputs. Their internal ordering remains serial.
  Capture each command's evidence independently under the existing shared retention budget.
- Normal failures finish the browser summary and block all visual work. Internal errors still
  trigger process-group cleanup. Preserve all 44 blocking command IDs and their canonical order.
- Eight focused suites passed (221 tests), including a real child-process failure with
  same-named traces in all three lanes. The manifest comparison found only the four browser
  argument lists changed. `npm run check:local-ci-parity` passed.
- Development run `f5a08166` on `22c1003` passed all 44 commands. Six-worker smoke retained
  the previous 448 passes and one skip. All 24 journey tests passed; the three commands started
  before any finished. All 53 serial visual cases completed (315 comparisons).
- Leave visual commands serial unless five independent serial/parallel comparisons establish
  zero pixel drift and zero flakes.
- PR #51 merged as `001532c` after the exact `9612115` candidate passed all 44 commands
  (run `c1b417ca`, 27,150 Jest passes, six Reports checks, 53 visual cases). The two development
  runs took 32m24s and 31m47s. These are not reference-host measurements.

### RR2-03 — Historical receipt compatibility

- The verified #51 merge could not register its anchor: inventory compared #50's receipt with
  #51's four new browser argument lists. Preserve the retained publisher lock and original
  qualification evidence pending owner-approved recovery. Never replay the merge.
- Verify [registered history](../features/delivery-qualification-handoff.md#registered-history-across-command-changes)
  against exact manifest and ordered result pairs. Exercise mixed registry publication, unsupported
  policy and tampering refusals, strict current reads and interrupted publication in disposable stores.
- Seven focused suites passed (120 tests). A private offline copy of the #50 record and marker
  verified all 44 historical outcomes, review, journal and squash `22c1003`. Current acceptance
  refused the same receipt. The live publisher lock remained in place.
- PR #53's initial `5d718f5` candidate passed all 44 commands on `001532c` (run `e52e59a9`).
  After independent security review and owner approval, the original lock and backup were archived
  privately. One native export registered #51 using the original receipt and review. Both anchors
  verified after checkout retirement; #50's record and marker remained byte-identical.
- The [offline verification on PR #53](https://github.com/mv2sa/gaia-terrarium-tracker/pull/53#issuecomment-7691363080)
  independently reproduced all three manifest/result pairs across 166 first-parent commits.
