"""Ideal-result helpers for TS00 stabilization evidence tests.

Builds candidate stabilization results that an ideal implementation would
produce from a fixture's analytical ground truth: either a fully aligned result
(inverse ground-truth matrices, cropped viewport) or a valid unchanged baseline
bypass. Independent from candidate geometry helpers.
"""

from __future__ import annotations

from typing import Any

import numpy as np
from PIL import Image


def make_ideal_result(
    case: dict[str, Any],
    crop_pct: float = 0.025,
    full_frame: bool = False,
) -> dict[str, Any]:
    """Builds an ideal aligned candidate result from ground truth."""
    w = int(case["width"])
    h = int(case["height"])
    n_frames = len(case["frames"])

    # Ideal alignment: candidate matrix is inverse of ground truth reference-to-source
    matrices = [np.linalg.inv(g) for g in case["truth"]]

    if full_frame:
        x_vp = 0
        y_vp = 0
        w_vp = w
        h_vp = h
    else:
        # Floor the margin so integer viewport edges never push retained area
        # below the 0.90 crop-budget ceiling on small/odd frames.
        x_vp = int(crop_pct * w)
        y_vp = int(crop_pct * h)
        w_vp = int(w - 2 * x_vp)
        h_vp = int(h - 2 * y_vp)

    retained_area = (w_vp * h_vp) / float(w * h)

    rendered_frames: list[np.ndarray] = []
    for i in range(n_frames):
        src_img = Image.fromarray(case["frames"][i])
        inv_t = np.linalg.inv(matrices[i])

        if full_frame:
            data = (
                float(inv_t[0, 0]),
                float(inv_t[0, 1]),
                float(inv_t[0, 2]),
                float(inv_t[1, 0]),
                float(inv_t[1, 1]),
                float(inv_t[1, 2]),
            )
            r_img = src_img.transform((w, h), Image.Transform.AFFINE, data=data, resample=Image.Resampling.BILINEAR)
        else:
            ref_shift = np.array([
                [1.0, 0.0, float(x_vp)],
                [0.0, 1.0, float(y_vp)],
                [0.0, 0.0, 1.0],
            ], dtype=np.float64)
            m = inv_t @ ref_shift
            data = (
                float(m[0, 0]),
                float(m[0, 1]),
                float(m[0, 2]),
                float(m[1, 0]),
                float(m[1, 1]),
                float(m[1, 2]),
            )
            r_img = src_img.transform(
                (w_vp, h_vp),
                Image.Transform.AFFINE,
                data=data,
                resample=Image.Resampling.BILINEAR,
            )

        rendered_frames.append(np.array(r_img, dtype=np.uint8))

    return {
        "status": "aligned",
        "aligned": True,
        "reason": None,
        "matrices": matrices,
        "viewport": [x_vp, y_vp, w_vp, h_vp],
        "retained_area": retained_area,
        "frames": rendered_frames,
        "timestamps": list(case["timestamps"]),
        "source_ids": list(case["source_ids"]),
    }


def make_ideal_bypass_result(
    case: dict[str, Any],
    reason: str = "Scene features insufficient for registration",
) -> dict[str, Any]:
    """Builds a valid baseline bypassed result preserving exact source frames."""
    w = int(case["width"])
    h = int(case["height"])
    n_frames = len(case["frames"])

    return {
        "status": "bypassed",
        "aligned": False,
        "reason": reason,
        "matrices": [np.eye(3, dtype=np.float64) for _ in range(n_frames)],
        "viewport": [0, 0, w, h],
        "retained_area": 1.0,
        "frames": [f.copy() for f in case["frames"]],
        "timestamps": list(case["timestamps"]),
        "source_ids": list(case["source_ids"]),
    }
