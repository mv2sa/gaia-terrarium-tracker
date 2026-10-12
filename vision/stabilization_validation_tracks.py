"""Fixed reference sample and raw validation tracks for sequence motion admission.

Two sampling versions share one tracker and admission policy:

* v4 (historical, explicit ``version`` 4) detects a fixed 4x3 half-open coarse grid on unmodified
  first-frame grayscale, quota 84 in the first four cells and 83 in the remaining eight.
* v5 (active default) detects a fine ``sampling_cols``x``sampling_rows`` (32x24) half-open grid,
  cell-local quota ``1 + floor((i+1)*232/nFine) - floor(i*232/nFine)`` (telescoping to
  ``nFine + 232``), then maps the selected coordinates into the existing canonical 4x3 coarse cell
  IDs. Each cell runs native goodFeaturesToTrack on the true-image crop plus a four-analysis-pixel
  clipped halo with a ROI-local mask selecting exactly the fine cell (no fabricated padding), which
  is bit-identical to the earlier full-raster masked detector. Empty or feature-poor cells are
  skipped and their unused quota is never redistributed; a grid whose telescoping maximum exceeds
  the total quota is rejected before any detection.

Both use cell-local goodFeaturesToTrack at quality 0.01 with the existing minimum-distance rule,
unmodified grayscale at an analysis long edge of at most 1,920, and the shared single 21x21
level-3 Lucas-Kanade tracker. The sample is detected ONCE on the first reference; IDs, reference
coordinates, and coarse cell assignments stay fixed for the whole sequence, and the raw available
tracks are exposed before any global inlier filtering.

This is spatial corroboration using one tracker, not an independent sensor or a semantic background
proof; localized foreground motion covering the majority of the sample remains observationally
ambiguous by design.
"""

from __future__ import annotations

from typing import Any, Mapping

import cv2
import numpy as np

from vision.stabilization_registration import _prepare_analysis_gray, _track_supplied_points

REFERENCE_GRID_COLS = 4
REFERENCE_GRID_ROWS = 3
REFERENCE_CELL_QUOTA_PRIMARY = 84
REFERENCE_CELL_QUOTA_SECONDARY = 83
REFERENCE_TOTAL_QUOTA = 1000
REFERENCE_MAX_ANALYSIS_LONG_EDGE = 1920
REFERENCE_DEFAULT_VERSION = 5

FINE_SAMPLING_COLS = 32
FINE_SAMPLING_ROWS = 24
FINE_QUOTA_NUMERATOR = 232
FINE_HALO_PX = 4


def _profile_value(profile: Mapping[str, Any] | None, key: str, default: Any) -> Any:
    if profile is None:
        return default
    return profile.get(key, default)


def _fine_cell_quota(index: int, cell_count: int) -> int:
    """Cell-local fine quota from the frozen telescoping partition (1 or 2 per cell)."""
    return 1 + ((index + 1) * FINE_QUOTA_NUMERATOR) // cell_count - (index * FINE_QUOTA_NUMERATOR) // cell_count


def _fine_sample_capacity(sampling_cols: int, sampling_rows: int) -> int:
    """Exact telescoping maximum sample count for a fine grid (cells plus the frozen numerator)."""
    return sampling_cols * sampling_rows + FINE_QUOTA_NUMERATOR


def _coarse_cell_ids(
    points: list[tuple[float, float]], width: int, height: int, cols: int, rows: int
) -> list[int]:
    """Map selected analysis coordinates onto the canonical half-open 4x3 coarse cells."""
    col_edges = np.array([(col * width) // cols for col in range(cols + 1)], dtype=np.float64)
    row_edges = np.array([(row * height) // rows for row in range(rows + 1)], dtype=np.float64)
    cells: list[int] = []
    for x, y in points:
        col = min(max(int(np.searchsorted(col_edges, x, side="right")) - 1, 0), cols - 1)
        row = min(max(int(np.searchsorted(row_edges, y, side="right")) - 1, 0), rows - 1)
        cells.append(row * cols + col)
    return cells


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


def _detect_cell_points_roi(
    gray: np.ndarray,
    x0: int,
    x1: int,
    y0: int,
    y1: int,
    quota: int,
    min_distance: float,
    halo: int = FINE_HALO_PX,
) -> np.ndarray | None:
    """v5 padded-ROI detector: native GFTT on the true-image cell crop plus a clipped halo.

    The ROI is the exact fine cell grown by ``halo`` analysis pixels and clipped to the true image
    bounds (never padded or painted). A ROI-local mask selects exactly the fine cell, so halo pixels
    are unmodified context but never selected. Returned coordinates are translated back by the ROI
    integer origin.
    """
    if x1 <= x0 or y1 <= y0:
        return None
    height, width = gray.shape[:2]
    roi_x0 = max(0, x0 - halo)
    roi_y0 = max(0, y0 - halo)
    roi_x1 = min(width, x1 + halo)
    roi_y1 = min(height, y1 + halo)
    roi = gray[roi_y0:roi_y1, roi_x0:roi_x1]
    mask = np.zeros(roi.shape[:2], dtype=np.uint8)
    mask[y0 - roi_y0 : y1 - roi_y0, x0 - roi_x0 : x1 - roi_x0] = 255
    found = cv2.goodFeaturesToTrack(
        roi,
        maxCorners=quota,
        qualityLevel=0.01,
        minDistance=min_distance,
        mask=mask,
    )
    if found is None:
        return None
    points = found.reshape(-1, 2).astype(np.float64)
    points[:, 0] += roi_x0
    points[:, 1] += roi_y0
    return points


def _sample_result(
    reference: np.ndarray,
    gray: np.ndarray,
    scale_x: float,
    scale_y: float,
    points: list[tuple[float, float]],
    cell_ids: list[int],
    grid_cols: int,
    grid_rows: int,
) -> dict[str, Any]:
    h_a, w_a = gray.shape[:2]
    return {
        "reference_gray": gray,
        "scale_x": scale_x,
        "scale_y": scale_y,
        "width": int(reference.shape[1]),
        "height": int(reference.shape[0]),
        "analysis_width": int(w_a),
        "analysis_height": int(h_a),
        "grid_cols": grid_cols,
        "grid_rows": grid_rows,
        "points_a": np.array(points, dtype=np.float64).reshape(-1, 2),
        "ids": np.arange(len(points), dtype=np.int64),
        "cell_ids": np.array(cell_ids, dtype=np.int64),
    }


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


def _build_reference_sample_fine(
    reference: np.ndarray,
    profile: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """The active v5 fine-grid detector, mapped onto canonical coarse cells."""
    max_long_edge = int(_profile_value(profile, "max_analysis_long_edge", REFERENCE_MAX_ANALYSIS_LONG_EDGE))
    grid_cols = int(_profile_value(profile, "grid_cols", REFERENCE_GRID_COLS))
    grid_rows = int(_profile_value(profile, "grid_rows", REFERENCE_GRID_ROWS))
    sampling_cols = int(_profile_value(profile, "sampling_cols", FINE_SAMPLING_COLS))
    sampling_rows = int(_profile_value(profile, "sampling_rows", FINE_SAMPLING_ROWS))
    total_quota = int(_profile_value(profile, "total_quota", REFERENCE_TOTAL_QUOTA))
    if (
        grid_cols < 1
        or grid_rows < 1
        or sampling_cols < 1
        or sampling_rows < 1
        or total_quota < 1
        or sampling_cols % grid_cols != 0
        or sampling_rows % grid_rows != 0
    ):
        raise ValueError("invalid_profile")
    if _fine_sample_capacity(sampling_cols, sampling_rows) > min(total_quota, REFERENCE_TOTAL_QUOTA):
        raise ValueError("invalid_profile")

    gray, scale_x, scale_y = _prepare_analysis_gray(reference, max_long_edge)
    h_a, w_a = gray.shape[:2]
    min_distance = max(3.0, 10.0 * float(max(h_a, w_a)) / 1920.0)

    col_edges = [(col * w_a) // sampling_cols for col in range(sampling_cols + 1)]
    row_edges = [(row * h_a) // sampling_rows for row in range(sampling_rows + 1)]
    cell_count = sampling_cols * sampling_rows

    points: list[tuple[float, float]] = []
    for index in range(cell_count):
        row, col = divmod(index, sampling_cols)
        quota = _fine_cell_quota(index, cell_count)
        found = _detect_cell_points_roi(
            gray, col_edges[col], col_edges[col + 1], row_edges[row], row_edges[row + 1], quota, min_distance
        )
        if found is not None:
            for pt in found:
                points.append((float(pt[0]), float(pt[1])))

    cell_ids = _coarse_cell_ids(points, w_a, h_a, grid_cols, grid_rows)
    return _sample_result(reference, gray, scale_x, scale_y, points, cell_ids, grid_cols, grid_rows)


def build_reference_sample(
    reference: np.ndarray,
    profile: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Detect the fixed reference sample once on unmodified grayscale.

    ``version`` 5 (the active default) uses the fine 32x24 grid; an explicit historical
    ``version`` 4 (or any older label) uses the original 4x3 coarse detector. Raises
    ``ValueError('invalid_image')`` for a malformed raster (via the shared analysis resize) so a
    malformed source fails loudly rather than silently degrading the job.
    """
    version = int(_profile_value(profile, "version", REFERENCE_DEFAULT_VERSION))
    if version >= 5:
        return _build_reference_sample_fine(reference, profile)
    return _build_reference_sample_coarse(reference, profile)


def track_reference_sample(
    sample: Mapping[str, Any],
    frame: np.ndarray,
    profile: Mapping[str, Any] | None = None,
) -> dict[str, np.ndarray] | None:
    """Track the fixed reference sample into one frame and return raw available tracks.

    Availability requires both forward/backward status, finite coordinates, forward/backward error
    within the normalized gate, and whole-image source and reference bounds, decided before any
    fitting. Returns ``None`` when no sample track is available (the admission treats that as
    missing candidate evidence).
    """
    for key in ("reference_gray", "points_a", "ids", "cell_ids", "width", "height"):
        if key not in sample:
            raise ValueError("invalid_reference_sample")
    reference_gray = sample["reference_gray"]
    points_a = np.asarray(sample["points_a"], dtype=np.float64)
    if points_a.ndim != 2 or points_a.shape[1] != 2:
        raise ValueError("invalid_reference_sample")

    max_long_edge = int(_profile_value(profile, "max_analysis_long_edge", REFERENCE_MAX_ANALYSIS_LONG_EDGE))
    fb_threshold = float(_profile_value(profile, "tracking_fb_threshold_norm_px", 0.5))
    norm_long_edge = float(_profile_value(profile, "norm_long_edge", 1920.0))
    width = int(sample["width"])
    height = int(sample["height"])
    norm = norm_long_edge / float(max(width, height))

    if len(points_a) == 0:
        return None

    gray_frame, scale_frame_x, scale_frame_y = _prepare_analysis_gray(frame, max_long_edge)
    pts = points_a.astype(np.float32).reshape(-1, 1, 2)
    frame_full, ref_full, back_full, status_fwd, status_bwd, valid = _track_supplied_points(
        reference_gray,
        gray_frame,
        pts,
        scale_frame_x,
        scale_frame_y,
        norm,
        {"tracking_fb_threshold_norm_px": fb_threshold},
    )

    if not (
        np.all(np.isfinite(ref_full))
        and np.all(np.isfinite(frame_full[status_fwd == 1]))
        and np.all(np.isfinite(back_full[status_bwd == 1]))
    ):
        return None

    finite = np.isfinite(frame_full).all(axis=1) & np.isfinite(ref_full).all(axis=1)
    src_in_bounds = (
        (frame_full[:, 0] >= 0.0)
        & (frame_full[:, 0] <= float(width - 1))
        & (frame_full[:, 1] >= 0.0)
        & (frame_full[:, 1] <= float(height - 1))
    )
    ref_in_bounds = (
        (ref_full[:, 0] >= 0.0)
        & (ref_full[:, 0] <= float(width - 1))
        & (ref_full[:, 1] >= 0.0)
        & (ref_full[:, 1] <= float(height - 1))
    )
    available = valid & finite & src_in_bounds & ref_in_bounds
    if int(available.sum()) == 0:
        return None

    return {
        "ref_ids": np.asarray(sample["ids"], dtype=np.int64)[available],
        "cell_ids": np.asarray(sample["cell_ids"], dtype=np.int64)[available],
        "src_pts": frame_full[available],
        "dst_pts": ref_full[available],
    }


__all__ = [
    "FINE_HALO_PX",
    "FINE_QUOTA_NUMERATOR",
    "FINE_SAMPLING_COLS",
    "FINE_SAMPLING_ROWS",
    "REFERENCE_CELL_QUOTA_PRIMARY",
    "REFERENCE_CELL_QUOTA_SECONDARY",
    "REFERENCE_DEFAULT_VERSION",
    "REFERENCE_GRID_COLS",
    "REFERENCE_GRID_ROWS",
    "REFERENCE_TOTAL_QUOTA",
    "_fine_sample_capacity",
    "build_reference_sample",
    "track_reference_sample",
]
