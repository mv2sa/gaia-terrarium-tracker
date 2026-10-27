"""Tests for v2 precision registration: single GFTT/LK tracker + disjoint spatial cross-fit."""

from __future__ import annotations

import math

import cv2
import numpy as np
import pytest

from vision.stabilization_geometry import compute_probe_displacements, get_profile, identity_matrix
from vision.stabilization_registration import (
    _prepare_analysis_gray,
    _track_precision_points,
    check_noncollinear,
    check_spatial_distribution,
    crossfit_similarity,
    estimate_to_reference,
)
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.timelapse_stabilization import _validate_frames, stabilize_frames
from vision.tests.references.stabilization import stabilize_frames as reference_stabilize


def _grid_points(width: int, height: int, cols: int, rows: int) -> np.ndarray:
    xs = np.linspace(width * 0.08, width * 0.92, cols)
    ys = np.linspace(height * 0.08, height * 0.92, rows)
    return np.array([[x, y] for y in ys for x in xs], dtype=np.float64)


def _translate(points: np.ndarray, tx: float, ty: float) -> np.ndarray:
    return points + np.array([tx, ty], dtype=np.float64)


def test_check_noncollinear():
    assert check_noncollinear(np.array([[10.0, 10.0], [20.0, 20.0]])) is False
    diag = np.column_stack([np.linspace(20, 620, 30), np.linspace(20, 460, 30)])
    assert check_noncollinear(diag, min_spread_px=5.0) is False
    grid = np.array([[x, y] for y in np.linspace(20, 460, 5) for x in np.linspace(20, 620, 6)])
    assert check_noncollinear(grid, min_spread_px=5.0) is True


def test_spatial_distribution():
    assert check_spatial_distribution(np.empty((0, 2)), 640, 480) == (False, 0, 0)
    concentrated = np.array([[10, 10], [12, 12], [14, 14]], dtype=np.float64)
    ok, _, _ = check_spatial_distribution(concentrated, 640, 480)
    assert ok is False
    grid = _grid_points(640, 480, 4, 3)
    ok, cells, quads = check_spatial_distribution(grid, 640, 480)
    assert ok is True
    assert cells == 12 and quads == 4


def test_prepare_analysis_gray():
    red = np.zeros((8, 8, 3), dtype=np.uint8)
    red[:, :, 0] = 255
    assert np.all(_prepare_analysis_gray(red, 1920)[0] == 76)
    for bad in [
        None,
        np.zeros((10, 10), dtype=np.uint8),
        np.zeros((10, 10, 3), dtype=np.float32),
        np.zeros((10, 10, 4), dtype=np.uint8),
        np.zeros((2, 10, 3), dtype=np.uint8),
    ]:
        with pytest.raises(ValueError, match="invalid_image"):
            _prepare_analysis_gray(bad, 1920)

    small = np.zeros((100, 200, 3), dtype=np.uint8)
    gray, sx, sy = _prepare_analysis_gray(small, 1920)
    assert gray.shape == (100, 200) and sx == 1.0 and sy == 1.0

    large = np.zeros((2000, 3000, 3), dtype=np.uint8)
    gray_lg, sx_lg, sy_lg = _prepare_analysis_gray(large, 1920)
    assert max(gray_lg.shape) <= 1920 and sx_lg > 1.0 and sy_lg > 1.0


def test_track_precision_points_returns_none_for_weak_inputs(monkeypatch):
    prof = get_profile(None)
    flat = np.full((240, 320), 128, dtype=np.uint8)
    assert _track_precision_points(flat, flat, prof, 1.0, 1.0, 3.0) is None

    monkeypatch.setattr(cv2, "goodFeaturesToTrack", lambda *a, **k: np.zeros((5, 1, 2), np.float32))
    assert _track_precision_points(flat, flat, prof, 1.0, 1.0, 3.0) is None
    monkeypatch.undo()

    gray = cv2.cvtColor(make_textured_image(320, 240), cv2.COLOR_RGB2GRAY)
    monkeypatch.setattr(
        cv2,
        "calcOpticalFlowPyrLK",
        lambda prev, nxt, pts, *a, **k: (
            np.zeros_like(pts),
            np.zeros((len(pts), 1), np.uint8),
            None,
        ),
    )
    assert _track_precision_points(gray, gray, prof, 1.0, 1.0, 3.0) is None
    monkeypatch.undo()


def test_track_precision_points_full_res_direction_and_gate():
    prof = get_profile(None)
    img = make_textured_image(640, 480)
    moved = cv2.warpAffine(img, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32), (640, 480),
                           borderMode=cv2.BORDER_REFLECT)
    gray_ref = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)
    gray_frame = cv2.cvtColor(moved, cv2.COLOR_RGB2GRAY)
    norm = prof["norm_long_edge"] / 640.0
    src, dst = _track_precision_points(gray_ref, gray_frame, prof, 1.0, 1.0, norm)
    assert src.shape[0] >= prof["min_support_points"]
    # src is the frame (source), dst the reference: for a +1,+0.5 ref->frame move the median
    # (dst - src) recovers the negated translation in full-resolution pixels.
    delta = np.median(dst - src, axis=0)
    assert abs(delta[0] + 1.0) < 0.2 and abs(delta[1] + 0.5) < 0.2


def test_crossfit_similarity_recovers_known_transform():
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)
    dst = _translate(src, 1.3, -0.7)
    matrix, reason, diag = crossfit_similarity(src, dst, 640, 480, prof, 1.0)
    assert reason is None and matrix is not None
    assert abs(matrix[0, 2] - 1.3) < 1e-3 and abs(matrix[1, 2] + 0.7) < 1e-3
    assert diag["validation"] == "spatial_cross_validation_single_tracker"
    assert diag["consensus_inlier_count"] >= prof["min_support_points"]


def test_crossfit_insufficient_folds_when_a_fold_is_small():
    prof = get_profile(None)
    src = np.tile(np.array([[10.0, 10.0]]), (20, 1)) + np.arange(20)[:, None] * 0.1
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_insufficient_folds"


def test_crossfit_fit_failed(monkeypatch):
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)
    monkeypatch.setattr("vision.stabilization_registration.ransac_similarity", lambda *a, **k: (None, None))
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_fit_failed"


def test_crossfit_insufficient_inliers(monkeypatch):
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)

    def fake(src_pts, dst_pts, threshold):
        mask = np.zeros(len(src_pts), dtype=bool)
        mask[:3] = True
        return np.eye(3), mask

    monkeypatch.setattr("vision.stabilization_registration.ransac_similarity", fake)
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_insufficient_inliers"


def test_crossfit_disagreement(monkeypatch):
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)

    shifted = np.eye(3)
    shifted[0, 2] = 5.0
    calls = {"n": 0}

    def fake(src_pts, dst_pts, threshold):
        calls["n"] += 1
        return (np.eye(3) if calls["n"] == 1 else shifted), np.ones(len(src_pts), dtype=bool)

    monkeypatch.setattr("vision.stabilization_registration.ransac_similarity", fake)
    matrix, reason, diag = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_disagreement"
    assert diag["crossfit_agreement_norm_px"] > prof["agreement_probe_displacement"]


def test_crossfit_consensus_insufficient(monkeypatch):
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)
    monkeypatch.setattr(
        "vision.stabilization_registration.ransac_similarity",
        lambda s, d, t: (np.eye(3), np.ones(len(s), dtype=bool)),
    )
    mask = np.zeros(len(src), dtype=bool)
    mask[:5] = True
    monkeypatch.setattr("vision.stabilization_registration.consensus_inlier_mask", lambda *a, **k: mask)
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_consensus_insufficient"


def test_crossfit_concentrated(monkeypatch):
    prof = get_profile(None)
    src = np.tile(np.array([[10.0, 10.0]]), (40, 1)) + np.arange(40)[:, None] * 0.1
    monkeypatch.setattr(
        "vision.stabilization_registration.ransac_similarity",
        lambda s, d, t: (np.eye(3), np.ones(len(s), dtype=bool)),
    )
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_concentrated"


def test_crossfit_collinear(monkeypatch):
    prof = get_profile(None)
    line = np.column_stack([np.linspace(10, 240, 100), np.linspace(10, 170, 100)])
    monkeypatch.setattr(
        "vision.stabilization_registration.ransac_similarity",
        lambda s, d, t: (np.eye(3), np.ones(len(s), dtype=bool)),
    )
    matrix, reason, _ = crossfit_similarity(line, line.copy(), 320, 240, prof, 1.0)
    assert matrix is None and reason == "crossfit_collinear"


def test_crossfit_refit_failed(monkeypatch):
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)
    monkeypatch.setattr(
        "vision.stabilization_registration.ransac_similarity",
        lambda s, d, t: (np.eye(3), np.ones(len(s), dtype=bool)),
    )
    monkeypatch.setattr("vision.stabilization_registration.similarity_from_points", lambda *a, **k: None)
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_refit_failed"


def test_crossfit_bounds_failure(monkeypatch):
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)
    monkeypatch.setattr(
        "vision.stabilization_registration.ransac_similarity",
        lambda s, d, t: (np.eye(3), np.ones(len(s), dtype=bool)),
    )
    rad = math.radians(2.0)
    steep = np.array([[math.cos(rad), -math.sin(rad), 0.0], [math.sin(rad), math.cos(rad), 0.0], [0.0, 0.0, 1.0]])
    monkeypatch.setattr("vision.stabilization_registration.similarity_from_points", lambda *a, **k: steep)
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "rotation_out_of_bounds"


def test_crossfit_final_support_gate_rejects_refit_drop(monkeypatch):
    # Deterministic repro of the pre-refit-vs-final support gap: 30 tracks pass the pre-refit
    # consensus gates, but the least-squares refit leaves only 29 within the same threshold.
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 4)  # 32 tracks: 8 columns x 4 rows
    dst = src.copy()
    dst[0] += np.array([0.6, 0.0])  # within the 0.75 px threshold pre-refit, dropped after
    dst[1] += np.array([5.0, 5.0])
    dst[2] += np.array([-5.0, -5.0])
    monkeypatch.setattr(
        "vision.stabilization_registration.ransac_similarity",
        lambda s, d, t: (np.eye(3), np.ones(len(s), dtype=bool)),
    )
    shifted = np.eye(3)
    shifted[1, 2] = 0.7  # final refit drags track 0 to 0.92 px residual; the others stay at 0.7
    monkeypatch.setattr("vision.stabilization_registration.similarity_from_points", lambda *a, **k: shifted)

    matrix, reason, diag = crossfit_similarity(src, dst, 640, 480, prof, 1.0)
    assert matrix is None
    assert reason == "crossfit_final_support_insufficient"
    assert diag["consensus_inlier_count"] == 30
    assert diag["final_inlier_count"] == 29
    assert diag["final_inlier_ratio"] == 29 / 32


def test_crossfit_final_concentrated(monkeypatch):
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)
    monkeypatch.setattr(
        "vision.stabilization_registration.ransac_similarity",
        lambda s, d, t: (np.eye(3), np.ones(len(s), dtype=bool)),
    )
    monkeypatch.setattr("vision.stabilization_registration.similarity_from_points", lambda *a, **k: np.eye(3))
    calls = {"n": 0}

    def spatial(*args, **kwargs):
        calls["n"] += 1
        return (True, 12, 4) if calls["n"] == 1 else (False, 2, 1)

    monkeypatch.setattr("vision.stabilization_registration.check_spatial_distribution", spatial)
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_final_concentrated"


def test_crossfit_final_collinear(monkeypatch):
    prof = get_profile(None)
    src = _grid_points(640, 480, 8, 6)
    monkeypatch.setattr(
        "vision.stabilization_registration.ransac_similarity",
        lambda s, d, t: (np.eye(3), np.ones(len(s), dtype=bool)),
    )
    monkeypatch.setattr("vision.stabilization_registration.similarity_from_points", lambda *a, **k: np.eye(3))
    calls = {"n": 0}

    def noncollinear(*args, **kwargs):
        calls["n"] += 1
        return calls["n"] == 1

    monkeypatch.setattr("vision.stabilization_registration.check_noncollinear", noncollinear)
    matrix, reason, _ = crossfit_similarity(src, src.copy(), 640, 480, prof, 1.0)
    assert matrix is None and reason == "crossfit_final_collinear"


def test_real_radial_sample_final_support_revalidated():
    # Real deterministic radial sample (32 tracks, seed 23, +1/-0.5 px, radial noise <= 0.25 px):
    # the accepted precision transform must be recorded with its own final support.
    prof = get_profile(None)
    width, height = 640, 480
    src = _grid_points(width, height, 8, 4)
    rng = np.random.default_rng(23)
    center = np.array([width / 2.0, height / 2.0])
    direction = src - center
    direction = direction / np.linalg.norm(direction, axis=1, keepdims=True)
    magnitude = rng.uniform(0.0, 0.25, size=len(src))
    dst = src + np.array([1.0, -0.5]) + direction * magnitude[:, None]

    matrix, reason, diag = crossfit_similarity(src, dst, width, height, prof, 1920.0 / width)
    assert matrix is not None, reason
    assert diag["final_inlier_count"] >= prof["min_support_points"]
    assert diag["final_inlier_ratio"] == diag["final_inlier_count"] / len(src)
    assert np.isfinite(matrix).all()


def test_estimate_to_reference_input_validation_and_geometry(monkeypatch):
    img = make_textured_image(320, 240)
    for bad_a, bad_b in [
        ("not_array", img),
        (img, "not_array"),
        (img.astype(np.float32), img),
        (img, img[:, :, 0]),
        (np.zeros((3, 3, 3), np.uint8), img),
    ]:
        with pytest.raises(ValueError, match="invalid_input_frames"):
            estimate_to_reference(bad_a, bad_b)

    res = estimate_to_reference(np.zeros((480, 640, 3), np.uint8), np.zeros((481, 640, 3), np.uint8))
    assert res["status"] == "unsupported" and res["reason"] == "geometry_mismatch"

    monkeypatch.setattr(cv2, "getNumThreads", lambda: 4)
    with pytest.raises(RuntimeError, match="opencv_threads_mismatch"):
        estimate_to_reference(img, img)
    monkeypatch.undo()


def test_estimate_to_reference_insufficient_tracks_and_crossfit_passthrough(monkeypatch):
    flat = np.full((240, 320, 3), 128, dtype=np.uint8)
    res = estimate_to_reference(flat, flat)
    assert res["status"] == "unsupported" and res["reason"] == "insufficient_tracks"

    img = make_textured_image(640, 480)
    monkeypatch.setattr(
        "vision.stabilization_registration.crossfit_similarity",
        lambda *a, **k: (None, "crossfit_disagreement", {"validation": "x"}),
    )
    res2 = estimate_to_reference(img, img)
    assert res2["status"] == "unsupported" and res2["reason"] == "crossfit_disagreement"
    assert res2["matrix"] == identity_matrix()


def test_estimate_to_reference_supported_and_deadband():
    img = make_textured_image(640, 480)
    moved = cv2.warpAffine(img, np.array([[1.0, 0.0, 0.25], [0.0, 1.0, 0.0]], np.float32), (640, 480),
                           borderMode=cv2.BORDER_REFLECT)
    res = estimate_to_reference(img, moved)
    assert res["status"] == "supported"
    assert res["diagnostics"]["deadband_applied"] is False
    probe = compute_probe_displacements(np.array(res["matrix"]), np.eye(3), 640, 480, 1920.0)
    assert abs(probe - 0.75) < 0.05

    tiny = cv2.warpAffine(img, np.array([[1.0, 0.0, 0.05], [0.0, 1.0, 0.0]], np.float32), (640, 480),
                          borderMode=cv2.BORDER_REFLECT)
    res_tiny = estimate_to_reference(img, tiny)
    assert res_tiny["status"] == "supported"
    assert res_tiny["diagnostics"]["deadband_applied"] is True
    assert res_tiny["matrix"] == identity_matrix()


def test_estimate_to_reference_shadow_yields_exact_identity():
    # A static illumination change must not publish geometry: the precision tracker locks to the
    # same features and the deadband snaps to the exact identity (V1's ORB produced a spurious
    # 0.286 norm probe on this case, above the 0.25 deadband).
    img = make_textured_image(640, 480)
    shadow = np.clip(img.astype(np.float64) * 0.9, 0, 255).astype(np.uint8)
    res = estimate_to_reference(img, shadow)
    assert res["status"] == "supported"
    assert res["diagnostics"]["deadband_applied"] is True
    assert res["matrix"] == identity_matrix()


def test_observed_translation_rotation_scale_precision():
    img = make_textured_image(640, 480)
    cx, cy = 320.0, 240.0

    trans = cv2.warpAffine(img, np.array([[1.0, 0.0, 0.25], [0.0, 1.0, 0.0]], np.float32), (640, 480),
                           borderMode=cv2.BORDER_REFLECT)
    assert estimate_to_reference(img, trans)["status"] == "supported"

    rad = math.radians(0.3)
    rot = np.array([[math.cos(rad), -math.sin(rad)], [math.sin(rad), math.cos(rad)]])
    t = np.array([cx, cy]) - rot @ np.array([cx, cy])
    rot_moved = cv2.warpAffine(img, np.hstack([rot, t[:, None]]).astype(np.float32), (640, 480),
                               borderMode=cv2.BORDER_REFLECT)
    res_rot = estimate_to_reference(img, rot_moved)
    assert res_rot["status"] == "supported"
    m_rot = np.array(res_rot["matrix"])
    assert abs(abs(math.degrees(math.atan2(m_rot[1, 0], m_rot[0, 0]))) - 0.3) < 0.03

    scale = 1.005
    sc = np.array([[scale, 0.0], [0.0, scale]])
    ts = np.array([cx, cy]) - sc @ np.array([cx, cy])
    sc_moved = cv2.warpAffine(img, np.hstack([sc, ts[:, None]]).astype(np.float32), (640, 480),
                              borderMode=cv2.BORDER_REFLECT)
    res_scale = estimate_to_reference(img, sc_moved)
    assert res_scale["status"] == "supported"
    m_scale = np.array(res_scale["matrix"])
    assert abs(math.hypot(m_scale[0, 0], m_scale[1, 0]) - (1.0 / scale)) < 0.002


def test_precision_params_resolution_equivalence_and_odd_geometry():
    for width, height, frac in [(320, 240, 0.4), (640, 480, 0.8)]:
        img = make_textured_image(width, height)
        moved = cv2.warpAffine(img, np.array([[1.0, 0.0, frac], [0.0, 1.0, 0.0]], np.float32),
                               (width, height), borderMode=cv2.BORDER_REFLECT)
        res = estimate_to_reference(img, moved)
        assert res["status"] == "supported"
        probe = compute_probe_displacements(np.array(res["matrix"]), np.eye(3), width, height, 1920.0)
        assert abs(probe - (frac * 1920.0 / width)) < 0.08

    odd = make_textured_image(101, 103)
    odd_moved = cv2.warpAffine(odd, np.array([[1.0, 0.0, 0.4], [0.0, 1.0, 0.2]], np.float32), (101, 103),
                               borderMode=cv2.BORDER_REFLECT)
    assert estimate_to_reference(odd, odd_moved)["status"] == "supported"


def test_repetitive_false_fit_rejected():
    # Tracks that lock onto opposite repeated structures produce contradictory folds; the
    # cross validation must reject rather than publish one of them.
    src = _grid_points(640, 480, 8, 6)
    dst = src.copy()
    half = len(src) // 2
    dst[:half] += np.array([6.0, 0.0])
    dst[half:] += np.array([-6.0, 0.0])
    matrix, reason, _ = crossfit_similarity(src, dst, 640, 480, get_profile(None), 1.0)
    assert matrix is None
    assert reason in (
        "crossfit_disagreement",
        "crossfit_insufficient_inliers",
        "crossfit_consensus_insufficient",
        "crossfit_final_support_insufficient",
    )


def test_validate_frames_malformed():
    img = np.zeros((100, 100, 3), np.uint8)
    for bad in [
        "not_a_list",
        [],
        ["string"],
        [img.astype(np.float32)],
        [img[:, :, 0]],
        [np.zeros((100, 100, 4), np.uint8)],
        [np.zeros((2, 100, 3), np.uint8)],
    ]:
        with pytest.raises(ValueError, match="invalid_frames"):
            _validate_frames(bad)
    for bad_second in ["bad", img.astype(np.float32), np.zeros((100, 100, 4), np.uint8)]:
        with pytest.raises(ValueError, match="invalid_frames"):
            _validate_frames([img, bad_second])


def test_validate_frames_valid_and_heterogeneous():
    img = np.zeros((100, 100, 3), np.uint8)
    shape, same = _validate_frames([img, img])
    assert shape == (100, 100) and same is True

    other = np.zeros((101, 100, 3), np.uint8)
    shape_other, same_other = _validate_frames([img, other])
    assert shape_other == (100, 100) and same_other is False


def test_stabilize_frames_geometry_mismatch_and_aliasing():
    img_480 = np.zeros((480, 640, 3), np.uint8)
    img_481 = np.zeros((481, 640, 3), np.uint8)
    res = stabilize_frames([img_480, img_481])
    assert res["status"] == "bypassed" and res["reason"] == "geometry_mismatch"
    assert res["viewport"] == [0, 0, 640, 480] and res["retained_area"] == 1.0
    assert res["frames"][0] is img_480 and res["frames"][1] is img_481
    res["matrices"][0][0][0] = 777.0
    assert res["matrices"][1][0][0] == 1.0
    assert reference_stabilize([img_480, img_481])["matrices"][0][0][0] == 1.0


def test_stabilize_frames_poor_reference_and_all_identity():
    flat = np.full((100, 100, 3), 128, np.uint8)
    res = reference_stabilize([flat, flat])
    assert res["status"] == "bypassed" and res["reason"] == "poor_reference"
    assert res["viewport"] == [0, 0, 100, 100] and res["frames"][0] is flat

    img = make_textured_image(320, 240)
    res_id = reference_stabilize([img, img])
    assert res_id["status"] == "aligned"
    assert res_id["matrices"] == [identity_matrix(), identity_matrix()]
    assert res_id["viewport"] == [0, 0, 320, 240] and res_id["retained_area"] == 1.0
    assert res_id["frames"][0] is img


def test_stabilize_frames_unsupported_frame_bypass_and_crop_budget():
    img = make_textured_image(320, 240)
    spun = cv2.warpAffine(img, cv2.getRotationMatrix2D((160, 120), 45, 1.0), (320, 240))
    res = reference_stabilize([img, spun])
    assert res["status"] == "bypassed" and res["reason"] is not None
    assert res["viewport"] == [0, 0, 320, 240] and res["retained_area"] == 1.0

    img_big = make_textured_image(640, 480)
    moved = cv2.warpAffine(img_big, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32), (640, 480),
                           borderMode=cv2.BORDER_REFLECT)
    # Exercise the crop contract independently of the new admission experiment.
    res_crop = reference_stabilize([img_big, moved], profile={"min_retained_area": 0.99999},
                                admission_profile={"version": 2})
    assert res_crop["status"] == "bypassed" and res_crop["reason"] == "crop_budget_exceeded"
    assert res_crop["viewport"] == [0, 0, 640, 480]


def test_stabilize_frames_successful_alignment():
    img = make_textured_image(640, 480)
    moved = cv2.warpAffine(img, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32), (640, 480),
                           borderMode=cv2.BORDER_REFLECT)
    res = reference_stabilize([img, moved], admission_profile={"version": 2})
    assert res["status"] == "aligned" and res["retained_area"] >= 0.90
    assert len(res["frames"]) == 2
    vw, vh = res["viewport"][2], res["viewport"][3]
    assert res["frames"][0].shape == (vh, vw, 3) and res["frames"][1].shape == (vh, vw, 3)
