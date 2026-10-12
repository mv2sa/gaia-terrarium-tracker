# P1 final frozen benchmark report

## Decision

**Reject all three candidates.** Zero candidates passed the frozen preflight,
so no weights, runtime dependency, package, model configuration, prediction,
training run, or semantic inference entered this cycle. Classical Mind Eye
remains the default and fallback. Final state: **`evaluation cycle complete —
rejected/dormant`; explicitly not adopted.** No semantic rollout approval was
requested because no signal was eligible.

The final machine-readable record is
[`p1-frozen-benchmark-v1.json`](p1-frozen-benchmark-v1.json). Its canonical
evidence SHA-256 is
`0b2f3d827447604df7a91bf90781837eaea5fff837430a3bde0ab4516d2f4876`;
the committed JSON file SHA-256 is
`c9a72e46d5e7e3f758fc514270fffd1a21765a823151b65087d9eaf5182bb5a0`.

## Honest results

- Classical measurement coverage: **12/12 (1.0)** approved neutral fixtures.
- Quality-qualified frames: **0/12** because the bounded public fixtures are
  below the production resolution floor.
- Partial frames: **2**, reported separately; baseline updates from them:
  **0**.
- Semantic precision, recall, false-alert rate, calibration, latency, memory,
  and capture overlap: **`not_applicable_preflight_rejected`**, with `null`
  values rather than fabricated zeros, for both signals and every candidate.
- All six candidate/signal decisions: **`rejected_not_adopted`**, because the
  candidate failed preflight and inference was not permitted.
- Missing, corrupt, slow, and invalid-output evidence retains classical
  fallback through the existing tested semantic adapter.

## Preflight rejection gates

| Candidate | Failed gates |
| --- | --- |
| NVIDIA SegFormer-B0 | ARM64 runtime, confidence/unknown, I/O contract, opset, redistribution, resources, source license, taxonomy, weight license |
| Qualcomm DeepLabV3+ MobileNet | ARM64 runtime, checksum, confidence/unknown, I/O contract, opset, redistribution, resources, taxonomy, weight license |
| Kalray DeepLabV3+ MobileNetV2 | ARM64 runtime, confidence/unknown, I/O contract, opset, redistribution, resources, taxonomy, weight license |

The evidence preserves every pass/fail check and its prerequisite detail.
Optional ARM64 packaging remains barred until a candidate passes preflight and
has deployment-host Linux ARM64 installation, inference, p95 latency, and
`VmHWM` evidence.

## Dataset and freeze

The generated readiness pack is contract-only and contributes **zero**
adoption-eligible labels. The intake queue remains dormant and empty. Future
evaluation requires consented, provenance-bearing, keeper-reviewed real
validation and test data satisfying the frozen per-label, illumination,
capture-type, framing, condition, and grouped-contiguous holdout requirements.

Criteria and thresholds were frozen before evaluation. The final decision is
bound to the pre-decision evidence hash
`92b90e51cca4fcd8a90d3786858069ab802ba5580c49ed5735f9f2de614bc4a3`;
no post-result threshold change is recorded.

The live hash boundary covers immutable criteria/configuration/schemas,
preflight inventory, dataset evidence/manifests, no-op runtime evidence,
benchmark inputs/results, and decision records. Operations, readiness, model
card, project-ledger, and compatible implementation files may evolve without
changing this decision. Preserved decision-time hashes for those files are
provenance snapshots explicitly excluded from the decision-basis hash; live
behavioral checks still fail closed on any model, artifact, configuration, or
dependency adoption.

This evaluation cycle is complete with documented rejection. P1 model
adoption and the keeper-reviewed real-data gates are not complete. Semantic
runtime remains disabled, the ME-16 queue remains dormant, and classical CV
is unchanged. A future cycle must restart with a new candidate preflight and
real keeper-reviewed data. Separate keeper adoption approval applies only if
a future signal first passes every gate.

## Reproduce

```sh
python3 -m vision.p1_frozen_benchmark
python3 -m vision.p1_frozen_benchmark --render | sha256sum
```

Two renders must be byte-identical and match the committed JSON file hash.
