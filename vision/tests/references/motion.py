"""Test-only frozen v4 policy and coarse sampling; motion math stays shared."""
from __future__ import annotations
import math
from types import MappingProxyType
from typing import Any, Mapping
import cv2
import numpy as np
from vision import stabilization_motion_admission as shared
from vision.stabilization_motion_admission import (
    MAX_SAMPLE_IDS as MAX_SAMPLE_IDS,
    ADMISSION_PROFILE_V5 as ADMISSION_PROFILE_V5,
    _validate_motion_params,
    _validate_v5_params as _validate_v5_params,
)
from vision.stabilization_validation_tracks import (
    REFERENCE_MAX_ANALYSIS_LONG_EDGE, REFERENCE_GRID_COLS, REFERENCE_GRID_ROWS,
    REFERENCE_CELL_QUOTA_PRIMARY, REFERENCE_CELL_QUOTA_SECONDARY,
    _profile_value, _sample_result, _prepare_analysis_gray, _build_reference_sample_fine,
)

# The historical resolver exports the shared validators under its frozen API names.
_validate_v4_params = _validate_motion_params

ADMISSION_PROFILE_V4 = MappingProxyType(
    {
        "id": "timelapse-stabilization-admission-v4",
        "version": 4,
        "max_candidate_residual_norm_px": 0.75,
        "min_support_tracks": 30,
        "min_support_ratio": 0.65,
        "min_represented_cells": 6,
        "min_cell_inliers": 3,
        "min_quadrants": 3,
        "min_pca_spread_px": 5.0,
        "alternative_min_supports": 12,
        "alternative_min_cells": 3,
        "alternative_min_quadrants": 2,
        "probe_disagreement_norm_px": 0.75,
        "strong_min_supports": 30,
        "strong_min_cells": 6,
        "strong_min_quadrants": 3,
        "cohort_shared_ids": 12,
        "min_validated_nonidentity": 2,
        "ransac_threshold_norm_px": 0.75,
        "tracking_fb_threshold_norm_px": 0.5,
        "grid_cols": 4,
        "grid_rows": 3,
        "norm_long_edge": 1920.0,
        "max_analysis_long_edge": 1920,
        "cell_quota_primary": 84,
        "cell_quota_secondary": 83,
        "total_quota": 1000,
    }
)

def _resolve_motion_profile(profile: Mapping[str, Any] | None) -> dict[str, Any]:
    """Resolve a v4/v5 sequence motion profile over the immutable v4 policy base."""
    if profile is None:
        return dict(ADMISSION_PROFILE_V4)
    if not isinstance(profile, Mapping):
        raise ValueError("invalid_profile")
    merged = dict(ADMISSION_PROFILE_V4)
    merged.update(profile)
    for key, value in merged.items():
        if key == "id":
            continue
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
            raise ValueError("invalid_profile")
    return merged

_resolve_v4_profile = _resolve_motion_profile

def _detect_cell_points_fullraster(
    gray: np.ndarray,
    x0: int,
    x1: int,
    y0: int,
    y1: int,
    quota: int,
    min_distance: float,
) -> np.ndarray | None:
    """The frozen full-raster masked detector (v4 coarse path, unchanged)."""
    if x1 <= x0 or y1 <= y0:
        return None
    mask = np.zeros(gray.shape[:2], dtype=np.uint8)
    mask[y0:y1, x0:x1] = 255
    return cv2.goodFeaturesToTrack(
        gray,
        maxCorners=quota,
        qualityLevel=0.01,
        minDistance=min_distance,
        mask=mask,
    )

def _build_reference_sample_coarse(
    reference: np.ndarray,
    profile: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """The frozen v4 4x3 coarse detector (explicit historical version 4)."""
    max_long_edge = int(_profile_value(profile, "max_analysis_long_edge", REFERENCE_MAX_ANALYSIS_LONG_EDGE))
    grid_cols = int(_profile_value(profile, "grid_cols", REFERENCE_GRID_COLS))
    grid_rows = int(_profile_value(profile, "grid_rows", REFERENCE_GRID_ROWS))
    primary = int(_profile_value(profile, "cell_quota_primary", REFERENCE_CELL_QUOTA_PRIMARY))
    secondary = int(_profile_value(profile, "cell_quota_secondary", REFERENCE_CELL_QUOTA_SECONDARY))
    if grid_cols < 1 or grid_rows < 1 or primary < 1 or secondary < 1:
        raise ValueError("invalid_profile")

    gray, scale_x, scale_y = _prepare_analysis_gray(reference, max_long_edge)
    h_a, w_a = gray.shape[:2]
    min_distance = max(3.0, 10.0 * float(max(h_a, w_a)) / 1920.0)

    col_edges = [(col * w_a) // grid_cols for col in range(grid_cols + 1)]
    row_edges = [(row * h_a) // grid_rows for row in range(grid_rows + 1)]

    points: list[tuple[float, float]] = []
    cell_ids: list[int] = []
    cell_index = 0
    for row in range(grid_rows):
        for col in range(grid_cols):
            quota = primary if cell_index < REFERENCE_GRID_COLS else secondary
            found = _detect_cell_points_fullraster(
                gray, col_edges[col], col_edges[col + 1], row_edges[row], row_edges[row + 1], quota, min_distance
            )
            if found is not None:
                for pt in found.reshape(-1, 2):
                    points.append((float(pt[0]), float(pt[1])))
                    cell_ids.append(cell_index)
            cell_index += 1

    return _sample_result(reference, gray, scale_x, scale_y, points, cell_ids, grid_cols, grid_rows)

def build_reference_sample(reference, profile=None):
    if profile is not None and int(profile.get("version", 4)) >= 5:
        return _build_reference_sample_fine(reference, profile)
    return _build_reference_sample_coarse(reference, profile)

class SequenceMotionAdmission(shared._SequenceMotionAdmission):
    def __init__(self, frame_count, reference_sample, profile=None):
        super().__init__(frame_count, reference_sample, _resolve_motion_profile(profile))

def create_sequence_motion_admission(frame_count, reference_sample, profile=None):
    return SequenceMotionAdmission(frame_count, reference_sample, profile)
