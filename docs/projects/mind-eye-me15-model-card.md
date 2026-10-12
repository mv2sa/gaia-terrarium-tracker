# Mind Eye ME-15 semantic-segmentation model card

## Final adoption decision

**Reject all three candidates for both scoped signals; adopt no semantic model or signal.**
Final state: **`evaluation cycle complete — rejected/dormant`; explicitly not adopted.** The
2026-07-13 cycle completes the evaluation infrastructure and decision record; it does not
complete model adoption or the future real-data gates. No semantic rollout approval was requested
because no signal was eligible.

All three candidates failed the frozen preflight. Inference was therefore prohibited: zero
weights were downloaded, zero predictions were produced, and semantic precision, recall,
false-alert rate, calibration, latency, memory, and capture-overlap metrics are not applicable.
Classical Mind Eye remains unchanged and is the only adopted runtime. The semantic adapter stays
disabled by default, and the ME-16 reviewed-label queue remains dormant.

The authoritative machine-readable decision is the
[final frozen benchmark evidence](../../vision/benchmarks/p1-frozen-benchmark-v1.json), with its
human-readable [report](../../vision/benchmarks/p1-frozen-benchmark-v1.report.md). Its live,
fail-closed hash boundary contains only immutable decision inputs: frozen criteria and schemas,
candidate inventory, dataset evidence/manifests, no-op runtime evidence, benchmark
config/results, and the resulting candidate/signal decisions and absence records. This model
card, readiness and operations guidance, and the canonical project ledger are mutable reports,
not benchmark inputs. Their decision-time hashes may remain in evidence as explicitly non-gating
provenance snapshots; later report edits do not reseal or alter the frozen rejection.

## Per-candidate preflight decision

| Candidate | Failed frozen preflight gates | Decision |
| --- | --- | --- |
| `nvidia-segformer-b0-ade20k-onnx` | ARM64 host evidence, confidence/unknown, I/O contract, opset, redistribution, resources, source license, taxonomy, weight license | Rejected before inference |
| `qualcomm-deeplabv3-plus-mobilenet-v0573-onnx` | ARM64 host evidence, checksum, confidence/unknown, I/O contract, opset, redistribution, resources, taxonomy, weight license | Rejected before inference |
| `kalray-deeplabv3plus-mobilenetv2-voc2012-onnx` | ARM64 host evidence, confidence/unknown, I/O contract, opset, redistribution, resources, taxonomy, weight license | Rejected before inference |

The full pass/fail detail and publisher references are preserved in the hash-validated
[candidate inventory](../../vision/benchmarks/p1-candidate-preflight-v1.json). Passing preflight
would authorize evaluation only, never adoption.

## Per-candidate, per-signal decision

| Candidate | Signal | Adoption decision | Reason and metric status |
| --- | --- | --- | --- |
| NVIDIA SegFormer-B0 | `semantic_label_presence` | Reject; not adopted | Candidate failed preflight; inference prohibited; all semantic metrics N/A |
| NVIDIA SegFormer-B0 | `glass_obstruction_quality` | Reject; not adopted | Candidate failed preflight; inference prohibited; all semantic metrics N/A |
| Qualcomm DeepLabV3+ MobileNet | `semantic_label_presence` | Reject; not adopted | Candidate failed preflight; inference prohibited; all semantic metrics N/A |
| Qualcomm DeepLabV3+ MobileNet | `glass_obstruction_quality` | Reject; not adopted | Candidate failed preflight; inference prohibited; all semantic metrics N/A |
| Kalray DeepLabV3+ MobileNetV2 | `semantic_label_presence` | Reject; not adopted | Candidate failed preflight; inference prohibited; all semantic metrics N/A |
| Kalray DeepLabV3+ MobileNetV2 | `glass_obstruction_quality` | Reject; not adopted | Candidate failed preflight; inference prohibited; all semantic metrics N/A |

The machine-readable record repeats each candidate's exact failed gates on both signal decisions.
No zero-valued metric is substituted for missing inference evidence.

## Frozen gates and unchanged behavior

The frozen gates remain unchanged. Each signal requires at least 0.90 precision, at least 0.80
recall, at most 0.05 false-alert rate, calibrated validation and test results, deployment-host
latency no greater than 250 ms, and peak memory no greater than 128 MiB.
`semantic_label_presence` additionally requires partial-shot robustness. Unknown-scene
abstention, grouped-contiguous holdouts, and missing/corrupt/slow/invalid-output fallback remain
mandatory.

The approved neutral fixture pack still provides deterministic classical evidence: all 12
fixtures decode and receive scene measurements. None qualify for full-frame baseline learning
because their bounded public resolution is below the production floor. Partial fixtures remain
separate and never update the full-frame baseline. These classical results are not semantic
classifier results and cannot satisfy semantic adoption gates.

The default-off adapter retains classical fallback for a disabled, missing, corrupt, slow, or
invalid model. No accepted model configuration, model artifact, optional runtime package, or
dependency was added to the default image.

## Dataset status and future prerequisites

The dataset-readiness tooling deliverable is complete, but the real keeper-reviewed adoption-data
gate is not complete. The generated readiness pack validates privacy, geometry, split, queue, and
hash contracts only. It contributes zero adoption-eligible labels and makes no claim of consented
operational frames or keeper review.

Before any future candidate/signal pair can enter frozen semantic evaluation:

1. the candidate must pass every unchanged preflight prerequisite, including separate artifact
   terms, a full SHA-256, exact ONNX contract and opset, honest generic taxonomy mapping, and
   plausible ARM64 host resource evidence;
2. that candidate/signal pair must be explicitly approved for evaluation;
3. consented, provenance-bearing, keeper-reviewed real validation and test data must satisfy the
   frozen coverage and grouped-contiguous holdout requirements; and
4. held-out semantic and deployment-host results must pass every applicable frozen gate.

Only after a future signal passes every preflight, data, semantic, deployment, privacy, license,
resource, welfare, UX, and design gate may separate keeper adoption approval be requested. Until
that future evidence exists, the ME-16 queue remains
`dormant_zero_approved_candidate_signals`, semantic runtime remains disabled, and classical CV
remains unchanged.

## Conditional integration disposition

P1 integration is not applicable to this rejected cycle. The deterministic conditional-integration
evidence records zero accepted candidates, signals, semantic configurations, artifacts, and
reviewed-label candidate/signal pairs. It confirms that default Docker, requirements, environment,
and the status-only reviewed-label UI remain unchanged. This decision does not authorize model
controls, artifact registration, dependencies, configuration, or UI activation.

A future cycle must begin again with the frozen preflight and real keeper-data criteria; dormant
code must not be toggled as a substitute for those gates.

## Final closure review

The full repository, vision, frontend, browser, design, lint, ratchet, sensor, native amd64 image,
classical import/CLI, disabled-model, app-shell, and MTU gates passed at closure. A2-12.1 later
replaced the Dockerfile while preserving the pinned classical requirements and refreshed the
no-op/frozen evidence hashes. A2-12.1 re-established Linux ARM64 release-container evidence with
a no-cache native build and runtime identity proof at `d033838`; A2-12.3 remains the separate
release-attestation workflow. This does not change the rejection/dormancy decision, and no rejected
candidate receives ARM64 feasibility credit.

Privacy and license review found no adoption evidence to approve: no operational source frame,
weight, model artifact, or unresolved candidate license entered the repository. Hash-chain
validators reproduced every criteria, preflight, dataset, no-op runtime, frozen decision, schema,
queue, and conditional-integration binding. The seven-persona review found no blocker to
rejection/dormancy and no basis for semantic adoption.

## Deterministic validation

Run these commands offline; they perform no download, runtime construction, or inference:

```sh
python3 -m vision.p1_candidate_preflight
python3 -m vision.p1_dataset_readiness
python3 -m vision.p1_isolated_runtime
python3 -m vision.p1_frozen_benchmark
node scripts/validate-p1-conditional-integration.js
python3 -m vision.p1_frozen_benchmark --render | sha256sum
```

Two renders must be byte-identical. The validator checks immutable input hashes, the pre-decision
evidence hash, the final canonical evidence hash, all six rejection decisions, empty acceptance
lists, the disabled semantic default, dormant ME-16 queue, and unchanged classical image
dependencies. Mutable report bytes are deliberately outside that gate.
