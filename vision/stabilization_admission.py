"""Perimeter feature admission veto for candidate non-identity stabilization transforms (TS-00).

Corroborates candidate non-identity transformations using precision GFTT/LK tracking across 8
predeclared perimeter sectors on the unmodified reference image. If perimeter anchors cannot be
reliably tracked or are insufficiently distributed across all sectors, the candidate transform is
vetoed with reason 'anchor_unavailable'. If perimeter anchors contradict the proposed motion or
competing motions are observed, the candidate transform is vetoed with reason 'anchor_disagreement'.

Caveat and qualification:
Perimeter anchors provide spatial corroboration across predeclared perimeter sectors using the same
LK tracker. We do not claim perimeter features are universally stationary hardscape in every scene;
if a moving layer also exists at the perimeter, that motion is observationally equivalent to camera
movement for this tracker. It is a spatial corroboration veto, not an independent physical proof.
"""

from __future__ import annotations

import math
from types import MappingProxyType
from typing import Any, Mapping

import numpy as np

from vision.stabilization_admission_v3 import (
    ADMISSION_PROFILE_V3,
    SECTOR_NAMES,
    VALIDATION_LABEL,
    _validate_v3_params,
    validate_perimeter_admission_v3,
)
from vision.stabilization_motion_admission import (
    ADMISSION_PROFILE_V4,
    ADMISSION_PROFILE_V5,
    _validate_v4_params,
    _validate_v5_params,
)
from vision.stabilization_crossfit import apply_similarity
from vision.stabilization_geometry import (
    check_similarity_bounds,
    compute_probe_displacements,
    validate_matrix,
)
from vision.stabilization_registration import (
    _prepare_analysis_gray,
    _track_precision_points,
    check_noncollinear,
    check_spatial_distribution,
    crossfit_similarity,
)

ADMISSION_PROFILE_V1 = MappingProxyType(
    {
        "id": "timelapse-stabilization-admission-v1",
        "version": 1,
        "perimeter_band_ratio": 0.04,
        "min_anchors_per_sector": 3,
        "min_support_points": 30,
        "min_total_anchors": 30,
        "min_inlier_ratio": 0.65,
        "max_sector_p95_residual_norm_px": 0.75,
        "agreement_probe_displacement": 0.75,
        "min_grid_cells": 6,
        "min_quadrants": 3,
        "min_spread_px": 5.0,
        "gftt_max_corners": 1000,
        "tracking_fb_threshold_norm_px": 0.5,
        "ransac_threshold_norm_px": 0.75,
        "crossfit_min_inliers": 12,
        "grid_cols": 4,
        "grid_rows": 3,
        "norm_long_edge": 1920.0,
        "max_analysis_long_edge": 1920,
        "sectors": SECTOR_NAMES,
    }
)

ADMISSION_PROFILE_V2 = MappingProxyType(
    {
        "id": "timelapse-stabilization-admission-v2",
        "version": 2,
        "perimeter_band_ratio": 0.04,
        "min_anchors_per_sector": 3,
        "min_support_points": 30,
        "min_total_anchors": 30,
        "min_inlier_ratio": 0.65,
        "max_sector_p95_residual_norm_px": 0.75,
        "agreement_probe_displacement": 0.75,
        "min_grid_cells": 6,
        "min_quadrants": 3,
        "min_spread_px": 5.0,
        "gftt_max_corners": 1000,
        "tracking_fb_threshold_norm_px": 0.5,
        "ransac_threshold_norm_px": 0.75,
        "crossfit_min_inliers": 12,
        "grid_cols": 4,
        "grid_rows": 3,
        "norm_long_edge": 1920.0,
        "max_analysis_long_edge": 1920,
        "sectors": SECTOR_NAMES,
        "sector_local_detection": True,
        "patch_support_radius_px": 10,
    }
)

_V2_ONLY_KEYS = frozenset({"sector_local_detection", "patch_support_radius_px", "max_sector_p95_residual_norm_px"})
KNOWN_ADMISSION_KEYS = (
    frozenset(ADMISSION_PROFILE_V1)
    | frozenset(ADMISSION_PROFILE_V2)
    | frozenset(ADMISSION_PROFILE_V3)
    | frozenset(ADMISSION_PROFILE_V4)
    | frozenset(ADMISSION_PROFILE_V5)
)


def get_admission_profile(
    profile_override: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Validate and return admission configuration options.

    The active export default is v5 sequence motion admission (v4 policy plus fine sampling). An
    explicit historical label (``version`` 1..4) returns that frozen profile only; parameters of one
    version are rejected under another, so an old label can never silently claim new mechanics.
    """
    if profile_override is None:
        return dict(ADMISSION_PROFILE_V5)
    if not isinstance(profile_override, Mapping):
        raise ValueError("invalid_profile")

    version = profile_override.get("version", 5)
    if version == 1:
        base_profile = ADMISSION_PROFILE_V1
    elif version == 2:
        base_profile = ADMISSION_PROFILE_V2
    elif version == 3:
        base_profile = ADMISSION_PROFILE_V3
    elif version == 4:
        base_profile = ADMISSION_PROFILE_V4
    elif version == 5:
        base_profile = ADMISSION_PROFILE_V5
    else:
        raise ValueError("invalid_profile")

    allowed_keys = set(base_profile)
    for k in profile_override:
        if k not in allowed_keys:
            raise ValueError("invalid_profile")

    if "id" in profile_override and profile_override["id"] != base_profile["id"]:
        raise ValueError("invalid_profile")

    merged = dict(base_profile)
    merged.update(profile_override)

    if "sectors" in profile_override:
        sectors = profile_override["sectors"]
        if (
            not isinstance(sectors, (tuple, list))
            or len(sectors) != len(SECTOR_NAMES)
            or tuple(sectors) != SECTOR_NAMES
        ):
            raise ValueError("invalid_profile")
        merged["sectors"] = tuple(sectors)

    for k, v in merged.items():
        if k in {"id", "sectors"}:
            continue
        if k in _V2_ONLY_KEYS:
            if k == "sector_local_detection":
                if not isinstance(v, bool):
                    raise ValueError("invalid_profile")
                continue
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v):
            raise ValueError("invalid_profile")

    if version == 3:
        _validate_v3_params(merged)
    elif version == 4:
        _validate_v4_params(merged)
    elif version == 5:
        _validate_v5_params(merged)
    elif not _validate_v1v2_params(merged):
        raise ValueError("invalid_profile")

    return merged


def _validate_v1v2_params(merged: Mapping[str, Any]) -> bool:
    """The frozen v1/v2 numeric acceptance range, unchanged from the historical profiles."""
    return bool(
        (0.0 < float(merged["perimeter_band_ratio"]) <= 0.25)
        and isinstance(merged["min_anchors_per_sector"], int)
        and merged["min_anchors_per_sector"] >= 1
        and isinstance(merged["min_total_anchors"], int)
        and merged["min_total_anchors"] >= 3
        and isinstance(merged["min_support_points"], int)
        and merged["min_support_points"] >= 3
        and (0.0 < float(merged["min_inlier_ratio"]) <= 1.0)
        and (0.0 < float(merged["max_sector_p95_residual_norm_px"]) <= 20.0)
        and (0.0 < float(merged["agreement_probe_displacement"]) <= 20.0)
        and isinstance(merged["grid_cols"], int)
        and merged["grid_cols"] >= 1
        and isinstance(merged["grid_rows"], int)
        and merged["grid_rows"] >= 1
        and isinstance(merged["min_grid_cells"], int)
        and 1 <= merged["min_grid_cells"] <= (merged["grid_cols"] * merged["grid_rows"])
        and isinstance(merged["min_quadrants"], int)
        and 1 <= merged["min_quadrants"] <= 4
        and (0.0 < float(merged["min_spread_px"]))
        and isinstance(merged["gftt_max_corners"], int)
        and merged["gftt_max_corners"] >= 10
        and (0.0 < float(merged["tracking_fb_threshold_norm_px"]) <= 10.0)
        and (0.0 < float(merged["ransac_threshold_norm_px"]) <= 10.0)
        and isinstance(merged["crossfit_min_inliers"], int)
        and merged["crossfit_min_inliers"] >= 3
        and float(merged["norm_long_edge"]) >= 100.0
        and isinstance(merged["max_analysis_long_edge"], int)
        and merged["max_analysis_long_edge"] >= 100
        and (
            "patch_support_radius_px" not in merged
            or (
                isinstance(merged["patch_support_radius_px"], int)
                and 0 <= merged["patch_support_radius_px"] <= 50
            )
        )
    )


def create_sector_masks(
    width: int,
    height: int,
    band_ratio: float = 0.04,
    analysis_size: tuple[int, int] | None = None,
    shrink_margin_px: int = 0,
) -> dict[str, np.ndarray]:
    """Create binary uint8 masks for the 8 perimeter sectors.

    Uses direct analysis projection when analysis_size is provided,
    avoiding allocating 63MB of full-resolution masks while maintaining exact INTER_NEAREST parity.
    When shrink_margin_px > 0, zeroes out the outer margin so seed patches are wholly inside.
    """
    if (
        not isinstance(width, int)
        or not isinstance(height, int)
        or isinstance(width, bool)
        or isinstance(height, bool)
        or width < 4
        or height < 4
        or not isinstance(band_ratio, (int, float))
        or isinstance(band_ratio, bool)
        or not math.isfinite(band_ratio)
        or band_ratio <= 0.0
        or band_ratio >= 0.5
        or not isinstance(shrink_margin_px, int)
        or isinstance(shrink_margin_px, bool)
        or shrink_margin_px < 0
    ):
        raise ValueError("invalid_mask_geometry")

    bx = max(1, round(width * band_ratio))
    by = max(1, round(height * band_ratio))
    mid_x = width // 2
    mid_y = height // 2

    if analysis_size is not None and analysis_size != (width, height):
        if not isinstance(analysis_size, (tuple, list)) or len(analysis_size) != 2:
            raise ValueError("invalid_mask_geometry")
        w_a, h_a = analysis_size
        if (
            not isinstance(w_a, int)
            or not isinstance(h_a, int)
            or isinstance(w_a, bool)
            or isinstance(h_a, bool)
            or w_a < 1
            or h_a < 1
        ):
            raise ValueError("invalid_mask_geometry")

        xs = np.floor(np.arange(w_a) * (width / w_a)).astype(int)
        ys = np.floor(np.arange(h_a) * (height / h_a)).astype(int)

        top_y = (ys < by)[:, None]
        bot_y = (ys >= (height - by))[:, None]
        top_half_y = (ys < mid_y)[:, None]
        bot_half_y = (ys >= mid_y)[:, None]

        left_x = (xs < bx)[None, :]
        right_x = (xs >= (width - bx))[None, :]
        left_half_x = (xs < mid_x)[None, :]
        right_half_x = (xs >= mid_x)[None, :]

        masks = {
            "top_left": np.where(top_y & left_half_x, np.uint8(255), np.uint8(0)),
            "top_right": np.where(top_y & right_half_x, np.uint8(255), np.uint8(0)),
            "bottom_left": np.where(bot_y & left_half_x, np.uint8(255), np.uint8(0)),
            "bottom_right": np.where(bot_y & right_half_x, np.uint8(255), np.uint8(0)),
            "left_top": np.where(top_half_y & left_x, np.uint8(255), np.uint8(0)),
            "left_bottom": np.where(bot_half_y & left_x, np.uint8(255), np.uint8(0)),
            "right_top": np.where(top_half_y & right_x, np.uint8(255), np.uint8(0)),
            "right_bottom": np.where(bot_half_y & right_x, np.uint8(255), np.uint8(0)),
        }

        if shrink_margin_px > 0:
            r = min(shrink_margin_px, w_a // 2, h_a // 2)
            for m in masks.values():
                m[:r, :] = 0
                m[h_a - r :, :] = 0
                m[:, :r] = 0
                m[:, w_a - r :] = 0

        return masks

    full_masks = {s: np.zeros((height, width), dtype=np.uint8) for s in SECTOR_NAMES}
    full_masks["top_left"][:by, :mid_x] = 255
    full_masks["top_right"][:by, mid_x:] = 255
    full_masks["bottom_left"][height - by :, :mid_x] = 255
    full_masks["bottom_right"][height - by :, mid_x:] = 255
    full_masks["left_top"][:mid_y, :bx] = 255
    full_masks["left_bottom"][mid_y:, :bx] = 255
    full_masks["right_top"][:mid_y, width - bx :] = 255
    full_masks["right_bottom"][mid_y:, width - bx :] = 255

    if shrink_margin_px > 0:
        r = min(shrink_margin_px, width // 2, height // 2)
        for m in full_masks.values():
            m[:r, :] = 0
            m[height - r :, :] = 0
            m[:, :r] = 0
            m[:, width - r :] = 0

    return full_masks


def create_perimeter_mask(
    width: int,
    height: int,
    band_ratio: float = 0.04,
    analysis_size: tuple[int, int] | None = None,
) -> np.ndarray:
    """Create a binary uint8 mask for the perimeter band.

    Uses direct analysis projection when analysis_size is provided,
    avoiding allocating a full-resolution mask while matching INTER_NEAREST exactly.
    """
    if (
        not isinstance(width, int)
        or not isinstance(height, int)
        or isinstance(width, bool)
        or isinstance(height, bool)
        or width < 4
        or height < 4
        or not isinstance(band_ratio, (int, float))
        or isinstance(band_ratio, bool)
        or not math.isfinite(band_ratio)
        or band_ratio <= 0.0
        or band_ratio >= 0.5
    ):
        raise ValueError("invalid_mask_geometry")

    bx = max(1, round(width * band_ratio))
    by = max(1, round(height * band_ratio))

    if analysis_size is not None and analysis_size != (width, height):
        if not isinstance(analysis_size, (tuple, list)) or len(analysis_size) != 2:
            raise ValueError("invalid_mask_geometry")
        w_a, h_a = analysis_size
        if (
            not isinstance(w_a, int)
            or not isinstance(h_a, int)
            or isinstance(w_a, bool)
            or isinstance(h_a, bool)
            or w_a < 1
            or h_a < 1
        ):
            raise ValueError("invalid_mask_geometry")
        xs = np.floor(np.arange(w_a) * (width / w_a)).astype(int)
        ys = np.floor(np.arange(h_a) * (height / h_a)).astype(int)
        top_y = (ys < by)[:, None]
        bot_y = (ys >= (height - by))[:, None]
        left_x = (xs < bx)[None, :]
        right_x = (xs >= (width - bx))[None, :]
        return np.where(top_y | bot_y | left_x | right_x, np.uint8(255), np.uint8(0))

    mask = np.zeros((height, width), dtype=np.uint8)
    mask[:by, :] = 255
    mask[height - by :, :] = 255
    mask[:, :bx] = 255
    mask[:, width - bx :] = 255
    return mask


def assign_points_to_sectors(
    points: np.ndarray,
    width: int,
    height: int,
    band_ratio: float = 0.04,
    analysis_size: tuple[int, int] | None = None,
) -> dict[str, np.ndarray]:
    """Assign full-resolution points to 8 perimeter sectors.

    When analysis_size is provided, points are mapped back to analysis coordinates
    and evaluated against the discrete nearest-neighbor resized sector masks.
    Returns a dict mapping sector name to 1D integer index array of points.
    """
    if (
        not isinstance(points, np.ndarray)
        or points.ndim != 2
        or points.shape[1] != 2
        or not issubclass(points.dtype.type, (np.floating, np.integer))
        or not np.all(np.isfinite(points))
    ):
        raise ValueError("invalid_points")
    if (
        not isinstance(width, int)
        or not isinstance(height, int)
        or isinstance(width, bool)
        or isinstance(height, bool)
        or width < 4
        or height < 4
    ):
        raise ValueError("invalid_dimensions")

    if analysis_size is not None:
        if not isinstance(analysis_size, (tuple, list)) or len(analysis_size) != 2:
            raise ValueError("invalid_dimensions")
        w_a, h_a = analysis_size
        if (
            not isinstance(w_a, int)
            or not isinstance(h_a, int)
            or isinstance(w_a, bool)
            or isinstance(h_a, bool)
            or w_a < 1
            or h_a < 1
        ):
            raise ValueError("invalid_dimensions")
        scale_x = float(width) / float(w_a)
        scale_y = float(height) / float(h_a)
        target_w, target_h = w_a, h_a
        xs = np.round((points[:, 0] + 0.5) / scale_x - 0.5).astype(int)
        ys = np.round((points[:, 1] + 0.5) / scale_y - 0.5).astype(int)
    else:
        target_w, target_h = width, height
        xs = np.round(points[:, 0]).astype(int)
        ys = np.round(points[:, 1]).astype(int)

    sector_masks = create_sector_masks(width, height, band_ratio, analysis_size)
    valid_coords = (xs >= 0) & (xs < target_w) & (ys >= 0) & (ys < target_h)

    result = {}
    for s in SECTOR_NAMES:
        s_mask = sector_masks[s]
        in_s = np.zeros(len(points), dtype=bool)
        in_s[valid_coords] = s_mask[ys[valid_coords], xs[valid_coords]] > 0
        result[s] = np.where(in_s)[0]

    return result


def validate_perimeter_admission(
    reference: np.ndarray,
    frame: np.ndarray,
    candidate_matrix: Any,
    profile: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Validate a proposed non-identity transformation against predeclared perimeter anchors.

    Returns a status dict:
      - status: 'admitted' or 'rejected'
      - reason: None, 'anchor_unavailable', or 'anchor_disagreement'
      - diagnostics: details on tracks, sector residuals, and crossfit agreement
    """
    if (
        not isinstance(reference, np.ndarray)
        or not isinstance(frame, np.ndarray)
        or reference.dtype != np.uint8
        or frame.dtype != np.uint8
        or reference.ndim != 3
        or frame.ndim != 3
        or reference.shape[2] != 3
        or frame.shape[2] != 3
        or reference.shape[0] < 4
        or reference.shape[1] < 4
        or frame.shape[0] < 4
        or frame.shape[1] < 4
    ):
        raise ValueError("invalid_image")

    if reference.shape != frame.shape:
        return {
            "status": "rejected",
            "reason": "anchor_unavailable",
            "diagnostics": {
                "validation": VALIDATION_LABEL,
                "error": "shape_mismatch",
            },
        }

    prof = get_admission_profile(profile)
    h, w = reference.shape[:2]

    try:
        cand_arr = validate_matrix(candidate_matrix)
    except ValueError:
        return {
            "status": "rejected",
            "reason": "anchor_disagreement",
            "diagnostics": {
                "validation": VALIDATION_LABEL,
                "error": "invalid_candidate_matrix",
            },
        }

    bounds_ok, bounds_reason, bounds_diag = check_similarity_bounds(
        cand_arr, w, h, prof
    )
    if not bounds_ok:
        return {
            "status": "rejected",
            "reason": "anchor_disagreement",
            "diagnostics": {
                "validation": VALIDATION_LABEL,
                "error": bounds_reason,
                **bounds_diag,
            },
        }

    if int(prof["version"]) == 3:
        return validate_perimeter_admission_v3(reference, frame, cand_arr, prof, w, h)
    if int(prof["version"]) in (4, 5):
        # v4/v5 validate a whole sequence through the sequence admission API, not a single matrix.
        raise ValueError("invalid_profile")

    max_long_edge = int(prof["max_analysis_long_edge"])
    gray_ref, scale_ref_x, scale_ref_y = _prepare_analysis_gray(reference, max_long_edge)
    gray_frame, scale_frame_x, scale_frame_y = _prepare_analysis_gray(frame, max_long_edge)

    h_a, w_a = gray_ref.shape[:2]
    mask = create_perimeter_mask(
        w,
        h,
        band_ratio=float(prof["perimeter_band_ratio"]),
        analysis_size=(w_a, h_a),
    )

    norm = float(prof["norm_long_edge"]) / float(max(w, h))
    r_support = int(prof.get("patch_support_radius_px", 0))
    use_sector_local = bool(prof.get("sector_local_detection", False))

    if use_sector_local:
        seed_masks = create_sector_masks(
            w,
            h,
            band_ratio=float(prof["perimeter_band_ratio"]),
            analysis_size=(w_a, h_a),
            shrink_margin_px=r_support,
        )
        tracks = _track_precision_points(
            gray_ref,
            gray_frame,
            prof,
            scale_frame_x,
            scale_frame_y,
            norm,
            reference_mask=mask,
            sector_masks=seed_masks,
        )
    else:
        tracks = _track_precision_points(
            gray_ref,
            gray_frame,
            prof,
            scale_frame_x,
            scale_frame_y,
            norm,
            reference_mask=mask,
        )

    if tracks is None:
        return {
            "status": "rejected",
            "reason": "anchor_unavailable",
            "diagnostics": {
                "validation": VALIDATION_LABEL,
                "error": "insufficient_tracks",
            },
        }

    src_pts, dst_pts = tracks
    diagnostics: dict[str, Any] = {
        "validation": VALIDATION_LABEL,
        "anchor_count": int(len(src_pts)),
    }

    if (
        not isinstance(src_pts, np.ndarray)
        or not isinstance(dst_pts, np.ndarray)
        or src_pts.ndim != 2
        or dst_pts.ndim != 2
        or src_pts.shape[1] != 2
        or dst_pts.shape[1] != 2
        or len(src_pts) != len(dst_pts)
        or not np.all(np.isfinite(src_pts))
        or not np.all(np.isfinite(dst_pts))
    ):
        diagnostics["error"] = "malformed_tracks"
        return {
            "status": "rejected",
            "reason": "anchor_unavailable",
            "diagnostics": diagnostics,
        }

    # Observable evidence depends only on the reference and actual tracked source patches.
    # The proposed transform cannot discard counterevidence by predicting it outside the image.
    if r_support > 0:
        ref_a_x = (dst_pts[:, 0] + 0.5) / scale_ref_x - 0.5
        ref_a_y = (dst_pts[:, 1] + 0.5) / scale_ref_y - 0.5
        src_a_x = (src_pts[:, 0] + 0.5) / scale_frame_x - 0.5
        src_a_y = (src_pts[:, 1] + 0.5) / scale_frame_y - 0.5

        ref_ok = (
            (ref_a_x >= r_support)
            & (ref_a_x <= w_a - 1 - r_support)
            & (ref_a_y >= r_support)
            & (ref_a_y <= h_a - 1 - r_support)
        )
        src_ok = (
            (src_a_x >= r_support)
            & (src_a_x <= w_a - 1 - r_support)
            & (src_a_y >= r_support)
            & (src_a_y <= h_a - 1 - r_support)
        )

        supported = ref_ok & src_ok
        src_pts = src_pts[supported]
        dst_pts = dst_pts[supported]

    diagnostics["supported_anchor_count"] = int(len(src_pts))

    if len(src_pts) < int(prof["min_total_anchors"]):
        diagnostics["error"] = "insufficient_total_anchors"
        return {
            "status": "rejected",
            "reason": "anchor_unavailable",
            "diagnostics": diagnostics,
        }

    ok_dist, cells, quads = check_spatial_distribution(
        dst_pts,
        w,
        h,
        grid_cols=int(prof["grid_cols"]),
        grid_rows=int(prof["grid_rows"]),
        min_cells=int(prof["min_grid_cells"]),
        min_quadrants=int(prof["min_quadrants"]),
    )
    diagnostics["cells_covered"] = cells
    diagnostics["quadrants_covered"] = quads
    if not ok_dist:
        diagnostics["error"] = "crossfit_concentrated"
        return {
            "status": "rejected",
            "reason": "anchor_unavailable",
            "diagnostics": diagnostics,
        }

    if not check_noncollinear(dst_pts, min_spread_px=float(prof["min_spread_px"])):
        diagnostics["error"] = "crossfit_collinear"
        return {
            "status": "rejected",
            "reason": "anchor_unavailable",
            "diagnostics": diagnostics,
        }

    sector_map = assign_points_to_sectors(
        dst_pts,
        w,
        h,
        band_ratio=float(prof["perimeter_band_ratio"]),
        analysis_size=(w_a, h_a),
    )
    assigned_counts = np.zeros(len(dst_pts), dtype=int)
    for s in prof["sectors"]:
        assigned_counts[sector_map[s]] += 1
    if np.any(assigned_counts == 0):
        diagnostics["error"] = "unassigned_anchor"
        return {
            "status": "rejected",
            "reason": "anchor_unavailable",
            "diagnostics": diagnostics,
        }

    sector_counts = {s: int(len(sector_map[s])) for s in prof["sectors"]}
    diagnostics["sector_counts"] = sector_counts

    min_sec = int(prof["min_anchors_per_sector"])
    for s in prof["sectors"]:
        if sector_counts[s] < min_sec:
            diagnostics["error"] = "weak_sector"
            diagnostics["failed_sector"] = s
            return {
                "status": "rejected",
                "reason": "anchor_unavailable",
                "diagnostics": diagnostics,
            }

    sector_p95s: dict[str, float] = {}
    for s in prof["sectors"]:
        idx = sector_map[s]
        sec_src = src_pts[idx]
        sec_dst = dst_pts[idx]
        pred_dst = apply_similarity(cand_arr, sec_src)
        residuals = np.linalg.norm(pred_dst - sec_dst, axis=1) * norm
        if len(residuals) == 0 or not np.all(np.isfinite(residuals)):
            diagnostics["error"] = "sector_p95_residual_exceeded"
            diagnostics["failed_sector"] = s
            return {
                "status": "rejected",
                "reason": "anchor_disagreement",
                "diagnostics": diagnostics,
            }
        p95 = float(np.percentile(residuals, 95))
        sector_p95s[s] = p95
        if not math.isfinite(p95) or p95 > float(prof["max_sector_p95_residual_norm_px"]):
            diagnostics["sector_p95_residuals"] = sector_p95s
            diagnostics["error"] = "sector_p95_residual_exceeded"
            diagnostics["failed_sector"] = s
            diagnostics["sector_p95_residual"] = p95
            return {
                "status": "rejected",
                "reason": "anchor_disagreement",
                "diagnostics": diagnostics,
            }

    diagnostics["sector_p95_residuals"] = sector_p95s

    anchor_matrix, fit_reason, fit_diag = crossfit_similarity(
        src_pts, dst_pts, w, h, prof, norm
    )
    diagnostics["anchor_fit_diagnostics"] = fit_diag
    if anchor_matrix is None:
        diagnostics["error"] = fit_reason
        if fit_reason in {
            "crossfit_disagreement",
            "rotation_out_of_bounds",
            "scale_out_of_bounds",
            "translation_out_of_bounds",
            "shear_detected",
            "reflection_or_singular",
            "nonfinite_matrix",
        }:
            reason = "anchor_disagreement"
        else:
            reason = "anchor_unavailable"
        return {
            "status": "rejected",
            "reason": reason,
            "diagnostics": diagnostics,
        }

    disp = float(
        compute_probe_displacements(
            cand_arr, anchor_matrix, w, h, float(prof["norm_long_edge"])
        )
    )
    diagnostics["candidate_anchor_agreement_norm_px"] = disp
    if not math.isfinite(disp) or disp > float(prof["agreement_probe_displacement"]):
        diagnostics["error"] = "probe_disagreement"
        return {
            "status": "rejected",
            "reason": "anchor_disagreement",
            "diagnostics": diagnostics,
        }

    return {
        "status": "admitted",
        "reason": None,
        "diagnostics": diagnostics,
    }
