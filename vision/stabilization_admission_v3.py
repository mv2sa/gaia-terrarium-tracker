"""Admission v3 configuration and runtime: fixed 2% sector anchor corroboration (TS-00).

Kept separate from the historical v1/v2 admission module so the active v3 path is cohesive and the
review surface small. The v3 profile, its numeric validator, and the admission runtime live here;
``stabilization_admission`` re-exports them and dispatches by version.
"""

from __future__ import annotations

import math
from types import MappingProxyType
from typing import Any, Mapping

import numpy as np

from vision.stabilization_anchor_tracking import track_anchor_correspondences
from vision.stabilization_crossfit import apply_similarity
from vision.stabilization_geometry import compute_probe_displacements
from vision.stabilization_registration import (
    _prepare_analysis_gray,
    check_noncollinear,
    check_spatial_distribution,
    crossfit_similarity,
)

VALIDATION_LABEL = "spatial_corroboration_single_tracker"

SECTOR_NAMES: tuple[str, ...] = (
    "top_left",
    "top_right",
    "bottom_left",
    "bottom_right",
    "left_top",
    "left_bottom",
    "right_top",
    "right_bottom",
)

ADMISSION_PROFILE_V3 = MappingProxyType(
    {
        "id": "timelapse-stabilization-admission-v3",
        "version": 3,
        "perimeter_band_ratio": 0.02,
        "min_anchors_per_sector": 3,
        "min_support_points": 30,
        "min_total_anchors": 30,
        "min_inlier_ratio": 0.65,
        "max_anchor_residual_norm_px": 0.75,
        "agreement_probe_displacement": 0.75,
        "min_grid_cells": 6,
        "min_quadrants": 3,
        "min_spread_px": 5.0,
        "gftt_max_corners": 1000,
        "gftt_quality_level": 0.01,
        "anchor_win_size": 7,
        "anchor_max_level": 0,
        "anchor_footprint_radius_px": 5,
        "anchor_patch_radius_px": 3,
        "anchor_min_correlation": 0.90,
        "anchor_peak_separation": 0.05,
        "anchor_peak_suppress_radius": 2,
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


def _validate_v3_params(merged: Mapping[str, Any]) -> None:
    """Frozen v3 numeric acceptance range for the fixed-sector anchor profile."""
    if not (
        (0.0 < float(merged["perimeter_band_ratio"]) <= 0.25)
        and isinstance(merged["min_anchors_per_sector"], int)
        and merged["min_anchors_per_sector"] >= 1
        and isinstance(merged["min_total_anchors"], int)
        and merged["min_total_anchors"] >= 3
        and isinstance(merged["min_support_points"], int)
        and merged["min_support_points"] >= 3
        and (0.0 < float(merged["min_inlier_ratio"]) <= 1.0)
        and (0.0 < float(merged["max_anchor_residual_norm_px"]) <= 20.0)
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
        and (0.0 < float(merged["gftt_quality_level"]) <= 1.0)
        and isinstance(merged["anchor_win_size"], int)
        and merged["anchor_win_size"] >= 3
        and merged["anchor_win_size"] % 2 == 1
        and isinstance(merged["anchor_max_level"], int)
        and merged["anchor_max_level"] >= 0
        and isinstance(merged["anchor_footprint_radius_px"], int)
        and 0 <= merged["anchor_footprint_radius_px"] <= 50
        and isinstance(merged["anchor_patch_radius_px"], int)
        and 0 <= merged["anchor_patch_radius_px"] <= 50
        and (0.0 < float(merged["anchor_min_correlation"]) <= 1.0)
        and (0.0 <= float(merged["anchor_peak_separation"]) <= 1.0)
        and isinstance(merged["anchor_peak_suppress_radius"], int)
        and merged["anchor_peak_suppress_radius"] >= 0
        and (0.0 < float(merged["tracking_fb_threshold_norm_px"]) <= 10.0)
        and (0.0 < float(merged["ransac_threshold_norm_px"]) <= 10.0)
        and isinstance(merged["crossfit_min_inliers"], int)
        and merged["crossfit_min_inliers"] >= 3
        and float(merged["norm_long_edge"]) >= 100.0
        and isinstance(merged["max_analysis_long_edge"], int)
        and merged["max_analysis_long_edge"] >= 100
    ):
        raise ValueError("invalid_profile")


def _v3_reject(reason: str, error: str, diagnostics: dict[str, Any], **extra: Any) -> dict[str, Any]:
    """Build a v3 veto result with a stable public reason and explicit diagnostic error."""
    diagnostics = {**diagnostics, "error": error, **extra}
    return {"status": "rejected", "reason": reason, "diagnostics": diagnostics}


def validate_perimeter_admission_v3(
    reference: np.ndarray,
    frame: np.ndarray,
    cand_arr: np.ndarray,
    prof: Mapping[str, Any],
    width: int,
    height: int,
) -> dict[str, Any]:
    """Fixed 2% outer-sector, candidate-independent anchor corroboration (admission v3).

    Every eligible observable correspondence must agree with the candidate within 0.75 normalized
    pixels (a maximum over all anchors, replacing the v2 sector percentile) before the unchanged
    disjoint cross-fit and probe agreement gates. All eight sectors need three anchors and total
    support needs thirty. Failure is reported only as ``anchor_unavailable`` or
    ``anchor_disagreement``; the global registration fit is never refit here.
    """
    max_long_edge = int(prof["max_analysis_long_edge"])
    gray_ref, scale_ref_x, scale_ref_y = _prepare_analysis_gray(reference, max_long_edge)
    gray_frame, scale_frame_x, scale_frame_y = _prepare_analysis_gray(frame, max_long_edge)
    norm = float(prof["norm_long_edge"]) / float(max(width, height))

    tracked = track_anchor_correspondences(
        gray_ref,
        gray_frame,
        width,
        height,
        prof,
        scale_ref_x,
        scale_ref_y,
        scale_frame_x,
        scale_frame_y,
        norm,
    )
    diagnostics: dict[str, Any] = {"validation": VALIDATION_LABEL}
    if tracked is None:
        return _v3_reject("anchor_unavailable", "insufficient_tracks", diagnostics)

    src_pts = tracked["src_pts"]
    dst_pts = tracked["dst_pts"]
    sector_map = tracked["sector_map"]
    diagnostics["anchor_count"] = int(tracked["anchor_count"])
    diagnostics["supported_anchor_count"] = int(len(src_pts))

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
        return _v3_reject("anchor_unavailable", "malformed_tracks", diagnostics)

    if len(src_pts) < int(prof["min_total_anchors"]):
        return _v3_reject("anchor_unavailable", "insufficient_total_anchors", diagnostics)

    # Mandatory pre-crossfit gate: the maximum residual over ALL eligible observable anchors.
    predicted = apply_similarity(cand_arr, src_pts)
    residuals = np.linalg.norm(predicted - dst_pts, axis=1) * norm
    if not np.all(np.isfinite(residuals)):
        return _v3_reject("anchor_disagreement", "all_residual_nonfinite", diagnostics)
    max_residual = float(np.max(residuals))
    diagnostics["all_residual_max_norm_px"] = max_residual
    if max_residual > float(prof["max_anchor_residual_norm_px"]):
        return _v3_reject("anchor_disagreement", "all_residual_exceeded", diagnostics)

    ok_dist, cells, quads = check_spatial_distribution(
        dst_pts,
        width,
        height,
        grid_cols=int(prof["grid_cols"]),
        grid_rows=int(prof["grid_rows"]),
        min_cells=int(prof["min_grid_cells"]),
        min_quadrants=int(prof["min_quadrants"]),
    )
    diagnostics["cells_covered"] = cells
    diagnostics["quadrants_covered"] = quads
    if not ok_dist:
        return _v3_reject("anchor_unavailable", "crossfit_concentrated", diagnostics)

    if not check_noncollinear(dst_pts, min_spread_px=float(prof["min_spread_px"])):
        return _v3_reject("anchor_unavailable", "crossfit_collinear", diagnostics)

    sector_counts = {s: int(len(sector_map[s])) for s in prof["sectors"]}
    diagnostics["sector_counts"] = sector_counts
    for s in prof["sectors"]:
        if sector_counts[s] < int(prof["min_anchors_per_sector"]):
            return _v3_reject("anchor_unavailable", "weak_sector", diagnostics, failed_sector=s)

    anchor_matrix, fit_reason, fit_diag = crossfit_similarity(
        src_pts, dst_pts, width, height, prof, norm
    )
    diagnostics["anchor_fit_diagnostics"] = fit_diag
    if anchor_matrix is None:
        if fit_reason in {
            "crossfit_disagreement",
            "rotation_out_of_bounds",
            "scale_out_of_bounds",
            "translation_out_of_bounds",
            "shear_detected",
            "reflection_or_singular",
            "nonfinite_matrix",
        }:
            return _v3_reject("anchor_disagreement", str(fit_reason), diagnostics)
        return _v3_reject("anchor_unavailable", str(fit_reason), diagnostics)

    disp = float(
        compute_probe_displacements(
            cand_arr, anchor_matrix, width, height, float(prof["norm_long_edge"])
        )
    )
    diagnostics["candidate_anchor_agreement_norm_px"] = disp
    if not math.isfinite(disp) or disp > float(prof["agreement_probe_displacement"]):
        return _v3_reject("anchor_disagreement", "probe_disagreement", diagnostics)

    return {"status": "admitted", "reason": None, "diagnostics": diagnostics}


__all__ = [
    "ADMISSION_PROFILE_V3",
    "SECTOR_NAMES",
    "VALIDATION_LABEL",
    "_validate_v3_params",
    "validate_perimeter_admission_v3",
]
