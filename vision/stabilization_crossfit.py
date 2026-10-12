"""Disjoint spatial cross-fit and orientation-preserving similarity refit for TS-00 v2.

The precision tracker fits two spatially stratified folds of disjoint samples from the same
GFTT/LK track set and only accepts a transform when both folds agree within the shared probe
tolerance. This is spatial cross validation of one tracker (both folds share the same LK bias),
not an independent algorithm, a physical proof, or a claim that the scene is stable.
"""

from __future__ import annotations

import numpy as np

import cv2


def apply_similarity(matrix: np.ndarray, points: np.ndarray) -> np.ndarray:
    """Map full-resolution 2D points (source) through a 3x3 similarity matrix."""
    pts = np.asarray(points, dtype=np.float64)
    if pts.size == 0:
        return np.empty((0, 2), dtype=np.float64)
    homog = np.hstack([pts, np.ones((pts.shape[0], 1), dtype=np.float64)])
    return (np.asarray(matrix, dtype=np.float64) @ homog.T).T[:, :2]


def similarity_from_points(src_pts: np.ndarray, dst_pts: np.ndarray) -> np.ndarray | None:
    """Orientation-preserving similarity (positive scale + rotation) mapping src -> dst.

    Umeyama-style closed form; the reflection is forbidden by construction, so the result is a
    valid source-to-reference similarity rather than a mirrored fit. Non-finite or degenerate
    input returns None instead of panicking in the SVD, so a NaN is never published.
    """
    src = np.asarray(src_pts, dtype=np.float64)
    dst = np.asarray(dst_pts, dtype=np.float64)
    if src.ndim != 2 or src.shape != dst.shape or src.shape[0] < 2 or src.shape[1] != 2:
        return None
    if not (np.isfinite(src).all() and np.isfinite(dst).all()):
        return None
    mean_src = src.mean(axis=0)
    mean_dst = dst.mean(axis=0)
    src_c = src - mean_src
    dst_c = dst - mean_dst
    var_src = float((src_c * src_c).sum()) / src.shape[0]
    if var_src <= 1e-12:
        return None
    cov = (dst_c.T @ src_c) / src.shape[0]
    try:
        u, singular, vt = np.linalg.svd(cov)
    except np.linalg.LinAlgError:
        return None
    flip = float(np.sign(np.linalg.det(u @ vt)))
    rot = u @ np.diag([1.0, flip]) @ vt
    scale = float(np.dot(singular, np.array([1.0, flip]))) / var_src
    if not np.isfinite(scale) or not np.isfinite(rot).all():
        return None
    translation = mean_dst - scale * (rot @ mean_src)
    matrix = np.eye(3, dtype=np.float64)
    matrix[:2, :2] = scale * rot
    matrix[:2, 2] = translation
    return matrix


def ransac_similarity(
    src_pts: np.ndarray,
    dst_pts: np.ndarray,
    threshold: float,
) -> tuple[np.ndarray | None, np.ndarray | None]:
    """RANSAC partial-affine fit in full-resolution pixels; returns (matrix, inlier mask)."""
    src = np.asarray(src_pts, dtype=np.float32)
    dst = np.asarray(dst_pts, dtype=np.float32)
    if src.shape[0] < 3:
        return None, None
    if not (np.isfinite(src).all() and np.isfinite(dst).all()):
        return None, None
    m_2x3, inliers = cv2.estimateAffinePartial2D(
        src,
        dst,
        method=cv2.RANSAC,
        ransacReprojThreshold=float(threshold),
        maxIters=2000,
    )
    if m_2x3 is None or inliers is None:
        return None, None
    matrix = np.vstack([m_2x3, [0.0, 0.0, 1.0]])
    return matrix, inliers.ravel().astype(bool)


def partition_disjoint_folds(
    points: np.ndarray,
    width: int,
    height: int,
    grid_cols: int,
    grid_rows: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Deterministic spatially stratified split into two disjoint folds.

    Tracks are grouped by spatial cell and, within each cell (already in detection order),
    assigned alternately to fold A and fold B. The same track never appears in both folds.
    """
    pts = np.asarray(points, dtype=np.float64)
    count = pts.shape[0]
    fold_a = np.zeros(count, dtype=bool)
    if count == 0:
        return fold_a, fold_a.copy()
    cols = max(1, int(grid_cols))
    rows = max(1, int(grid_rows))
    col = np.clip((pts[:, 0] * cols / float(width)).astype(int), 0, cols - 1)
    row = np.clip((pts[:, 1] * rows / float(height)).astype(int), 0, rows - 1)
    cell = row * cols + col
    for value in np.unique(cell):
        index = np.flatnonzero(cell == value)
        fold_a[index[0::2]] = True
    return fold_a, ~fold_a


def consensus_inlier_mask(
    src_pts: np.ndarray,
    dst_pts: np.ndarray,
    matrix_a: np.ndarray,
    matrix_b: np.ndarray,
    threshold: float,
) -> np.ndarray:
    """Full-set mask of tracks that are inliers under both fold matrices."""
    src = np.asarray(src_pts, dtype=np.float64)
    dst = np.asarray(dst_pts, dtype=np.float64)
    residual_a = np.linalg.norm(apply_similarity(matrix_a, src) - dst, axis=1)
    residual_b = np.linalg.norm(apply_similarity(matrix_b, src) - dst, axis=1)
    return (residual_a <= float(threshold)) & (residual_b <= float(threshold))
