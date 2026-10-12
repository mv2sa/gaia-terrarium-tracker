# Mind Eye worker latency profile

## Decision

The natural `429 ms` result is the observed maximum of two `runner_child_lifecycle_ms` markers,
not a p95 estimate. It is valid as an operational child-lifecycle observation, but it was compared
with a different workload and cannot define the frozen latency gate.

The frozen ME-09 metric is warm, in-process `measure_scene()` per image. Its original bounded run
used frozen `24x18` fixtures; production readiness applies that same metric at production
resolution without changing the `250 ms` threshold. The reported `64.2081 ms` “fresh runner” is
also not a production runner call: it is one isolated canonical child over the first frozen
fixture, with motion and observation persistence disabled. In contrast, the registry duration
covers almost an entire fresh Python process running a production-resolution natural job: imports,
bounded decode, context, quality, scene measurements, motion, two state fsyncs, one append/fsync,
JSON/stdout, and exit.

**Root cause: proven comparator-scope mismatch, not registry latency.** The corrected evidence
applies the unchanged ME-09 gate only to the matched production-resolution `measure_scene`
metric: p95 `84.4802 ms`, passing the `250 ms` budget with `165.5198 ms` margin.

Reviewed evidence and boundaries were the corrected production-window evidence, the production
observer, `lib/vision-runner.js`, deployed `vision.cli`/runtime/profile `1.1.0`, privacy-redacted
natural-job logs, and the frozen ME-09 config plus `benchmark_classical()` implementation.

## Privacy-safe method

Two corrected natural-job frames were replayed from read-only production mounts in disposable
sibling containers made from the deployed image. Production state and observations were never
written. Each run received a fresh isolated copy of the relevant derived state and configuration.
No path, enclosure/camera identifier, image content, semantic digest, or absolute private image
measurement is in the evidence.

All profile intervals used `perf_counter_ns()` or Node `performance.now()`. Two first-run and six
warm-page-cache fresh-process samples were collected. Outputs were stable per frame. The six-sample
nearest-rank profile p95 is the observed maximum, not a new population SLO. The two natural
lifecycle markers are reported only as two samples with a `429 ms` observed maximum.

## Lifecycle profile

Warm fresh-process p95 values from the deployed algorithm `1.1.0` /
`bounded-inter-area-1920-v1` are:

| Lifecycle segment | p95 (ms) |
| --- | ---: |
| Node queue/path setup before spawn | 1.0373 |
| Synchronous process spawn | 3.0931 |
| Python interpreter/loader prelude | 24.7139 |
| Runtime imports | 65.9334 |
| Argument parsing and path validation | 2.9673 |
| Image decode and bounded resize | 57.0735 |
| Capture context | 3.5482 |
| Quality | 18.9433 |
| Color/scene, including regions | 84.4802 |
| Motion | 109.6142 |
| Baseline/anomaly evaluation | 9.7370 |
| Baseline update | 5.5776 |
| State persistence inside those baseline stages | 13.2409 |
| Hypothesis/schema/result composition | < 1 |
| Observation append + fsync | 2.7899 |
| JSON serialization | 0.6722 |
| First stdout through process exit/pipe close | 19.7864 |
| Registry completion through normalized runner return | < 1 |

Nested state-persistence time is shown for attribution and is not added again to baseline times.
The exact full analysis p95 was `281.4188 ms`; exact Node end-to-end p95 was `389.5928 ms`.
The isolated monotonic registry reproduced `384.2498 ms`, close to both the Node result and the
natural `403/429 ms` markers. Natural queue wait and parent post-exit work were not instrumented;
they remain unmeasured and are not inferred from the isolated profile.

The registry begins after `execFile()` has returned a child and after PID/start-tick identity is
available. It ends after child close, output parsing/profile validation, and the completed marker
write. It excludes the roughly 1 ms pre-spawn work and post-marker normalization/event recording.
No per-job registry cleanup exists: completed markers remain on the private tmpfs until service
lifecycle cleanup. No event was produced in these measurement-only replays, so event persistence
was correctly zero; production observation and state persistence were exercised.

The dominant full-lifecycle stage is real analysis, especially motion, color/regions, and
decode/resize. Imports are the next material fixed cost. Persistence, JSON, Node queueing,
registry writes, and cleanup cannot explain the discrepancy.

## Why `64 ms` cannot be the comparator

A diagnostic production-resolution replay with both motion and observation append disabled still
had a `274.0802 ms` p95. This probe changed no production behavior and is not an optimization
proposal. It demonstrates that the `64.2081 ms` result is dominated by its tiny frozen input and
reduced workload. Skipping motion or persistence in production remains prohibited.

## Safe optimization probes

- **Lazy or consolidated imports:** every natural fixed-camera job requires the classical modules,
  and Python already caches duplicate imports inside the process. No semantic-safe one-shot import
  was removable.
- **`python -S`:** rejected. The deployed interpreter could not import the pinned OpenCV, NumPy,
  and Pillow site packages under `-S`.
- **Persistent worker:** rejected for P0. The runner has automation and API callers but no single
  serialized worker protocol, and fresh-process isolation currently bounds native state and
  failures. Even the optimistic subtraction of startup/import/exit leaves about `279 ms`, so this
  alone does not prove the frozen gate.
- **Bytecode:** all 26 deployed top-level vision modules already have matching bytecode. Changing
  bytecode policy has no credible margin.
- **Image changes:** rejected because the bounded profile is part of algorithm `1.1.0`; no image
  conversion, lower resolution, or threshold change was tested as a fix.
- **Duplicate work:** the current frame is decoded once. Quality and color do independently derive
  some grayscale/HSV/Laplacian intermediates; even deleting the entire measured quality cost would
  save less than `19 ms`, and actual consolidation would save less. Consider it only as a future
  exact-output optimization with representative acceptance and memory tests, not this gate fix.

## Recommended fix and expected margin

Keep the corrected evidence semantics rather than changing the frozen threshold:

1. gate only the production-resolution `measure_scene` per-image metric;
2. retain `runner_child_lifecycle_ms` as an operational diagnostic, never frozen latency or
   end-to-end latency;
3. report two natural samples as an observed maximum, not a lifecycle p95;
4. leave queue wait and parent post-exit work unmeasured unless instrumented; and
5. prevent unrelated P1 semantic SLOs from redefining the P0 gate.

On the production-resolution private replays, that exact scoped stage had p95 `84.4802 ms`,
leaving **`165.5198 ms` p95 margin** under the unchanged gate. This is an evidence correction, not
a threshold relaxation or skipped-work optimization. The deployed image digest, algorithm/profile,
frozen config, observer, runner, and `measure_scene` source hashes match the valid natural window.
The later isolated profile and postprocessing correction changed no runtime or natural-window
collection input, so no new natural run is required.

Machine evidence:
[`p0-worker-latency-profile-v1.evidence.json`](../../vision/benchmarks/p0-worker-latency-profile-v1.evidence.json).
