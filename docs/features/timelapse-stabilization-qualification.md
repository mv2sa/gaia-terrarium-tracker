# Timelapse Video Stabilization Qualification (TS-00) Feature Contract

## 1. Executive Summary and Scope Boundaries

This document defines the formal feature contract, preregistered numerical gates, process isolation
boundaries, and verification harness for Milestone **TS-00** (Qualification, Synthetic Fixtures &
Frozen Contracts) of [Project Timelapse Stabilization](../projects/project-timelapse-stabilization.md).

### 1.1 Isolated Qualification Harness Only

- **Zero Production Feature Activation:** This milestone delivers a standalone, offline qualification
  harness (`scripts/timelapse_stabilization_qualification.py`) and verification suite. It introduces zero
  production video pipeline changes, zero default alterations, zero user-facing toggles, and zero live
  runtime services.
- **Strict Synthetic Isolation:** The qualification runner executes exclusively against procedurally
  generated synthetic image fixtures (`vision/tests/stabilization_fixtures.py`) with analytically known
  ground-truth 2D transformations.
- **Zero Live Data or Network Access:** The harness operates without live terrarium cameras, unmanaged
  user uploads, append-only `*-observations.jsonl` data, database connections, or external network calls.
- **Zero Cloud or Multimodal API Dependencies:** No Google Gemini or third-party cloud vision endpoints
  are invoked or permitted.

### 1.2 Fixed-Reference Small Similarity Model

Stabilization evaluates a constrained 2D similarity transform model:
$$
\mathbf{x}_{\text{ref}} = s \cdot \mathbf{R}(\theta) \cdot \mathbf{x}_{\text{src}} + \mathbf{t}
$$
where:

- $\mathbf{t} = (t_x, t_y)$ denotes 2D image translation.
- $\theta$ denotes planar in-plane rotation angle.
- $s$ denotes uniform isotropic scaling.

**Fixed Render Reference Frame:** All candidate transforms across a timelapse sequence are computed
relative to a fixed initial reference photo ($T_0 = \mathbf{I}_{3\times 3}$). The pipeline strictly forbids
cumulative drifting pair-to-pair chains ($T_{i \to i-1}$) to prevent uncontrolled framing migration across
long multi-day or multi-week selections.

The standalone prototype consumes `uint8` RGB arrays. Snapshot PNG reads and writes explicitly
convert OpenCV's BGR representation; the existing production quality worker is unchanged.
The candidate profile bounds center displacement to 1% of each raster dimension, rotation to
1 degree, and scale to 0.99–1.01. Center displacement is not the affine matrix's raw offset.

### V2 precision registration and separate freezes

The v2 candidate uses one GFTT/Lucas–Kanade tracker, not ORB as the precision authority. It measures
forward/backward tracking error and RANSAC residual tolerance in 1920-normalized pixels. Spatially
stratified folds contain disjoint samples; accepted folds must agree before refitting. The published
refit must retain the required final inlier count, ratio, spatial coverage, and two-dimensional spread.
Both folds share tracking biases: this is cross-validation of one tracker, not independent physical
evidence that a camera or background is stationary.

The v1 scenes remain observed regression inputs. V2 has a separate 17-case synthetic holdout with
corrected Pillow pixel-center conversion and new motifs/trajectories. Its fixture freeze binds frame
and truth hashes, complete ordered metadata, generator modules, and fixture regression tests. The
candidate freeze binds the numeric profile, source provenance, acceptance verifier, and evaluator.
The evaluator reads each freeze through a validated descriptor and hashes exactly the parsed bytes.

A passing selected subset sets only `selection_passes`; it never sets `candidate_passes` and exits
3. Full qualification requires the nonempty complete catalog, consistent counts, both freezes valid,
and every acceptance gate passing. The first V2 evaluation passed all geometric checks but failed
the 4K memory budget; its receipt remains retained in the project tracker.

The shared planner accepts a frame count and an index loader, retaining only the first reference
and one current frame. The snapshot worker plans the fixed crop, then renders and stages frames
one at a time. The array API uses the same planner; it is not a second registration implementation.
The default worker rechecks each snapshot hash before loading and before staging. Memory-mechanics
reruns must preserve exact matrices, rendered RGB hashes, source metadata, and verifier results.

### 1.3 Explicit Full-Job Bypass and Fallback Rules

- **Predictable Fallback:** When candidate feature correspondence is inconclusive, reflection or singular
  conditioning occurs ($\det(\mathbf{T}) \le 10^{-6}$), non-finite matrix values occur, or the candidate
  viewport exceeds the approved crop budget, the frame sequence cleanly bypasses stabilization with an
  explicit machine-readable diagnostic reason (e.g., `poor_reference`, `unsupported_fit`, `crop_budget_exceeded`).
- **Zero Black Border Padding:** Rendered stabilized frames never insert black border bars or artificial
  canvas extensions presented as observed terrarium environment.
- **Zero Inpainting:** The pipeline never synthesizes, hallucinates, or inpaints out-of-bounds border pixels.
- **Whole-Sequence Viewport Intersection:** A single uniform rectangular crop viewport $[x, y, w, h]$
  must be maintained across all rendered frames. The viewport must lie wholly inside the intersection of
  valid warped pixel supports for all frames in the job. If the required viewport reduces canvas area below
  $90.0\%$, the sequence falls back to the existing unaligned presentation.

### 1.4 Strict Non-Claims: Zero Biological or Physical Diagnostics

Stabilization is strictly a render-stage visual smoothing pass on derived render copies:

- **Zero Animal Welfare or Resident Behavior Claims:** Does not detect, track, measure, or classify animal
  movement, posture, shedding, or basking activity.
- **Zero Botanical or Canopy Coverage Claims:** Does not estimate leaf growth, vegetation coverage, or
  plant vitality.
- **Zero Environmental Sensing Claims:** Does not infer glass misting, fog, relative humidity, or thermal
  gradients.
- **Zero Mount or Hardware Diagnostics:** Stabilization success or bypass indicates numerical feature
  match support only; it never produces camera hardware warnings, bracket-slippage alerts, or physical
  vibration diagnostics. Diagnostic telemetry records strictly `"status": "aligned"` or `"status": "bypassed"`.

---

## 2. Preregistered Numerical Gates and Acceptance Thresholds

All numerical evaluation gates are preregistered and frozen prior to candidate qualification. Post-hoc
gate relaxation, threshold tuning on heldout cases, or cherry-picking subsets is strictly prohibited.

| Evaluation Metric | Preregistered Gate Ceiling | Description & Scope |
| :--- | :--- | :--- |
| **Residual Error ($p_{95}$)** | $\le 0.75$ normalized px | 95th-percentile landmark tracking residual error relative to ground truth, normalized to $1920\text{px}$ equivalent ($1920 / \max(W, H)$). |
| **Residual Error ($\max$)** | $\le 1.50$ normalized px | Worst-case landmark tracking residual error across all evaluated frames and interior landmarks. |
| **Trajectory Jitter (After)** | $\le 0.75$ normalized px | Root-mean-square successive inter-frame landmark delta error after stabilization. |
| **Jitter Reduction Ratio** | $\ge 70.0\%$ reduction | Required reduction in successive delta error when baseline trajectory jitter $\ge 2.00$ normalized px. |
| **Retained Viewport Area** | $\ge 90.0\%$ | Fraction of original frame canvas area retained in the shared crop viewport: $(w \cdot h) / (W \cdot H) \ge 0.90$. |
| **Invalid Boundary Pixels** | Strictly $0$ | Zero pixels in the output viewport may map outside valid source image bounds under conservative bilinear halo ($[1, W-2] \times [1, H-2]$). |
| **Negative False Accepts** | Strictly $0$ | Negative controls (unrelated scenes, periodic textureless surfaces, dominant foreground motion, excessive motion) must bypass. |
| **Identity Baseline Drift** | Strictly $0$ drift | Static identity cases must yield identity matrices ($\|\mathbf{T}_i - \mathbf{I}\|_\infty \le 10^{-4}$) and preserve $100\%$ canvas area. |

---

## 3. Dataset Splits, Catalog Taxonomy, and Provenance

Synthetic test cases are partitioned into explicit `tuning` and `heldout` splits across seven functional families:

1. **Pure Translation:** Small ($0.25\%$), medium ($0.50\%$), large ($0.75\%$), and subpixel shifts on textured terrarium backgrounds.
2. **Pure Rotation:** Subtle ($0.25^\circ$), moderate ($0.50^\circ$), and upper-bound ($0.75^\circ$) in-plane rotations.
3. **Scale Variations:** Subtle zoom-in ($1.005$) and zoom-out ($0.995$) scale changes.
4. **Mixed 2D Motion:** Simultaneous translation, rotation, and scale over persistent drift, return-to-center, and sinusoidal paths.
5. **High-Resolution Stress:** 4K ($3840 \times 2160$) small mixed-motion sequences evaluating resolution scaling.
6. **Identity Baselines:** Static scenes, lighting/exposure changes, shadow transients, and moving foreground resident objects with stationary background.
7. **Negative Controls:** Unrelated scenes with similar histograms, low-detail periodic textures, non-rigid shear/perspective, dominant foreground occlusions ($>75\%$), and $>15\%$ displacements exceeding crop ceilings.

---

## 4. Process Isolation, Memory, and Resource Limits

Candidate evaluation runs under strict process and filesystem boundaries to prevent noisy neighbor contamination:

- **Fresh Subprocess Execution:** Candidate worker runs in a separate fresh Python subprocess per case,
  encompassing module import, image reading/decoding, transform registration, and cropped frame staging.
  Fixture generation and independent metric verification execute outside the worker in the parent process.
- **One Case at a Time:** Cases execute sequentially; full image sets are never kept concurrently across cases.
- **Candidate Peak RSS Gate:** Default $\le 256$ MiB observed child peak RSS, measured from Linux
  `/proc/self/status` `VmHWM` after exec and staging, labeled `proc_self_status_VmHWM` in each report.
  Inherited `ru_maxrss` is not used. This is a post-execution qualification gate, not a memory quota.
  A failed worker without a measurement reports `null`, never a zero-memory success.
- **Scratch Disk Gate:** Default $\le 2$ GiB observed per-case scratch bytes, checked after staging and
  video encoding. This is not a filesystem quota and can temporarily be exceeded.
- **Worker Timeout:** Default $\le 120.0$ seconds for the child only. Each video encode and probe has
  its own 60/30-second timeout; the complete case can take longer than the worker timeout.
- **Timing Gate:** The observed worker wall time, including process startup, divided by input frame
  count must be $\le 5.0$ seconds. This is a sequence average, not a per-frame registration watchdog.
  The separately labeled decode/hash maximum measures decoding only, not registration.
- **Filesystem Security:**
  - Directories created with permissions `0700`.
  - Staged images, manifests, and reports written with permissions `0600` via descriptor flags `O_CREAT | O_EXCL | O_NOFOLLOW`.
  - Snapshot files enforce `st_nlink == 1` (zero hardlinks) and cryptographic SHA-256 manifest binding.
  - Re-verification of snapshot SHA-256 digests immediately before video encoding and immediately before atomic publishing.
- **Atomic Publication:** Case artifacts stage inside an owned private directory before directory rename.
  Worker failures produce explicitly failed evidence, not completed video clips; Ctrl-C and timeouts reap
  the child before cleanup. This operator-owned benchmark does not promise power-loss durability,
  same-account adversarial isolation, or cleanup after uncatchable termination.
- **Evidence Binding:** Source hashes and the actual numeric profile are frozen before the run and
  rechecked before case publication. Code/profile changes invalidate the transaction. Persisted worker
  failure reasons contain path-free exception identifiers, not private tracebacks.
- **Unavailable Metrics:** Bypassed and invalid results have `metrics_applicable: false` and `null`
  residual/jitter/pixel-support values, never invented zero-error or 999-error measurements. Retained
  area remains a viewport measurement. These null values must not be averaged into real measurements.
- **Failure Metric Retention:** When a case fails numerical qualification (e.g. residual error exceeds threshold),
  the failure report is retained with `"passed": false`, preserving full performance and diagnostic telemetry
  without mislabeling the run as successful.

---

## 5. Video Artifact Generation and Cinematic Transition Contract

The qualification harness produces matched video pairs to verify visual stabilization quality and crop honesty:

### 5.1 Artifact Manifest

For each structurally renderable comparison case, seven video clips are rendered, including
explicitly failed numerical cases retained for diagnosis:

1. `before_hardcut.mp4`: Original unstabilized frames cropped to the candidate viewport.
2. `after_hardcut.mp4`: Stabilized frames rendered at the candidate viewport dimensions (no double-cropping).
3. `sidebyside_hardcut.mp4`: Direct horizontal concatenation (`hstack`) comparing cropped before vs. after.
4. `full_fov_baseline.mp4`: Original unstabilized frames at full uncropped FOV, ensuring crop honesty.
5. `before_crossfade.mp4`: Unstabilized cropped frames rendered with cinematic transition blend.
6. `after_crossfade.mp4`: Stabilized cropped frames rendered with cinematic transition blend.
7. `sidebyside_crossfade.mp4`: Side-by-side comparison under cinematic transition blend.

### 5.2 Cinematic Cross-Fade Contract

Crossfade encoding matches the 70% hold / 30% blend specification established in `lib/timelapse-video-artifacts.js`
and [timelapse-media-quality.md](timelapse-media-quality.md):

- Each photo is assigned a 70% static display duration followed by a 30% linear crossfade transition.
- Concat lists define intermediate hold and blend durations.
- FFmpeg encodes via `-vf minterpolate=fps=30:mi_mode=blend:scd=none` with `libx264` (`yuv420p` for even dimensions, `yuv444p` for odd dimensions).
- Video encoding metadata (FFmpeg/FFprobe version, elapsed encode time, total frame count, frame PTS timestamps, and automatic before/after stream comparisons)
  is logged in `case_report.json`. Video generation operates downstream and does not alter numerical verification verdicts.

---

## 6. Reproduction and Verification Commands

### 6.1 Unit Test Suite and Branch Coverage

The qualification test suite enforces 100% branch coverage with zero ignore pragmas:

```bash
TOOL_ROOT=$(git rev-parse --git-path ex02-toolset)
"${TOOL_ROOT}/venv/bin/python3" -B -m pytest \
  vision/tests \
  --cov=vision \
  --cov=scripts.timelapse_stabilization_qualification \
  --cov=scripts.timelapse_stabilization_iteration \
  --cov=scripts.ts00_io \
  --cov=scripts.ts00_video \
  --cov=scripts.ts00_worker \
  --cov-branch \
  --cov-report=term-missing \
  --cov-fail-under=100 -q
```

### 6.2 Linter Gate

```bash
TOOL_ROOT=$(git rev-parse --git-path ex02-toolset)
"${TOOL_ROOT}/venv/bin/ruff" check --no-force-exclude \
  scripts/timelapse_stabilization_qualification.py \
  scripts/timelapse_stabilization_iteration.py \
  scripts/ts00_io.py \
  scripts/ts00_video.py \
  scripts/ts00_worker.py \
  vision
```

### 6.3 CLI Qualification Runner

```bash
# List available synthetic test catalog cases
python3 scripts/timelapse_stabilization_qualification.py --list

# Execute focused numerical qualification without video rendering
python3 scripts/timelapse_stabilization_qualification.py \
  --output /path/to/private/scratch/ts00-numerical-run \
  --no-video

# Execute full qualification with video artifacts on specific cases
python3 scripts/timelapse_stabilization_qualification.py \
  --output /path/to/private/scratch/ts00-video-run \
  --case tuning_trans_025 \
  --case negative_unrelated_histogram
```

The parent directory must already be caller-owned and private (`0700`); use a new output directory
for each run. The original observed catalog still returns exit 1 for two unsupported regression
cases. It is not the fresh V2 catalog. Inspect the summary and case reports; this does not permit
ignoring failures in the local release gate.

### 6.4 Versioned V2 fixture and candidate qualification

Use the prepared interpreter and an existing private scratch parent. Freeze-only commands do not
execute the candidate. Retain the freezes; never overwrite them when changing an implementation.

```bash
TOOL_ROOT=$(git rev-parse --git-path ex02-toolset)
PYTHON="${TOOL_ROOT}/venv/bin/python3"
SCRATCH=/path/to/existing/private/scratch
"$PYTHON" -B scripts/timelapse_stabilization_iteration.py \
  --freeze-fixtures "$SCRATCH/fixtures-v2.json"
"$PYTHON" -B scripts/timelapse_stabilization_iteration.py \
  --freeze-candidate "$SCRATCH/candidate-v21.json"
"$PYTHON" -B scripts/timelapse_stabilization_iteration.py \
  --fixture-freeze "$SCRATCH/fixtures-v2.json" \
  --candidate-freeze "$SCRATCH/candidate-v21.json" \
  --output "$SCRATCH/numerical-v21" --no-video
```

Omit `--case` for full qualification: exit 0 requires all 17 cases and all gates to pass. Exit 1
means failed/no-go/drift, exit 2 means usage failure, and exit 3 means a passing subset only.
For visual comparison, choose representative cases in a new output directory and omit `--no-video`;
a subset is diagnostic evidence, never a full qualification receipt. Output videos include matched
hard-cut and cross-fade pairs with the full-FOV baseline.

---

## 7. Known Limitations and Out-of-Scope Behaviors

1. **Planar Similarity Assumption:** The 2D similarity transform assumes changes in camera framing can be
   modeled by global in-plane translation, rotation, and uniform scaling. Out-of-plane rotational tilt,
   optical perspective changes, and non-planar scene depths with significant parallax cannot be corrected.
2. **Moving Foreground Objects:** Foreground objects, reflections, or foliage can supply misleading
   correspondences. The prototype has no semantic detector and cannot establish that matched features
   belong to stationary hardscape. Static-shadow and moving-layer controls must expose wrong fits.
3. **Poor Image Presentation:** Low detail or changing light can cause rejection or a wrong fit. Bypass
    means numerical support was insufficient; it does not identify condensation, exposure, or hardware faults.
4. **Worker Failure Evidence:** A default lazy-worker exception fails the case with unmeasured RSS;
   it does not publish a completed comparison. This differs from the legacy injected-test path's
   candidate-exception identifier and cannot be treated as a zero-memory or successful fallback.
