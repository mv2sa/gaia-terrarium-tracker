---
applyTo: "vision/**/*.py,sensors/**/*.py,scripts/**/*.py,vision/requirements*.txt,sensors/requirements*.txt"
---

# Python instructions

- Keep filesystem paths, clocks, hardware adapters, and optional models injectable where behavior
  requires isolation.
- Vision logic reports measurements and ranked hypotheses, never diagnoses from color or motion.
  It must fail closed on malformed input and missing optional models.
- Sensor identity is `(terrarium, label)`; channel is transport configuration, not history or
  calibration identity.
- Preserve decimal values, timestamps, malformed lines, and unrelated JSONL fields.
- Add pytest coverage for every changed branch. Vision enforces 100% branch coverage; sensor tests
  run with `PYTHONPATH=.` and `TERRARIUM_SENSORS_DIR` set to a writable temporary directory.
- Ruff is blocking. Pin runtime dependencies deliberately and use the same requirements in local,
  CI, and container environments.
