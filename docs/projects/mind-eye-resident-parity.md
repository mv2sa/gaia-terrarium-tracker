# Mind Eye resident-recognition parity baseline

## Frozen contract

`resident-parity-v1` freezes the privacy, split, metric, and acceptance contract before any
resident-recognition fix is evaluated. The app remains in `measurements_only`; this work neither
changes resident behavior nor enables a provider or semantic model.

The machine-readable contract is:

- [`resident-parity-v1.schema.json`](../../vision/benchmarks/resident-parity-v1.schema.json);
- [`resident-parity-v1.gates.json`](../../vision/benchmarks/resident-parity-v1.gates.json);
- [`resident-parity-v1.evidence.json`](../../vision/benchmarks/resident-parity-v1.evidence.json).
- [`resident-parity-v1.evaluation.schema.json`](../../vision/benchmarks/resident-parity-v1.evaluation.schema.json);
- [`resident-parity-v1.evaluation.json`](../../vision/benchmarks/resident-parity-v1.evaluation.json).

Gate changes require a new contract version. Validation may select thresholds or calibration.
The test split is for one final evaluation after the candidate configuration is frozen; it must
not be used for training, prompt editing, threshold selection, or provider selection.

## Runtime identity-evidence contract

Single-image and batch Oracle results pass through the same deterministic post-parse validator.
Boolean-like provider fields accept booleans and documented legacy boolean representations only;
arbitrary truthy text is not a sighting. A primary sighting requires either a normalized,
confidence-bearing primary `resident_sightings` row with identity evidence or structured
`resident_identity_evidence` for a head/eye, limbs/digits, scale/marking texture, or distinctive
body outline. Motion, position, color, and generic animal-candidate cues do not suffice alone.

An unsupported positive is stored compatibly as `resident_sighted: false`, but it is not treated
as absence: `resident_identity_status: "abstained"`, `resident_uncertain: true`, a cautious note,
and `resident_review_candidate` preserve it for keeper review. Supported positives and
keeper-confirmed observations remain authoritative. Timeline UI and report evidence totals count
model abstentions separately from sightings and ordinary negatives.

This runtime contract has not been evaluated on the frozen held-out test split. No provider call
or test-label inspection is part of this change.

## Privacy and read-only workflow

The committed repository contains no evaluation frame, frame path, enclosure or resident name,
raw note, keeper identity, or identity-linked label. The ignored
`.resident-parity-private/` directory contains the local manifest and a mode-`0600` random salt.
Frame, enclosure, and resident ids are salted HMACs. Frame hashes are salted content HMACs when
the frame is locally available and salted identity HMACs otherwise. The latter are explicitly
marked `identity_fallback` and cannot support pixel replay.

Run the bounded scan explicitly:

```sh
mkdir -p .resident-parity-private
node scripts/resident-parity-benchmark.js \
  --notes-dir /absolute/private/notes \
  --private-dir "$PWD/.resident-parity-private" \
  --salt-file "$PWD/.resident-parity-private/salt.bin" \
  --write-private
```

The scanner follows no symlinks, reads at most 5,000 files, 64 MiB, and 100,000 records, hashes
every source before and after, and fails if a source changes. It has no provider client or apply
mode. `--apply` and `--call-provider` are rejected. Without `--write-private`, it writes nothing.
Once written, the frozen manifest cannot be overwritten; a new dataset requires a new contract
directory and version.

## Decisions and splits

The tool removes compatibility rows derived from resident-specific feedback, then keeps the
latest keeper decision for each neutral `(frame, resident)` pair:

| Keeper outcome | Historical prediction | Evaluation label |
| --- | --- | --- |
| Confirmation | present | present |
| False positive / wrong resident | present | absent |
| Missed sighting | absent | present |
| Uncertain | unknown | unknown |
| No review | stored prediction or abstention | unreviewed |

Fixed-camera and keeper-upload frames remain separate. Day, night, and unknown illumination
remain separate. Repeated observations of one frame are counted in duplicate rate but use only
the latest observation for scoring.

Per neutral enclosure, frames within 30 minutes form one contiguous time group. Review-presence
anchors (never label values) place groups into 50% train, 20% calibration, 15% validation, and
15% test segments. All groups remain chronologically monotonic, and no group crosses a split.

## Defensible pre-Mind-Eye window

The historical operational baseline uses live records without `algorithm_version` that precede
the first live `1.1.0` frame at `2026-07-13T21:00:29.828Z`.

Repository and deployment evidence supports that boundary:

| Evidence | Meaning |
| --- | --- |
| `5c34e93` | The resident analysis service was extracted while still invoking the notes-side legacy analyzer. |
| `f5a06b9` | Keeper uploads were folded into the same image-analysis call before Mind Eye. |
| `12adf00` | Last merged pre-Mind-Eye revision; hardened verified vision routing and image retry behavior. |
| `ba3999c` | Mind Eye integration replaced the analyzer runner and added CV-v2 fields while retaining the resident prompt path. |
| Live algorithm stamp | The first `1.1.0` frame is an unambiguous operational lower boundary for Mind Eye. |

Local image creation chronology corroborates a deployment transition on July 13, but the images
lack a trustworthy OCI source-revision label. It is therefore supporting evidence, not the
authoritative classifier. Provider/model provenance is also incomplete in legacy observations,
so historical outcomes are not represented as a same-provider replay.

## What the old path did well

These strengths are source-backed, not assumed from recollection:

- It sent the current image and active resident references as separate full-detail vision inputs;
  API derivatives were required to retain enough resolution for resident identity evidence.
- Local motion was a cue to inspect a changed zone, not proof of resident identity.
- The same prompt combined concrete visual-cue gating, keeper false-positive calibration,
  resident references, baseline context, and generic `resident_sighted` output.
- Verified vision-capable routing skipped providers that could not inspect images, retained
  deterministic retry shaping for oversized images, and kept terminal fallback explicit.
- Uploads were especially strong in reviewed outcomes, while fixed-camera mimicry was the clear
  weakness. This distinction is retained rather than hidden in an aggregate.

Mind Eye's deterministic measurements are useful grounding, but they do not recognize resident
identity. A future fix must preserve the old image, reference, motion-cue, prompt/calibration, and
provider-routing semantics unless a frozen evaluation proves a replacement is better.

## Historical operational baseline

After removing derived compatibility feedback and taking latest decisions, 52 raw feedback rows
became 47 decisions. Forty-one belong to the defensible pre-Mind-Eye window; six were excluded.
The read-only scan covered 1,373 observation rows and made zero writes or provider calls.

| Scope | Reviewed | TP | FP | FN | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| All pre-Mind-Eye | 41 | 14 | 26 | 1 | 35.0% | 93.3% |
| Frozen validation + test | 11 | 3 | 7 | 1 | 30.0% | 75.0% |
| Frozen test | 5 | 1 | 3 | 1 | 25.0% | 50.0% |
| Fixed camera | 31 | 5 | 25 | 1 | 16.7% | 83.3% |
| Keeper upload | 10 | 9 | 1 | 0 | 90.0% | 100% |

Across all pre-Mind-Eye frames, abstention was 59.6%, coverage 40.4%, and duplicate rate 24.2%.
The frozen test values are 10.7%, 89.3%, and 40.2%, respectively. Explicit attributed attempts
show zero provider failures, but only 17 attempts have usable attribution.
Those historical duplicate rates measure repeated stored observations of one frame. Replay
predictions additionally have a separate zero-duplicate gate so repeated output rows cannot hide.

The false-positive hotspot is `neutral-enclosure-03`: all seven reviewed validation/test alerts
were false positives. Its final test gate requires at most one false positive across three
reviewed negatives, at least a 66% reduction. Other enclosure gates preserve confirmed detections
and do not permit aggregate gains to mask a regression.

## Replay and limitations

The replay harness accepts externally supplied old/candidate predictions keyed only by neutral
ids and requires one opaque current provider/model pin. It computes test metrics and makes no
provider calls. A real same-provider replay remains blocked until an explicit private run can
resolve available frames and pin one current provider/model. It must be reported separately from
the historical operational baseline because providers drift.

Limitations are material: reviews are selective; no true-negative sample was systematically
reviewed; only one missed sighting exists; no night frame was reviewed; old probability scores
do not exist, so calibration is unavailable; and legacy provider attribution is sparse.
Consequently the canonical false-positive rate is highly selection-biased and sparse cells remain
`null`. Candidate reports must still include precision, recall, false-positive rate, abstention,
unknown-label rate, coverage, Brier score/five-bin ECE when probabilities exist, duplicate rate,
and provider/failure rate.

The provider failure metric covers only explicit outcomes attached to observations; a failed call
that produced no observation row is outside this history and must not be interpreted as success.

## Frozen offline evaluation

Candidate commits `fb204f7` and `151f4a8` were evaluated once on the frozen test split. The
read-only tool replayed already-recorded observation fields through the `fb204f7` normalization
behavior and the `151f4a8` deterministic identity-evidence contract. It made no provider call,
copied no frame, emitted only aggregate evidence, and verified the private manifest and all 59
authoritative sources before and after. Six later records were excluded; every frozen record
still matched its authoritative source.

The generator also recognizes the exact `1c3aaac` shadow-successor source so the aggregate can be
reproduced after integration. That successor adds candidate metadata and shadow/enforce selection
without changing the replayed sighting, abstention, or keeper-confirmation result; the aggregate
continues to identify and hash `151f4a8` as the implementation that was evaluated.

| Frozen test replay | Reviewed | TP | FP | FN | TN | Precision | Recall | Abstentions | Coverage |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Old recorded-output processing | 5 | 2 | 1 | 0 | 2 | 66.7% | 100% | 29 | 91.1% |
| Deterministic evidence contract | 5 | 2 | 0 | 0 | 2 | 100% | 100% | 30 | 90.8% |

The candidate preserved both confirmed keeper overrides. Its one unsupported positive became an
explicit abstention rather than a negative, including the remaining hotspot alert. All frozen
global and per-enclosure gates passed: no enclosure regressed, the hotspot moved from one false
positive to zero of three reviewed negatives, recall stayed above the floor, and abstentions were
accounted for explicitly. Fixed-camera reviewed precision improved from 66.7% to 100% with recall
unchanged at 100%.

Overall parity remains **blocked**, however. The frozen test split has six upload frames but no
reviewed upload label, so the required upload-strength-preservation gate is not evaluable.
Weakening or deleting that gate is not an acceptable correction. Collect natural prospective,
keeper-reviewed upload shadow labels under a newly frozen successor protocol, without tuning on
this test split, then evaluate once.

This result proves only the behavior of deterministic post-processing over stored structured
outputs. It does not prove prompt, provider, model, or current image-performance parity; recorded
provenance is incomplete and no same-provider rerun occurred. The historical operational baseline
above remains a separate comparison. No deployment is authorized.

## Prospective shadow successor

The blocked frozen evaluation is followed by `resident-evidence-shadow-v1`. Runtime defaults to
`RESIDENT_EVIDENCE_MODE=shadow`: keeper-visible resident fields retain their provider-normalized
behavior while the deterministic evidence candidate is recorded only as privacy-safe metadata.
Keeper feedback links to its salted neutral frame reference for bounded offline scoring. There
are no extra provider calls, images, or normal-UI controls.

Prospective fixed-camera and upload gates, minimum reviewed-positive and reviewed-negative counts,
coverage/abstention protections, statistical limitations, and the explicit post-pass enforcement
approval are documented in
[`resident-evidence-shadow.md`](../operations/resident-evidence-shadow.md). Until both capture
types pass that frozen contract and approval is recorded, enforce mode is not deployment-authorized.
