---
project: "Roadrunner II"
description: "Shorten uncached full CI through deterministic scheduling and isolated browser work."
status: active
availability: "not-applicable"
availability_note: "Local validation tooling; workstation timings are not application performance guarantees."
current: "RR2-01: prioritize long Jest suites, split the reservation cases and isolate Reports liveness."
next: "RR2-02: isolate browser outputs, overlap the three independent journeys and qualify six smoke workers."
updated: "2026-12-13"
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

### RR2-02 — Browser scheduling

Require separate temporary and results directories, per-command evidence and bounded concurrency.
Keep one worker per non-smoke command. Leave visual commands serial unless five independent
serial/parallel comparisons establish zero pixel drift and zero flakes.
