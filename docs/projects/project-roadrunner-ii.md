---
project: "Roadrunner II"
description: "Shorten uncached full CI through deterministic scheduling and isolated browser work."
status: active
availability: "not-applicable"
availability_note: "Local validation tooling; workstation timings are not application performance guarantees."
current: "RR2-04: cut reservation native toolset rehashes from 44 to 4, overlap all four isolated visual suites, and resolve three CI friction items."
next: "Owner: sync the reference-host serviceCheckout while queue is idle, then benchmark three uncached full CI runs below 60 minutes."
updated: "2026-12-15"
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

### RR2-04: Reservation critical path, parallel visuals, and CI friction

- Two clean uncached reference-host runs after RR2-01..RR2-03 measured 60m 15s (`aac778f0`) and
  60m 39s (`4dd744a8`, Dagu run `26ab5251`), down from the 77m 52s (`2d042c8c`) baseline. Run
  `26ab5251` exposed two remaining critical-path bottlenecks plus a peak-load watchdog cliff:
  `tests/delivery-release-reservation-v2-native.test.js` alone took 1,750.0s (29m 10s, 99.5% of
  the 29m 15.5s Jest stage, 50s under its 1,800s timeout) while the 6 workers averaged ~21.6m;
  serial visuals took 13m 35s (`test-visual` 6.4m, `test-settings-visual` 5.5m,
  `test-evergreen-visual` 54.7s, `test-arcadia-visual` 44.6s); and
  `tests/delivery-project-closeout-v2-native.test.js` (`562.3s`) approached its 280s scenario
  watchdog (`279.3s`) under peak t=0 contention.
- Reservation native de-bottlenecking: `delivery-release-reservation-v2-native.test.js` was
  invoking full 2.3 GiB `resolveGateToolset` 44 times in one test (39 redundant rehashes inside
  `admitReservationThroughSource` after `validateReleaseReservationV2` already ran all three
  fresh production toolset fences). Added a disclosed `makeEvidenceBoundCapture` fixture seam in
  `tests/helpers/release-reservation-v2-admission.js` (matching `delivery-project-closeout-v2.js`)
  that recaptures real Git bytes, policy digests, and exact candidate fingerprints on every call
  while pinning toolset digests to the just-issued evidence. All production code and fences remain
  untouched. On the Ryzen development host (Node 22.22.1), the suite dropped
  to 86.5s standalone and 110.1s under full `ci:all` load (vs 180.0s standalone / 220.2s under
  full `ci:all` load for `delivery-project-closeout-v2-native.test.js`).
- Closeout watchdog de-contention: reordered `tests/delivery-project-closeout-v2-native.test.js`
  so lighter single-hash scenarios (`owned-snapshot-mask`, `closeout-reconnect`) run before the
  three-hash `public-cli-hook` scenario, and placed `delivery-release-reservation-v2-core.test.js`
  ahead of `delivery-release-reservation-v2-native-refusal.test.js` in
  `scripts/local-ci/jest-full-sequencer.js` so peak t=0 overlap with frontend/Python drains before
  `public-cli-hook` enters its unchanged 280s watchdog envelope.
- Isolated parallel visual execution: added `visualOutput` (`--output=test-results/<id>`) to all
  four `VISUAL_COMMANDS` in `scripts/local-ci/command-manifest.js`, enabled concurrent isolated
  visual batching in `scripts/local-ci/lane-runner.js`, isolated sibling visual artifact retention
  in `scripts/local-ci/gate-evidence.js`, hardened `.local-ci-tmp` parent creation for concurrent
  reporters in `tests/visual-comparison-reporter.js`, and retained outgoing manifest blob
  `ece157d7f24ee55ce2d7f8f09637d19467e21957` (`cfb1be16d9898763...`) in
  `scripts/delivery/admin-store.js` for PR #53 historical receipt compatibility. Every suite keeps
  `--workers=1`, distinct ports (3303, 3305, 3307, ephemeral), distinct fixture/output/`TMPDIR`
  roots, exact tolerances (0.005 style-guide / 0.02 app), and canonical command IDs and order.
- Five independent serial-vs-parallel visual equivalence comparisons on the Ryzen development host
  (prepared Node 22.22.1 / Chromium r1255, `12a0a6f`) passed 5/5 with zero flakes, zero diff
  artifacts, and byte-identical 53-case / 315-comparison inventories (`test-visual` 33/249,
  `test-arcadia-visual` 1/6, `test-evergreen-visual` 6/12, `test-settings-visual` 13/48): serial
  mean 602.55s (602.0s to 603.3s) vs parallel mean 287.16s (287.0s to 287.4s, 52.3% faster).
  Development-host timings prove correctness and equivalence, not reference-host benchmark claims.
- CI friction fixes: replaced hardcoded temp paths with `os.tmpdir()` in the three backup
  scheduler tests; added bounded transient network retry (`ENETUNREACH`/`ETIMEDOUT`
  and `AggregateError`) in `scripts/local-ci/python-startup-policy.js`, allowlisted secret-free
  preparation failure diagnostics in `scripts/local-ci/queue/worker.js`, and verified pre-worker
  all-root ancestor chain handling for non-dumpable caller processes in
  `scripts/local-ci/queue/reconcile.js`;
  replaced the racy non-repo `git pack-objects` `EPIPE` expectation in
  `tests/gandalf-fingerprint-groups.test.js` with a real tiny Git snapshot; and
  eliminated a parallel-Jest worker race between `tests/release-dockerfile.test.js` (moved temp
  dirs to `os.tmpdir()`) and `tests/local-ci-checker-mirror-completeness.test.js` (scoped
  untracked `git add` to source/config trees).
- Verification: `npm run check:local-ci-parity`, all structure/lint gates, 16 focused Jest suites
  plus focused script coverage (349/349), native toolset profiling, an independent
  security review (zero blocking issues), and full uncached `npm run ci:all -- --force` all passed
  (24m 50s on the Ryzen development host vs 31m 51s on PR #53). Synchronize the reference-host
  `serviceCheckout` while `gaia-ci-queue.service` is idle immediately after merge to avoid
  `COORDINATOR_SKEW` before reference-host benchmarking.
