"""Holdout-v2 iteration fixtures for TS00 algorithm iteration.

New-file-only lane. Builds 17 deterministic synthetic cases with analytically
known transforms and an independent overscanned world, plus a freeze manifest
for byte-level fingerprinting. Independent of any candidate geometry: imports
only NumPy/Pillow and the iteration catalog/motif modules.
"""

from __future__ import annotations

import hashlib
import json
import os
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from vision.tests import stabilization_iteration_catalog as _catalog
from vision.tests import stabilization_iteration_motifs as _motifs
from vision.tests.stabilization_iteration_catalog import (
    ITERATION_CATALOG,
    ITERATION_FREEZE_VERSION,
    iteration_case_catalog,
)

__all__ = [
    "iteration_case_catalog",
    "generate_iteration_case",
    "build_iteration_freeze_manifest",
    "verify_iteration_freeze_manifest",
]


def _overscan(w: int, h: int) -> tuple[int, int]:
    return _motifs.overscan_margin(w), _motifs.overscan_margin(h)


def _landmarks(w: int, h: int) -> list[list[float]]:
    xs = [0.25 * (w - 1), 0.50 * (w - 1), 0.75 * (w - 1)]
    ys = [0.25 * (h - 1), 0.50 * (h - 1), 0.75 * (h - 1)]
    return [[round(x, 2), round(y, 2)] for y in ys for x in xs]


def _apply_effect(arr: np.ndarray, effect: str | None, i: int, n: int, w: int, h: int) -> np.ndarray:
    """Applies a declared identity-confounder effect. Frame 0 is always exact."""
    if effect is None:
        return arr
    t = i / (n - 1)
    if effect == "exposure":
        factor = 1.0 + 0.18 * float(np.sin(2.0 * np.pi * t))
        return np.clip(arr.astype(np.float32) * factor, 0, 255).astype(np.uint8)
    if effect == "shadow":
        if i == 0:
            return arr
        im = Image.fromarray(arr)
        draw = ImageDraw.Draw(im, "RGBA")
        sx = int(0.10 * w + t * 0.80 * w)
        sy = int(0.50 * h)
        rx = max(20, int(0.22 * w))
        ry = max(16, int(0.28 * h))
        draw.ellipse([sx - rx, sy - ry, sx + rx, sy + ry], fill=(0, 0, 0, 95))
        return np.array(im, dtype=np.uint8)
    if effect == "foreground":
        if i == 0:
            return arr
        im = Image.fromarray(arr)
        draw = ImageDraw.Draw(im)
        fx = int(0.08 * w + t * 0.84 * w)
        fy = int(0.62 * h)
        bw = max(14, int(0.10 * w))
        bh = max(8, int(0.05 * h))
        draw.ellipse([fx - bw, fy - bh, fx + bw, fy + bh], fill=(70, 110, 80), outline=(40, 70, 50))
        return np.array(im, dtype=np.uint8)
    return arr


def _apply_noise(arr: np.ndarray, sigma: float, i: int, seed: int) -> np.ndarray:
    """Applies deterministic sensor noise. Frame 0 is always exact."""
    if sigma <= 0.0 or i == 0:
        return arr
    rng = np.random.RandomState(seed + i)
    noisy = arr.astype(np.float32) + rng.normal(0.0, sigma, arr.shape)
    return np.clip(noisy, 0, 255).astype(np.uint8)


def _normal_frames(conf: dict[str, Any], w: int, h: int, n: int) -> tuple[list[np.ndarray], list[np.ndarray], int, int]:
    mx, my = _overscan(w, h)
    world = _motifs.build_iteration_world(conf["motif"], w + 2 * mx, h + 2 * my)
    trans_pct = conf.get("trans_pct", (0.0, 0.0))
    max_tx = trans_pct[0] * w
    max_ty = trans_pct[1] * h
    max_rot = float(conf.get("rot_deg", 0.0))
    scale_max = float(conf.get("scale", 1.0))
    traj = conf.get("trajectory", "none")
    effect = conf.get("effect")
    sigma = float(conf.get("noise_sigma", 0.0))
    offset = np.array([[1.0, 0.0, float(mx)], [0.0, 1.0, float(my)], [0.0, 0.0, 1.0]], dtype=np.float64)

    frames: list[np.ndarray] = []
    truth: list[np.ndarray] = []
    for i in range(n):
        t = i / (n - 1)
        fx, fy, fr, fs = _motifs.trajectory_factors(traj, t)
        g_mat = _motifs.truth_matrix(w, h, fx * max_tx, fy * max_ty, fr * max_rot, 1.0 + fs * (scale_max - 1.0))
        truth.append(g_mat)
        m = offset @ np.linalg.inv(g_mat)
        data = _motifs._pixel_center_affine(m)
        img = world.transform((w, h), Image.Transform.AFFINE, data=data, resample=Image.Resampling.BILINEAR)
        arr = np.array(img, dtype=np.uint8)
        arr = _apply_effect(arr, effect, i, n, w, h)
        arr = _apply_noise(arr, sigma, i, 1234)
        frames.append(arr)
    return frames, truth, mx, my


def _unrelated_frames(w: int, h: int, n: int) -> tuple[list[np.ndarray], list[np.ndarray]]:
    cycle = ["shale_strata", "fern_fronds", "moss_grain", "copper_ore", "bamboo_screen"]
    frames: list[np.ndarray] = []
    truth: list[np.ndarray] = []
    for i in range(n):
        img = _motifs.build_iteration_world(cycle[i % len(cycle)], w, h)
        frames.append(np.array(img, dtype=np.uint8))
        truth.append(np.eye(3, dtype=np.float64))
    return frames, truth


def _dominant_frames(conf: dict[str, Any], w: int, h: int, n: int, mx: int, my: int) -> tuple[list[np.ndarray], list[np.ndarray], int, int]:
    """Dominant moving textured layer over a stationary textured rim.

    An independent rich-texture motif moves as one coherent layer covering
    >75% of the frame, over a stationary textured background. A stationary rim
    of the background stays visible for identifiability. Ground truth is the
    stationary background (identity); the case is expected to bypass.
    """
    identity = np.eye(3, dtype=np.float64)
    base = _motifs.build_iteration_world(conf["motif"], w, h)
    layer_motif = conf.get("layer_motif", "fern_fronds")
    layer_w = int(0.90 * w)
    layer_h = int(0.90 * h)
    layer = _motifs.build_iteration_world(layer_motif, layer_w + 2 * mx, layer_h + 2 * my)
    frames: list[np.ndarray] = []
    for i in range(n):
        t = i / (n - 1)
        ox = int(mx * (2.0 * t - 1.0))
        oy = int(my * (2.0 * t - 1.0))
        frame = base.copy()
        patch = layer.crop((mx, my, mx + layer_w, my + layer_h))
        frame.paste(patch, (int(0.05 * w) + ox, int(0.05 * h) + oy))
        frames.append(np.array(frame, dtype=np.uint8))
    truth = [identity.copy() for _ in range(n)]
    return frames, truth, mx, my


def _negative_frames(conf: dict[str, Any], w: int, h: int, n: int) -> tuple[list[np.ndarray], list[np.ndarray], int, int]:
    kind = conf.get("kind")
    identity = np.eye(3, dtype=np.float64)
    if kind == "unrelated":
        frames, truth = _unrelated_frames(w, h, n)
        return frames, truth, 0, 0
    if kind == "periodic":
        img = _motifs.build_iteration_world("periodic_lowdetail", w, h)
        base = np.array(img, dtype=np.uint8)
        return [base.copy() for _ in range(n)], [identity.copy() for _ in range(n)], 0, 0

    mx, my = _overscan(w, h)
    if kind == "dominant":
        return _dominant_frames(conf, w, h, n, mx, my)

    world = _motifs.build_iteration_world(conf["motif"], w + 2 * mx, h + 2 * my)
    crop = world.crop((mx, my, mx + w, my + h))
    frames = []
    for i in range(n):
        if kind == "reflection":
            frame = crop.copy()
            if i % 2 == 1:
                frame = frame.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        else:  # perspective
            if i == 0:
                frame = crop.copy()
            else:
                persp = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0004 * i, 0.0)
                frame = crop.transform((w, h), Image.Transform.PERSPECTIVE, data=persp, resample=Image.Resampling.BILINEAR)
        frames.append(np.array(frame, dtype=np.uint8))
    truth = [identity.copy() for _ in range(n)]
    return frames, truth, mx, my


def generate_iteration_case(case_id: str) -> dict[str, Any]:
    """Generates a deterministic holdout-v2 iteration case with ground truth."""
    if case_id not in ITERATION_CATALOG:
        raise KeyError(f"Unknown iteration case_id: {case_id}")
    conf = ITERATION_CATALOG[case_id]
    w = int(conf["width"])
    h = int(conf["height"])
    n = int(conf["frame_count"])

    if conf["family"] == "negative":
        frames, truth, mx, my = _negative_frames(conf, w, h, n)
    else:
        frames, truth, mx, my = _normal_frames(conf, w, h, n)

    landmarks = _landmarks(w, h)
    return {
        "id": case_id,
        "split": conf["split"],
        "family": conf["family"],
        "expected": conf["expected"],
        "frames": frames,
        "truth": truth,
        "landmarks": landmarks,
        "referencepoints": [[lx + mx, ly + my] for lx, ly in landmarks],
        "timestamps": [round(float(i), 3) for i in range(n)],
        "source_ids": [f"{case_id}_f{i:03d}" for i in range(n)],
        "width": w,
        "height": h,
        "description": conf["description"],
        "motif": conf["motif"],
        "trajectory": conf.get("trajectory", "none"),
        "overscan": [mx, my],
    }


def _frame_sha(frame: np.ndarray) -> str:
    """Streaming SHA-256 over a frame's memory view (no concatenation copy)."""
    h = hashlib.sha256()
    h.update(memoryview(np.ascontiguousarray(frame, dtype=np.uint8)))
    return h.hexdigest()


def _stream_sha(chunks: Any) -> str:
    h = hashlib.sha256()
    for chunk in chunks:
        h.update(chunk)
    return h.hexdigest()


def _truth_sha(truth: list[np.ndarray]) -> str:
    return _stream_sha(mat.astype(np.float64).tobytes() for mat in truth)


def _module_sha(path: str) -> str:
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def _module_fingerprints() -> dict[str, str]:
    here = os.path.dirname(os.path.abspath(__file__))
    return {
        "stabilization_iteration_fixtures.py": _module_sha(os.path.abspath(__file__)),
        "stabilization_iteration_catalog.py": _module_sha(os.path.abspath(_catalog.__file__)),
        "stabilization_iteration_motifs.py": _module_sha(os.path.abspath(_motifs.__file__)),
        "test_stabilization_iteration_fixtures.py": _module_sha(os.path.join(here, "test_stabilization_iteration_fixtures.py")),
        "test_stabilization_iteration_binding.py": _module_sha(os.path.join(here, "test_stabilization_iteration_binding.py")),
    }


def build_iteration_freeze_manifest() -> dict[str, Any]:
    """Builds the JSON-serializable freeze manifest over the 17 cases."""
    catalog = iteration_case_catalog()
    cases_meta: list[dict[str, Any]] = []
    for entry in catalog:
        case = generate_iteration_case(entry["id"])
        frame_shas = [_frame_sha(f) for f in case["frames"]]
        cases_meta.append({
            "id": entry["id"],
            "split": entry["split"],
            "family": entry["family"],
            "expected": entry["expected"],
            "width": entry["width"],
            "height": entry["height"],
            "frame_count": entry["frame_count"],
            "timestamps": case["timestamps"],
            "source_ids": case["source_ids"],
            "frame_sha256": frame_shas,
            "frame_aggregate_sha256": _stream_sha(s.encode("ascii") for s in frame_shas),
            "truth_sha256": _truth_sha(case["truth"]),
        })
    return {
        "version": ITERATION_FREEZE_VERSION,
        "catalog": catalog,
        "cases": cases_meta,
        "modules": _module_fingerprints(),
    }


def _compare_freeze_manifest(provided: dict[str, Any], fresh: dict[str, Any]) -> None:
    """Compares a provided manifest to a freshly built one; raises ValueError on drift."""
    if not isinstance(provided, dict):
        raise ValueError("freeze manifest must be a mapping")
    if provided.get("version") != fresh["version"]:
        raise ValueError("freeze manifest version drift")
    if provided.get("catalog") != fresh["catalog"]:
        raise ValueError("freeze manifest catalog drift")
    if provided.get("modules") != fresh["modules"]:
        raise ValueError("freeze manifest module drift")
    provided_cases = {c.get("id"): c for c in provided.get("cases", [])}
    fresh_cases = {c["id"]: c for c in fresh["cases"]}
    if set(provided_cases) != set(fresh_cases):
        raise ValueError("freeze manifest case-set drift")
    for cid, fresh_case in fresh_cases.items():
        provided_case = provided_cases[cid]
        if provided_case.get("frame_sha256") != fresh_case["frame_sha256"]:
            raise ValueError(f"freeze manifest frame drift for {cid}")
        if provided_case.get("frame_aggregate_sha256") != fresh_case["frame_aggregate_sha256"]:
            raise ValueError(f"freeze manifest frame aggregate drift for {cid}")
        if provided_case.get("truth_sha256") != fresh_case["truth_sha256"]:
            raise ValueError(f"freeze manifest truth drift for {cid}")
    if json.dumps(provided, sort_keys=True) != json.dumps(fresh, sort_keys=True):
        raise ValueError("freeze manifest canonical metadata drift")


def verify_iteration_freeze_manifest(manifest: dict[str, Any]) -> None:
    """Rebuilds the freeze manifest and raises ValueError if the provided one drifted."""
    _compare_freeze_manifest(manifest, build_iteration_freeze_manifest())
