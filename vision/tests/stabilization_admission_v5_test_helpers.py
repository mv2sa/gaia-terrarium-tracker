"""Shared helpers for the stabilization admission v5 fixture tests.

Kept separate so the fixture test file stays readable. Depends only on the v5
fixtures/catalog, numpy, and Pillow; imports no candidate code.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
from PIL import Image

from vision.tests.stabilization_admission_v5_catalog import (
    ADMISSION_V5_CATALOG,
    admission_v5_catalog,
)
from vision.tests.stabilization_admission_v5_fixtures import _pixel_center_affine


def ideal_aligned_result(
    case: dict[str, Any], crop_pct: float = 0.025, full_frame: bool = False
) -> dict[str, Any]:
    """Builds an ideal golden result using the corrected pixel-centre PIL transform.

    This is an independent golden built from analytic ground truth only; it is not
    a candidate result.
    """
    w = int(case["width"])
    h = int(case["height"])
    n = len(case["frames"])
    matrices = [np.linalg.inv(g) for g in case["truth"]]

    if full_frame:
        x_vp = 0
        y_vp = 0
        w_vp = w
        h_vp = h
    else:
        x_vp = int(crop_pct * w)
        y_vp = int(crop_pct * h)
        w_vp = w - 2 * x_vp
        h_vp = h - 2 * y_vp
    retained_area = (w_vp * h_vp) / float(w * h)

    rendered: list[np.ndarray] = []
    for i in range(n):
        src = Image.fromarray(case["frames"][i])
        inv_t = np.linalg.inv(matrices[i])
        if full_frame:
            m = inv_t
        else:
            ref_shift = np.array(
                [[1.0, 0.0, float(x_vp)], [0.0, 1.0, float(y_vp)], [0.0, 0.0, 1.0]],
                dtype=np.float64,
            )
            m = inv_t @ ref_shift
        r = src.transform(
            (w_vp, h_vp),
            Image.Transform.AFFINE,
            data=_pixel_center_affine(m),
            resample=Image.Resampling.BILINEAR,
        )
        rendered.append(np.array(r, dtype=np.uint8))

    return {
        "status": "aligned",
        "aligned": True,
        "reason": None,
        "matrices": matrices,
        "viewport": [x_vp, y_vp, w_vp, h_vp],
        "retained_area": retained_area,
        "frames": rendered,
        "timestamps": list(case["timestamps"]),
        "source_ids": list(case["source_ids"]),
    }


def index_bilinear_f(world: np.ndarray, x: float, y: float) -> float:
    """Bilinear sample of a 2-D float array treating integer coords as pixel centres."""
    h, w = world.shape
    x = min(max(x, 0.0), w - 1.0)
    y = min(max(y, 0.0), h - 1.0)
    x0 = int(math.floor(x))
    y0 = int(math.floor(y))
    x1 = min(w - 1, x0 + 1)
    y1 = min(h - 1, y0 + 1)
    fx = x - x0
    fy = y - y0
    return float(
        (1.0 - fx) * (1.0 - fy) * world[y0, x0]
        + fx * (1.0 - fy) * world[y0, x1]
        + (1.0 - fx) * fy * world[y1, x0]
        + fx * fy * world[y1, x1]
    )


def changed_fraction(a: np.ndarray, b: np.ndarray, box: tuple[int, int, int, int]) -> float:
    x0, y0, x1, y1 = box
    pa = a[y0:y1, x0:x1].astype(np.int32)
    pb = b[y0:y1, x0:x1].astype(np.int32)
    return float(np.mean(np.any(np.abs(pb - pa) > 8, axis=-1)))


def cases_with_expected(expected: str) -> list[dict[str, Any]]:
    return [e for e in admission_v5_catalog() if e["expected"] == expected]


def background_only_frames(case: dict[str, Any]) -> list[np.ndarray]:
    """Renders the same camera motion over the background layer only (no foreground)."""
    conf = ADMISSION_V5_CATALOG[case["id"]]
    w, h = case["width"], case["height"]
    mx, my = case["overscan"]
    world = build_world(conf["background_motif"], w + 2 * mx, h + 2 * my, (mx, my, w, h))
    offset = np.array(
        [[1.0, 0.0, float(mx)], [0.0, 1.0, float(my)], [0.0, 0.0, 1.0]], dtype=np.float64
    )
    out: list[np.ndarray] = []
    for g in case["truth"]:
        m = offset @ np.linalg.inv(g)
        img = world.transform(
            (w, h), Image.Transform.AFFINE, data=_pixel_center_affine(m),
            resample=Image.Resampling.BILINEAR,
        )
        out.append(np.array(img, dtype=np.uint8))
    return out


def build_world(
    motif: str, w: int, h: int, frame_rect: tuple[int, int, int, int] | None = None
) -> Image.Image:
    """Thin re-export of the v5 world builder (keeps this helper import-light)."""
    from vision.tests.stabilization_admission_v5_motifs import build_admission_v5_world

    return build_admission_v5_world(motif, w, h, frame_rect)


def negative_motion_boxes(
    meta: dict[str, Any]
) -> tuple[list[tuple[int, int, int, int]], tuple[int, int, int, int]]:
    """Returns (moving-feature boxes, stationary-rim box) for a non-align case."""
    conf = ADMISSION_V5_CATALOG[meta["id"]]
    w, h = meta["width"], meta["height"]
    kind = conf["kind"]
    if kind == "localized_negative":
        x0f, y0f, x1f, y1f = conf["foreground_rect"]
        mx, my = abs(int(round(conf["motion_px"][0]))), abs(int(round(conf["motion_px"][1])))
        box = (int(x0f * w) + mx, int(y0f * h) + my, int(x1f * w), int(y1f * h))
        rim = (0, 0, w, max(8, int(0.30 * h)))
        return [box], rim
    if kind == "dominant_negative":
        rx, ry = conf["rim_fractions"]
        bx, by = int(round(rx * w)), int(round(ry * h))
        mx, my = abs(int(round(conf["motion_px"][0]))), abs(int(round(conf["motion_px"][1])))
        box = (bx + mx, by + my, w - bx, h - by)
        rim = (0, 0, w, max(8, by - my))
        return [box], rim
    if kind == "two_layer_negative":
        boxes = []
        for rect, motion in ((conf["rect_a"], conf["motion_a"]), (conf["rect_b"], conf["motion_b"])):
            x0f, y0f, x1f, y1f = rect
            mx, my = abs(int(round(motion[0]))), abs(int(round(motion[1])))
            boxes.append((int(x0f * w) + mx, int(y0f * h) + my, int(x1f * w), int(y1f * h)))
        rim = (int(0.40 * w), 0, int(0.58 * w), int(0.24 * h))
        return boxes, rim
    # static_overlay shadow
    box = (
        int(0.28 * w - 0.10 * w),
        int(0.50 * h - 0.05 * h - 0.12 * h),
        int(0.50 * w + 0.10 * w),
        int(0.50 * h + 0.05 * h + 0.12 * h),
    )
    rim = (0, 0, w, max(8, int(0.18 * h)))
    return [box], rim
