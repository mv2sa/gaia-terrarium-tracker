---
project: "Roadrunner"
description: "Halve uncached local full-gate wall time without weakening any gate."
status: complete
availability: "not-applicable"
availability_note: "Local validation performance engineering history, not an application capability or a current timing guarantee."
current: "Complete: uncached full gate median 607 s vs 1276 s serial baseline (47.6%), three passing runs on f196baf8; released in 3.6.1."
next: "None. RR-04 browser workers remain an optional follow-up if browser and visual stages become the bottleneck."
updated: "2026-10-27"
---

# Project Roadrunner

Issue: [#830](https://github.com/mv2sa/terrarium-tracker/issues/830).

## Outcome

The uncached, complete `npm run ci:all -- --force` median wall time on the same host and an
identical clean candidate drops to at most 50% of the RR-00 baseline median. Every existing
structural, lint, test, browser, and visual command still runs exactly once and blocks. If the
target proves infeasible, the tracker records the measured ceiling instead of claiming it.

## Scope

- RR-00: forced baseline runs, per-command timings, resource sampling, and parallel-safety audits.
- RR-01: run the single full Jest corpus with a fixed worker count instead of `--runInBand`.
- RR-02: run the smoke Playwright suite with a fixed worker count after isolating shared state.
- RR-03: run the structure+lint, frontend, and Python lanes concurrently with the Jest lane
  inside the same verified snapshot; browser and visual stages stay sequential afterwards.
- RR-04 (optional): additional browser-suite workers after an isolation audit.

## Non-goals

- Removing, skipping, sharding away, or weakening any check, threshold, or visual baseline.
- Counting receipt reuse, focused runs, or failing short-circuit runs as speedups.
- CLI or environment switches that select gate policy; worker counts are fixed constants.
- Changing production behavior or touching real terrarium data.
- Changing visual-suite worker counts; screenshot determinism outranks their ~2 minutes.

## Decisions

- Worker counts are fixed constants in the command manifest or wrapper, so the gate's exact
  command identity changes once and existing receipts are invalidated by design.
- Rollback for any parallel lane is reverting its constant to serial execution.
- RR-03 is delivered regardless of whether RR-01/RR-02 already reach the target (owner decision,
  2026-09-30).

## Milestone ledger

| Milestone | Status | Evidence |
| --- | --- | --- |
| RR-00 baseline + audits | Done | Jest and smoke isolation audits; serial baseline is the single 1276 s run (see Results). |
| RR-01 Jest workers | Done (#833) | `--maxWorkers=4`; full gate on 912fab0b passed in 923 s with Jest `test` at 137 s (532 s serial). |
| RR-02 smoke workers | Done (#836) | Full gate on 733b36d4 passed in 649 s; `test-smoke` 149 s (416 s at 1 worker). |
| RR-03 concurrent lanes | Done (#834) | Simplified fail-closed design after two review rounds; integrated gate results below. |
| RR-04 browser workers | Deferred (optional) | Not needed for the target; see follow-ups. |

## Verification contract

- Three forced full-gate runs before and after, same host and toolchain; report median and p95.
- Per-command durations from the gate evidence summary; CPU, memory, and tmpfs peaks.
- Unchanged command set and multiplicity; coverage per-file summaries equal before and after.
- Repeated parallel-lane runs show no new flakes; injected failure and interruption never publish
  a reusable receipt.

## Results

Host: Intel i7-9700K (8 cores, no SMT), 30 GiB RAM, 16 GiB `/tmp` tmpfs, Linux 7.0.0, Node 22.22.1,
prepared EX-02 toolset. Candidate: `f196baf8` (`origin/master`), candidate tree `fa3d3024`, which
contains RR-01, RR-02 and RR-03 and differs from the 3.6.1 release revision `bbae1c0a` only by
`release-ledger.jsonl`. Each run was `npm run ci:all -- --force` with no other heavy work running.
Cache conditions: receipt reuse was disabled, and each gate used a fresh private snapshot and
scratch outputs. The prepared toolset was reused; the three runs were consecutive without
clearing OS page caches. These are receipt-uncached runs, not controlled cold-cache measurements.
The retained baseline evidence does not establish its cache conditions, so the historical
before/after comparison is not cache-controlled.

| Run | Outer wall | Gate summary wall | Result |
| --- | --- | --- | --- |
| 1 | 606.6 s | 574.1 s | 39/39 commands passed |
| 2 | 607.0 s | 574.3 s | 39/39 commands passed |
| 3 | 609.4 s | 576.6 s | 39/39 commands passed |

- **Median 607.0 s, p95 609.4 s** (the slowest of three runs). Against the 1276 s serial baseline
  this is **47.6%**, meeting the at-most-50% target. Caveat: the baseline is one earlier run on the
  pre-RR-01 candidate, not three runs on an identical tree (owner decision, 2026-10-01).
- Stage time sums (median): structure 7 s, lint 11 s, node 145 s, frontend 138 s, python 21 s,
  browser 252 s, visual 120 s. The four early lanes finish in about the node lane's time; the
  serial browser then visual stages (about 372 s) are now 65% of the run and the critical path.
- Slowest commands (median): `test-smoke` 149 s, `test` 145 s, `test-coverage-frontend` 137 s,
  `test-evergreen-browser` 55 s, `test-evergreen-visual` 54 s, `test-visual` 51 s.
- Resource peaks across runs: 96% CPU (48% average), load average 13.5, minimum 15.1 GiB memory
  available, `/tmp` peak 8.31 GiB used (about 1.4 GiB above the idle level).
- No flakes in the three runs; command set and multiplicity unchanged at 39 blocking commands.

## Release

Shipped in 3.6.1 (`bbae1c0a`), index digest
`sha256:4bf28b3ba68dcd1d1079a9d679ada7d14a3206ab21c31d3731ce8e8178ec81ef`.
`verify-dual-image.js` passed for both GHCR namespaces (amd64 and arm64 children match), and the
homelab deployment reports `/api/version` 3.6.1, revision `bbae1c0a`, app-data format 2, healthy.

## Follow-ups

- RR-04 (optional): browser-suite workers after an isolation audit, if browser and visual stages
  become a bottleneck. Visual suites stay at one worker.
