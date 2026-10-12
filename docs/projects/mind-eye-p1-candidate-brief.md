# Mind Eye P1 candidate brief

## Status

This is a pre-search brief, not an adoption or download authorization. No new
candidate, dependency, model artifact, or runtime is selected by this brief.
The current ME-15 decision remains rejected and classical Mind Eye stays the
only deployed behavior.

Run the deterministic preflight before looking for a candidate:

```sh
python3 -m vision.p1_candidate_criteria \
  --config vision/benchmarks/p1-candidate-criteria-v1.json \
  --repository-root .
```

It validates the frozen config and the checked-in benchmark, evidence, and
fixture-manifest SHA-256 values. Its successful output explicitly confirms that
it performed no candidate search or artifact download.

## Frozen machine-readable contract

- Criteria: `vision/benchmarks/p1-candidate-criteria-v1.json`
- Schema: `vision/benchmarks/p1-candidate-criteria-v1.schema.json`
- Validator: `vision/p1_candidate_criteria.py`
- Focused tests: `vision/tests/test_p1_candidate_criteria.py`

The validator fails closed when a required field, checksum, supported format,
or frozen value changes. It pins the semantic benchmark config and evidence,
plus the neutral fixture manifest, so a search cannot silently substitute a
different baseline.

## Candidate preflight

Before an artifact download or runtime install, a candidate must supply:

1. A publisher URL, immutable source revision, and weight-origin URL.
2. Separate approved source and weight licenses; source-code licensing alone is
   insufficient.
3. An available weight artifact with a lowercase 64-character SHA-256 that is
   verified before loading.
4. An ONNX (`.onnx`) export with an `onnxruntime` inference plan. No other
   export or runtime is within this frozen search scope.
5. An isolated optional runtime: zero packages and zero bytes may be added to
   the default image. An optional ARM64 package or sidecar is feasible only
   after Linux ARM64 install and inference evidence.

No training runs in CI. No artifact download occurs before this preflight is
approved. The default Docker image remains the pinned classical runtime.

## Evaluation and adoption

Only the generic taxonomy is in scope: `vegetation`,
`substrate_leaf_litter`, `wood_decor`, `glass_obstruction`, `water`,
`animal_candidate`, and required `unknown`. `semantic_label_presence` may
emit only those generic labels; `glass_obstruction_quality` may emit
`glass_obstruction` or abstain as `unknown`. Neither signal supports a
diagnosis, welfare/safety conclusion, species or individual identity claim.

Existing ME-15 per-signal gates remain unchanged: precision at least 0.90,
recall at least 0.80, false-alert rate at most 0.05, held-out calibration,
validation and test evidence, 250 ms latency, and 128 MiB peak memory. A
candidate must report day, night, transition, obstruction, and partial-shot
results. Partial shots remain separate and never update the full-frame
baseline; unknown scenes require abstention.

Holdouts retain the fixture pack's `grouped-contiguous-v1` enclosure, camera,
and contiguous-time strategy. Model-only inference uses a warmed isolated
child process and must meet median and p95 latency caps of 250 ms with peak
memory at most 128 MiB. End-to-end p95 and peak memory have the same caps.
Capture overlap is zero: model work must not overlap capture jobs.

Missing, corrupt, slow, or invalid model output must fall back to classical
behavior. A candidate is adopted only per signal, only when every applicable
gate wins, and remains disabled by default until an explicit future rollout.
