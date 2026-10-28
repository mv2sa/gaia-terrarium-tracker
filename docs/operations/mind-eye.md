# Mind Eye operations

> **Retired — documentation reconciled 2026-10-27.** The original operations record below describes
> the removed Mind Eye analyzer, baselines, review/replay and rollout machinery. Its commands,
> paths and modes are historical, not instructions for the current app. This notice supersedes
> **the entire body below**, including earlier amendments claiming live in-app change-review
> validation: that validation API/UI is also retired. Retained local
> [media quality and default-on stabilization](../features/timelapse-media-quality.md), analysis
> profile utilities and `GET /api/vision/camera-status` do not enable that runtime.
> See the [retirement record](../projects/project-mind-eye.md) for scope.

Project Mind Eye is deterministic monitoring support. It records measurements and review evidence;
it does not diagnose, assert safety, identify an animal, or change environmental controls.

## P1 semantic adoption state

Final state: **`evaluation cycle complete — rejected/dormant`; explicitly not adopted.** All
three candidates failed frozen preflight, so both signals were rejected for every candidate, no
inference ran, and all semantic metrics are not applicable. No semantic rollout approval is
required or permitted for this cycle.

Keep the semantic adapter disabled. There is no accepted model artifact, configuration, or
optional runtime dependency; classical CV remains the only adopted runtime. The ME-16 reviewed-label queue stays
`dormant_zero_approved_candidate_signals` and must not accept data until a future candidate/signal
pair passes preflight and is explicitly approved for evaluation. Real consented,
provenance-bearing, keeper-reviewed validation and test data are then still required.

The P1 immutable decision inputs remain frozen. Classical runtime, quality, color, motion,
history, and state modules are explicitly mutable implementation and are non-gating to that
historical semantic rejection; the conditional-integration evidence lists this boundary. The
bounded P0 change does not enable semantic inference, add a model dependency, or alter the
dormant queue.

> **Historical.** The P1 validation commands (`python3 -m vision.p1_isolated_runtime`,
> `python3 -m vision.p1_frozen_benchmark`, `node scripts/validate-p1-conditional-integration.js`)
> were removed with the semantic adapter rejection. No P1 validation step exists or is needed.

### P1 conditional integration

Conditional P1 integration is **not applicable** for this rejection cycle. The validator records
zero adopted candidates, signals, semantic configurations, artifacts, and reviewed-label
candidate/signal pairs. It also verifies that the default image, requirements, environment, and
status-only keeper UI remain classical and disabled; no model control, artifact registry entry,
dependency, or UI activation is authorized.

Do not toggle the dormant adapter or reviewed-label code to start another cycle. A future cycle
must restart with a new candidate preflight and consented, provenance-bearing, keeper-reviewed real
validation/test data. It must then pass every frozen semantic, deployment, privacy, license,
resource, welfare, UX, and design gate. A separate keeper adoption approval is required only after
a future signal passes all gates, before any packaging, queue, export, or rollout work.

## Rollout control (retired)

`MIND_EYE_ROLLOUT_MODE` was retired with the Project Ecdysis simplification. No runtime source
reads it, so setting it has no effect and it is no longer a startup-validated or one-setting
rollback control. Do not document or reintroduce it as a mode switch.

Change-review validation remains available to the Owner through Settings (Setup & Hardware →
Setup Validation → "Change review validation"); its state, copy, and accessibility contract live in
[Change review validation (Settings)](../features/evidence-review.md#change-review-validation-settings).
The historical mode-based rollout procedure that used this variable is retained only in the
[Project Mind Eye tracker](../projects/project-mind-eye.md) as a decision record.

### What the Reports panel shows for each mode (retired)

> **Historical.** This subsection describes the retired mode-based Reports ("Enclosure changes")
> panel and its former `GET /api/vision/status` mode comparison. That panel and endpoint were
> retired; the text is retained as history, not as current behavior.

The Reports tab's "Enclosure changes" panel uses the configured mode and the loaded evidence to
surface rollout caveats, so a quiet panel can no longer be mistaken for "checked, nothing wrong"
(issue #359). It does not display the mode when there is nothing to caveat — a fully covered
installation simply shows the ordinary quiet state. When it has at
least one camera-capable enclosure to review, it reads the configured mode once per load from
`GET /api/vision/status` and compares it against the mode each loaded observation was actually
analyzed under (`vision_rollout_mode`, recorded per record).

Only **vision-shaped** records count toward that comparison. Caretaker notes and frames still
awaiting analysis share the observations feed but are not analyzer output, so they contribute no
coverage signal in either direction.

States are selected in this order, and only the first consults the configured mode — the rest are
decided by the evidence, so an unreadable `GET /api/vision/status` cannot turn a demonstrated
coverage gap into a clean result:

1. **Review off** — configured mode is `measurements_only`. States that persistent-change review is
   off installation-wide and that evidence captured while it is off has no review coverage.
   Measurements, image-quality notices, and global-change evidence continue to be recorded.
2. **Coverage unconfirmable** — a loaded vision-shaped record has a missing or unrecognized
   analysis mode, so coverage cannot be established either way.
3. **Coverage gap** — the loaded evidence itself shows part of the window was analyzed under
   `measurements_only`, or the records disagree. This is what you see during the transition window
   after enabling `anomaly_detection`, but it is **not** exclusively that: it also appears whenever
   pre-change evidence is still in the loaded window, and it can be reached while the configured
   mode is unreadable — in which case the copy reports only what the evidence shows rather than
   asserting a setting. It clears once the window contains only post-change evidence. If no
   pre-change vision evidence is loaded at all, you may not see it.
4. **Quiet** — nothing in the evidence contradicts full coverage. Worded so it does not read as a
   safety verdict.

Independently of the rollout mode, the panel also reports enclosures whose camera has no recent
matching frame in storage, and says explicitly when that check could not run or could not complete
for an enclosure. Frame freshness is `mtime`-based: it establishes what is currently stored, not
that a camera is powered or healthy.

One known blind spot remains, tracked in
[Project Mind Eye](../projects/project-mind-eye.md): if the client's registry bootstrap fails, it is
interpreted as an empty registry and the panel finds no camera-capable enclosures. It then returns
before requesting anything at all — no evidence, no rollout status, no camera status — so the
**entire** review check is bypassed rather than reported as failed, and every state above is
unreachable. A cold-boot registry fault therefore presents as "no enclosures" rather than an error.

### IR-like night presentations

`ir_like_presentation` is never color-baseline-qualified. The runtime still records deterministic
measurements, image-quality notices, and global-change evidence, but reports
`measurements_only_ir` with `not_eligible_for_color_anomalies` and suppresses relative color
anomalies and keeper color-review prompts. This does not mean the enclosure is safe or that a
concern is resolved.

Rollout audits and remediation treat an IR-only night context as a documented exclusion, not a
missing-baseline blocker. Established baselines remain required for every eligible non-IR color
context. If a camera later produces a non-IR night image, that normal night context must collect
its own qualified evidence under the existing camera/illumination/epoch partition; do not toggle
policy, rewrite history, or treat IR measurements as color samples.

## Baseline state and rebuild

Learned state is disposable and versioned below the injected analyzer state directory. Keeper
observations, `events/cv-detector-events.jsonl`, and `events/cv-events.jsonl` are authoritative
and append-only. The rebuildable `events/cv-alert-state/active` projection is the bounded source
for unresolved review cards. Never edit
`enclosure_baseline.json` to repair learned state.

### Bounded 4K analysis profile

Algorithm `1.1.0` uses immutable profile `bounded-inter-area-1920-v1`. A one-image worker decodes
the original once, records its original path and dimensions, derives one aspect-preserving
`INTER_AREA` raster with a 1920-pixel maximum long edge, releases the full decode, and shares the
bounded raster across observed context, quality, scene color/regions, and motion. The previous
frame is decoded once under the same profile. Original and analysis dimensions are explicit;
boxes and positional regions remain normalized.

State is rooted at
`v2/alg1.1.0/profile-bounded-inter-area-1920-v1/epoch<epoch>/...`. Old state, observations, and
baseline evidence remain read-only but are ineligible for the new distribution. Keeper-confirmed
scene epochs retain their original meaning; never increment an epoch merely to separate
algorithms. Decode, resize, shape, or profile mismatch fails closed.

### Authoritative illumination schedule

Mind Eye resolves illumination from the selected terrarium's read-only
`enclosure_baseline.json -> schedules.main_lights` and the explicitly injected installation IANA
timezone. One canonical `start_time`/`end_time` range is valid; multiple ranges are valid only
when they overlap or touch and therefore describe one unambiguous on-window, including across
midnight. Day means at least one authoritative main light is on. Malformed, mixed, equal-ended,
or disjoint ranges fail closed.

The baseline schedule has priority even when legacy `config.json` or `vision-context.json`
schedules differ. Legacy ON/OFF schedules remain supported only when the baseline does not define
`main_lights`; exactly one ON and one OFF are required, and multiple legacy sources must normalize
to the same window. Within one legacy source, a schedule scoped to the resolved camera takes
priority over that source's global schedule. An authoritative empty schedule remains unknown. Do
not infer illumination from theme, image color, or brightness when schedule authority exists, and
never write learned state to `enclosure_baseline.json`.

### Privacy-safe rollout audit (historical)

> **Historical.** The `npm run audit:mind-eye-rollout`, `node scripts/rebuild-vision-alerts.js`,
> `python3 -c 'from vision.history_reader import rebuild_baselines; …'`, and
> `npm run remediate:mind-eye-baselines` commands were removed with the Project Ecdysis
> simplification. The evidence template, remediation workflow, and baseline-evidence log format
> described below are retained as historical context only — they are not operational instructions.
> Change-review validation is now an in-app Owner action; see
> [Change review validation (Settings)](../features/evidence-review.md#change-review-validation-settings).

Retain only the JSON fields emitted by the tool as operations evidence. The evidence template was:

```json
{
  "audit_schema_version": 1,
  "mode": "dry_run",
  "applied": false,
  "status": "ready-or-blocked",
  "authoritative_snapshot": {
    "before_sha256": "aggregate-content-hash",
    "after_sha256": "aggregate-content-hash",
    "unchanged": true,
    "file_count": 0,
    "byte_count": 0
  },
  "registered_fixed_camera_terrariums": 0,
  "contexts": [],
  "terrariums": [],
  "isolation": {},
  "camera_ownership": {},
  "timezone": {},
  "source_ownership": {},
  "manual_apply_gate": "not_required",
  "blockers": []
}
```

Context and terrarium labels are neutral sequence ids. The report contains counts, statuses, and
aggregate content hashes only; it does not emit configured ids, names, paths, image names, record
contents, event ids, or source-ownership finding paths. A `blocked` result was the manual rollout
gate: keep `measurements_only`, preserve every authoritative file, and resolve the listed condition
before repeating the audit.

Historical alert recovery appended missing detector history and atomically created unresolved state;
stable change ids made retries idempotent. Each live or demo enclosure used its own resolved root.

For a read-only rebuild rehearsal, the historical procedure created a staging root and called
the bounded history rebuild for every registered camera terrarium.
A rebuild skipped blank, malformed, old-schema, upload, partial, unqualified, incompatible, and
unconfirmed-epoch records without rewriting any source line.

### Historical baseline remediation

If the rollout audit found no persistent v2 history after a staging-only rehearsal, the historical
remediation workflow resolved the same four explicit paths. The command was dry-run by default.
It hashed observation sources before and after, used registry camera ownership, excluded uploads,
partial frames, unresolved illumination, and every frame that failed quality checks, and emitted
neutral context counts only. It never created a standard observation or capture entry. A ready context
selected exactly the missing evidence needed for 24 qualified samples over at least three days.

After stopping all observation writers and reviewing the dry run, applying appended idempotent
`baseline_evidence` records to `events/cv-baseline-evidence.jsonl` under a terrarium-scoped lock,
fsynced the append, and invoked the bounded history rebuild. Derived state remained context-locked
and atomic.

The baseline evidence log is authoritative non-capture evidence. Each record contains the
original zoned capture timestamp, full context, quality result, deterministic measurements,
relative media reference, and source SHA-256. Daily and rollup report capture counts continue to
come only from standard observations, so these events cannot inflate reports.

#### 2026-07-13 fleet evidence

The privacy-safe production remediation completed with two registered fixed-camera terrariums.
Both observed eligible day contexts rebuilt to `established` with 24 qualified samples across
three installation-local dates. One observed night context was validated as
`measurements_only_ir` / `not_eligible_for_color_anomalies`; the other camera had no observed night
context and is explicitly `not_observed` / `not_applicable_no_observed_context`. A future non-IR
night presentation becomes an ordinary separately keyed eligible context and must collect 24
qualified samples across three days.

With observation writers stopped, the reviewed apply appended 24 missing
`baseline_evidence` events. The idempotency apply appended zero, rebuilt two contexts, and left
all observation hashes unchanged. The final append-only inventory contains 48 unique evidence
events, zero duplicate evidence ids or media sources, and zero IR baseline evidence events. The
read-only audit found schema v2 / algorithm 1.0.0 state for both eligible contexts, zero
timezone/local-date mismatches, zero prohibited IR relative-color events, stable authoritative
source hashes, and no blockers.

Fleet baseline status is **ready**, but the app remains in `measurements_only`. Enabling anomaly
detection is still a separate manual keeper rollout decision after the operational rehearsal; this
remediation never changes the rollout setting.

#### 2026-07-13 bounded-profile migration

With writers stopped, the algorithm `1.1.0` dry run found four contexts, two eligible day
contexts rebuildable to 24 samples each, one IR-only measurements context, and one unobserved
night context. Apply appended 48 new profile-specific baseline-evidence records and rebuilt two
eligible contexts. The idempotency apply appended zero. All 56 observation-file hashes remained
unchanged; no standard observation or capture count was added. The final read-only audit was
`ready`, with two established contexts, the IR/non-observed exclusions unchanged, 48 old-profile
evidence records and 20 old-profile observations retained read-only, and no blocker.

#### Final rollout-audit record

On 2026-07-13, run the explicit-scope rollout audit twice against the live notes, derived-state,
camera-media, and installation-timezone roots before any keeper considers enabling anomaly
detection. The completed post-remediation audit returned `ready` twice with identical
privacy-safe reports: 59 authoritative files were hashed before and after each run and remained
unchanged; the two eligible day contexts exceeded the 24-sample/three-local-date threshold (26
qualified samples across four and three local dates, respectively); one IR exclusion and one
unobserved-night policy status were non-blocking. There were 48 valid baseline-evidence events
and zero duplicate/isolation, timezone/local-date, IR-color, source-ownership, or
detector-rebuild-apply findings. Do not publish live paths, identifiers, records, or hash values
with this evidence.

For a clean future-only reset, stop the app, retain and rename the derived state directory, create
an empty directory at the same injected path, and restart in `measurements_only`. This restarts
learning; it does not create a scene epoch.

## Keeper-confirmed epochs

Use **Expected change / start new baseline** only after reviewing the measured evidence. The
confirmation appends a `re_baseline` event with the prior and next epoch. Future qualified frames
learn in the new epoch; prior observations, state, and keeper decisions remain available. Never
manually increment an epoch, rewrite the event log, or auto-reset after a large change.

**Incorrect detection** appends a rejection. **Review later** remains unresolved and may be
repeated. Event writes are terrarium-scoped, locked, fsynced, and append-only.

## Failure response

| Failure | Safe response |
| --- | --- |
| Invalid rollout value | Correct the setting; the runtime fails closed. |
| Analyzer/state path unavailable | Keep the affected frame unassessed, repair the explicit mount/path, and rerun. Never select another terrarium. |
| Corrupt derived state | Preserve it for diagnosis, rebuild into a new directory, and restart in `measurements_only`. |
| Camera movement or incompatible framing | Keep comparison suspended; restore framing or confirm an intended new epoch. |
| Missing/corrupt/slow/rejected semantic model | P0 remains classical. The optional adapter reports fallback and must stay disabled unless a later accepted model rollout explicitly enables it. |
| Persistent measured shift | Review evidence and quality/context caveats. Do not infer diagnosis or change care/control settings automatically. |

## Deployment smoke (historical)

> **Historical.** Standalone CLI analysis (`vision.cli`, `vision.runtime`), offline replay, and
> model rollout were retired in Project Ecdysis EX-01. Live change-review validation is an Owner action
> performed in-app; see [Change review validation (Settings)](../features/evidence-review.md#change-review-validation-settings).

Keep the Compose bridge MTU at `1280`. Container verification:

1. Run repository gates, sensor pytest with an explicit writable project-local directory, and
   Playwright smoke/visual tests.
2. Build the Docker image.
3. Start the container with isolated data, request the health/app shell, and confirm no browser
   or server errors.

Do not mount repository source from a notes `scripts/` directory and do not add optional
model-runtime dependencies to the default image.

The complete child-process, report, catch-up, maintenance-tool, audit, and future-migration
contract is in [Executable source ownership](source-ownership.md).

## Production-window resource observation (historical)

> **Historical.** The production resource observer (`scripts.mind_eye_production_benchmark`),
> automated child analyzer (`vision.cli`), and catch-up watchdog profiling were retired in
> Project Ecdysis EX-01. Live change-review validation is performed on-demand via Settings
> ([Change review validation (Settings)](../features/evidence-review.md#change-review-validation-settings)).
> The benchmark methodology and production window evidence below are preserved as historical records.

The historical observer ran at low priority with one worker, an explicit repository-local state root,
the current app process, and a repository-local evidence destination. The command refused a
pre-existing state root, an app outside `measurements_only`, normal process priority, an
unavailable app process, or a window outside 5–1,800 seconds.

The observer used only the frozen neutral ME-09 fixture pack. It validated that pack before
launching one fresh, low-priority child. That child imported the complete pinned runtime and ran
one canonical analysis in `measurements_only` against disposable data/state. After
the child reported analysis completion and before it was reaped, the parent read that PID's Linux
`VmHWM`; this was the only RSS value used by the memory gate. Parent/container RSS, `RUSAGE_SELF`,
descendant sums, and unrelated process peaks were excluded. The child protocol emitted no path,
command line, image, identifier, or result content.

Production overlap used an explicitly enabled runner registry (`MIND_EYE_OBSERVER_REGISTRY`).
When enabled, `lib/vision-runner.js` atomically registered only its analyzer call id, PID, Linux
process start ticks, and terminal status.

The five-second classical workload remained a non-saturating latency probe. The observer also
probed the app shell read-only and reduced known catch-up log markers to counts. It captured no
command lines, operational paths, identifiers, images, or observation content.

The gate is conservative. A scheduled catch-up that processed no images is recorded as
`scheduled_job_only`, but does not prove scheduler reservation. If no normal production analyzer
or container worker starts and completes during the window, evidence records
`production_worker_overlap_not_observed` and remains blocked. Readiness requires observed worker
overlap, completion without a stall/failure or app probe failure, p95 classical latency at or below
the frozen 250 ms/image budget using only production-resolution `measure_scene`, peak classical
RSS at or below 256 MiB, one worker, unchanged frozen inputs, zero observer/evaluator production
writes, append-only validation of natural app writes, and an app that remains `measurements_only`.
Runner lifecycle and P1 semantic SLOs cannot redefine the P0 latency gate.

### Corrected methodology and next production window

The previous `270.4883 MiB` result is retained but invalid: it was the observer's process-lifetime
high-water, not a fresh analyzer child's peak. It was not optimized away. The same run's overlap
claim is also superseded because arbitrary app descendants could establish it.

On 2026-07-13, the independently reproducible methodology-only run measured a fresh canonical
child at **69.4414 MiB `VmHWM`**, after full runtime import, decode, analysis, and state work.

The first corrected 960-second attempt remains superseded by the aligned rerun because its app
process was replaced and no authoritative post-window snapshot could be established.

The next aligned 1,800-second rerun used the freshly verified current image and covered a natural
half-hour cron against one stable, registry-configured `measurements_only` app process. Three
call-ID/PID/start-ticks-correlated canonical workers completed with CPU progress and no failures or
stalls; two scheduled completions processed two images with zero failures. The retired analyzer
was absent. The isolated full-runtime child measured **69.5000 MiB `VmHWM`**, and classical p95 was
**1.3462 ms**, with zero benchmark or app-probe failures. The correlated natural worker peak,
however, was **426.8320 MiB `VmHWM`**, above the unchanged 256 MiB gate.

The authoritative 59-file pre/post hashes changed only through two verified prefix-preserving
JSONL appends (27,702 bytes, two valid records) attributable to the natural jobs. The post-window
audit was `ready`, found no malformed records or blockers, and was internally hash-stable. The
single low-priority observer/evaluator wrote no production data, the app identity stayed stable,
and the app remained `measurements_only`.

The gate remains **blocked** solely by the correlated worker memory peak. Keep
`measurements_only`, preserve the frozen thresholds, investigate the production-worker boundary,
and repeat unchanged against a freshly verified image. Do not enable anomaly detection.

### Bounded-profile implementation evidence

Generated 3840x2160 adversarial cases cover blur on both sides of the quality threshold, bright
obstruction, no change, camera shift, illumination change, localized motion at the normalized
contour threshold, and full/partial framing without committed large binaries. A fresh generated
4K motion worker measured **150.3203 MiB `VmHWM`**, below the 192 MiB engineering target and the
unchanged 256 MiB gate.

Two independent private holdout frame pairs retained identical quality-reason sets and motion
statuses. Privacy-safe aggregate brightness, color, regional brightness/color, motion, and
normalized-coordinate deltas passed their predeclared bounds. Focus/texture distributions were
explicitly versioned; a 4.9719-point regional edge-density delta exceeded an exploratory
3-point bound and was accepted only with the algorithm/profile bump, threshold-focused generated
tests, and baseline rebuild. No path, identity, image content, or private absolute measurement
was retained. Machine evidence is
[`p0-bounded-analysis-v1.evidence.json`](../../vision/benchmarks/p0-bounded-analysis-v1.evidence.json).

The aligned natural production rerun against algorithm `1.1.0` /
`bounded-inter-area-1920-v1` observed two privately correlated current-profile workers. Both
completed with zero failures or stalls. Production-worker `VmHWM` was **136.2422 MiB** and the
fresh canonical child was **64.9922 MiB**, so both passed the unchanged 256 MiB gate. The matched
production-resolution `measure_scene` p95 was **84.4802 ms**, passing the unchanged 250 ms
per-image gate. The tiny-fixture `1.2264 ms` and fresh-child `64.2081 ms` values remain diagnostics,
not gate inputs.

The stable app remained responsive (p95 **2.3968 ms**) and in `measurements_only`; the retired
analyzer was absent.
The authoritative 59-file pre/post inventory changed only through two valid, current-profile,
prefix-preserving JSONL appends attributable to the natural job. The post-window audit was
hash-stable and `ready`, and the single low-priority evaluator made zero production writes.

The two natural lifecycle markers are operational `runner_child_lifecycle_ms` samples with a
**429 ms observed maximum**, not a p95 or frozen end-to-end metric. Queue wait and parent post-exit
work remain unmeasured. The corrected frozen P0 gate is **ready** with no threshold changes. The
exact deployed image digest and immutable runtime/evidence source hashes match the valid window;
later isolated profiling and postprocessing corrections changed no runtime or natural-window
collection input, so no new natural run is required. Keep anomaly detection under the existing
keeper-controlled rollout procedure.
