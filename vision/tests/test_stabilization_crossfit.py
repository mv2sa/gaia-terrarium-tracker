"""Unit tests for the disjoint spatial cross-fit and similarity refit helpers (TS-00 v2)."""

from __future__ import annotations

import numpy as np

import vision.stabilization_crossfit as crossfit
from vision.stabilization_crossfit import (
    apply_similarity,
    consensus_inlier_mask,
    partition_disjoint_folds,
    ransac_similarity,
    similarity_from_points,
)


def _similarity(tx: float, ty: float, angle_deg: float, scale: float) -> np.ndarray:
    rad = np.radians(angle_deg)
    rot = scale * np.array([[np.cos(rad), -np.sin(rad)], [np.sin(rad), np.cos(rad)]])
    matrix = np.eye(3)
    matrix[:2, :2] = rot
    matrix[:2, 2] = [tx, ty]
    return matrix


def test_apply_similarity_maps_points_and_handles_empty():
    matrix = _similarity(3.0, -2.0, 0.0, 1.0)
    mapped = apply_similarity(matrix, np.array([[1.0, 1.0], [5.0, 2.0]]))
    assert np.allclose(mapped, [[4.0, -1.0], [8.0, 0.0]])
    assert apply_similarity(matrix, np.empty((0, 2))).shape == (0, 2)


def test_similarity_from_points_recovers_known_transform():
    src = np.array([[0.0, 0.0], [10.0, 0.0], [0.0, 10.0], [10.0, 10.0], [4.0, 7.0]])
    truth = _similarity(1.5, -0.75, 0.5, 1.004)
    dst = apply_similarity(truth, src)
    recovered = similarity_from_points(src, dst)
    assert np.allclose(recovered, truth, atol=1e-9)
    # Orientation preserving: a similarity never mirrors.
    assert np.linalg.det(recovered[:2, :2]) > 0


def test_similarity_from_points_is_orientation_preserving_for_mirrored_targets():
    src = np.array([[0.0, 0.0], [10.0, 3.0], [1.0, 8.0], [7.0, 9.0], [4.0, 2.0]])
    mirror = np.array([[-1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
    recovered = similarity_from_points(src, apply_similarity(mirror, src))
    # A reflected best-fit is rejected: the fitted similarity keeps a positive determinant.
    assert np.linalg.det(recovered[:2, :2]) > 0


def test_similarity_from_points_rejects_invalid_and_degenerate():
    assert similarity_from_points(np.array([1.0, 2.0]), np.array([1.0, 2.0])) is None
    assert similarity_from_points(np.array([[0.0, 0.0]]), np.array([[1.0, 1.0]])) is None
    identical = np.array([[5.0, 5.0], [5.0, 5.0]])
    assert similarity_from_points(identical, identical) is None


def test_similarity_from_points_rejects_nonfinite_and_numerical_failure(monkeypatch):
    src = np.array([[0.0, 0.0], [10.0, 0.0], [0.0, 10.0], [10.0, 10.0]])
    bad = src.copy()
    bad[0, 0] = np.nan
    assert similarity_from_points(bad, src) is None
    assert similarity_from_points(src, np.full_like(src, np.inf)) is None
    # Defensive: an inf scale from the decomposition is rejected, never published as NaN.
    monkeypatch.setattr(
        np.linalg,
        "svd",
        lambda matrix: (np.eye(2), np.array([np.inf, 1.0]), np.eye(2)),
    )
    assert similarity_from_points(src, src) is None
    monkeypatch.undo()
    monkeypatch.setattr(np.linalg, "svd", lambda matrix: (_ for _ in ()).throw(np.linalg.LinAlgError("x")))
    assert similarity_from_points(src, src) is None
    monkeypatch.undo()


def test_ransac_similarity_rejects_nonfinite_points():
    src = np.array([[0.0, 0.0], [10.0, 0.0], [0.0, 10.0]])
    bad = src.copy()
    bad[1, 1] = np.inf
    assert ransac_similarity(bad, src, 0.5) == (None, None)
    assert ransac_similarity(src, np.full_like(src, np.nan), 0.5) == (None, None)


def test_ransac_similarity_rejects_small_sets_and_failed_fits(monkeypatch):
    matrix, inliers = ransac_similarity(np.array([[0.0, 0.0], [1.0, 1.0]]), np.ones((2, 2)), 0.5)
    assert matrix is None and inliers is None

    monkeypatch.setattr(crossfit.cv2, "estimateAffinePartial2D", lambda *a, **k: (None, None))
    matrix2, inliers2 = ransac_similarity(np.ones((5, 2)), np.ones((5, 2)), 0.5)
    assert matrix2 is None and inliers2 is None
    monkeypatch.undo()


def test_ransac_similarity_fits_and_returns_inliers():
    src = np.array([[0.0, 0.0], [10.0, 0.0], [0.0, 10.0], [10.0, 10.0], [20.0, 5.0]], dtype=np.float64)
    dst = src + np.array([2.0, -1.0])
    matrix, inliers = ransac_similarity(src, dst, 0.5)
    assert matrix is not None
    assert matrix.shape == (3, 3)
    assert bool(inliers.all())
    assert np.isclose(matrix[0, 2], 2.0, atol=1e-3)
    assert np.isclose(matrix[1, 2], -1.0, atol=1e-3)


def test_partition_disjoint_folds_empty_and_deterministic():
    empty_a, empty_b = partition_disjoint_folds(np.empty((0, 2)), 640, 480, 4, 3)
    assert empty_a.shape == (0,) and empty_b.shape == (0,) and not empty_a.any() and not empty_b.any()

    pts = np.array(
        [[10.0, 10.0], [20.0, 10.0], [30.0, 10.0], [500.0, 400.0], [510.0, 400.0]],
        dtype=np.float64,
    )
    first_a, first_b = partition_disjoint_folds(pts, 640, 480, 4, 3)
    second_a, second_b = partition_disjoint_folds(pts, 640, 480, 4, 3)
    assert np.array_equal(first_a, second_a) and np.array_equal(first_b, second_b)
    # Disjoint and complete: every track belongs to exactly one fold.
    assert not (first_a & first_b).any()
    assert bool((first_a | first_b).all())
    # Spatially stratified: the two points sharing the far cell split across folds.
    assert first_a[3] != first_a[4]


def test_partition_disjoint_folds_single_point_cells_are_disjoint():
    pts = np.array([[5.0, 5.0], [200.0, 5.0], [400.0, 5.0], [600.0, 5.0]], dtype=np.float64)
    fold_a, fold_b = partition_disjoint_folds(pts, 640, 480, 4, 3)
    assert int(fold_a.sum()) + int(fold_b.sum()) == 4
    assert not (fold_a & fold_b).any()


def test_consensus_inlier_mask_keeps_only_mutually_consistent_tracks():
    matrix = _similarity(1.0, 0.0, 0.0, 1.0)
    src = np.array([[0.0, 0.0], [10.0, 0.0], [0.0, 10.0], [10.0, 10.0]])
    dst = apply_similarity(matrix, src).copy()
    dst[3] = dst[3] + np.array([20.0, 20.0])  # one gross outlier
    consensus = consensus_inlier_mask(src, dst, matrix, matrix, 0.5)
    assert consensus.tolist() == [True, True, True, False]
