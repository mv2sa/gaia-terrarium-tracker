"""Fresh release admission v4 fixtures for whole-scene stabilization qualification.

Generates 12 deterministic synthetic admission cases with exact analytical
ground-truth transforms, landmarks, timestamps, and procedural visual motifs:

* positives that admit one whole-scene similarity transform (including a camera
  motion plus an independently shifting localized foreground);
* negatives where only localized motion occurs, where a dominant foreground
  moves over a visible weak stationary rim, where two separated layers compete,
  or where a stationary geometry is overlaid by a localized shadow;
* explicit identity static/exposure controls.

The ground-truth convention matches the existing pipeline exactly: a reference
pixel centre maps to a source pixel centre through G_i, and Pillow AFFINE data is
the half-pixel conjugate H(+0.5) @ M @ H(-0.5). Positives render from an
overscanned world (no padding or wrap), with explicit visible-frame perimeter
contrast so known content is never cropped out of the reference frame.
Independent from candidate geometry helpers, candidate motion admission, and the
v1/v2/v3 fixture worlds.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from vision.tests import (
    stabilization_admission_v4_catalog as _catalog,
    stabilization_admission_v4_motifs as _motifs,
)
from vision.tests.stabilization_admission_v4_catalog import (
    ADMISSION_V4_CATALOG,
    ADMISSION_V4_FREEZE_VERSION,
    admission_v4_catalog,
)
from vision.tests.stabilization_admission_v4_motifs import (
    build_admission_v4_world,
)

__all__ = [
    "ADMISSION_V4_CATALOG",
    "ADMISSION_V4_FREEZE_VERSION",
    "admission_v4_catalog",
    "admission_v4_overscan_margin",
    "admission_v4_trajectory_factors",
    "admission_v4_truth_matrix",
    "build_admission_v4_freeze_manifest",
    "build_admission_v4_world",
    "generate_admission_v4_case",
    "verify_admission_v4_freeze_manifest",
]

_PATCH_PAD = 20
_LANDMARK_FRACTIONS = (0.25, 0.50, 0.75)


# --- Geometric & Transform Helpers ---


def admission_v4_overscan_margin(size: int) -> int:
    """Bounded overscan margin for rendering transformed positive frames."""
    return max(16, int(0.03 * size) + 8)


def admission_v4_trajectory_factors(name: str, t: float) -> tuple[float, float, float, float]:
    """Returns normalized (tx, ty, rot, scale) factors with value 0 at t=0."""
    if name == "linear":
        return (t, t, t, t)
    if name == "smooth_drift":
        s = t * t * (3.0 - 2.0 * t)
        return (s, s, s, s)
    if name == "wobble":
        s = math.sin(math.pi * t)
        return (s, s, s, s)
    if name == "spiral_drift":
        r = t
        th = 2.0 * math.pi * t
        return (r * math.cos(th), r * math.sin(th), r, r)
    return (0.0, 0.0, 0.0, 0.0)


def admission_v4_truth_matrix(
    w: int, h: int, tx: float, ty: float, rot_deg: float, scale: float
) -> np.ndarray:
    """Reference pixel-centre -> source pixel-centre affine transform G_i.

    Rotation and scale are centred on the declared image pixel centre
    ((w-1)/2, (h-1)/2), then translation is applied.
    """
    cx = (w - 1) / 2.0
    cy = (h - 1) / 2.0
    rad = math.radians(rot_deg)
    c = math.cos(rad)
    s = math.sin(rad)
    s_mat = np.array(
        [[scale, 0.0, cx * (1.0 - scale)], [0.0, scale, cy * (1.0 - scale)], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    r_mat = np.array(
        [[c, -s, cx - c * cx + s * cy], [s, c, cy - s * cx - c * cy], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    t_mat = np.array(
        [[1.0, 0.0, tx], [0.0, 1.0, ty], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    return t_mat @ r_mat @ s_mat


def _pixel_center_affine(m: np.ndarray) -> tuple[float, float, float, float, float, float]:
    """Converts an index-space (pixel-centre) affine to Pillow AFFINE data.

    Conjugates by half-pixel shift: H(+0.5) @ m @ H(-0.5).
    """
    a = float(m[0, 0])
    b = float(m[0, 1])
    c = float(m[0, 2])
    d = float(m[1, 0])
    e = float(m[1, 1])
    f = float(m[1, 2])
    return (
        a,
        b,
        c - 0.5 * a - 0.5 * b + 0.5,
        d,
        e,
        f - 0.5 * d - 0.5 * e + 0.5,
    )


def _offset(mx: int, my: int) -> np.ndarray:
    return np.array(
        [[1.0, 0.0, float(mx)], [0.0, 1.0, float(my)], [0.0, 0.0, 1.0]], dtype=np.float64
    )


def _apply_noise(arr: np.ndarray, sigma: float, i: int, seed: int) -> np.ndarray:
    """Applies sensor noise if sigma > 0. Frame 0 is always clean."""
    if sigma <= 0.0 or i == 0:
        return arr
    rng = np.random.RandomState(seed + i)
    noisy = arr.astype(np.float32) + rng.normal(0.0, sigma, arr.shape)
    return np.clip(noisy, 0, 255).astype(np.uint8)


def _landmarks(w: int, h: int) -> list[list[float]]:
    xs = [f * (w - 1) for f in _LANDMARK_FRACTIONS]
    ys = [f * (h - 1) for f in _LANDMARK_FRACTIONS]
    return [[round(x, 2), round(y, 2)] for y in ys for x in xs]


def _patch(motif: str, pw: int, ph: int) -> Image.Image:
    src = build_admission_v4_world(motif, pw + 2 * _PATCH_PAD, ph + 2 * _PATCH_PAD)
    return src.crop((_PATCH_PAD, _PATCH_PAD, _PATCH_PAD + pw, _PATCH_PAD + ph))


def _frame_to_array(img: Image.Image) -> np.ndarray:
    return np.array(img.convert("RGB"), dtype=np.uint8)


# --- Case Generators ---


def _generate_positive_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int, dict[str, Any]]:
    """Pure whole-scene camera motion rendered from an overscanned world."""
    mx = admission_v4_overscan_margin(w)
    my = admission_v4_overscan_margin(h)
    world = build_admission_v4_world(conf["motif"], w + 2 * mx, h + 2 * my, (mx, my, w, h))

    max_tx = float(conf["trans_px"][0])
    max_ty = float(conf["trans_px"][1])
    max_rot = float(conf["rot_deg"])
    scale_max = float(conf["scale"])
    traj = conf["trajectory"]
    offset = _offset(mx, my)

    frames: list[np.ndarray] = []
    truth: list[np.ndarray] = []
    for i in range(n):
        t = i / float(n - 1) if n > 1 else 0.0
        fx, fy, fr, fs = admission_v4_trajectory_factors(traj, t)
        g_mat = admission_v4_truth_matrix(
            w, h, fx * max_tx, fy * max_ty, fr * max_rot, 1.0 + fs * (scale_max - 1.0)
        )
        truth.append(g_mat)
        m = offset @ np.linalg.inv(g_mat)
        img = world.transform(
            (w, h), Image.Transform.AFFINE, data=_pixel_center_affine(m),
            resample=Image.Resampling.BILINEAR,
        )
        frames.append(_frame_to_array(img))
    return frames, truth, mx, my, {}


def _generate_camera_local_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int, dict[str, Any]]:
    """Whole-scene camera motion composed with an independently moving localized foreground.

    A stationary world and a fixed foreground crop are composed first, then the
    known camera transform is rendered globally. The declared foreground
    footprint stays off the nine reference landmarks across every frame.
    """
    mx = admission_v4_overscan_margin(w)
    my = admission_v4_overscan_margin(h)
    world_w = w + 2 * mx
    world_h = h + 2 * my
    background = build_admission_v4_world(conf["background_motif"], world_w, world_h, (mx, my, w, h))

    x0f, y0f, x1f, y1f = conf["foreground_rect"]
    wx0 = int(round(x0f * world_w))
    wy0 = int(round(y0f * world_h))
    wx1 = int(round(x1f * world_w))
    wy1 = int(round(y1f * world_h))
    pw = wx1 - wx0
    ph = wy1 - wy0
    patch = _patch(conf["foreground_motif"], pw, ph)

    fdx = float(conf["foreground_motion_px"][0])
    fdy = float(conf["foreground_motion_px"][1])
    max_tx = float(conf["trans_px"][0])
    max_ty = float(conf["trans_px"][1])
    max_rot = float(conf["rot_deg"])
    scale_max = float(conf["scale"])
    traj = conf["trajectory"]
    offset = _offset(mx, my)

    frames: list[np.ndarray] = []
    truth: list[np.ndarray] = []
    footprints: list[list[float]] = []
    for i in range(n):
        t = i / float(n - 1) if n > 1 else 0.0
        fx, fy, fr, fs = admission_v4_trajectory_factors(traj, t)
        g_mat = admission_v4_truth_matrix(
            w, h, fx * max_tx, fy * max_ty, fr * max_rot, 1.0 + fs * (scale_max - 1.0)
        )
        truth.append(g_mat)

        composite = background.copy()
        sx = int(round(t * fdx))
        sy = int(round(t * fdy))
        composite.paste(patch, (wx0 + sx, wy0 + sy))
        m = offset @ np.linalg.inv(g_mat)
        img = composite.transform(
            (w, h), Image.Transform.AFFINE, data=_pixel_center_affine(m),
            resample=Image.Resampling.BILINEAR,
        )
        frames.append(_frame_to_array(img))

        # The render maps a reference pixel to the world as
        #   world = margin + inv(G) @ reference,
        # so the reference-frame footprint of a world rectangle is
        #   reference = G @ (world - margin)   (the proper inverse mapping).
        ref_corners = []
        for cx, cy in (
            (wx0 + sx, wy0 + sy),
            (wx0 + sx + pw, wy0 + sy),
            (wx0 + sx, wy0 + sy + ph),
            (wx0 + sx + pw, wy0 + sy + ph),
        ):
            p = g_mat @ np.array([float(cx - mx), float(cy - my), 1.0])
            ref_corners.append((p[0], p[1]))
        xs = [c[0] for c in ref_corners]
        ys = [c[1] for c in ref_corners]
        footprints.append([min(xs), min(ys), max(xs), max(ys)])

    # Truthful reference-frame coverage of the foreground, clipped to the frame.
    # Frame 0 is the reference frame; later frames extend past the right edge and
    # are clipped. Exposed so callers never rely on a hand-written area claim.
    fx0 = max(0.0, footprints[0][0])
    fy0 = max(0.0, footprints[0][1])
    fx1 = min(float(w), footprints[0][2])
    fy1 = min(float(h), footprints[0][3])
    coverage = round(((fx1 - fx0) * (fy1 - fy0)) / float(w * h), 6)

    return frames, truth, mx, my, {
        "foreground_footprints": footprints,
        "foreground_reference_coverage": coverage,
    }


def _generate_localized_negative_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int, dict[str, Any]]:
    """Stationary camera with an ordinary localized foreground band that shifts modestly."""
    identity = np.eye(3, dtype=np.float64)
    base = build_admission_v4_world(conf["background_motif"], w, h)

    x0f, y0f, x1f, y1f = conf["foreground_rect"]
    px0 = int(round(x0f * w))
    py0 = int(round(y0f * h))
    px1 = int(round(x1f * w))
    py1 = int(round(y1f * h))
    pw = px1 - px0
    ph = py1 - py0
    patch = _patch(conf["foreground_motif"], pw, ph)

    max_mx = float(conf["motion_px"][0])
    max_my = float(conf["motion_px"][1])

    frames: list[np.ndarray] = []
    for i in range(n):
        t = i / float(n - 1) if n > 1 else 0.0
        sx = int(round(t * max_mx))
        sy = int(round(t * max_my))
        frame = base.copy()
        frame.paste(patch, (px0 + sx, py0 + sy))
        frames.append(_frame_to_array(frame))

    truth = [identity.copy() for _ in range(n)]
    return frames, truth, 0, 0, {}


def _generate_dominant_negative_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int, dict[str, Any]]:
    """Dominant foreground moving over a physically visible weak stationary rim."""
    identity = np.eye(3, dtype=np.float64)
    base = build_admission_v4_world(conf["background_motif"], w, h)
    rim_x, rim_y = float(conf["rim_fractions"][0]), float(conf["rim_fractions"][1])
    bx = int(round(rim_x * w))
    by = int(round(rim_y * h))
    pw = w - 2 * bx
    ph = h - 2 * by
    patch = _patch(conf["foreground_motif"], pw, ph)

    max_mx = float(conf["motion_px"][0])
    max_my = float(conf["motion_px"][1])

    frames: list[np.ndarray] = []
    for i in range(n):
        t = i / float(n - 1) if n > 1 else 0.0
        sx = int(round(t * max_mx))
        sy = int(round(t * max_my))
        frame = base.copy()
        frame.paste(patch, (bx + sx, by + sy))
        frames.append(_frame_to_array(frame))

    truth = [identity.copy() for _ in range(n)]
    return frames, truth, 0, 0, {}


def _generate_two_layer_negative_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int, dict[str, Any]]:
    """Two spatially separated coherent foreground layers with distinct motions."""
    identity = np.eye(3, dtype=np.float64)
    base = build_admission_v4_world(conf["background_motif"], w, h)

    ax0f, ay0f, ax1f, ay1f = conf["rect_a"]
    bx0f, by0f, bx1f, by1f = conf["rect_b"]
    aw = int(round(ax1f * w)) - int(round(ax0f * w))
    ah = int(round(ay1f * h)) - int(round(ay0f * h))
    bw = int(round(bx1f * w)) - int(round(bx0f * w))
    bh = int(round(by1f * h)) - int(round(by0f * h))
    patch_a = _patch(conf["foreground_motif_a"], aw, ah)
    patch_b = _patch(conf["foreground_motif_b"], bw, bh)
    ax0 = int(round(ax0f * w))
    ay0 = int(round(ay0f * h))
    bx0 = int(round(bx0f * w))
    by0 = int(round(by0f * h))

    max_ax = float(conf["motion_a"][0])
    max_ay = float(conf["motion_a"][1])
    max_bx = float(conf["motion_b"][0])
    max_by = float(conf["motion_b"][1])

    frames: list[np.ndarray] = []
    for i in range(n):
        t = i / float(n - 1) if n > 1 else 0.0
        frame = base.copy()
        frame.paste(patch_a, (ax0 + int(round(t * max_ax)), ay0 + int(round(t * max_ay))))
        frame.paste(patch_b, (bx0 + int(round(t * max_bx)), by0 + int(round(t * max_by))))
        frames.append(_frame_to_array(frame))

    truth = [identity.copy() for _ in range(n)]
    return frames, truth, 0, 0, {}


def _generate_static_overlay_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int, dict[str, Any]]:
    """Static camera with shadow, exposure drift, or no change at all (geometry unchanged)."""
    identity = np.eye(3, dtype=np.float64)
    base = build_admission_v4_world(conf["motif"], w, h)
    base_arr = _frame_to_array(base)
    effect = conf.get("effect", "static")

    frames: list[np.ndarray] = []
    for i in range(n):
        if i == 0:
            frames.append(base_arr.copy())
            continue
        t = i / float(n - 1) if n > 1 else 0.0
        if effect == "exposure":
            factor = 1.0 + 0.16 * math.sin(2.0 * math.pi * t)
            arr = np.clip(base_arr.astype(np.float32) * factor, 0, 255).astype(np.uint8)
            frames.append(arr)
        elif effect == "shadow":
            im = base.copy()
            draw = ImageDraw.Draw(im, "RGBA")
            sx = int(0.28 * w + t * 0.22 * w)
            sy = int(0.50 * h + 0.05 * h * math.sin(2.0 * math.pi * t))
            rx = max(24, int(0.10 * w))
            ry = max(20, int(0.12 * h))
            draw.ellipse([sx - rx, sy - ry, sx + rx, sy + ry], fill=(0, 0, 0, 110))
            frames.append(_frame_to_array(im))
        else:
            frames.append(base_arr.copy())

    truth = [identity.copy() for _ in range(n)]
    return frames, truth, 0, 0, {}


_GENERATORS: dict[str, Any] = {
    "positive": _generate_positive_frames,
    "camera_local": _generate_camera_local_frames,
    "localized_negative": _generate_localized_negative_frames,
    "dominant_negative": _generate_dominant_negative_frames,
    "two_layer_negative": _generate_two_layer_negative_frames,
    "static_overlay": _generate_static_overlay_frames,
}


def generate_admission_v4_case(case_id: str) -> dict[str, Any]:
    """Generates a deterministic admission v4 case dictionary with ground truth."""
    if case_id not in ADMISSION_V4_CATALOG:
        raise KeyError(f"Unknown admission v4 case_id: {case_id}")

    conf = ADMISSION_V4_CATALOG[case_id]
    w = int(conf["width"])
    h = int(conf["height"])
    n = int(conf["frame_count"])

    frames, truth, mx, my, extra = _GENERATORS[conf["kind"]](conf, w, h, n)
    landmarks = _landmarks(w, h)

    case: dict[str, Any] = {
        "id": case_id,
        "split": conf["split"],
        "family": conf["family"],
        "expected": conf["expected"],
        "kind": conf["kind"],
        "frames": frames,
        "truth": truth,
        "landmarks": landmarks,
        "referencepoints": [[lx + mx, ly + my] for lx, ly in landmarks],
        "timestamps": [round(float(i), 3) for i in range(n)],
        "source_ids": [f"{case_id}_f{i:03d}" for i in range(n)],
        "width": w,
        "height": h,
        "dtype": "uint8",
        "description": conf["description"],
        "overscan": [mx, my],
    }
    case.update(extra)
    return case


# --- Freeze Manifest Helpers ---


def _frame_sha(frame: np.ndarray) -> str:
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


def _truth_lists(truth: list[np.ndarray]) -> list[list[list[float]]]:
    return [[[round(float(v), 12) for v in row] for row in mat.tolist()] for mat in truth]


def _module_sha(path: str) -> str:
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def _module_fingerprints() -> dict[str, str]:
    here = os.path.dirname(os.path.abspath(__file__))
    return {
        "stabilization_admission_v4_catalog.py": _module_sha(os.path.abspath(_catalog.__file__)),
        "stabilization_admission_v4_motifs.py": _module_sha(os.path.abspath(_motifs.__file__)),
        "stabilization_admission_v4_fixtures.py": _module_sha(os.path.abspath(__file__)),
        "stabilization_admission_v4_test_helpers.py": _module_sha(
            os.path.join(here, "stabilization_admission_v4_test_helpers.py")
        ),
        "test_stabilization_admission_v4_fixtures.py": _module_sha(
            os.path.join(here, "test_stabilization_admission_v4_fixtures.py")
        ),
    }


def build_admission_v4_freeze_manifest() -> dict[str, Any]:
    """Builds the canonical JSON-serializable freeze manifest over all 12 admission v4 cases."""
    catalog = admission_v4_catalog()
    cases_meta: list[dict[str, Any]] = []
    for entry in catalog:
        case = generate_admission_v4_case(entry["id"])
        frame_shas = [_frame_sha(f) for f in case["frames"]]
        cases_meta.append({
            "id": entry["id"],
            "split": entry["split"],
            "family": entry["family"],
            "expected": entry["expected"],
            "kind": case["kind"],
            "width": entry["width"],
            "height": entry["height"],
            "frame_count": entry["frame_count"],
            "dtype": case["dtype"],
            "timestamps": case["timestamps"],
            "source_ids": case["source_ids"],
            "landmarks": case["landmarks"],
            "truth_matrices": _truth_lists(case["truth"]),
            "frame_sha256": frame_shas,
            "frame_aggregate_sha256": _stream_sha(s.encode("ascii") for s in frame_shas),
            "truth_sha256": _truth_sha(case["truth"]),
        })
    return {
        "version": ADMISSION_V4_FREEZE_VERSION,
        "catalog": catalog,
        "cases": cases_meta,
        "modules": _module_fingerprints(),
    }


def _compare_freeze_manifest(provided: dict[str, Any], fresh: dict[str, Any]) -> None:
    if not isinstance(provided, dict):
        raise ValueError("freeze manifest must be a mapping")
    if provided.get("version") != fresh["version"]:
        raise ValueError("freeze manifest version drift")
    if provided.get("catalog") != fresh["catalog"]:
        raise ValueError("freeze manifest catalog drift")
    if provided.get("modules") != fresh["modules"]:
        raise ValueError("freeze manifest module drift")

    provided_list = provided.get("cases", [])
    for case_entry in provided_list:
        if not isinstance(case_entry, dict) or "id" not in case_entry:
            raise ValueError("freeze manifest case-set drift (malformed case)")
    provided_ids = [c["id"] for c in provided_list]
    if len(provided_ids) != len(set(provided_ids)):
        raise ValueError("freeze manifest case-set drift (duplicate id)")
    provided_cases = {c["id"]: c for c in provided_list}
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


def verify_admission_v4_freeze_manifest(manifest: dict[str, Any]) -> None:
    """Verifies a freeze manifest against freshly generated data, raising ValueError on drift."""
    _compare_freeze_manifest(manifest, build_admission_v4_freeze_manifest())
