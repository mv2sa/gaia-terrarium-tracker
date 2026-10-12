# P1 isolated-runtime no-op report

**Cycle:** 2026-07-13
**Result:** `not_applicable_no_approved_candidate`

No isolated runtime was constructed, packaged, configured, or populated with
weights. The frozen preflight inventory contains three candidates and zero
preflight passes, so each was barred before packaging:

- `nvidia-segformer-b0-ade20k-onnx`: ARM64 deployment proof, calibrated
  unknown handling, exact I/O contract and opset, redistribution, resource
  proof, source/weight licensing, and complete generic taxonomy are missing or
  rejected.
- `qualcomm-deeplabv3-plus-mobilenet-v0573-onnx`: ARM64 deployment proof,
  checksum, calibrated unknown handling, exact I/O contract and opset,
  redistribution, resource proof, taxonomy, and separate weight licensing are
  missing.
- `kalray-deeplabv3plus-mobilenetv2-voc2012-onnx`: ARM64 deployment proof,
  calibrated unknown handling, exact I/O contract and opset, redistribution,
  resource proof, taxonomy, and separate weight licensing are missing.

The authoritative machine-readable evidence is
[`p1-isolated-runtime-v1.json`](p1-isolated-runtime-v1.json). It pins the
frozen criteria, preflight inventory, Dockerfile, and classical vision
requirements by SHA-256. It records no accepted candidates, artifacts, or
configurations; default semantic configuration is disabled; and missing,
corrupt, slow, and invalid model outcomes fall back to classical processing.

Validate without downloads, dependency installation, or runtime construction:

```sh
python3 -m vision.p1_isolated_runtime
```
