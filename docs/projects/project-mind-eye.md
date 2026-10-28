---
project: "Mind Eye"
description: "Generic, data-safe computer-vision foundation."
status: complete
availability: "partial"
availability_note: "Automated CV/review retired; local media quality, analysis profile, camera-status and default-on timelapse stabilization remain."
current: "P0 classical cycle complete; runtime CV analysis retired in release 2.2.0 (EX-01); timelapse quality, profile, and camera-status route retained."
next: "No active CV runtime; any future computer vision requires separate project authorization."
updated: "2026-10-27"
---

# Project Mind Eye - Computer Vision Intelligence Plan

> **Partially retained — availability assessed 2026-10-27.** Automated CV, scene-change review,
> replay and rollout machinery are retired. Current source retains image-quality/profile utilities,
> camera-status and the separately delivered default-on timelapse stabilization. These are local
> media tools, not resident recognition or biological inference. The original history below is
> preserved; earlier runtime/rollout instructions do not describe current operation.
> Links to retired source, tests and validation tools are historical evidence references and may
> no longer resolve; they do not imply that those modules remain implemented.

## Historical delivery record

> **2026-10-02 Portfolio Reconciliation Update — Project Complete; CV Runtime Retired.**
> Mind Eye completed its classical P0 cycle (ME-00 through ME-14, ME-17) and its P1 evaluation
> cycle (P1 rejected/dormant and not adopted). Subsequently, the runtime computer-vision analysis
> engine (anomaly detection, scene baseline, vision CLI, and `/api/vision-*` routes, including the
> #388 change-review validation replay API/UI) was fully retired in release 2.2.0 with Project
> Ecdysis EX-01 (PR #642, merge `aa618741`, deployed 2026-09-06; 3.0.0 was the later Ecdysis closeout).
> Standalone `vision/timelapse_quality.py`, `vision/timelapse_quality_metrics.py`, `vision/analysis_profile.py`,
> and the `GET /api/vision/camera-status` route were retained. The historical trial and rollout modes
> are completed historical records; there is no active CV runtime or ongoing trial. Any future
> computer vision requires separate project authorization.
>
> **Historical 2026-09-22 update — rollout env control retired (superseded).** `MIND_EYE_ROLLOUT_MODE` is no longer read by
> any runtime source (verified by repo-wide search), so the documented one-setting env rollback has
> no effect and must not be used or reintroduced. The historical mode-based rollout procedure in
> [`docs/operations/mind-eye.md`](../operations/mind-eye.md) is retained as project history only;
> the note stating change-review validation remains in Settings (issue #388) is superseded, as EX-01
> retired that surface along with the rest of the CV analysis runtime.
> **STATUS HISTORY: P0 is complete through the bounded 4K ME-17 profile; the ME-18
> resident-recognition parity baseline is frozen and its deterministic replay is blocked only by
> absent reviewed upload test labels; P1 is
> `evaluation cycle complete — rejected/dormant` and explicitly not adopted.** The P1 safety and
> evaluation infrastructure is complete through ME-16, but
> semantic adoption and real-data gates are not complete. Product and
> architecture decisions were accepted by the keeper on
> 2026-07-12. The repository-owned deterministic runtime, shadow evaluation, keeper workflow,
> measurements-only rollback, operations guidance, deployment readiness evidence, and dormant
> reviewed-label workflow are complete (these surfaces were delivered historically and subsequently retired with Project Ecdysis EX-01). All three ME-15 candidates were rejected at preflight,
> so semantic inference never ran. Classical CV completed its lifecycle and was subsequently retired with Ecdysis.

**Invoke by name:** say "Project Mind Eye" to start. The executing agent must first read this
document, `AGENTS.md`, `.github/copilot-instructions.md`, `docs/backend-architecture.md`,
`docs/frontend-architecture.md`, and `DESIGN.md`. This file is the canonical plan, decision log,
milestone ledger, and distributed-execution contract.

## Problem

The deterministic computer vision analyzer currently lives outside the Git repository at
`terrarium-notes/scripts/analyze_enclosure.py`. It applies one enclosure's layout and biology as
global truth, including static 30% green and 5% brown thresholds, named plant zones, resident
behavior conclusions, and health language derived directly from scene color.

That does not generalize:

- planted tropical and unplanted woodland enclosures intentionally have different colors;
- substrate, cork, leaf litter, decor, residents, and shadows may all appear brown;
- lighting transitions, night/IR presentation, fog, exposure, uploads, partial shots, and camera
  movement make raw percentages incomparable;
- motion contours show changed pixels, not animal identity or behavior;
- color alone cannot diagnose plant disease, mold, algae, resident health, or husbandry safety.

Real fixed-camera history demonstrates the failure. The available planted enclosure has
approximate medians of 28.4% green and 5.1% brown, while the unplanted enclosure has approximate
medians of 7.8% green and 19.1% brown. The planted enclosure's normal median already crosses both
global thresholds. Recorded green values span 0-96%, showing that quality and capture context must
be established before temporal comparison.

## Goal

Build a generic, local-first CV foundation that:

1. measures evidence without embedding an enclosure, resident, species, plant, hardware, or
   layout identity in code;
2. learns normal ranges independently for each terrarium, camera, capture type, illumination
   regime, and keeper-confirmed scene epoch;
3. separates raw measurements, image quality, anomalies, and cautious ranked hypotheses;
4. preserves normalized overlay regions while making their evidence semantics explicit;
5. supports a 24-qualified-sample learning phase spanning at least three distinct days;
6. prompts the keeper when a persistent global color shift exceeds 20 percentage points, while
   preserving prior history and never re-baselining automatically;
7. lets the keeper acknowledge intended changes, reject detections, and begin a new epoch;
8. evaluates an optional P1 local semantic-segmentation model that is disabled by default and
   adopted only when it beats classical CV on frozen acceptance gates.

## Non-goals

- Changing Oracle or LLM prompts. Mind Eye owns deterministic CV.
- Diagnosing animal health, plant disease, mold, algae, cyanobacteria, or husbandry suitability.
- Automatically changing environmental controls or care settings.
- Training resident- or species-specific recognition from two enclosures.
- Requiring explicit keeper-authored color targets.
- Rewriting historical `*-observations.jsonl` files.
- Making a learned model a required runtime dependency before an accepted adoption decision.

## Confirmed decisions

| Decision | Accepted choice |
| --- | --- |
| Scope | Build a broad generic CV foundation, not only a threshold fix |
| Source ownership | Move canonical CV implementation into `terrarium-tracker` |
| Runtime-data cleanup | Remove executable source, tests, virtual environments, and tool caches from `terrarium-notes/scripts/` before feature work |
| Cold start | Use configured plant presence as a prior; theme remains display-only |
| Learned expectation | Learn per-enclosure and per-context distributions from qualified history |
| Learning phase | Suppress relative color warnings until 24 qualified samples across at least three distinct days |
| Learning safety | Continue measurements and quality/global-scene-change notices; never claim healthy or unhealthy while learning |
| Large color change | A persistent shift greater than 20 percentage points prompts keeper review |
| Epoch change | Re-baselining requires keeper confirmation and retains all previous epochs |
| Interpretation | Report measurements, anomalies, and ranked hypotheses; never diagnose from color alone |
| Capture separation | Fixed-camera, keeper-upload, and incompatible partial-frame histories remain separate |
| Overlays | Preserve `vision_regions`; motion boxes remain non-semantic evidence |
| P1 model | Benchmark lightweight local segmentation; disabled by default |
| P1 data | Commit bounded anonymized Bicho/Gaia-derived fixtures under neutral ids |
| Rollout | Shadow mode before keeper-visible anomaly alerts |
| Execution | Small dependency-ordered milestones with one integration owner |
| Tracking | This document is the canonical plan and milestone ledger |

## Source and runtime-data separation

The repository already treats `scripts`, `.venv`, and `cache` under the notes root as operational
paths rather than terrarium data. Mind Eye completes that separation before changing algorithms.

| Current runtime item | Required disposition |
| --- | --- |
| `scripts/analyze_enclosure.py` | Move behavior-preservingly into the repository, test, then remove the external copy |
| `scripts/daily_report.py` | Remove the stale external duplicate and every fallback/catch-up reference |
| `scripts/generate_timelapse.py` | Move into repository tooling or retire after a feature-parity check |
| `scripts/test_report_flow.py` | Migrate valid cases into repository tests; discard legacy resident-specific cases |
| `scripts/populate_test_data.py` | Remove or rewrite as temp-directory-only tooling; never default to live observations |
| `scripts/vision_test.py` | Move to explicit developer diagnostics or retire; never expose secrets or write live data |
| `.venv`, `__pycache__`, and tool cache | Remove generated environments, bytecode, and cache from the data tree |

Migration order is copy, parity-test, wire, runtime-smoke, then retire. Do not delete external
files while any live path still calls them.

The integration inventory includes:

- `lib/services/uploads.js`, including `analyzeImageWithAgy()`;
- `lib/services/observations.js`;
- `lib/services/oracle-runtime.js`;
- `routes/uploads.js`;
- `catch_up.js`;
- `lib/services/reports.js`;
- composition-root dependency injection and test fakes.

Every call receives resolved terrarium and analyzer-state directories. No path may be rebuilt from
an untrusted id or fall back to the default real terrarium.

## Target architecture

### Repository layout

```text
vision/
  __init__.py
  cli.py
  schema.py
  capture_context.py
  image_quality.py
  color_features.py
  motion.py
  scene_baseline.py
  anomalies.py
  hypotheses.py
  semantic_model.py
  state_store.py
  tests/
```

The repository-owned entry point is:

```text
python3 -m vision.cli --image <path> --terrarium-dir <path> --state-dir <path> --json
```

`--terrarium-dir` identifies authoritative terrarium data. `--state-dir` identifies rebuildable
CV state. Both are injected by the Node composition root; Python must not derive parent or sibling
paths.

### ME-00 frozen CLI, state, and event contract

ME-00 freezes the following interfaces without implementing baseline, anomaly, or event-writing
behavior:

- The canonical CLI options are `--image`, `--terrarium-dir`, `--state-dir`, and `--json`.
  `--terrarium_dir` and `--state_dir` remain accepted compatibility aliases. Both directory
  options are required existing directories; the CLI never derives one from the other.
- The schema version is `2` and the algorithm version is `1.0.0`. Unknown or incomplete output
  is `unknown` or `insufficient_data`, never a positive welfare or normality claim.
- The accepted learning constants are exactly 24 qualified samples across at least three distinct
  days. A global color-change review threshold is strictly greater than 20.0 percentage points,
  not a relative percentage. ME-07 and ME-08 implement their behavior.
- Rebuildable state is rooted only at the injected `--state-dir`:
  `v2/alg1.0.0/epoch<epoch>/<terrarium_id>/<camera_prefix>/<capture_type>/<illumination_regime>.json`.
  The adjacent `.lock` path has the same context. Each context element is a separate validated
  path segment, so distinct contexts cannot collide.
- Authoritative append-only keeper events are rooted only at the injected `--terrarium-dir`:
  `events/cv-events.jsonl`. Every event includes timestamp, event type, terrarium, camera,
  capture type, illumination regime, epoch, keeper, schema version, and algorithm version.
  Acknowledgment and rejection events require an anomaly or change id plus image path; a
  re-baseline event requires prior and new positive epochs and its epoch must equal the new epoch.
- Committed metadata fixtures use only `enclosure-a` and `enclosure-b`. Scrubbing removes
  case-insensitive EXIF, timestamp, serial, filename, path, resident-name, and enclosure-name
  fields; it neutralizes identity-bearing values and file/path values while retaining neutral ids
  and non-identity measurements.

That contract records the original ME-00 distribution. The bounded 4K follow-up uses algorithm
`1.1.0` and analysis profile `bounded-inter-area-1920-v1`; it does not reinterpret `1.0.0`
observations or state.

Python dependencies belong in a pinned vision requirements file used by Docker and CI. Optional
model dependencies must not inflate the default image before the P1 adoption decision.

### 1. Capture context

Classify each image before interpretation:

- terrarium and camera identity;
- fixed camera, keeper upload, or unknown source;
- full-frame, partial, or unknown framing;
- timestamp and timezone-safe schedule context;
- illumination regime from configured schedules and observed characteristics;
- current keeper-confirmed scene epoch;
- previous comparable frame, when available.

Uncertain images remain analyzable but cannot silently enter a fixed-camera baseline.

### 2. Image-quality qualification

Evaluate focus, exposure, darkness/IR-like presentation, condensation or glass obstruction,
resolution, framing compatibility, and global camera/lighting change:

```json
{
  "qualified_for_baseline": false,
  "reasons": ["lighting_transition", "heavy_glass_obstruction"]
}
```

Poor-quality frames may produce measurements. They cannot update learned expectations or produce
health conclusions.

### 3. Generic deterministic measurements

Classical CV remains the P0 engine for:

- brightness, exposure, focus, and scene-color distributions;
- generic upper/middle/lower and left/center/right regions;
- condensation and obstruction candidates;
- registered frame differences and localized motion;
- texture and edge-density measurements;
- global-scene-change detection.

Current named biological zones become positional regions. Plant, resident, cleanup-crew, basking,
and lighting-product interpretations leave the engine.

Green, yellow, and brown percentages are scene-color measurements, not plant-health facts.
Vegetation interpretation requires a validated vegetation mask or persistent evidence inside a
known vegetation region.

### 4. Per-context learned baseline

A baseline is keyed by:

```text
(terrarium, camera, capture type, illumination regime, scene epoch)
```

Use robust distributions such as rolling median and median absolute deviation rather than a raw
average. ME-07 freezes:

- a 24-qualified-sample minimum across at least three distinct days;
- rolling horizon and maximum retained samples;
- practical-change floors and robust-deviation thresholds;
- consecutive comparable frames required for confirmation;
- stale-baseline behavior;
- zero-variance and insufficient-data behavior.

During learning:

- raw measurements, quality warnings, and global-scene-change evidence remain visible;
- relative color expectation warnings are suppressed;
- output status is `learning`, never healthy, unhealthy, safe, or no-concern;
- frames failing quality or comparability do not count toward 24 samples or three days.
- An `ir_like_presentation` remains unqualified for color learning. Its context is reported as
  `measurements_only_ir` / `not_eligible_for_color_anomalies`: deterministic measurements,
  quality notices, and global-change evidence continue, while relative color anomalies and
  keeper review prompts remain suppressed. This is an evidence limitation, not a safety or
  no-concern claim.
- Rollout readiness requires established baselines only for eligible non-IR color contexts.
  A later non-IR night presentation uses the normal, separately keyed night context only after
  it earns its own qualified evidence; it never converts, mixes with, or reinterprets IR history.

The plant inventory is a prior only:

- no configured plants suppresses low-green plant-health hypotheses;
- configured plants means vegetation is relevant, not that a fixed green percentage is healthy;
- learned history supersedes provisional seeds after the acceptance threshold.

### 5. Large-change and epoch policy

A color-change prompt requires:

- a persistent change greater than 20 **percentage points**, not a relative percentage;
- qualified and context-compatible frames;
- confirmation across the configured consecutive-frame count;
- evidence that lighting, exposure, obstruction, framing, and camera movement do not explain it.

The event is a measured global-scene-change prompt, not a welfare warning or diagnosis. It may
rank intended planting, pruning, decor, rescaping, vegetation change, camera change, lighting
change, obstruction, or unknown change as hypotheses.

The analyzer never starts a new epoch automatically. Only a keeper-confirmed re-baseline event
creates the next epoch. Prior epoch observations and derived summaries remain available.

This signal is distinct from the existing motion-derived `global_change_suspected`; schema and UI
labels must prevent double counting.

### 6. Anomalies and hypotheses

An anomaly records a measured deviation:

```json
{
  "metric": "scene_green_pct",
  "direction": "increase",
  "observed": 34.2,
  "expected_median": 21.0,
  "deviation_score": 4.1,
  "confidence": 0.91,
  "evidence": ["three comparable qualified frames"]
}
```

Ranked hypotheses may include:

- intended planting, pruning, decor, or rescaping;
- camera movement or framing change;
- lighting, exposure, or white-balance change;
- vegetation increase or decrease;
- possible algae or cyanobacteria candidate only when localized, persistent evidence supports it;
- glass obstruction or condensation;
- unknown scene change.

Color alone cannot claim mold, disease, necrosis, animal activity, animal rest, safe
thermoregulation, or husbandry adequacy. Absence of evidence remains `unknown`.

### 7. Overlay regions

Preserve normalized `vision_regions`. Every region carries generic type, source, confidence,
evidence, and geometry.

Motion contours are changed-pixel regions, not semantic training labels. Registration and
illumination normalization must distinguish localized motion from global change. Keeper- or
model-proposed boxes become training candidates only after explicit human review.

## Output contract

ME-00 introduces a versioned schema while retaining legacy top-level fields for a documented
compatibility window:

```json
{
  "vision_schema_version": 2,
  "capture_context": {},
  "quality": {},
  "measurements": {},
  "baseline": {
    "status": "learning | measurements_only_ir",
    "color_anomaly_eligibility": "eligible_for_color_anomalies | not_eligible_for_color_anomalies",
    "qualified_sample_count": 8,
    "distinct_day_count": 2,
    "scene_epoch": 1,
    "provenance": []
  },
  "anomalies": [],
  "hypotheses": [],
  "vision_regions": []
}
```

Unknown or malformed values fail closed to `unknown` or `insufficient_data`; they never become
healthy, safe, normal, or no-concern.

## State and data integrity

`enclosure_baseline.json` remains keeper-authored and read-only to Python. Learned state must
never be stored in or merged into that file.

Historical observations remain append-only. The reader must:

- read only the resolved terrarium's `*-observations.jsonl` files;
- parse line-by-line and preserve decimal values;
- skip blank or malformed lines without aborting or rewriting;
- support mixed historical schemas explicitly;
- exclude uploads and incompatible framing from fixed-camera learning;
- exclude failed, unqualified, or context-incompatible analyses;
- bound IO as history grows.

Derived learned state lives under the injected analyzer-state directory. It is disposable,
versioned by schema and algorithm, protected from concurrent writers, and written using a temp
file plus fsync and atomic rename. It must be rebuildable from observations and authoritative
keeper events.

Keeper acknowledgment, rejection, and re-baseline actions are authoritative append-only events.
A re-baseline starts a new scene epoch without deleting prior state or mutating observations.

## Seed strategy

Useful knowledge becomes provenance-tagged seed data instead of universal code:

| Source | Seed use |
| --- | --- |
| Configured plants | Whether vegetation is expected during cold start |
| Historical color and quality metrics | Initial per-context distributions |
| Camera placement and schedules | Capture and illumination context |
| Existing positional regions | Generic initial grid |
| Known plant placement | Optional keeper-authored camera-region seed |
| Existing overlay boxes | Human-review candidates only |
| Keeper confirmations and corrections | Labels and calibration evidence |
| Existing OpenCV masks | Classical benchmark |
| Anonymized real frames | P1 training and held-out evaluation |

Seeds record source, confidence, sample count, algorithm version, and scene epoch. Invalid seeds
include global health thresholds, motion as animal identity, no motion as rest, brightness as
thermal suitability, or green change as disease.

## Keeper workflow and UX

Keeper-visible anomaly cards show:

- what changed;
- observed value versus learned range;
- confidence, evidence, and quality caveats;
- whether the baseline is learning, established, stale, suspended, or measurements-only IR;
- **Expected change / start new baseline**, **Incorrect detection**, and **Review later** actions.

Persistent frames from one event must not create repeated independent alerts. Multi-enclosure
keepers need a prioritized unresolved-change summary without noise from stable enclosures.

Anomalies use `--accent-warning`; they are not successes or emergencies by default. UI work
updates `DESIGN.md`, `/style-guide`, visual baselines, accessibility, and frontend seam
registration.

## P1 local segmentation experiment

P1 is optional, disabled by default, and must fail closed to classical CV.

### Generic taxonomy

| Label | Purpose |
| --- | --- |
| `vegetation` | Restrict color analysis to plant pixels |
| `substrate_leaf_litter` | Separate expected brown substrate and litter |
| `wood_decor` | Exclude cork, branches, hides, and backgrounds |
| `glass_obstruction` | Identify glare, condensation, or dirty glass |
| `water` | Identify water and reflective wet surfaces |
| `animal_candidate` | Generic animal region without identity |
| `unknown` | Required abstention class |

Do not use enclosure, resident, species, plant, or product names as labels. Two enclosures can
validate pipeline viability, not arbitrary-species recognition.

### Committed anonymized data

The bounded fixture pack must:

- use neutral ids such as `enclosure-a` and `enclosure-b`;
- strip EXIF, timestamps, serials, filenames, paths, resident names, and enclosure names;
- include full frames, partial shots, lighting transitions, fog, blur, reflections, occlusion,
  and representative day/night conditions;
- contain only keeper-reviewed boxes or masks;
- include provenance, consent, license, hashes, annotation schema, and deterministic splits;
- split by enclosure/camera and contiguous time periods, not neighboring random frames;
- have repository-size and CI-runtime budgets.

Training happens off-device with pinned dependencies, deterministic seeds, a model card, and
versioned configuration. Training does not run in CI; deterministic inference over a bounded
fixture subset does. Model artifacts require checksums and accepted licensing.

### Adoption gate

Benchmark classical CV and candidate local models per signal. Adopt a model only where it
improves:

- false-alert rate;
- precision, recall, and confidence calibration;
- held-out time-period and enclosure performance;
- partial-shot robustness;
- deployment-host latency and peak memory;
- unknown-scene and missing-model behavior.

Record current classical latency before freezing a regression budget. Model jobs must not overlap
captures or starve the app and other Pi workloads.

## Evaluation and rollout

### Required scenarios

| Scenario | Required result |
| --- | --- |
| Stable neutral-id unplanted fixture | No plant-health warning from normal low green/high brown |
| Stable neutral-id planted fixture | No warning merely for crossing 30% green or 5% brown |
| Lighting transition | Context/quality transition, not vegetation anomaly |
| IR-like night presentation | Keep measurements and quality/global evidence; exclude from color baseline, relative anomalies, and rollout-baseline requirements |
| Fog, glare, dirty glass, or blur | Quality/obstruction result, not plant decline |
| Fixed-camera partial crop | Analyze regions; do not update full-frame baseline |
| Keeper upload | Analyze separately; do not update fixed-camera baseline |
| Intended planting, pruning, decor, or rescaping | Prompt review and allow keeper-confirmed epoch |
| Greater-than-20-point persistent color shift | Prompt review; never reset automatically |
| Camera movement | Suspend comparison and request keeper review |
| New arbitrary terrarium | Learn independently without default fallback |
| Blank or malformed JSONL line | Skip safely without rewriting data |
| Concurrent analyses | No partial state, lost updates, or duplicate transitions |
| Missing optional model | Classical CV remains valid |

### Shadow acceptance

Before deterministic anomalies become keeper-visible:

- freeze a labeled evaluation window and thresholds before final evaluation;
- compare old and new behavior over neutral-id contrasting fixtures and local real history;
- report false-alert, anomaly-event recall, duplicate-alert, and insufficient-data rates;
- verify no contamination from uploads, partial shots, bad images, or scene changes;
- complete a full 24-qualified-sample/three-day learning cycle and keeper re-baseline cycle;
- require that learning evidence only for eligible non-IR color contexts; document IR-only
  contexts as exclusions rather than readiness blockers;
- record latency, peak memory, and job overlap on the deployment host;
- retain one-setting rollback to measurements-only behavior.

ME-12 implements that setting as `MIND_EYE_ROLLOUT_MODE`. Its safe default is
`measurements_only`; `anomaly_detection` requires an explicit operator edit after burn-in.
Unknown values fail startup. Neither mode enables a semantic model or environmental controls.
Operations and final evidence live in
[`../operations/mind-eye.md`](../operations/mind-eye.md) and
[`mind-eye-me12-readiness.md`](mind-eye-me12-readiness.md).

## Testing and quality gates

ME-00 adds a focused blocking `test:vision` command.

| Layer | Required coverage |
| --- | --- |
| Python unit | Quality, features, baseline, anomaly, hypothesis, schema, and state branches |
| Python fixture | Anonymized images and deterministic expected metrics/regions |
| Python CLI | Arguments, malformed input, path isolation, model absence, JSON-only output |
| Node unit | Repository command, every terrarium/state path, errors, schema normalization |
| Node integration | Manual, catch-up, scheduled, upload, report, and Oracle-assisted paths |
| Data integrity | Blank/malformed JSONL, decimals, old schemas, read-only scans, atomic writes |
| Multi-terrarium | Arbitrary ids, separate histories, no fallback, concurrency |
| Frontend | Seam registration, learning/error/anomaly states, keyboard and screen-reader behavior |
| Browser/design | Anomaly/re-baseline workflow, responsive states, visual baselines |
| Deployment | Docker build, Python imports, classical smoke, model-disabled smoke |

Extend Python lint and coverage to `vision/`. Required existing gates include `npm test`,
`npm run lint:py`, `npm run lint:js`, architecture, dead-code, size, complexity, baseline,
coverage-ignore, sensor pytest, and relevant frontend/design/smoke gates.

## Distributed execution

Use one integration owner for contracts and composition roots. Parallel tasks receive this plan,
accepted decisions, file ownership, dependencies, and focused validation.

### Guardrails

- Do not parallel-edit `vision/schema.py`, this plan, `package.json`, `Dockerfile`, composition
  roots, `lib/services/uploads.js`, `catch_up.js`, or `DESIGN.md`.
- Do not create competing command runners, schemas, baseline stores, or region contracts.
- Preserve behavior during source movement; algorithm changes begin after parity coverage.
- Inject filesystem, clocks, state paths, and optional model adapters.
- Every milestone updates this ledger and adds focused tests in the same PR.
- Integrate dependency-safe waves rather than merging all branches at the end.

### Fleet waves

1. **Contract:** ME-00 freezes schemas, state paths, event locations, fixture privacy, and gates.
2. **Ownership:** ME-01 through ME-04 move, wire, and retire external code. ME-13 may run in
   parallel after ME-00.
3. **Perception:** ME-05 and ME-06 implement generic measurements and quality/context in disjoint
   modules. ME-14 may scaffold the model adapter.
4. **Intelligence:** ME-07 through ME-09 implement baselines, anomalies, and shadow evaluation.
5. **Keeper:** ME-10 freezes event/API contracts; ME-11 implements UI/design.
6. **Readiness:** ME-12 completes burn-in, rollout, operations, and final review.
7. **P1 model:** ME-15 benchmarks candidates; ME-16 remains dormant unless a future signal is
   adopted.

## Milestone ledger

Each milestone is one small, independently reviewable PR.

| ID | Deliverable | Primary ownership | Depends on | Exit gate |
| --- | --- | --- | --- | --- |
| ME-00 ✅ Complete | Freeze CV v2 schema, CLI/state/event contracts, parameter names/config locations, accepted 24-sample/three-day/20-point values, privacy rules, and `test:vision` skeleton | Plan, schema fixtures, test config | None | Contract tests fail on missing states and pass without behavior |
| ME-01 ✅ Complete | Add pinned Python package scaffold and Docker/CI imports without changing live selection | `vision/`, requirements, Python CI | ME-00 | Ruff, pytest/coverage, Docker import smoke |
| ME-02 ✅ Complete | Move analyzer behavior verbatim with golden parity tests | Legacy adapter and Python tests | ME-01 | External and in-repo analyzers match frozen fixtures |
| ME-03 ✅ Complete | Rewire all Node/manual/scheduled/catch-up paths with injected terrarium/state dirs | Node runner, composition wiring, Jest | ME-02 | Every path is asserted; no default fallback |
| ME-04 ✅ Complete | Retire external fallbacks and classify/move/remove remaining notes-side code/artifacts | Catch-up, report fallback, operations docs | ME-03 | No runtime executable under notes scripts |
| ME-05 ✅ Complete | Replace identity-specific prose/zones with generic measurements and compatibility output | Color and region modules | ME-02 | No forbidden identity literals; three arbitrary fixtures pass |
| ME-06 ✅ Complete | Add context, quality, registration, and global/local change handling | Context, quality, motion modules | ME-02 | Bad/incompatible frames cannot qualify |
| ME-07 ✅ Complete | Add robust history, 24-sample/three-day learning, seed provenance, atomic state, locks, and epochs | Baseline and state modules | ME-05, ME-06 | History, concurrency, rebuild, isolation tests pass |
| ME-08 ✅ Complete | Add anomalies, >20-point review prompt, confirmation, hypotheses, deduplication, and rollback | Anomaly and hypothesis modules | ME-07 | No diagnosis; no automatic epoch; stable/change fixtures pass |
| ME-09 ✅ Complete | Add deterministic shadow evaluator and freeze P0 thresholds/latency budgets | Evaluation tooling | ME-07, ME-08, ME-13 | Before/after metrics and host benchmark recorded |
| ME-10 ✅ Complete | Add append-only acknowledgment, rejection, review-later, and re-baseline events/API | Backend service/route/tests | ME-08 | Events preserve history and isolation |
| ME-11 ✅ Complete | Add anomaly/re-baseline UX, enclosure summary, accessibility, style guide, and baselines | Frontend, CSS, `DESIGN.md` | ME-10 | Design, frontend, smoke, accessibility gates pass |
| ME-12 ✅ Complete | Complete P0 burn-in, accepted rollout, operations, rollback, and final review | Integration owner | ME-09, ME-10, ME-11 | Full CI, Docker/Pi smoke, keeper acceptance |
| ME-13 ✅ Complete | Build anonymization tooling and commit bounded neutral-id fixtures/manifests | Vision fixtures and dataset tooling | ME-00 | Privacy, hashes, consent, splits, budget tests pass |
| ME-14 ✅ Complete | Add optional model adapter, default-off flag, fallback, and benchmark seam | Semantic adapter/tests | ME-00, ME-01 | Disabled and missing-model behavior is deterministic |
| ME-15 ✅ Evaluation cycle complete — 3/3 candidates rejected | Benchmark license-approved candidates and record per-signal adoption decisions | Training config, model card, benchmarks | ME-05, ME-06, ME-13, ME-14 | Candidate wins every frozen gate or remains rejected |
| ME-16 ✅ Infrastructure complete — dormant | Add keeper-reviewed active-learning queue and label export for adopted signals | Feedback/label service and review UI | ME-10, ME-11, ME-15 | Only reviewed labels export; no adoption keeps the workflow dormant |
| ME-17 ✅ Complete | Bound one shared 4K analysis raster, version distributions, and rebuild only profile-compatible baselines | Classical runtime, state/history, remediation, audit | ME-06, ME-07, ME-12 | Generated/private deltas, 150.3203 MiB isolated motion worker, profile-safe live rebuild, and full gates pass |
| ME-18 ✅ Baseline frozen | Freeze the privacy-safe resident-recognition operational/replay contract, neutral private manifest, historical metrics, temporal splits, and non-weakening per-enclosure gates | Read-only benchmark tooling, private data, aggregate evidence | ME-17 | Latest decisions deduplicate; historical baseline and sparse-label limits are recorded; test remains held out; rollout stays measurements-only |
| ME-19 ⛔ Upload parity blocked | Replay recorded outputs once through the old and candidate deterministic contracts on the frozen test split, preserving keeper overrides and explicit abstentions | Aggregate evaluation evidence and read-only tooling | ME-18 | Global, per-enclosure, hotspot, recall, coverage, and fixed-camera gates pass; no reviewed upload test labels exist, so upload preservation remains unproven and deployment stays blocked |
| PR1 ✅ Complete | Move offline replay into shared library; add bounded sequential per-terrarium worker IPC, process-group cancellation/escalation, strict aggregate contracts, immutable consumed-frame copies, deterministic date-aware sampling, private scratch, source-integrity checks, and foreground CLI fallback | Replay core | ME-19 | Focused Node/Python tests and source-ownership/docs checks pass |
| PR2 ✅ Complete | Add the Owner-only durable replay job API, PID/start-tick interruption recovery, shared CLI/API lock, private sanitized latest-job state, safe staging root, cancellation, and cleanup barrier | Backend API and deployment wiring | PR1 | Backend coverage, authorization inventory, architecture, dead-code, complexity, lint, and project-doc gates pass |
| PR3 ✅ Complete | Add the Owner-only Settings "Change review validation" card (idle/running/cancelling/terminal states, one stable Run/Cancel control, durable-poll resume, technical disclosure), the Reports dormant-notice Owner shortcut with a Keeper-only handoff sentence, and updated design/operations docs | Frontend, CSS, `DESIGN.md`/feature docs | PR2 | Frontend unit/coverage, design, lint, HTML/CSS drift, smoke, and visual gates pass; forbidden-safety-phrase assertions hold for every state |

## Dependency graph

| Milestone | Direct dependencies |
| --- | --- |
| ME-00 | None |
| ME-01 | ME-00 |
| ME-02 | ME-01 |
| ME-03 | ME-02 |
| ME-04 | ME-03 |
| ME-05 | ME-02 |
| ME-06 | ME-02 |
| ME-07 | ME-05, ME-06 |
| ME-08 | ME-07 |
| ME-09 | ME-07, ME-08, ME-13 |
| ME-10 | ME-08 |
| ME-11 | ME-10 |
| ME-12 | ME-09, ME-10, ME-11 |
| ME-13 | ME-00 |
| ME-14 | ME-00, ME-01 |
| ME-15 | ME-05, ME-06, ME-13, ME-14 |
| ME-16 | ME-10, ME-11, ME-15 |
| ME-17 | ME-06, ME-07, ME-12 |
| ME-18 | ME-17 |

## Risks

| Risk | Mitigation |
| --- | --- |
| Baseline learns bad frames | Qualification, context buckets, source separation, keeper reset |
| Learning hides a real change | Keep measurements and global-scene-change notices; suppress only relative color warnings |
| Large change becomes unhealthy normal | Never reset automatically; keeper confirmation creates epoch |
| Camera move invalidates history | Suspend comparison and request review |
| Concurrent jobs corrupt state | Per-context lock, temp file, fsync, atomic rename |
| Alert fatigue | Consecutive confirmation, event deduplication, confidence, shadow burn-in |
| Biological overclaim | Measurement/hypothesis separation and prohibited-diagnosis tests |
| New terrarium reaches real defaults | Inject resolved paths and fail closed |
| P1 overfits | Generic labels, time/enclosure holdouts, unknown class |
| P1 bloats deployment | Disabled adapter, benchmark first, separate packaging decision |
| Fixtures expose identity | Neutral ids, metadata/path/name scrubbing, privacy tests |
| External source removed too early | Copy, parity-test, wire, smoke, then retire |

## Definition of done

P0 is complete when:

- [x] No live source, tests, virtual environment, or tool cache remains under notes scripts.
- [x] One repository-owned tested implementation serves every CV path.
- [x] Every path uses resolved terrarium/state directories without fallback.
- [x] CV logic contains no enclosure, resident, species, plant, hardware, or layout identities.
- [x] Measurements, quality, anomalies, and hypotheses are separate.
- [x] Capture type, framing, illumination, camera, and epoch contexts are separate.
- [x] Learning requires 24 qualified samples across at least three days.
- [x] Learning suppresses only relative warnings, never evidence or quality/global-change notices.
- [x] Greater-than-20-point changes prompt review but never reset automatically.
- [x] Baselines are bounded, rebuildable, atomic, locked, and provenance-tagged.
- [x] Keeper events and observations remain append-only.
- [x] Stable neutral planted/unplanted fixtures do not receive static health warnings.
- [x] A new arbitrary terrarium learns without inheriting another enclosure.
- [x] Keeper UX is accessible, themed, evidence-led, and documented.
- [x] Shadow acceptance, full CI, Docker/Pi smoke, and all-persona review pass.
- [x] Operations document state rebuild, epoch reset, rollback, and model failure.

## P1 closure checklist

**Final state: `evaluation cycle complete — rejected/dormant`; explicitly not adopted.** The
completed work is safety and evaluation infrastructure. Candidate adoption and keeper-reviewed
real-data gates remain blocked, and no semantic rollout approval was requested or implied.

- [x] Freeze the candidate and per-signal gates before evaluation.
- [x] Complete preflight for all three candidates: three rejected, zero approved.
- [x] Record all six candidate/signal decisions as rejected with semantic metrics not applicable.
- [x] Verify every evidence, configuration, schema, documentation, and SHA-256 cross-reference.
- [x] Verify zero inference runs, model artifacts, accepted configurations, adopted signals,
  active candidate/signal pairs, heavy dependencies, model controls, or semantic behavior changes.
- [x] Verify classical default/fallback, disabled-model behavior, dormant empty queue, and
  missing/corrupt/slow/invalid-output fallback.
- [x] Mark conditional integration not applicable and preserve dormant reviewed-label behavior.
- [x] Complete technical, deployment, privacy, license, checksum, resource, UX, design, and
  seven-persona closure review without enabling anything.
- [ ] Approve a future candidate/signal pair through the unchanged preflight.
- [ ] Collect consented, provenance-bearing, keeper-reviewed real validation and test data.
- [ ] Complete frozen semantic and deployment-host metrics.
- [ ] Request a separate keeper adoption approval only if that future signal passes every gate.

| State | Requirement | Evidence |
| --- | --- | --- |
| Complete — fixture safeguards | Neutral fixtures, provenance, reviewed annotations, holdout splits, privacy, and budgets are validated. | [Fixture manifest](../../vision/fixtures/mind-eye-neutral/fixture-manifest.json) and [dataset tests](../../vision/tests/test_dataset.py) |
| Complete — evaluation cycle | Frozen per-signal gates and deterministic classical evidence are recorded; all six candidate/signal decisions are explicit rejections with semantic metrics not applicable. | [Final decision evidence](../../vision/benchmarks/p1-frozen-benchmark-v1.json), [report](../../vision/benchmarks/p1-frozen-benchmark-v1.report.md), and [ME-15 model card](mind-eye-me15-model-card.md) |
| Complete — default-off safety | The injected adapter has no bundled model runtime; disabled, missing, corrupt, slow, and invalid outputs fall back to classical behavior. | [Adapter](../../vision/semantic_model.py) and [fallback tests](../../vision/tests/test_semantic_model.py) |
| Complete — conditional integration not applicable | The rejected decision leaves zero semantic configs/artifacts/pairs, with Docker, requirements, and bundle unchanged; the dormant semantic-export UI stays hidden and actionless. | [No-op integration evidence](../../vision/benchmarks/p1-conditional-integration-v1.json) and [validator](../../scripts/validate-p1-conditional-integration.js) |
| Blocked — future candidate preflight | All three current candidates failed one or more frozen prerequisites. A future candidate must supply every missing artifact, license, contract, taxonomy, and host-resource prerequisite before inference. | [Candidate inventory](../../vision/benchmarks/p1-candidate-preflight-v1.json) and [ME-15 model card](mind-eye-me15-model-card.md) |
| Blocked — real-data and adoption gates | No candidate has keeper-reviewed real holdouts or held-out, calibrated, resource-bounded results that pass every applicable frozen gate. | [Dataset readiness](mind-eye-p1-dataset-readiness.md), [final decision evidence](../../vision/benchmarks/p1-frozen-benchmark-v1.json), and [ME-15 model card](mind-eye-me15-model-card.md) |
| Dormant — reviewed labels | The queue and export workflow require adopted signals; with none adopted, no labels are accepted or exported. | [Learning service](../../lib/services/vision-learning.js) |

## Decision log

| ID | Status | Decision | Rationale |
| --- | --- | --- | --- |
| MIND-001 | Accepted | Build a broad CV foundation, not a threshold patch. | The analyzer embeds cross-cutting assumptions. |
| MIND-002 | Accepted | Move canonical CV source into the repository. | It must be versioned, reviewed, linted, and tested. |
| MIND-003 | Accepted | Clean notes-side source/tooling before feature work. | Runtime data is not source distribution. |
| MIND-004 | Accepted | Use inventory cold-start, learned baseline, and keeper epochs. | Generic defaults plus keeper control reduce toil safely. |
| MIND-005 | Accepted | Learning needs 24 qualified samples and three distinct days. | Sample and elapsed-time guards avoid cadence assumptions. |
| MIND-006 | Accepted | Suppress only relative color warnings during learning. | Evidence and quality/global-change notices remain visible. |
| MIND-007 | Accepted | A persistent shift over 20 percentage points prompts review. | Large changes require explanation but are not diagnoses. |
| MIND-008 | Accepted | Epoch changes are keeper-confirmed and preserve history. | Prevents genuine deterioration from becoming normal automatically. |
| MIND-009 | Accepted | Report evidence and hypotheses, never color diagnosis. | Protects welfare and keeper trust. |
| MIND-010 | Accepted | Preserve overlays as non-semantic evidence. | Existing boxes remain useful without overstating identity. |
| MIND-011 | Accepted | P1 models are benchmarked and disabled by default. | Benefits must beat resource, licensing, and failure costs. |
| MIND-012 | Accepted | Commit bounded anonymized fixtures under neutral ids. | Real domain evidence without published identities or metadata. |
| MIND-013 | Accepted | Historical JSONL stays append-only; learned state is separate. | Protects keeper-authored and real observation data. |
| MIND-014 | Accepted | Shadow mode gates keeper-visible behavior. | False-alert reduction must be measured. |
| MIND-015 | Accepted | LLM changes are out of scope. | Mind Eye owns deterministic CV. |
| MIND-016 | Accepted | Use distributed milestones with one integration owner. | Enables parallelism without competing contracts. |
| MIND-017 | Accepted | Use `MIND_EYE_ROLLOUT_MODE=measurements_only` as the default and one-setting P0 rollback; require explicit `anomaly_detection` rollout. | Keeps deterministic rollout intentional and reversible without suppressing measurements or quality/global-change evidence. |
| MIND-018 | Accepted | Reject all three ME-15 semantic candidates and retain classical-only deployment. | All failed preflight, so inference and semantic metrics remained not applicable; no real-data or frozen adoption gate is complete. |
| MIND-019 | Accepted | Conditional P1 integration is not applicable after the complete rejection decision. | Preserve default-off/classical behavior and restart any future cycle at frozen preflight and real-data gates, never by toggling dormant code. |
| MIND-020 | Accepted | Close this P1 cycle as `evaluation cycle complete — rejected/dormant`, explicitly not adopted, without requesting semantic rollout approval. | Zero signals passed the gates. A future cycle requires a new candidate preflight and real keeper-reviewed data; separate keeper adoption approval applies only after a future signal passes every gate. |
| MIND-021 | Accepted | Exclude IR-like presentations from relative color baselines, anomaly prompts, and rollout-baseline requirements while retaining measurements, quality notices, and global-change evidence. | Grayscale/IR presentation is not vegetation color. A future non-IR night context must earn normal evidence independently and cannot contaminate IR history. |
| MIND-022 | Accepted | Decode once and analyze one deterministic `INTER_AREA` raster bounded to a 1920-pixel long edge under algorithm `1.1.0` / profile `bounded-inter-area-1920-v1`. | The prior full-resolution distributions exceeded the frozen memory gate; explicit profile identity prevents baseline mixing without misusing scene epochs. |
| MIND-023 | Accepted | Freeze `resident-parity-v1` before resident-recognition fixes, keep its test split final-only, require per-enclosure parity plus a 66% false-positive reduction in the hotspot enclosure, and keep historical operations separate from same-provider replay. | Selective legacy labels are sparse, providers drift, and aggregate gains could otherwise hide the fixed-camera false-positive regression. |
| MIND-024 | Accepted | Block resident-evidence deployment after the final frozen replay because upload strength cannot be evaluated; preserve every frozen gate and require natural prospective reviewed upload shadow labels under a successor protocol. | Deterministic post-processing passed the applicable gates, but the frozen test split contains no reviewed upload label and cannot establish prompt/provider parity without a same-provider rerun. |

## Issue #359 — the review panel was silent because review was off

- **2026-07-25:** The owner reported the Reports tab "Enclosure changes" panel had never shown
  anything and asked whether it needed fixing or killing. It needed fixing, but not where the
  symptom pointed.

  **Root cause.** `MIND_EYE_ROLLOUT_MODE` is `measurements_only` — the shipped default
  (`.env.example`) — and `vision/anomalies.py:372-375` suppresses all anomaly and keeper
  review-prompt emission in that mode. The setting resolved in exactly one place, inline in
  `createVisionRunner`, and never reached any route or the frontend. So the panel rendered
  "Stable enclosures stay quiet" — a **false all-clear on a welfare surface** — for a subsystem
  that was switched off. `catch_up.js` additionally built its own runner with no `env`, silently
  re-reading `process.env`: a second resolution path for the same setting.

  **Fix.** `lib/vision-runtime-config.js` now owns `resolveVisionRuntimeConfig(env)` and is shared
  by the runner and catch-up. `GET /api/vision/status` reports the install-wide configured mode.
  The panel distinguishes five previously-identical states: review disabled, genuinely quiet,
  configured/observed mismatch, coverage that cannot be confirmed because a vision-shaped loaded
  record has missing or unreadable analysis-mode metadata, and an enclosure with no recent stored
  camera frames (or whose stored-frame check could not complete). Rollout behavior is unchanged —
  `measurements_only` still holds.

### Live state audit (read-only, 2026-07-25)

Directly inspected because the full `audit:mind-eye-rollout` needs the deployment host's media path.

| Context | Samples | Distinct days | Freshness | Profile |
| --- | --- | --- | --- | --- |
| `bicho-s-woodland` / fixed_camera / day | 120 (cap) | 7 | current | `bounded-inter-area-1920-v1` |
| `gaia` / fixed_camera / day | 120 (cap) | 6 | current | `bounded-inter-area-1920-v1` |
| `gaia` / keeper_upload / day | 0 | — | — | — |

- **The maturity gate was already met**, and had been for some time: both fixed-camera day contexts
  sit at the 120-sample cap against a 24-sample / 3-distinct-day requirement.
- `alg1.0.0` holds **zero** baselines, so the ME-17 bounded-profile migration stranded nothing.
- No night baselines exist, which is the documented IR exclusion rather than a gap.
- `cv-detector-events.jsonl` and `cv-events.jsonl` are **absent** on both enclosures: zero events
  have ever been emitted. Not emitted-then-filtered.

### Measurement statistics (120 samples per context)

| Context | Median green | Max deviation | Max robust score | Clears >20.0 pt gate? |
| --- | --- | --- | --- | --- |
| `bicho-s-woodland` | 0.4% | **1.0 pt** | 0.51 | No, by ~20x |
| `gaia` | 20.3% | **14.2 pt** | 7.08 | No — but only 14.2 of 20 |

`gaia` routinely clears the ≥3.5 robust-score gate and is held back solely by the 20.0-point
absolute threshold. Its green also shows a **recurring daily transient**: a steady ~20.3 median
every day with a single low outlier at 6–10%, worth roughly 14 points. Likely lighting or misting.

### Deferred, with the decisions already made

| Item | State |
| --- | --- |
| Enable `anomaly_detection` | **Enabled 2026-07-30 by owner authorization**, after the replay returned `supported`. Install-wide, so the trial covers both enclosures; there is **no** per-terrarium override. Rollback remains one setting (`MIND_EYE_ROLLOUT_MODE=measurements_only`) plus a restart, and preserves learned state and all authoritative data. |
| Trial shape | **Active from 2026-07-30.** `gaia` is the sensitivity probe: it clears the robust-score gate daily, and its recurring transient is what stresses the explanation suppressors and the 3-frame persistence rule — the replay already showed it suppressing 4 of 79 post-baseline frames where the control suppressed none. `bicho-s-woodland` is the false-positive control at 1.0 pt lifetime variation; if it ever alerts, the pipeline is broken. Watch list must include `baseline_update_allowed` transitions, which anomaly mode flips while a candidate is open and `measurements_only` never does. Silence is *uninformative*, not *validated*. |
| Offline replay harness | **Built 2026-07-25; executed 2026-07-30 with result `supported`; PR1 replay-core refactor complete.** Run `npm run audit:mind-eye-replay -- --notes-dir ABS --scratch-state-dir NEW_ABS --timelapse-dir ABS --timezone IANA`. The registry is structurally validated against the canonical terrarium-id pattern before camera ownership is derived, and every uniquely keyed registered camera owner must have replayed context coverage; missing owners block the install-wide decision. Owned-frame discovery deliberately selects JPEG/JPG frames only. PR1 runs one structured worker sequentially per camera-owning terrarium, each capped at 120 deterministic date-aware samples and bounded bytes, with no install-wide frame cap; the reports aggregate into one install-wide result. Worker IPC and Python stdout/stderr are bounded, Python is asynchronous, and cancellation, parent disconnect, or SIGTERM terminates the active child. The bounded unchanged-proof covers every pipeline-readable BMP/JPEG/JPG/PNG/WebP frame, registry, owner configuration/baseline/context files, and observation/event JSONL files; relevant authoritative symlinks are rejected while unrelated symlinks are ignored, and created/deleted files are detected. The Node driver canonicalizes notes, media, and scratch roots before passing them to Python. The Python worker replays the production deterministic pipeline in `anomaly_detection` mode only inside an exclusively-created, canonically non-overlapping per-owner scratch directory. `threshold_probes` at 5/10/20/25/40 points exercise threshold/persistence only, not production explanation suppressors; support also requires qualified post-establishment real-frame coverage with not-all-suppressed evidence. |
| Is `20.0` derived or a placeholder? | **Still open, but no longer blocking.** The 2026-07-30 replay shows the threshold is at least *functional*: a 20-point synthetic shift raises an anomaly while the persistence rule correctly withholds the event, and 25 points crosses on both enclosures. That does not establish the value came from real scene statistics — the probes were chosen around it, so they cannot independently validate it. `gaia` remains the sensitive case: its 25-point probe scored a lower deviation margin than the control enclosure, so it sits nearer the event boundary. |
| Camera **storage-freshness** surfacing | **Done** — scoped deliberately. Detection already existed in `lib/services/setup.js`; the gap was placement, since it rendered only in Owner-only Setup Validation. `lib/camera-freshness.js` now owns the shared fresh/stale/missing determination and keeper-readable `GET /api/vision/camera-status` surfaces it on Reports, so an enclosure with no recent stored frames no longer renders identically to a calm one. This is **not** camera liveness and does not prove delivery failure: it reads current storage via mtime, so it cannot distinguish a stopped camera from moved/removed files or a broken upload path. True liveness (device reachability, capture confirmation) remains unaddressed. |
| Registry bootstrap failures are silent on the client | **Completed in Phase 1 (2026-07-25).** `registryPayload()` now uses `loadRegistry({ strict: true })` without an `existsSync` precheck; strict ENOENT remains valid first-run setup while unreadable/invalid registries return a non-raw `REGISTRY_UNAVAILABLE` 500. `fetchTerrariums()` rejects non-OK and malformed success payloads without clearing state, so app-shell failure/reload handling runs instead of showing an empty fleet. Focused Jest/Vitest coverage records missing-file onboarding, strict invocation, corrupt failure, rejection, and state preservation. |
| Rollout-audit legacy events | Fixed separately in #363: the audit counted pre-ME-17 keeper events as malformed, which could raise a spurious integrity blocker on installs with real history. |

## Issue #376 — the review-off notice was padded and named no next step

- **2026-07-29:** The owner reported that the Reports "Enclosure changes" review-off notice did not
  read as human language and never said what to do about it. #359 made the notice *honest*; it did
  not make it *usable*. Its two dense paragraphs explained the `measurements_only` configuration and
  restated the no-all-clear caveat, but left the reader with no action.

  **Change.** Copy only. The notice now says plainly that change review is off for every enclosure,
  that nothing is comparing new photos against what is normal for each enclosure, and that the next
  step is to run the offline replay, review the results, then decide whether to turn change review
  on for all enclosures. It also states that measurements, image-quality notices, and global-change
  evidence are still recorded and that Timeline evidence stays reviewable. The compact summary
  reads `Change review is off`.

  No behavior changed. `MIND_EYE_ROLLOUT_MODE` stays `measurements_only`, the notice remains
  informational rather than an alert, it still ranks above every per-enclosure notice, it still
  suppresses the quiet-card collapse, and it deliberately carries **no** in-app control to enable
  change review — that decision stays an owner action taken after the replay, not a button.

## Anomaly detection enabled — 2026-07-30

- **2026-07-30:** The owner authorized rollout and `MIND_EYE_ROLLOUT_MODE=anomaly_detection` is now
  live install-wide. This is the first time keeper-visible relative anomalies and persistent
  measured-scene-change review prompts have been able to emit on this installation.

  **Preconditions satisfied.** Both fixed-camera day contexts were already at the 120-sample cap
  against a 24-sample / 3-distinct-day requirement, and the offline replay returned `supported`
  earlier the same day with zero confirmed anomalies and zero scene-change events across 240
  replayed frames.

  **Applied by editing the deployment `.env` and recreating the container.** The setting reaches the
  container through Compose `env_file`, which made it invisible in `docker-compose.yml`; it is now
  declared explicitly there with the `measurements_only` default preserved for installs without a
  `.env`. Startup resolution was verified through `resolveVisionRuntimeConfig` after the restart.
  No observation, event, or learned-state file was touched.

  **What this does not mean.** Enabling review does not validate the enclosures and does not assert
  anything about animal welfare. It means the comparison now runs and can raise evidence for keeper
  review. Silence remains uninformative until the watch list below produces signal.

  **Expected transitional state.** The Reports panel will show the "Loaded evidence predates the
  current setting" coverage notice until the loaded window contains only post-change evidence. That
  is designed behavior, not a fault.

  **Rollback** is one setting plus a restart, and preserves learned state, epochs, and all
  authoritative data. See [operations](../operations/mind-eye.md).

## Portfolio reconciliation (2026-10-02)

- **Status:** Complete (classical cycle complete; runtime CV retired with Project Ecdysis).
- **Delivered scope:** P0 classical computer-vision foundation (ME-00 through ME-14, ME-17 bounded 4K profile, change-review validation in Settings #388); P1 semantic evaluation infrastructure (ME-15/ME-16 evaluation cycle completed with candidates rejected/dormant).
- **Retired / superseded scope:** Active runtime computer-vision analysis (anomaly detection, scene baseline, vision CLI, `/api/vision-*` routes, and the #388 change-review UI/API) was fully decommissioned and retired in release 2.2.0 by Project Ecdysis (EX-01, PR #642, merge `aa618741`, deployed 2026-09-06; release 3.0.0 was the later Ecdysis closeout). Retained surfaces include `vision/timelapse_quality.py`, `vision/timelapse_quality_metrics.py`, `vision/analysis_profile.py`, and the `GET /api/vision/camera-status` route. The historical 2026-07 anomaly detection trial is closed; no active CV runtime exists.
- **Next trigger:** Future computer vision or machine learning work requires a new, separately authorized project tracker.
