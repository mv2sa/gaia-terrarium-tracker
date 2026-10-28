# vision — timelapse stabilization and media quality

Python computer-vision code for default-on, keeper-disableable render-stage timelapse stabilization and local timelapse
quality. Read
[`docs/features/timelapse-stabilization-runtime.md`](../docs/features/timelapse-stabilization-runtime.md)
and [`docs/features/timelapse-stabilization-motion-admission.md`](../docs/features/timelapse-stabilization-motion-admission.md)
before changing admission, registration, or resampling.

## Scope

- **Active:** timelapse stabilization (`stabilization_*.py`, `timelapse_stabilization*.py`) and local
  timelapse quality (`timelapse_quality*.py`, `analysis_profile.py`).
- **Retired:** the Mind Eye learned CV runtime (release 2.2.0 / EX-01). Do not reintroduce analyzer
  state, resident identity inference, or sightings from CV; retirement does not authorize rewriting
  old analyzer records.
- **Implemented elsewhere:** deterministic Reports and optional bounded Gemini review belong to
  the application, not this package. Keeper AI's proposed frame-evidence CV branch is retired;
  application review does not restore resident inference here.

## Rules

- Vision output is an instrumentation signal, never an animal-health guarantee. Keep confidence and
  uncertainty explicit and hedged; see [`docs/safety-confidence.md`](../docs/safety-confidence.md).
- Never infer resident identity or welfare, and never merge vision output into keeper baselines.
- `vision/` is held to **100%** pytest coverage, including branches. Admission thresholds and motion
  gates are contracts: change them only with fresh qualification evidence, never to relabel a
  failure.
- Keep large fixtures and generated binaries out of the tree; use `vision/fixtures/` and
  `vision/tests/`.

## Checks

`npm run test:vision` runs the Python suite at 100% then the Node contract test. Focused:
`python3 -m pytest vision/tests/test_timelapse_stabilization.py -q`.
