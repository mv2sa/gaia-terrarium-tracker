# Mind Eye ME-09: frozen P0 shadow evaluation

## Scope and freeze

The bounded neutral-id evaluation window `me09-neutral-shadow-v1` and all P0
settings were frozen in
[`p0-shadow-evaluation-v1.json`](../../vision/benchmarks/p0-shadow-evaluation-v1.json)
before its final run. Its SHA-256 is
`b0307c444a08d8f3c0907a3ae7a68781b68af38dfb96f86fe74068de986e987f`.

This evaluator is shadow-only. It imports the existing P0 baseline and anomaly
APIs, does not wire alerts into runtime behavior, and reports
`disabled_shadow_only` for keeper-visible alerts. It compares the historical
fixed global rules (<30% green; >5% brown) with the frozen learned-context P0
rules. No thresholds were changed after the final results below.

## Reproduction

Run this from the repository root, using a new, empty relative state root:

```sh
mkdir .me09-evaluation-state
nice -n 19 python3 -m vision.shadow_evaluator \
  --state-root .me09-evaluation-state --benchmark
rmdir .me09-evaluation-state
```

The evaluator removes its own `me09-shadow-state` child in a `finally` block.
The optional `--history-dir <resolved-terrarium-dir>` performs only a bounded
read of `*-observations.jsonl`, hashes files before and after, and emits counts
only. It never outputs paths, record values, identifiers beyond neutral fixture
ids, or image data.

## Final bounded-fixture results

| Metric | Legacy global rules | Frozen P0 shadow |
| --- | ---: | ---: |
| False-alert rate, stable frames | 4/4 (100%) | 0/4 (0%) |
| Labeled anomaly-event recall | 0/1 (0%) | 1/1 (100%) |
| Duplicate-alert rate | 2/4 (50%) | 0/1 (0%) |
| Insufficient-data rate | Not applicable | 1/4 (25%) |

The four contamination fixtures (keeper upload/partial, poor image or glass
obstruction, lighting transition, and camera change) were all suppressed by
P0: 4/4 produced neither an anomaly frame nor a review event. The workflow
checks also passed: 24 qualified samples over three days established a baseline;
a validated keeper re-baseline created an independent epoch while retaining the
old epoch; and measurements-only rollback yielded measurements without alerts.

The final machine-readable, privacy-safe result is
[`p0-shadow-evaluation-v1.evidence.json`](../../vision/benchmarks/p0-shadow-evaluation-v1.evidence.json).
No local real-history directory was explicitly supplied in this worktree, so
that final run reports `not_provided`, zero records, and zero writes rather than
discovering or exposing operational data.

## Deployment-host benchmark

Before the final run, the frozen budget was p95 classical latency ≤250 ms per
image, peak process memory ≤256 MiB, and one evaluator worker. On 2026-07-12,
the low-priority, single-process run above processed the 12 bounded classical
fixtures three times: median 1.0224 ms/image, p95 1.4427 ms/image, and peak
process RSS 159.6719 MiB. It met both frozen budgets under the original
single-process methodology. That historical memory value is not used by the
production gate: the corrected method measures a fresh full-runtime canonical
analyzer child externally through Linux `VmHWM`, without changing the frozen
256 MiB threshold.

The overlap measurement is deliberately non-invasive: one low-priority worker,
zero started capture processes, zero service-control calls, and start load
averages of 1.9111, 1.3921, and 1.2432. The evaluator does not inspect,
pause, or schedule against live captures, containers, or services. Therefore it
demonstrates that this measurement itself did not create overlap, but it cannot
claim an end-to-end production latency, camera-capture reservation, or
container-wide memory ceiling. Re-run during a representative capture window
before any keeper-visible rollout.

That representative natural window is now complete for deployed image
`sha256:7560ff0dd54e80f2f30f3a04a13f62d32b5422082a4e3a78be6c4e6780fe7f27`,
algorithm `1.1.0`, and profile `bounded-inter-area-1920-v1`. The frozen latency
gate remains `measure_scene` per production-resolution image: matched p95
`84.4802 ms` ≤ `250 ms`. The two-sample `runner_child_lifecycle_ms` maximum
of `429 ms` is operational only and cannot redefine this gate. Both memory
scopes passed, so the corrected production gate is `ready` without changing
the frozen config or thresholds.
