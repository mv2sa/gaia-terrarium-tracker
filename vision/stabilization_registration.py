"""Precision GFTT/LK registration with disjoint spatial cross-fit (TS-00 v2).

One tracker (goodFeaturesToTrack + forward/backward Lucas-Kanade) produces full-resolution
tracks. The track set is split into spatially stratified folds of disjoint samples; each is fitted
independently and must agree with the other within the shared probe tolerance. The accepted
consensus is refit with an orientation-preserving similarity least-squares correction and
published. Both folds share the same LK bias: this is spatial cross validation of a single
tracker, not an independent algorithm and not a physical proof of scene stability.
"""

from __future__ import annotations

import math
from typing import Any, Mapping

import cv2
import numpy as np

from vision.stabilization_crossfit import (
    apply_similarity,
    consensus_inlier_mask,
    partition_disjoint_folds,
    ransac_similarity,
    similarity_from_points,
)
from vision.stabilization_geometry import (
    check_similarity_bounds,
    compute_probe_displacements,
    get_profile,
    identity_matrix,
    map_points_to_full_res,
    to_json_matrix,
)

VALIDATION_LABEL = "spatial_cross_validation_single_tracker"


def check_noncollinear(points: np.ndarray, min_spread_px: float = 5.0) -> bool:
    """Check that points have true 2D non-collinear spread (minor principal std >= min_spread_px)."""
    if len(points) < 3:
        return False
    cov = np.cov(points[:, 0], points[:, 1])
    evals = np.linalg.eigvalsh(cov)
    minor_std = math.sqrt(max(0.0, float(evals[0])))
    return bool(minor_std >= min_spread_px)


def check_spatial_distribution(
    points: np.ndarray,
    width: int,
    height: int,
    grid_cols: int = 4,
    grid_rows: int = 3,
    min_cells: int = 6,
    min_quadrants: int = 3,
) -> tuple[bool, int, int]:
    """Check that points cover at least min_cells in grid and min_quadrants."""
    if len(points) == 0:
        return False, 0, 0
    xs = points[:, 0]
    ys = points[:, 1]

    col_idx = np.clip((xs * grid_cols / width).astype(int), 0, grid_cols - 1)
    row_idx = np.clip((ys * grid_rows / height).astype(int), 0, grid_rows - 1)
    cell_idx = row_idx * grid_cols + col_idx
    unique_cells = len(np.unique(cell_idx))

    quad_x = np.where(xs < (width / 2.0), 0, 1)
    quad_y = np.where(ys < (height / 2.0), 0, 1)
    quad_idx = quad_y * 2 + quad_x
    unique_quads = len(np.unique(quad_idx))

    ok = (unique_cells >= min_cells) and (unique_quads >= min_quadrants)
    return ok, unique_cells, unique_quads


def _prepare_analysis_gray(
    image: np.ndarray,
    max_long_edge: int,
) -> tuple[np.ndarray, float, float]:
    """Convert an RGB image to gray analysis raster with full-resolution scaling factors."""
    if (
        not isinstance(image, np.ndarray)
        or image.dtype != np.uint8
        or image.ndim != 3
        or image.shape[2] != 3
    ):
        raise ValueError("invalid_image")
    h, w = image.shape[:2]
    if h < 4 or w < 4:
        raise ValueError("invalid_image")

    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
    long_edge = max(h, w)
    if long_edge <= max_long_edge:
        return gray, 1.0, 1.0

    scale = max_long_edge / long_edge
    w_a = max(1, round(w * scale))
    h_a = max(1, round(h * scale))
    gray_a = cv2.resize(gray, (w_a, h_a), interpolation=cv2.INTER_AREA)
    return gray_a, float(w) / float(w_a), float(h) / float(h_a)


def _lk_track_full_res(
    gray_ref_a: np.ndarray,
    gray_frame_a: np.ndarray,
    pts_ref_a: np.ndarray,
    scale_x: float,
    scale_y: float,
    norm: float,
    profile: Mapping[str, Any],
    win_size: tuple[int, int] = (21, 21),
    max_level: int = 3,
    initial_pts_a: np.ndarray | None = None,
    initial_back_pts_a: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Shared single-tracker forward/backward LK core returning full-resolution components.

    One implementation serves both the global precision tracker (window 21, level 3, unseeded) and
    the admission anchor tracker (single-scale window 7, level 0, seeded from the bounded patch
    search). ``initial_pts_a`` seeds the forward pass in frame-space; ``initial_back_pts_a``
    optionally seeds the backward pass with the *known original reference* coordinates so the
    backward read cannot drift onto frame-space pixels outside the anchor's fixed region. The global
    and historical callers pass neither and are byte-for-byte unchanged. The returned arrays are
    (frame_full, ref_full, back_full, status_fwd, status_bwd, valid); callers apply their own support
    threshold.
    """
    flags = 0
    next_pts: np.ndarray | None = None
    if initial_pts_a is not None:
        next_pts = np.array(initial_pts_a, dtype=np.float32, copy=True).reshape(-1, 1, 2)
        flags = cv2.OPTFLOW_USE_INITIAL_FLOW

    pts_frame_tracked, status_fwd, _ = cv2.calcOpticalFlowPyrLK(
        gray_ref_a,
        gray_frame_a,
        pts_ref_a,
        next_pts,
        winSize=win_size,
        maxLevel=max_level,
        flags=flags,
    )

    back_flags = 0
    back_next_pts: np.ndarray | None = None
    if initial_back_pts_a is not None:
        back_next_pts = np.array(initial_back_pts_a, dtype=np.float32, copy=True).reshape(-1, 1, 2)
        back_flags = cv2.OPTFLOW_USE_INITIAL_FLOW
    pts_ref_back, status_bwd, _ = cv2.calcOpticalFlowPyrLK(
        gray_frame_a,
        gray_ref_a,
        pts_frame_tracked,
        back_next_pts,
        winSize=win_size,
        maxLevel=max_level,
        flags=back_flags,
    )

    ref_full = map_points_to_full_res(pts_ref_a.reshape(-1, 2), scale_x, scale_y)
    frame_full = map_points_to_full_res(pts_frame_tracked.reshape(-1, 2), scale_x, scale_y)
    back_full = map_points_to_full_res(pts_ref_back.reshape(-1, 2), scale_x, scale_y)

    fb_error = (
        np.hypot(back_full[:, 0] - ref_full[:, 0], back_full[:, 1] - ref_full[:, 1]) * norm
    )
    status_fwd_flat = status_fwd.ravel()
    status_bwd_flat = status_bwd.ravel()
    valid = (
        (status_fwd_flat == 1)
        & (status_bwd_flat == 1)
        & (fb_error <= float(profile["tracking_fb_threshold_norm_px"]))
    )
    return frame_full, ref_full, back_full, status_fwd_flat, status_bwd_flat, valid


def _track_supplied_points(
    gray_ref_a: np.ndarray,
    gray_frame_a: np.ndarray,
    pts_a: np.ndarray,
    scale_x: float,
    scale_y: float,
    norm: float,
    profile: Mapping[str, Any],
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Narrow shared seam: run the global LK configuration on caller-supplied reference points.

    The sequence motion admission tracks its fixed reference sample with the same single tracker as
    the global precision path (window 21, level 3, unseeded); this exposes those raw tracks before
    any inlier filtering without duplicating the tracker.
    """
    return _lk_track_full_res(
        gray_ref_a,
        gray_frame_a,
        pts_a,
        scale_x,
        scale_y,
        norm,
        profile,
        win_size=(21, 21),
        max_level=3,
    )


def _track_precision_points(
    gray_ref_a: np.ndarray,
    gray_frame_a: np.ndarray,
    profile: Mapping[str, Any],
    scale_x: float,
    scale_y: float,
    norm: float,
    reference_mask: np.ndarray | None = None,
    seed_points: np.ndarray | None = None,
    sector_masks: Mapping[str, np.ndarray] | None = None,
) -> tuple[np.ndarray, np.ndarray] | None:
    """Track GFTT corners frame->reference and return full-resolution (source, destination) pairs.

    The forward/backward error is measured in full-resolution pixel centers and converted to
    normalized pixels before the profile gate, so the same threshold holds at every resolution.
    """
    min_supports = int(profile["min_support_points"])
    max_corners = int(profile["gftt_max_corners"])
    long_edge = max(gray_ref_a.shape)
    min_distance = max(3.0, 10.0 * float(long_edge) / 1920.0)

    if seed_points is not None:
        pts_ref_a = np.asarray(seed_points, dtype=np.float32).reshape(-1, 1, 2)
        if len(pts_ref_a) < min_supports:
            return None
    elif sector_masks is not None:
        per_sector = max(1, max_corners // len(sector_masks))
        collected = []
        for s_mask in sector_masks.values():
            pts_s = cv2.goodFeaturesToTrack(
                gray_ref_a,
                maxCorners=per_sector,
                qualityLevel=0.01,
                minDistance=min_distance,
                mask=s_mask,
            )
            if pts_s is not None and len(pts_s) > 0:
                collected.append(pts_s.reshape(-1, 2))
        if not collected:
            return None
        all_pts = np.vstack(collected)
        seen = set()
        unique = []
        for pt in all_pts:
            key = (round(float(pt[0]), 3), round(float(pt[1]), 3))
            if key not in seen:
                seen.add(key)
                unique.append(pt)
        if len(unique) < min_supports:
            return None
        pts_ref_a = np.array(unique, dtype=np.float32).reshape(-1, 1, 2)
    else:
        pts_ref_a = cv2.goodFeaturesToTrack(
            gray_ref_a,
            maxCorners=max_corners,
            qualityLevel=0.01,
            minDistance=min_distance,
            mask=reference_mask,
        )
        if pts_ref_a is None or len(pts_ref_a) < min_supports:
            return None

    frame_full, ref_full, back_full, status_fwd, status_bwd, valid = _lk_track_full_res(
        gray_ref_a, gray_frame_a, pts_ref_a, scale_x, scale_y, norm, profile
    )
    if int(valid.sum()) < min_supports:
        return None
    if (
        not np.all(np.isfinite(ref_full))
        or not np.all(np.isfinite(frame_full[status_fwd == 1]))
        or not np.all(np.isfinite(back_full[status_bwd == 1]))
    ):
        return None
    return frame_full[valid], ref_full[valid]


def crossfit_similarity(
    src_pts: np.ndarray,
    dst_pts: np.ndarray,
    width: int,
    height: int,
    profile: Mapping[str, Any],
    norm: float,
) -> tuple[np.ndarray | None, str | None, dict[str, Any]]:
    """Fit spatially stratified folds of disjoint samples and validate the final consensus."""
    diagnostics: dict[str, Any] = {
        "validation": VALIDATION_LABEL,
        "track_count": int(len(src_pts)),
    }
    fold_a, fold_b = partition_disjoint_folds(
        src_pts,
        width,
        height,
        int(profile["grid_cols"]),
        int(profile["grid_rows"]),
    )
    diagnostics["fold_sizes"] = [int(fold_a.sum()), int(fold_b.sum())]
    if int(fold_a.sum()) < int(profile["crossfit_min_inliers"]) or int(fold_b.sum()) < int(
        profile["crossfit_min_inliers"]
    ):
        return None, "crossfit_insufficient_folds", diagnostics

    threshold = float(profile["ransac_threshold_norm_px"]) / norm
    matrix_a, inliers_a = ransac_similarity(src_pts[fold_a], dst_pts[fold_a], threshold)
    matrix_b, inliers_b = ransac_similarity(src_pts[fold_b], dst_pts[fold_b], threshold)
    if matrix_a is None or inliers_a is None or matrix_b is None or inliers_b is None:
        return None, "crossfit_fit_failed", diagnostics

    min_fold = int(profile["crossfit_min_inliers"])
    min_ratio = float(profile["min_inlier_ratio"])
    count_a = int(inliers_a.sum())
    count_b = int(inliers_b.sum())
    ratio_a = float(count_a) / float(len(inliers_a))
    ratio_b = float(count_b) / float(len(inliers_b))
    diagnostics.update(
        {
            "fold_inlier_counts": [count_a, count_b],
            "fold_inlier_ratios": [ratio_a, ratio_b],
        }
    )
    if count_a < min_fold or ratio_a < min_ratio or count_b < min_fold or ratio_b < min_ratio:
        return None, "crossfit_insufficient_inliers", diagnostics

    agreement = float(
        compute_probe_displacements(
            matrix_a, matrix_b, width, height, float(profile["norm_long_edge"])
        )
    )
    diagnostics["crossfit_agreement_norm_px"] = agreement
    if agreement > float(profile["agreement_probe_displacement"]):
        return None, "crossfit_disagreement", diagnostics

    consensus = consensus_inlier_mask(src_pts, dst_pts, matrix_a, matrix_b, threshold)
    support = int(consensus.sum())
    support_ratio = float(support) / float(len(src_pts))
    diagnostics["consensus_inlier_count"] = support
    diagnostics["consensus_inlier_ratio"] = support_ratio
    if support < int(profile["min_support_points"]) or support_ratio < min_ratio:
        return None, "crossfit_consensus_insufficient", diagnostics

    consensus_src = src_pts[consensus]
    ok, cells_covered, quads_covered = check_spatial_distribution(
        consensus_src,
        width,
        height,
        grid_cols=int(profile["grid_cols"]),
        grid_rows=int(profile["grid_rows"]),
        min_cells=int(profile["min_grid_cells"]),
        min_quadrants=int(profile["min_quadrants"]),
    )
    diagnostics["cells_covered"] = cells_covered
    diagnostics["quadrants_covered"] = quads_covered
    if not ok:
        return None, "crossfit_concentrated", diagnostics

    if not check_noncollinear(consensus_src):
        return None, "crossfit_collinear", diagnostics

    refined = similarity_from_points(consensus_src, dst_pts[consensus])
    if refined is None:
        return None, "crossfit_refit_failed", diagnostics

    bounds_ok, reason, bound_diag = check_similarity_bounds(refined, width, height, profile)
    if not bounds_ok:
        return None, reason, diagnostics
    diagnostics.update(bound_diag)

    # Re-validate only the already-accepted consensus under the final refit matrix. No rejected
    # track is recruited and no second refit runs: a precision transform must still support the
    # same evidence after correction, otherwise the job falls back to the untouched baseline.
    final_residual = np.linalg.norm(
        apply_similarity(refined, consensus_src) - dst_pts[consensus], axis=1
    )
    final_mask = final_residual <= threshold
    final_count = int(final_mask.sum())
    final_ratio = float(final_count) / float(len(src_pts))
    diagnostics["final_inlier_count"] = final_count
    diagnostics["final_inlier_ratio"] = final_ratio
    if final_count < int(profile["min_support_points"]) or final_ratio < min_ratio:
        return None, "crossfit_final_support_insufficient", diagnostics

    final_src = consensus_src[final_mask]
    final_ok, final_cells, final_quads = check_spatial_distribution(
        final_src,
        width,
        height,
        grid_cols=int(profile["grid_cols"]),
        grid_rows=int(profile["grid_rows"]),
        min_cells=int(profile["min_grid_cells"]),
        min_quadrants=int(profile["min_quadrants"]),
    )
    diagnostics["final_cells_covered"] = final_cells
    diagnostics["final_quadrants_covered"] = final_quads
    if not final_ok:
        return None, "crossfit_final_concentrated", diagnostics

    if not check_noncollinear(final_src):
        return None, "crossfit_final_collinear", diagnostics

    return refined, None, diagnostics


def estimate_to_reference(
    reference: np.ndarray,
    frame: np.ndarray,
    profile: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Estimate a full-resolution source-to-reference similarity transform with cross validation."""
    cv2.setNumThreads(1)
    if cv2.getNumThreads() != 1:
        raise RuntimeError("opencv_threads_mismatch")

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
        raise ValueError("invalid_input_frames")

    if reference.shape != frame.shape:
        return {
            "matrix": identity_matrix(),
            "status": "unsupported",
            "reason": "geometry_mismatch",
            "diagnostics": {},
        }

    prof = get_profile(profile)
    h, w = reference.shape[:2]
    max_long_edge = int(prof["max_analysis_long_edge"])

    gray_ref, scale_ref_x, scale_ref_y = _prepare_analysis_gray(reference, max_long_edge)
    gray_frame, scale_frame_x, scale_frame_y = _prepare_analysis_gray(frame, max_long_edge)

    norm = float(prof["norm_long_edge"]) / float(max(w, h))
    tracks = _track_precision_points(
        gray_ref,
        gray_frame,
        prof,
        scale_frame_x,
        scale_frame_y,
        norm,
    )
    if tracks is None:
        return {
            "matrix": identity_matrix(),
            "status": "unsupported",
            "reason": "insufficient_tracks",
            "diagnostics": {"validation": VALIDATION_LABEL},
        }

    src_pts, dst_pts = tracks
    matrix, reason, diagnostics = crossfit_similarity(src_pts, dst_pts, w, h, prof, norm)
    if matrix is None:
        return {
            "matrix": identity_matrix(),
            "status": "unsupported",
            "reason": reason,
            "diagnostics": diagnostics,
        }

    deadband_px = compute_probe_displacements(
        matrix, np.eye(3), w, h, float(prof["norm_long_edge"])
    )
    diagnostics["deadband_norm_px"] = float(deadband_px)
    if deadband_px <= float(prof["deadband_probe_displacement"]):
        diagnostics["deadband_applied"] = True
        final_matrix = identity_matrix()
    else:
        diagnostics["deadband_applied"] = False
        final_matrix = to_json_matrix(matrix)

    return {
        "matrix": final_matrix,
        "status": "supported",
        "reason": None,
        "diagnostics": diagnostics,
    }
