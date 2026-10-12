# Mind Eye P1 candidate preflight research

## Decision

**Zero of three researched candidates passed preflight.** No model may be
downloaded or benchmarked. Classical Mind Eye remains the only deployed
behavior, and no dependency or byte was added to the default image.

The deterministic record is the
[candidate inventory](../../vision/benchmarks/p1-candidate-preflight-v1.json).
Validate it offline against the frozen criteria:

```sh
python3 -m vision.p1_candidate_preflight
```

The inventory hash is
`b3d2e68066fc00fb91d07624663be1ed11136daba2b46c8ecfeb672ec8575472`.
The validator recomputes that hash and the frozen-criteria SHA-256. The
research used metadata, model cards, source, licenses, and LFS pointers only;
it downloaded no model artifact.

## Results

| Candidate | Useful evidence | Blocking result |
| --- | --- | --- |
| NVIDIA SegFormer-B0 ADE20K ONNX | Publisher-hosted 15.2 MB ONNX and full LFS SHA-256; broadest taxonomy | Non-commercial model license; opset and exact ONNX contract unpublished; no wood-decor class, calibrated unknown, or ARM64 CPU resource proof |
| Qualcomm DeepLabV3+ MobileNet v0.57.3 | Publisher ONNX export and exact AIMET checkpoint origin | No published archive SHA-256/opset or separate weight license; VOC taxonomy is too narrow; published NPU memory can exceed 128 MiB and is not ARM64 CPU evidence |
| Kalray DeepLabV3+ MobileNetV2 VOC2012 | Immutable 8.44 MB ONNX and full LFS SHA-256 | Upstream checkpoint license, opset, and exact I/O contract are unverified; VOC taxonomy and unknown behavior are insufficient; no host resource proof |

The prior Torchvision DeepLabV3-MobileNetV3 candidate also remains rejected:
its BSD source license does not separately license weights, and the publisher
does not supply an approved ONNX artifact or generic taxonomy mapping.

## Authoritative evidence

- NVIDIA's immutable [model revision][nvidia-revision] publishes the ONNX
  artifact and SHA-256. Its [model card][nvidia-card] identifies ADE20K and
  links the [SegFormer license][nvidia-license], which limits use to
  non-commercial research/evaluation. The pinned
  [config][nvidia-config] exposes all 150 labels and the
  [preprocessor][nvidia-preprocessor] fixes resize and normalization.
- Qualcomm's immutable [v0.57.3 source][qualcomm-source] names the original
  AIMET checkpoint. Its [model card][qualcomm-card] publishes the ONNX URL,
  VOC2012 scope, model size, and NPU measurements, while
  [release metadata][qualcomm-assets] supplies runtime/tool versions but no
  SHA-256 or opset. The repository's [artifact-license pointer][qualcomm-license]
  points to implementation code, not separate weight terms.
- Kalray's immutable [repository metadata][kalray-revision] supplies the ONNX
  SHA-256. Its [model card][kalray-card] declares conversion from Google's
  named VOC2012 checkpoint but does not identify separate upstream weight
  terms or the exact ONNX contract/opset.
- PyPI publishes a checksummed
  [ONNX Runtime 1.25.0 Linux AArch64 wheel][ort-pypi], so an isolated runtime
  is technically packageable. This does not substitute for required
  deployment-host installation, inference, p95 latency, and `VmHWM` evidence.

[nvidia-revision]: https://huggingface.co/api/models/nvidia/segformer-b0-finetuned-ade-512-512/revision/6700676d80f989a1e7096fd6d89e88e9b9ca61ce?blobs=true
[nvidia-card]: https://huggingface.co/nvidia/segformer-b0-finetuned-ade-512-512/raw/6700676d80f989a1e7096fd6d89e88e9b9ca61ce/README.md
[nvidia-license]: https://github.com/NVlabs/SegFormer/blob/65fa8cfa9b52b6ee7e8897a98705abf8570f9e32/LICENSE
[nvidia-config]: https://huggingface.co/nvidia/segformer-b0-finetuned-ade-512-512/raw/6700676d80f989a1e7096fd6d89e88e9b9ca61ce/config.json
[nvidia-preprocessor]: https://huggingface.co/nvidia/segformer-b0-finetuned-ade-512-512/raw/6700676d80f989a1e7096fd6d89e88e9b9ca61ce/preprocessor_config.json
[qualcomm-source]: https://github.com/qualcomm/ai-hub-models/blob/af39eb56dfa496ff28304f551a2b8c9b4dc3e0bb/src/qai_hub_models/models/deeplabv3_plus_mobilenet/model.py
[qualcomm-card]: https://huggingface.co/qualcomm/DeepLabV3-Plus-MobileNet/raw/19dba59a7fb779b407ca7b55511635b8267870d9/README.md
[qualcomm-assets]: https://huggingface.co/qualcomm/DeepLabV3-Plus-MobileNet/raw/19dba59a7fb779b407ca7b55511635b8267870d9/release_assets.json
[qualcomm-license]: https://huggingface.co/qualcomm/DeepLabV3-Plus-MobileNet/raw/19dba59a7fb779b407ca7b55511635b8267870d9/LICENSE
[kalray-revision]: https://huggingface.co/api/models/Kalray/deeplabv3plus-mobilenetv2/revision/38a15d7ce9e1bbbee8d1d036cf5f311586098820?blobs=true
[kalray-card]: https://huggingface.co/Kalray/deeplabv3plus-mobilenetv2/raw/38a15d7ce9e1bbbee8d1d036cf5f311586098820/README.md
[ort-pypi]: https://pypi.org/pypi/onnxruntime/1.25.0/json

## Taxonomy and confidence assessment

SegFormer is the only researched taxonomy with explicit classes for animals,
plants, water, glass, and earth-like surfaces. It still has no honest
`wood_decor` or leaf-litter class, and its `glass`/`windowpane` classes cannot
establish fog, condensation, reflection, or obstruction quality. Mapping these
concepts would overstate evidence. Both DeepLab candidates use 21 VOC classes:
they can suggest a generic animal or potted plant, but background conflates all
other Mind Eye concepts.

None supplies calibrated Mind Eye confidence or a true `unknown` class.
Softmax scores are not calibrated probabilities. Any future candidate needs
held-out confidence bins, expected calibration error, and an abstention
threshold before unknown behavior can pass.

## Runtime and redistribution

The only permissible future plan remains an isolated optional ARM64 package or
sidecar using ONNX Runtime CPU. It must add zero packages and zero bytes to the
classical image. Artifact size alone is not resource evidence: model-only and
end-to-end p95 must be at most 250 ms, and isolated-process `VmHWM` at most
128 MiB, on the deployment host without capture overlap.

Redistribution remains fail-closed. A source-code license never licenses model
weights by inference. SegFormer is expressly non-commercial; Qualcomm points
to an implementation license; Kalray does not establish the original Google
checkpoint's separate terms. Those failures are independently blocking even
if all technical evidence later passes.

## Unblock conditions

A candidate can be reconsidered only when the publisher supplies all missing
immutable evidence: separately applicable weight terms, full SHA-256 before
download, ONNX opset and exact tensor contract, an honest complete generic
mapping with abstention, and plausible ARM64 CPU resource evidence. Only then
may a checksum-verified artifact be downloaded for the frozen held-out
benchmark. Passing preflight would authorize evaluation, not adoption.
