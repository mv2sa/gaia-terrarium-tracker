# Mind Eye P0 memory profile

## Current decision — production-resolution follow-up

The bounded profile cleared the natural-worker memory blocker in the aligned 1,800-second
production rerun. Two naturally scheduled, privately correlated algorithm `1.1.0` /
`bounded-inter-area-1920-v1` workers completed at **136.2422 MiB** peak `VmHWM`; the fresh
canonical child measured **64.9922 MiB**. Both are below 256 MiB. Marker schema v2 validates the
expected profile while running and the analyzer's actual output at completion, so old workers
cannot count.

The corrected latency method also passes: matched production-resolution `measure_scene` p95 was
**84.4802 ms**, below the unchanged 250 ms gate. Fresh-child **64.2081 ms** and tiny-fixture
**1.2264 ms** remain diagnostics. The two natural `runner_child_lifecycle_ms` samples had a
**429 ms observed maximum**; that operational marker is not a p95, frozen latency, or end-to-end
metric, and queue/parent post-exit work remains unmeasured. The app stayed responsive at
**2.3968 ms p95** and in `measurements_only`; both workers completed without failure or stall, and
the authoritative changes were exactly two valid current-profile prefix-preserving observation
appends. The frozen production gate is ready without a new natural run because later profiling
changed no runtime or collection input.

The `426.8320 MiB` correlated production worker is now explained and locally
reproduced. Two current day-camera frames were exercised privately through the
complete natural `vision.cli` path in `measurements_only`, with isolated
terrarium/state directories and both motion modes. Both cameras were
`3840x2160`; there was therefore no differing day-camera resolution class to
compare. No path, filename, image content, camera identity, or absolute private
measurement was retained, and production data was never written.

The fresh child reached `365.6445–374.4453 MiB` without motion and
`446.6016–455.4453 MiB` with motion. This reproduces and exceeds the correlated
production high water. The earlier small-fixture conclusion below remains
correct for its measurement-boundary question, but its `<80 MiB` result must
not be extrapolated to a 4K worker.

### 4K stage profile

Values are child `VmHWM` ranges in MiB. The current frames resolved day
illumination from the configured schedule; the observed-illumination fallback
was also directly exercised and reached `118.5859–118.6016 MiB`.

| Natural CLI stage | `VmHWM` range | What allocates |
| --- | ---: | --- |
| Runtime imports | 66.6133–66.6562 | Python, Pillow, NumPy, OpenCV, Mind Eye |
| Context | 69.9180–70.4062 | Config and scheduled illumination |
| First retained color decode | 118.8047–119.2305 | One 23.7305 MiB BGR frame plus decoder scratch |
| Quality | 253.5742–253.7383 | Gray + HSV + 63.2812 MiB `CV_64F` Laplacian; `ndarray.var()` adds another full float64 reduction temporary |
| Color and nine regions | 365.5859–374.3359 | RGB/gray/HSV, split channels, three masks, Canny, float64 Laplacian, `numpy.std()`, and `numpy.abs()` |
| Motion | 446.7227–455.6211 | Two gray decodes, `phaseCorrelate` float32/DFT scratch, registration, normalization, diffs, and masks |
| Baseline, anomaly, hypotheses, serialization | unchanged | Scalar/dictionary work did not move high water |

A 4K three-channel uint8 array is `23.7305 MiB`; one uint8
channel/mask is `7.9102 MiB`, float32 is `31.6406 MiB`, and float64 is
`63.2812 MiB`. The key reduction temporaries are observable rather than
inferred: quality's unchanged `118.6523 MiB` of named live arrays gained a
full-channel high-water step at `var()`, and color's unchanged `197.7539 MiB`
gained another at `std()`. After all named arrays were deleted, GC still left
`243.4492–252.9531 MiB` resident; `malloc_trim` returned that to
`65.5156–65.5625 MiB` while `VmHWM` stayed fixed. This distinguishes live
NumPy/OpenCV arrays from allocator retention. OpenCV grew from one to eight
threads, but one-thread runs still exceeded the gate, so threads amplify rather
than cause the peak.

### Optimization probes and target

All probes were local monkeypatch/profile variants; production code and frozen
gates were not edited.

| Probe | Motion CLI `VmHWM` (MiB) | Result |
| --- | ---: | --- |
| Decode once/cache | 446.6172–455.5156 | No reduction; retained arrays offset avoided decodes |
| Histogram color only | 427.7188–436.3828 | Exact color/scene aggregates, but still over budget |
| One OpenCV thread | 360.0625–360.1836 | Large reduction, still over budget |
| Release/GC/`malloc_trim` between stages | 365.6328–374.1992 | Current RSS falls; prior stage high water cannot |
| Deterministic stride to ≤1920 long edge | 154.5039–156.5703 | Under budget, but private full-resolution metrics changed |
| `INTER_AREA` resize to 1920 long edge | 155.6172–157.7422 | Under budget with at least 98.2578 MiB gate margin |
| Exact full-resolution scalar reductions + one thread | 191.2148 (scene only) | Scene and quality aggregates were byte-for-byte equal, including the neutral fixture |
| Exact scene/quality + bounded motion + one thread | 199.5039–199.5625 | Under budget, but motion categories changed on current frames |

Grayscale-first quality reduced its isolated peak to about `196.7 MiB`, but
only half of the four neutral-fixture quality values remained exact. The
histogram and bounded/strided probes were exact on the `640x480` neutral
fixture because it was below the bound; the full-resolution current-frame
comparison detected metric drift for both downsampling methods. Exact
histogram/reduction variants retained 100% equality for all 100 scene/region
values, and the full-resolution optimized motion prototype retained all
numeric and categorical outputs, but full-resolution motion's
`phaseCorrelate` scratch still exceeded 256 MiB.

Keep the frozen gate at `256 MiB` and use **`192 MiB` as the engineering
target** (64 MiB minimum margin). The viable design is a single decode,
bounded-scratch exact scene/quality reductions, one OpenCV thread, and a
versioned 1920-long-edge motion working raster. Because bounded motion changed
current-frame categories, this is not a drop-in production edit: increment the
algorithm version, add representative-resolution acceptance tests, rebuild
only disposable baselines, then repeat the unchanged natural production
window. Remain in `measurements_only` until that work passes.

Privacy-safe machine evidence is in
[`p0-4k-memory-profile-v1.evidence.json`](../../vision/benchmarks/p0-4k-memory-profile-v1.evidence.json).

## Earlier corrected-methodology decision

The investigation and methodology correction are complete. The recorded `270.4883 MiB` is not an
irreducible classical-runtime requirement. It is a process-lifetime high-water
measurement taken across an invalid boundary: both ME-09 and the
production-window observer read `resource.getrusage(...).ru_maxrss` after
imports, fixture validation, and earlier work in the same interpreter.

That value is now explicitly retained as invalid and superseded, not optimized
away. A fresh low-priority child imported the full required runtime and
completed one representative canonical `vision.cli` analysis before its parent
read that exact PID's Linux `VmHWM`: **69.4414 MiB**. Fixture validation ran
before child launch; all runtime import, decode, analysis, and state work ran
inside the measured child.

A narrowly scoped, disabled-by-default runner registration hook was added for
worker correlation; it performs no observer I/O on the normal path. The app
remained in `measurements_only`; no capture process was started, stopped,
delayed, or controlled; no operational image, path, command line, or identifier
was emitted; and no production data was written. The operational rollout gate
remains blocked until the corrected 960-second production-window procedure is
repeated with correlated worker overlap.

Machine-readable evidence is in
[`p0-memory-profile-v1.evidence.json`](../../vision/benchmarks/p0-memory-profile-v1.evidence.json).

## Method

All runs used the existing pinned classical dependencies and standard Linux
process accounting. Fresh children were sampled through
`/proc/<pid>/status` (`VmHWM`, `VmRSS`, `RssAnon`, `RssFile`, thread count).
`resource.ru_maxrss` was read only to reproduce the existing methodology.
No profiler or dependency was installed.

The profile covered:

- a clean interpreter and ordered Pillow, NumPy, and OpenCV imports;
- Pillow verification and OpenCV decode;
- capture context, quality, color, motion, baseline, anomaly, and hypothesis
  stages;
- 12 and 2,304 frozen-fixture measurements;
- one, ten, and 100 end-to-end runs;
- five fresh `vision.cli` children;
- the exact five-second production observer path;
- the frozen ME-09 benchmark and current Docker image;
- one OpenCV thread, decode caching, explicit release/GC, `malloc_trim`, lazy
  import/module separation, and process exit.

The frozen ME-09 images remained their committed `24x18` dimensions. A separate
committed synthetic readiness fixture was tested at its native `640x480`
dimensions; it was not resized or substituted into the frozen benchmark.

## Stage-by-stage result

This is the ordered frozen-fixture process profile. Values are MiB.

| Stage | `VmHWM` | `VmRSS` | Incremental interpretation |
| --- | ---: | ---: | --- |
| Interpreter | 13.2812 | 13.2812 | Python and profiling standard library |
| `PIL.Image` import | 21.6875 | 21.6875 | +8.4063 |
| Pillow verify | 23.5664 | 23.5664 | +1.8789, decoder/code pages |
| NumPy import | 33.3477 | 33.3477 | +9.7813 |
| OpenCV import | 58.2617 | 58.2617 | +24.9140, mostly file-backed code |
| OpenCV decode retained | 61.5391 | 61.5391 | +3.2774; the image array itself is tiny |
| Runtime stage imports | 66.9844 | 66.9844 | +5.4453 |
| Capture context | 67.3945 | 67.3945 | +0.4101 |
| Quality | 68.0195 | 68.0195 | +0.6250 |
| Color | 68.8789 | 68.8789 | +0.8594; OpenCV created eight threads |
| Motion | 71.5195 | 71.5195 | +2.6406, lazy OpenCV paths |
| Baseline and anomaly | 71.5234 | 71.5234 | +0.0039 |
| Hypotheses and release/GC | 71.5234 | 71.5234 | No measurable increase or decrease |

On the native `640x480` synthetic fixture, the corresponding high waters were
`63.8828` after Pillow verification, `68.8047` after retained decode,
`69.7617` after context, `75.0117` after quality, `78.3047` after color, and
`82.3047` after motion. Baseline and anomaly added nothing measurable.

## Reproduction and root cause

The unmodified exact five-second observer path measured `74.0703 MiB` before
the lazy runtime import and `74.4883 MiB` after three end-to-end checks. It
remained in `measurements_only`, wrote no production data, and passed the
frozen memory budget. The unmodified frozen ME-09 command measured
`68.8477 MiB`, versus the committed historical `159.6719 MiB`.

Five independently launched `vision.cli` processes were then monitored from
their parent through `/proc/<pid>/status`:

| Input | Child `VmHWM` range | Result |
| --- | ---: | --- |
| Frozen `24x18` pack | 69.3320–69.6797 | Five successful, byte-identical normalized outputs |
| Native synthetic `640x480` | 78.6133–79.2070 | Five successful, byte-identical normalized outputs |

The current Docker image was lower still: `55.2070 MiB` after all 2,304
classical measurements and `55.4570 MiB` after importing the runtime.

Finally, a diagnostic anonymous allocation was introduced only to test the
accounting semantics. A warmed worker at about `71.5 MiB` reproduced
`/proc` `VmHWM=270.4883 MiB` exactly. After the allocation was unmapped and
the allocator trimmed, current RSS returned to `71.4336 MiB`, while
`resource.ru_maxrss` remained `270.2188 MiB`. This is not benchmark evidence;
it proves that the historical reporting method can preserve unrelated
transient memory after the allocating stage is gone.

The current imports and every required stage account for less than `80 MiB` in
a fresh production-shaped CLI lifecycle. They cannot explain the historical
value. The root cause of the budget failure is therefore the lifetime
measurement boundary, not a required OpenCV, NumPy, Pillow, decode, baseline,
or anomaly allocation.

## Options tested

### Recommended: fresh measured child and module separation

Run fixture validation in a short-lived child, then run the unchanged 2,304
classical measurements in a fresh child and sample only that child's
`VmHWM`. The validator peaked at `27.9844 MiB`; the classical-only child peaked
at `55.5391 MiB`. Sequential process peaks are not additive.

Relative to the current exact observer's `74.0703 MiB` classical reading,
module separation removes `18.5312 MiB`. More importantly, a fresh end-to-end
CLI child has a conservative measured maximum of `69.6797 MiB`, leaving
`186.3203 MiB` below the unchanged `256 MiB` limit. The child should emit only
aggregate timings, success counts, and an output digest; its command line and
scoped paths must not be captured.

This matches the production runner's existing lifecycle:
`lib/vision-runner.js` uses `execFileAsync("python3", ...)`, so each image gets
a fresh interpreter and process exit returns all allocator and native-library
state to the OS.

### Not recommended: retained decode cache

The exercised motion path performs five `cv2.imread` calls over three unique
path/flag pairs. A profile-only cache reduced those to three physical decodes
and preserved the exact output, but retained arrays increased `VmHWM` from
`76.4102` to `77.3359 MiB`. Centralizing decode would require wider production
API changes and has no proven peak-memory benefit.

### Not recommended: manual release or allocator tuning

After 100 analyses, deleting results and running GC left RSS unchanged at
`68.5742 MiB`. `malloc_trim` reduced current RSS to `63.2578 MiB`, but did not
repair the lifetime high-water used by the gate. The existing one-image
subprocess exit is simpler, portable, and complete.

### Optional: one OpenCV thread

`cv2.setNumThreads(1)` produced byte-identical classical and end-to-end output.
Across 100 native synthetic runs it reduced high water from `73.2578` to
`71.6133 MiB`, and reduced virtual size from about `720` to `215 MiB`.
On the 2,304-image frozen classical loop, however, RSS high water increased by
about `0.3 MiB`; it is not an RSS fix. Frozen-fixture p95 latency stayed around
`1.03–1.08 ms`, below the `250 ms` budget. Treat this only as a possible
scheduling guard after validation on representative unmodified production
inputs.

## Implemented correction

The benchmark now validates frozen inputs outside a fresh child, then measures
one complete canonical CLI lifecycle. A private completion handshake guarantees
runtime import and analysis precede the external `VmHWM` read. The child is
reaped only after sampling. Parent/container aggregate RSS, `RUSAGE_SELF`,
unrelated descendants, and RSS sums cannot enter the gate.

Production overlap now requires the disabled-by-default `lib/vision-runner.js`
registry contract: random call id, child PID, Linux start ticks, and lifecycle
status. PID/start-tick matching prevents reuse, and unregistered descendants
are ignored. No operational path, command line, call id, PID, or content is
written to committed evidence.

The current-image aligned 1,800-second rerun measured `69.5000 MiB` isolated
child `VmHWM` and `1.3462 ms` p95 classical latency with no benchmark or app
probe failures against one stable `measurements_only` app. Three privately
call-ID/PID/start-ticks-correlated canonical workers completed with CPU
progress and no failure or stall. Two scheduled jobs processed two images with
zero failures; unrelated descendants remained excluded.

The production worker peaked at `426.8320 MiB VmHWM`, above the unchanged
256 MiB gate. The authoritative pre/post change was limited to two
integrity-valid, prefix-preserving observation JSONL appends (27,702 bytes)
attributable to those natural jobs. The post-window audit was `ready`; the one
low-priority observer/evaluator made zero production writes.

The gate remains blocked solely by correlated production-worker memory. Keep
`measurements_only`, investigate that boundary without changing the frozen
threshold, and repeat against a freshly verified image before any anomaly
rollout.
