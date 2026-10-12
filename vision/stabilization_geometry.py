"""Geometric transformations, probe displacements, viewport and render cropping."""

from __future__ import annotations

import math
from types import MappingProxyType
from typing import Any, Mapping

import numpy as np

from vision.stabilization_resampling import sample_viewport_bilinear

# Immutable 3x3 identity tuple
IDENTITY_MATRIX: tuple[tuple[float, float, float], ...] = (
    (1.0, 0.0, 0.0),
    (0.0, 1.0, 0.0),
    (0.0, 0.0, 1.0),
)


def identity_matrix() -> list[list[float]]:
    """Return a fresh unaliased 3x3 identity matrix as a list of lists."""
    return [
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ]


DEFAULT_PROFILE = MappingProxyType(
    {
        "id": "timelapse-stabilization-v2",
        "version": 2,
        "max_translation_ratio_x": 0.01,
        "max_translation_ratio_y": 0.01,
        "max_rotation_deg": 1.0,
        "min_scale": 0.99,
        "max_scale": 1.01,
        "deadband_probe_displacement": 0.25,
        "agreement_probe_displacement": 0.75,
        "min_retained_area": 0.90,
        "min_support_points": 30,
        "min_inlier_ratio": 0.65,
        "grid_cols": 4,
        "grid_rows": 3,
        "min_grid_cells": 6,
        "min_quadrants": 3,
        "gftt_max_corners": 1000,
        # Normalized-pixel gates for the single precision tracker (source pixels scaled by
        # 1920 / max(W, H), so a threshold means the same thing at every resolution).
        "tracking_fb_threshold_norm_px": 0.5,
        "ransac_threshold_norm_px": 0.75,
        "crossfit_min_inliers": 12,
        "norm_long_edge": 1920.0,
        "max_analysis_long_edge": 1920,
        "reference_mode": "first_frame",
    }
)

KNOWN_PROFILE_KEYS = frozenset(DEFAULT_PROFILE.keys())


def get_profile(profile_override: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Validate profile configuration and return merged options."""
    if profile_override is None:
        return dict(DEFAULT_PROFILE)
    if not isinstance(profile_override, Mapping):
        raise ValueError("invalid_profile")

    for k in profile_override:
        if k not in KNOWN_PROFILE_KEYS:
            raise ValueError("invalid_profile")

    if (
        "id" in profile_override
        and profile_override["id"] != DEFAULT_PROFILE["id"]
        or "version" in profile_override
        and profile_override["version"] != DEFAULT_PROFILE["version"]
        or "reference_mode" in profile_override
        and profile_override["reference_mode"] != DEFAULT_PROFILE["reference_mode"]
    ):
        raise ValueError("invalid_profile")

    merged = dict(DEFAULT_PROFILE)
    merged.update(profile_override)

    for k, v in merged.items():
        if k in {"id", "reference_mode"}:
            continue
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v):
            raise ValueError("invalid_profile")

    if (
        not (0.0 < merged["max_translation_ratio_x"] <= 0.1)
        or not (0.0 < merged["max_translation_ratio_y"] <= 0.1)
        or not (0.0 < merged["max_rotation_deg"] <= 15.0)
        or not (0.5 < merged["min_scale"] <= 1.0)
        or not (1.0 <= merged["max_scale"] < 2.0)
        or merged["min_scale"] > merged["max_scale"]
        or not (0.0 <= merged["deadband_probe_displacement"] <= 10.0)
        or not (0.0 < merged["agreement_probe_displacement"] <= 20.0)
        or merged["deadband_probe_displacement"] > merged["agreement_probe_displacement"]
        or not (0.0 < merged["min_retained_area"] <= 1.0)
        or not isinstance(merged["min_support_points"], int)
        or merged["min_support_points"] < 3
        or not (0.0 < merged["min_inlier_ratio"] <= 1.0)
        or not isinstance(merged["grid_cols"], int)
        or merged["grid_cols"] < 1
        or not isinstance(merged["grid_rows"], int)
        or merged["grid_rows"] < 1
        or not isinstance(merged["min_grid_cells"], int)
        or not (1 <= merged["min_grid_cells"] <= merged["grid_cols"] * merged["grid_rows"])
        or not isinstance(merged["min_quadrants"], int)
        or not (1 <= merged["min_quadrants"] <= 4)
        or not isinstance(merged["gftt_max_corners"], int)
        or merged["gftt_max_corners"] < 10
        or not (0.0 < merged["tracking_fb_threshold_norm_px"] <= 10.0)
        or not (0.0 < merged["ransac_threshold_norm_px"] <= 10.0)
        or not isinstance(merged["crossfit_min_inliers"], int)
        or merged["crossfit_min_inliers"] < 3
        or merged["crossfit_min_inliers"] > merged["min_support_points"]
        or merged["norm_long_edge"] < 100.0
        or not isinstance(merged["max_analysis_long_edge"], int)
        or merged["max_analysis_long_edge"] < 100
    ):
        raise ValueError("invalid_profile")

    return merged


def validate_matrix(matrix: Any) -> np.ndarray:
    """Validate finite homogeneous similarity matrix (no shear, reflection, or perspective)."""
    if not isinstance(matrix, (list, tuple, np.ndarray)):
        raise ValueError("invalid_matrix")
    arr = np.asarray(matrix, dtype=np.float64)
    if arr.shape != (3, 3) or not np.isfinite(arr).all():
        raise ValueError("invalid_matrix")
    if abs(arr[2, 0]) > 1e-7 or abs(arr[2, 1]) > 1e-7 or abs(arr[2, 2] - 1.0) > 1e-7:
        raise ValueError("invalid_matrix")
    a, b = arr[0, 0], arr[0, 1]
    c, d = arr[1, 0], arr[1, 1]
    det = a * d - b * c
    if not np.isfinite(det) or det <= 1e-9:
        raise ValueError("invalid_matrix")
    if abs(a - d) > 1e-3 or abs(b + c) > 1e-3:
        raise ValueError("invalid_matrix")
    return arr


def is_identity_matrix(matrix: Any, tolerance: float = 1e-9) -> bool:
    """Check if matrix is close to identity."""
    arr = validate_matrix(matrix)
    identity = np.eye(3, dtype=np.float64)
    return bool(np.allclose(arr, identity, atol=tolerance))


def to_json_matrix(matrix: np.ndarray) -> list[list[float]]:
    """Convert numpy 3x3 array to JSON-serializable unaliased list of lists."""
    return [[float(matrix[r, c]) for c in range(3)] for r in range(3)]


def check_similarity_bounds(
    matrix_3x3: np.ndarray,
    width: int,
    height: int,
    profile: Mapping[str, Any],
) -> tuple[bool, str | None, dict[str, float]]:
    """Check that similarity matrix is finite and within profile scale, rot, translation bounds."""
    if not np.isfinite(matrix_3x3).all():
        return False, "nonfinite_matrix", {}

    a = matrix_3x3[0, 0]
    b = matrix_3x3[0, 1]
    c = matrix_3x3[1, 0]
    d = matrix_3x3[1, 1]
    tx = matrix_3x3[0, 2]
    ty = matrix_3x3[1, 2]

    det = a * d - b * c
    if not np.isfinite(det) or det <= 1e-9:
        return False, "reflection_or_singular", {}

    if abs(a - d) > 1e-3 or abs(b + c) > 1e-3:
        return False, "shear_detected", {}

    scale = math.hypot(a, c)
    min_scale = float(profile.get("min_scale", 0.99))
    max_scale = float(profile.get("max_scale", 1.01))
    if scale < min_scale or scale > max_scale:
        return False, "scale_out_of_bounds", {}

    angle_rad = math.atan2(c, a)
    angle_deg = abs(math.degrees(angle_rad))
    max_rot = float(profile.get("max_rotation_deg", 1.0))
    if angle_deg > max_rot:
        return False, "rotation_out_of_bounds", {}

    cx = width / 2.0
    cy = height / 2.0
    cx_prime = a * cx + b * cy + tx
    cy_prime = c * cx + d * cy + ty
    shift_x = abs(cx_prime - cx)
    shift_y = abs(cy_prime - cy)

    max_shift_x = float(profile.get("max_translation_ratio_x", 0.01)) * width
    max_shift_y = float(profile.get("max_translation_ratio_y", 0.01)) * height
    if shift_x > max_shift_x or shift_y > max_shift_y:
        return False, "translation_out_of_bounds", {}

    diagnostics = {
        "scale": float(scale),
        "rotation_deg": float(angle_deg),
        "center_shift_x": float(shift_x),
        "center_shift_y": float(shift_y),
    }
    return True, None, diagnostics


def compute_probe_displacements(
    matrix_a: np.ndarray,
    matrix_b: np.ndarray,
    width: int,
    height: int,
    norm_long_edge: float = 1920.0,
) -> float:
    """Compute maximum 9-probe displacement between two matrices in normalized pixels."""
    x_coords = [0.0, width / 2.0, float(width)]
    y_coords = [0.0, height / 2.0, float(height)]
    probes = np.array(
        [[x, y, 1.0] for y in y_coords for x in x_coords],
        dtype=np.float64,
    )

    pts_a = (matrix_a @ probes.T).T[:, :2]
    pts_b = (matrix_b @ probes.T).T[:, :2]

    diffs = pts_a - pts_b
    dists = np.hypot(diffs[:, 0], diffs[:, 1])
    norm_scale = norm_long_edge / max(width, height)
    norm_dists = dists * norm_scale
    return float(np.max(norm_dists))


def map_points_to_full_res(
    points: np.ndarray,
    scale_x: float,
    scale_y: float,
) -> np.ndarray:
    """Convert points from analysis raster to full resolution with pixel-center alignment."""
    if len(points) == 0:
        return np.empty((0, 2), dtype=np.float64)
    pts = np.asarray(points, dtype=np.float64)
    out = np.empty_like(pts)
    out[:, 0] = (pts[:, 0] + 0.5) * scale_x - 0.5
    out[:, 1] = (pts[:, 1] + 0.5) * scale_y - 0.5
    return out


def _check_corner_validity(
    corners: np.ndarray,
    inv_matrices: list[np.ndarray],
    width: int,
    height: int,
) -> bool:
    """Verify that rectangle corners transformed by all inv_matrices lie in [1, W-2]x[1, H-2]."""
    u_min, u_max = 1.0, float(width - 2)
    v_min, v_max = 1.0, float(height - 2)
    eps = 1e-7

    corners_h = np.hstack([corners, np.ones((len(corners), 1), dtype=np.float64)])
    for m_inv in inv_matrices:
        src = (m_inv @ corners_h.T).T[:, :2]
        if (
            (src[:, 0] < (u_min - eps)).any()
            or (src[:, 0] > (u_max + eps)).any()
            or (src[:, 1] < (v_min - eps)).any()
            or (src[:, 1] > (v_max + eps)).any()
        ):
            return False
    return True


def choose_viewport(
    width: int,
    height: int,
    matrices: list[Any],
    profile: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Calculate centered inward-rounded aspect-preserving crop within valid bilinear supports."""
    if not isinstance(width, int) or width < 4 or not isinstance(height, int) or height < 4:
        raise ValueError("invalid_dimensions")
    if not isinstance(matrices, list) or len(matrices) == 0:
        raise ValueError("invalid_matrices")

    prof = get_profile(profile)
    parsed_matrices: list[np.ndarray] = []
    for m in matrices:
        arr_m = validate_matrix(m)
        bounds_ok, reason, _ = check_similarity_bounds(arr_m, width, height, prof)
        if not bounds_ok:
            return {
                "status": "unsupported",
                "reason": reason,
                "viewport": [0, 0, width, height],
                "retained_area": 0.0,
            }
        parsed_matrices.append(arr_m)

    inv_matrices: list[np.ndarray] = [np.eye(3, dtype=np.float64)]
    for m in parsed_matrices:
        inv_matrices.append(np.linalg.inv(m))

    u_min, u_max = 1.0, float(width - 2)
    v_min, v_max = 1.0, float(height - 2)

    cx, cy = width / 2.0, height / 2.0
    half_w, half_h = width / 2.0, height / 2.0
    corner_vectors = [
        (-half_w, -half_h),
        (half_w, -half_h),
        (half_w, half_h),
        (-half_w, half_h),
    ]

    s_max = 1.0
    for m_inv in inv_matrices:
        p0 = m_inv @ np.array([cx, cy, 1.0], dtype=np.float64)
        u0, v0 = p0[0], p0[1]

        for vx, vy in corner_vectors:
            delta = m_inv @ np.array([vx, vy, 0.0], dtype=np.float64)
            du, dv = delta[0], delta[1]
            if du > 0:
                s_max = min(s_max, (u_max - u0) / du)
            else:
                s_max = min(s_max, (u_min - u0) / du)
            if dv > 0:
                s_max = min(s_max, (v_max - v0) / dv)
            else:
                s_max = min(s_max, (v_min - v0) / dv)

    s_max = max(0.0, min(1.0, s_max))
    h_crop = int(math.floor(s_max * height))
    w_crop = int(math.floor(h_crop * (width / height)))

    def make_corners(w: int, h: int) -> tuple[int, int, np.ndarray]:
        x = int(math.floor((width - w) / 2.0))
        y = int(math.floor((height - h) / 2.0))
        pts = np.array(
            [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
            dtype=np.float64,
        )
        return x, y, pts

    # Round inward until all corners are strictly valid
    while h_crop > 0:
        cur_x, cur_y, pts = make_corners(w_crop, h_crop)
        if _check_corner_validity(pts, inv_matrices, width, height):
            break
        h_crop -= 1
        w_crop = int(math.floor(h_crop * (width / height)))

    if h_crop <= 0 or w_crop <= 0:
        return {
            "status": "unsupported",
            "reason": "crop_budget_exceeded",
            "viewport": [0, 0, 0, 0],
            "retained_area": 0.0,
        }

    retained_area = float((w_crop * h_crop) / (width * height))
    min_area = float(prof.get("min_retained_area", 0.90))
    if retained_area < min_area:
        return {
            "status": "unsupported",
            "reason": "crop_budget_exceeded",
            "viewport": [cur_x, cur_y, w_crop, h_crop],
            "retained_area": retained_area,
        }

    return {
        "status": "supported",
        "reason": None,
        "viewport": [cur_x, cur_y, w_crop, h_crop],
        "retained_area": retained_area,
    }


def render_crop(
    source: np.ndarray,
    matrix: list[Any] | np.ndarray,
    viewport: list[int] | tuple[int, int, int, int],
) -> np.ndarray:
    """Render source directly into cropped viewport canvas without guessed clamp borders."""
    if (
        not isinstance(source, np.ndarray)
        or source.dtype != np.uint8
        or source.ndim != 3
        or source.shape[2] != 3
    ):
        raise ValueError("invalid_source")
    h_src, w_src = source.shape[:2]
    if h_src < 4 or w_src < 4:
        raise ValueError("invalid_source")

    arr_m = validate_matrix(matrix)
    if not isinstance(viewport, (list, tuple)) or len(viewport) != 4:
        raise ValueError("invalid_viewport")
    vx, vy, vw, vh = (int(v) for v in viewport)
    if vw <= 0 or vh <= 0 or vx < 0 or vy < 0 or (vx + vw) > w_src or (vy + vh) > h_src:
        raise ValueError("invalid_viewport")

    m_inv = np.linalg.inv(arr_m)

    # Validate geometry: all corners of viewport in source space must lie in [1, W-2]x[1, H-2]
    ref_corners = np.array(
        [
            [vx, vy, 1.0],
            [vx + vw, vy, 1.0],
            [vx + vw, vy + vh, 1.0],
            [vx, vy + vh, 1.0],
        ],
        dtype=np.float64,
    )
    src_corners = (m_inv @ ref_corners.T).T[:, :2]
    eps = 1e-7
    if (
        (src_corners[:, 0] < (1.0 - eps)).any()
        or (src_corners[:, 0] > (w_src - 2.0 + eps)).any()
        or (src_corners[:, 1] < (1.0 - eps)).any()
        or (src_corners[:, 1] > (h_src - 2.0 + eps)).any()
    ):
        raise ValueError("geometry_out_of_bounds")

    if np.allclose(arr_m, np.eye(3), atol=1e-9):
        return source[vy : vy + vh, vx : vx + vw].copy()

    # Destination pixel (x', y') samples the source at the exact float64
    # inverse-mapped coordinate m_inv @ [vx + x', vy + y', 1]. A float64
    # four-neighbour bilinear round avoids the 1/32-pixel fixed-point table
    # quantization of cv2.warpAffine INTER_LINEAR (INTER_LINEAR_EXACT is
    # unavailable for warpAffine on the pinned OpenCV build).
    return sample_viewport_bilinear(source, m_inv, vx, vy, vw, vh)
