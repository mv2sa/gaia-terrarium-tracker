"""Tests for perimeter feature admission veto (TS-00).

Validates candidate non-identity transformations against predeclared perimeter anchors across 8
sectors. Covers profile validation, mask geometry, sector assignment, anchor tracking, residual
gates, candidate-vs-anchor geometry agreement, and mandatory synthetic controls:
  - Confirmed control: 1280x720 81% fern coherent 10px translation over stationary dark cork rim
  - Confirmed control: 78% dark slate rim with multi-direction interior motions
  - True camera motion positive controls (1..6px translation, <1 deg rotation, 0.99..1.01 scale)
  - Static exposure/shadows identity baseline
  - Missing/weak perimeter anchor_unavailable bypass
"""

from __future__ import annotations

import json
import math
import weakref

import cv2
import numpy as np
import pytest

from vision.tests.references.admission import (
    ADMISSION_PROFILE_V1,
    ADMISSION_PROFILE_V3,
    SECTOR_NAMES,
    assign_points_to_sectors,
    create_perimeter_mask,
    create_sector_masks,
    get_admission_profile,
    validate_perimeter_admission,
)
from vision.stabilization_crossfit import apply_similarity
from vision.stabilization_geometry import get_profile, identity_matrix, is_identity_matrix
from vision.stabilization_registration import _track_precision_points
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.tests.references.stabilization import plan_stabilization, stabilize_frames


def make_cork_texture(width: int, height: int, seed: int = 101) -> np.ndarray:
    """Generate a textured dark cork surface."""
    rng = np.random.default_rng(seed)
    cork = rng.uniform(30, 80, (height, width, 3)).astype(np.uint8)
    for _ in range(600):
        x, y = int(rng.integers(0, width)), int(rng.integers(0, height))
        r = int(rng.integers(2, 6))
        c = tuple(int(v) for v in rng.integers(20, 100, 3))
        cv2.circle(cork, (x, y), r, c, -1)
    return cork


def make_slate_texture(width: int, height: int, seed: int = 102) -> np.ndarray:
    """Generate a textured dark slate surface."""
    rng = np.random.default_rng(seed)
    slate = rng.uniform(25, 65, (height, width, 3)).astype(np.uint8)
    for _ in range(500):
        x, y = int(rng.integers(0, width)), int(rng.integers(0, height))
        w_box, h_box = int(rng.integers(3, 8)), int(rng.integers(3, 8))
        c = tuple(int(v) for v in rng.integers(30, 90, 3))
        cv2.rectangle(slate, (x, y), (x + w_box, y + h_box), c, -1)
    return slate


def make_cork_fern_control(
    width: int = 1280, height: int = 720, rim_ratio: float = 0.05,
    fern_tx: float = 10.0, fern_ty: float = 0.0, seed: int = 101,
) -> tuple[np.ndarray, np.ndarray]:
    """Generate stationary dark cork rim with translated 81% fern-rich interior."""
    rim_x, rim_y = int(round(width * rim_ratio)), int(round(height * rim_ratio))
    cork = make_cork_texture(width, height, seed=seed)
    fern_w, fern_h = width - 2 * rim_x, height - 2 * rim_y
    fern = make_textured_image(fern_w, fern_h, seed=seed + 1)
    fern[:, :, 0] = (fern[:, :, 0] * 0.35).astype(np.uint8)
    fern[:, :, 2] = (fern[:, :, 2] * 0.30).astype(np.uint8)

    ref = cork.copy()
    ref[rim_y : height - rim_y, rim_x : width - rim_x] = fern
    frame = cork.copy()
    mat = np.array([[1.0, 0.0, fern_tx], [0.0, 1.0, fern_ty]], np.float32)
    fern_moved = cv2.warpAffine(fern, mat, (fern_w, fern_h), borderMode=cv2.BORDER_REFLECT)
    frame[rim_y : height - rim_y, rim_x : width - rim_x] = fern_moved
    return ref, frame


def make_slate_interior_control(
    width: int = 1280, height: int = 720, rim_ratio: float = 0.06,
    tx: float = 6.0, ty: float = 0.0, seed: int = 202,
) -> tuple[np.ndarray, np.ndarray]:
    """Generate stationary dark slate rim (~78% interior) with translated interior."""
    rim_x, rim_y = int(round(width * rim_ratio)), int(round(height * rim_ratio))
    slate = make_slate_texture(width, height, seed=seed)
    in_w, in_h = width - 2 * rim_x, height - 2 * rim_y
    interior = make_textured_image(in_w, in_h, seed=seed + 2)
    ref = slate.copy()
    ref[rim_y : height - rim_y, rim_x : width - rim_x] = interior
    frame = slate.copy()
    mat = np.array([[1.0, 0.0, tx], [0.0, 1.0, ty]], np.float32)
    in_moved = cv2.warpAffine(interior, mat, (in_w, in_h), borderMode=cv2.BORDER_REFLECT)
    frame[rim_y : height - rim_y, rim_x : width - rim_x] = in_moved
    return ref, frame


def test_admission_profile_v1_frozen_and_serializable():
    """Verify ADMISSION_PROFILE_V1 structure and serializability."""
    prof = dict(ADMISSION_PROFILE_V1)
    reloaded = json.loads(json.dumps(prof))
    assert reloaded["id"] == "timelapse-stabilization-admission-v1" and reloaded["version"] == 1
    assert reloaded["perimeter_band_ratio"] == 0.04 and reloaded["min_anchors_per_sector"] == 3
    assert reloaded["min_total_anchors"] == 30 and reloaded["max_sector_p95_residual_norm_px"] == 0.75
    assert reloaded["agreement_probe_displacement"] == 0.75 and len(reloaded["sectors"]) == 8
    assert tuple(reloaded["sectors"]) == SECTOR_NAMES


def test_get_admission_profile_validation():
    """Verify get_admission_profile enforces valid ranges and types."""
    base = get_admission_profile(None)
    assert base["version"] == 5
    assert base["sampling_cols"] == 32 and base["sampling_rows"] == 24

    # Version 1 profile support
    v1 = get_admission_profile({"version": 1})
    assert v1["version"] == 1
    assert v1["id"] == "timelapse-stabilization-admission-v1"

    # Version mismatch with ID
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 1, "id": "timelapse-stabilization-admission-v2"})
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 2, "id": "timelapse-stabilization-admission-v1"})
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 6})

    # v5 is the active default; v3/v4 keys and sampling are version-scoped.
    assert get_admission_profile({"version": 3})["version"] == 3
    assert get_admission_profile({"version": 4})["version"] == 4
    assert get_admission_profile({"version": 5})["version"] == 5
    for v3_key in ("anchor_win_size", "anchor_min_correlation", "max_anchor_residual_norm_px"):
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile({"version": 2, v3_key: ADMISSION_PROFILE_V3[v3_key]})
    # The fine sampling fields are v5-only and must be positive integers divisible by the 4x3 grid.
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 4, "sampling_cols": 32})
    for bad_v5 in [
        {"version": 5, "sampling_cols": 0},
        {"version": 5, "sampling_cols": 31},
        {"version": 5, "sampling_cols": 1.5},
        {"version": 5, "sampling_rows": 25},
        {"version": 5, "sampling_rows": 0},
        {"version": 5, "sampling_cols": True},
        {"version": 5, "sampling_cols": 64, "sampling_rows": 24},
        {"version": 5, "total_quota": 100},
    ]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile(bad_v5)
    assert get_admission_profile({"version": 5, "sampling_cols": 8, "sampling_rows": 6})["sampling_cols"] == 8

    # v2-only keys are rejected under v3; the explicit historical label still accepts them.
    for v2_key, val in (("sector_local_detection", True), ("patch_support_radius_px", 10)):
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile({v2_key: val})
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 1, "patch_support_radius_px": 10})

    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 2, "sector_local_detection": "not_bool"})
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 2, "patch_support_radius_px": -1})
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 2, "patch_support_radius_px": 51})
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile({"version": 2, "patch_support_radius_px": 1.5})
    valid_v2_custom = get_admission_profile({"version": 2, "sector_local_detection": False, "patch_support_radius_px": 5})
    assert valid_v2_custom["sector_local_detection"] is False and valid_v2_custom["patch_support_radius_px"] == 5

    for bad in ["not_a_mapping", {"unknown_key": 123}, {"id": "wrong_id"}, {"version": 0}]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile(bad)

    valid_id = get_admission_profile({"id": "timelapse-stabilization-admission-v1", "version": 1})
    assert valid_id["id"] == "timelapse-stabilization-admission-v1"
    valid_v3_id = get_admission_profile({"id": "timelapse-stabilization-admission-v3", "version": 3})
    assert valid_v3_id["id"] == "timelapse-stabilization-admission-v3"

    for bad_sec in [{"sectors": "not_a_list"}, {"sectors": ["top_left"]}, {"sectors": list(reversed(SECTOR_NAMES))}]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile({"version": 2, **bad_sec})

    valid_sectors = get_admission_profile({"version": 2, "sectors": list(SECTOR_NAMES)})
    assert valid_sectors["sectors"] == SECTOR_NAMES

    for bad in [True, False, float("inf"), float("nan")]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile({"min_total_anchors": bad})
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile({"min_support_tracks": bad})

    for bad_field in [
        {"perimeter_band_ratio": 0.0}, {"perimeter_band_ratio": 0.3},
        {"min_anchors_per_sector": 0}, {"min_anchors_per_sector": 1.5},
        {"min_total_anchors": 2}, {"min_total_anchors": 4.5},
        {"min_support_points": 2}, {"min_inlier_ratio": 0.0}, {"min_inlier_ratio": 1.1},
        {"max_anchor_residual_norm_px": 0.0}, {"max_anchor_residual_norm_px": 25.0},
        {"agreement_probe_displacement": 0.0}, {"agreement_probe_displacement": 25.0},
        {"min_grid_cells": 0}, {"min_grid_cells": 1.2},
        {"min_quadrants": 0}, {"min_quadrants": 5}, {"min_spread_px": 0.0},
        {"gftt_max_corners": 9},
        {"gftt_quality_level": 0.0}, {"gftt_quality_level": 1.5},
        {"anchor_win_size": 2}, {"anchor_win_size": 4},
        {"anchor_max_level": -1},
        {"anchor_footprint_radius_px": -1}, {"anchor_footprint_radius_px": 51},
        {"anchor_patch_radius_px": -1}, {"anchor_patch_radius_px": 51},
        {"anchor_min_correlation": 0.0}, {"anchor_min_correlation": 1.5},
        {"anchor_peak_separation": -0.1}, {"anchor_peak_separation": 1.5},
        {"anchor_peak_suppress_radius": -1},
        {"tracking_fb_threshold_norm_px": 0.0}, {"tracking_fb_threshold_norm_px": 15.0},
        {"ransac_threshold_norm_px": 0.0}, {"ransac_threshold_norm_px": 15.0},
        {"crossfit_min_inliers": 2}, {"norm_long_edge": 50.0}, {"max_analysis_long_edge": 50},
        {"grid_cols": 0}, {"grid_cols": 1.5}, {"grid_rows": 0}, {"grid_rows": 1.5},
        {"min_grid_cells": 13, "grid_cols": 4, "grid_rows": 3},
    ]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile({"version": 3, **bad_field})

    for bad_v2_field in [
        {"version": 2, "max_sector_p95_residual_norm_px": 0.0},
        {"version": 2, "max_sector_p95_residual_norm_px": 25.0},
    ]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile(bad_v2_field)


def test_create_perimeter_mask_geometry_and_scaling():
    """Verify create_perimeter_mask and create_sector_masks produce exact discrete masks."""
    for w, h, band in [
        (3, 100, 0.04), (100, 3, 0.04), (True, 100, 0.04), (100, False, 0.04),
        (100, 100, 0.0), (100, 100, 0.5), (100, 100, -0.01), (100, 100, float("nan")), (100, 100, True),
    ]:
        with pytest.raises(ValueError, match="invalid_mask_geometry"):
            create_perimeter_mask(w, h, band)
        with pytest.raises(ValueError, match="invalid_mask_geometry"):
            create_sector_masks(w, h, band)

    mask = create_perimeter_mask(100, 100, band_ratio=0.04)
    assert mask.shape == (100, 100) and mask.dtype == np.uint8
    assert np.all(mask[10:90, 10:90] == 0) and np.all(mask[:4, :] == 255)
    assert np.all(mask[96:, :] == 255) and np.all(mask[:, :4] == 255) and np.all(mask[:, 96:] == 255)

    same_scaled = create_perimeter_mask(100, 100, band_ratio=0.04, analysis_size=(100, 100))
    assert np.array_equal(same_scaled, mask)

    scaled = create_perimeter_mask(200, 200, band_ratio=0.04, analysis_size=(100, 100))
    assert scaled.shape == (100, 100) and np.all(scaled[10:90, 10:90] == 0) and np.all(scaled[:4, :] == 255)

    for bad_size in [(0, 100), (100, -1), (True, 100), (100, "bad"), "bad", (1, 2, 3)]:
        with pytest.raises(ValueError, match="invalid_mask_geometry"):
            create_perimeter_mask(200, 200, band_ratio=0.04, analysis_size=bad_size)
        with pytest.raises(ValueError, match="invalid_mask_geometry"):
            create_sector_masks(200, 200, band_ratio=0.04, analysis_size=bad_size)

    s_masks = create_sector_masks(100, 100, band_ratio=0.04)
    assert len(s_masks) == 8
    s_masks_scaled = create_sector_masks(200, 200, band_ratio=0.04, analysis_size=(100, 100))
    assert len(s_masks_scaled) == 8
    union = np.zeros((100, 100), dtype=np.uint8)
    for m in s_masks_scaled.values():
        union |= m
    p_mask = create_perimeter_mask(200, 200, band_ratio=0.04, analysis_size=(100, 100))
    assert np.array_equal(union, p_mask)


def test_assign_points_to_sectors_and_validation():
    """Verify points assignment across 8 sectors, discrete scaling, and validation."""
    for bad_pts in ["not_an_array", np.zeros((10, 3)), np.zeros((10,)), np.array([["a", "b"]]),
                    np.array([[float("nan"), 10.0]]), np.array([[10.0, float("inf")]])]:
        with pytest.raises(ValueError, match="invalid_points"):
            assign_points_to_sectors(bad_pts, 640, 480)

    for bad_w, bad_h in [(3, 480), (640, 3), (True, 480), (640, False)]:
        with pytest.raises(ValueError, match="invalid_dimensions"):
            assign_points_to_sectors(np.zeros((10, 2)), bad_w, bad_h)

    for bad_size in ["bad", (1, 2, 3), (0, 100), (100, -1), (True, 100), (100, "bad")]:
        with pytest.raises(ValueError, match="invalid_dimensions"):
            assign_points_to_sectors(np.zeros((10, 2)), 640, 480, analysis_size=bad_size)

    pts = np.array(
        [[100.0, 10.0], [700.0, 10.0], [100.0, 990.0], [700.0, 990.0],
         [10.0, 100.0], [10.0, 700.0], [990.0, 100.0], [990.0, 700.0],
         [5.0, 5.0], [500.0, 500.0]], dtype=np.float64,
    )
    sec = assign_points_to_sectors(pts, 1000, 1000, band_ratio=0.04)
    assert 0 in sec["top_left"] and 1 in sec["top_right"]
    assert 2 in sec["bottom_left"] and 3 in sec["bottom_right"]
    assert 4 in sec["left_top"] and 5 in sec["left_bottom"]
    assert 6 in sec["right_top"] and 7 in sec["right_bottom"]
    assert 8 in sec["top_left"] and 8 in sec["left_top"]
    for name in SECTOR_NAMES:
        assert 9 not in sec[name]

    sec_scaled = assign_points_to_sectors(pts, 1000, 1000, band_ratio=0.04, analysis_size=(500, 500))
    assert 0 in sec_scaled["top_left"] and 1 in sec_scaled["top_right"]


def test_mask_projection_consistent_sectors_boundary():
    """Verify that discrete mask projection assigns points on the resize boundary."""
    w, h, w_a, h_a = 3650, 2050, 1920, 1078
    sy, sx = float(h) / float(h_a), float(w) / float(w_a)
    y_full = (43.0 + 0.5) * sy - 0.5
    x_full = (100.0 + 0.5) * sx - 0.5
    pts = np.array([[x_full, y_full]], dtype=np.float64)
    sec = assign_points_to_sectors(pts, w, h, band_ratio=0.04, analysis_size=(w_a, h_a))
    assert 0 in sec["top_left"]


def test_track_precision_points_nonfinite_fails_closed():
    """Verify that _track_precision_points fails closed if tracked coordinates are nonfinite."""
    prof = get_profile(None)
    img = make_textured_image(320, 240)
    gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)
    norm = prof["norm_long_edge"] / 320.0
    orig_lk = cv2.calcOpticalFlowPyrLK

    def fake_lk_nan_fwd(prevImg, nextImg, prevPts, nextPts, **kwargs):
        pts, status, err = orig_lk(prevImg, nextImg, prevPts, nextPts, **kwargs)
        pts[0, 0, 0] = float("nan")
        return pts, status, err

    try:
        cv2.calcOpticalFlowPyrLK = fake_lk_nan_fwd
        assert _track_precision_points(gray, gray, prof, 1.0, 1.0, norm) is None
    finally:
        cv2.calcOpticalFlowPyrLK = orig_lk

    call_idx = 0

    def fake_lk_inf_bwd(prevImg, nextImg, prevPts, nextPts, **kwargs):
        nonlocal call_idx
        pts, status, err = orig_lk(prevImg, nextImg, prevPts, nextPts, **kwargs)
        call_idx += 1
        if call_idx == 2:
            pts[0, 0, 0] = float("inf")
        return pts, status, err

    try:
        cv2.calcOpticalFlowPyrLK = fake_lk_inf_bwd
        assert _track_precision_points(gray, gray, prof, 1.0, 1.0, norm) is None
    finally:
        cv2.calcOpticalFlowPyrLK = orig_lk

    orig_gftt = cv2.goodFeaturesToTrack

    def fake_gftt_nan(*args, **kwargs):
        pts = orig_gftt(*args, **kwargs)
        pts[0, 0, 0] = float("nan")
        return pts

    try:
        cv2.goodFeaturesToTrack = fake_gftt_nan
        assert _track_precision_points(gray, gray, prof, 1.0, 1.0, norm) is None
    finally:
        cv2.goodFeaturesToTrack = orig_gftt


def test_track_precision_points_optional_mask():
    """Verify _track_precision_points respects optional reference_mask keyword."""
    prof = get_profile(None)
    img = make_textured_image(640, 480)
    moved = cv2.warpAffine(img, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32), (640, 480), borderMode=cv2.BORDER_REFLECT)
    gray_ref, gray_frame = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY), cv2.cvtColor(moved, cv2.COLOR_RGB2GRAY)
    norm = prof["norm_long_edge"] / 640.0

    tracks_no_mask = _track_precision_points(gray_ref, gray_frame, prof, 1.0, 1.0, norm)
    assert tracks_no_mask is not None and len(tracks_no_mask[0]) >= prof["min_support_points"]

    mask = create_perimeter_mask(640, 480, band_ratio=0.04)
    tracks_masked = _track_precision_points(gray_ref, gray_frame, prof, 1.0, 1.0, norm, reference_mask=mask)
    assert tracks_masked is not None
    src, dst = tracks_masked
    assert len(src) >= prof["min_support_points"]
    bx, by = round(640 * 0.04), round(480 * 0.04)
    in_band = ((dst[:, 0] <= bx + 1) | (dst[:, 0] >= 640 - bx - 1) | (dst[:, 1] <= by + 1) | (dst[:, 1] >= 480 - by - 1))
    assert np.all(in_band)


def test_validate_perimeter_admission_input_checks():
    """Verify input validation for images, shapes, and candidate matrices."""
    valid_img = make_textured_image(320, 240)
    cand = identity_matrix()

    for bad in [None, np.zeros((10, 10), dtype=np.uint8), np.zeros((10, 10, 4), dtype=np.uint8),
                np.zeros((10, 10, 3), dtype=np.float32), np.zeros((3, 10, 3), dtype=np.uint8), np.zeros((10, 3, 3), dtype=np.uint8)]:
        with pytest.raises(ValueError, match="invalid_image"):
            validate_perimeter_admission(bad, valid_img, cand)
        with pytest.raises(ValueError, match="invalid_image"):
            validate_perimeter_admission(valid_img, bad, cand)

    diff_shape = np.zeros((241, 320, 3), dtype=np.uint8)
    res_mismatch = validate_perimeter_admission(valid_img, diff_shape, cand)
    assert res_mismatch["status"] == "rejected" and res_mismatch["reason"] == "anchor_unavailable"
    assert res_mismatch["diagnostics"]["error"] == "shape_mismatch"

    for bad_mat in [[[1.0, 0.0, 0.0]], np.full((3, 3), float("nan")),
                    [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.1, 0.0, 1.0]],
                    [[0.0, 0.0, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
                    [[1.0, 2.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]]:
        res_bad_mat = validate_perimeter_admission(valid_img, valid_img, bad_mat)
        assert res_bad_mat["status"] == "rejected" and res_bad_mat["reason"] == "anchor_disagreement"
        assert res_bad_mat["diagnostics"]["error"] == "invalid_candidate_matrix"

    rad = math.radians(2.0)
    rot_mat = [[math.cos(rad), -math.sin(rad), 0.0], [math.sin(rad), math.cos(rad), 0.0], [0.0, 0.0, 1.0]]
    res_bounds = validate_perimeter_admission(valid_img, valid_img, rot_mat)
    assert res_bounds["status"] == "rejected" and res_bounds["reason"] == "anchor_disagreement"
    assert res_bounds["diagnostics"]["error"] == "rotation_out_of_bounds"


def test_validate_perimeter_admission_tracking_and_support_failures(monkeypatch):
    """Verify rejection when tracking fails, total anchors are low, or distribution fails."""
    img = make_textured_image(640, 480)
    cand = [[1.0, 0.0, 2.0], [0.0, 1.0, 1.0], [0.0, 0.0, 1.0]]

    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: None)
    res_none = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_none["status"] == "rejected" and res_none["reason"] == "anchor_unavailable"
    assert res_none["diagnostics"]["error"] == "insufficient_tracks"

    pts = np.tile(np.array([[20.0, 20.0]]), (10, 1))
    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts, pts))
    res_few = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_few["status"] == "rejected" and res_few["reason"] == "anchor_unavailable"
    assert res_few["diagnostics"]["error"] == "insufficient_total_anchors"

    pts_many = np.tile(np.array([[20.0, 20.0]]), (40, 1))
    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts_many, pts_many))
    res_conc = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_conc["status"] == "rejected" and res_conc["reason"] == "anchor_unavailable"
    assert res_conc["diagnostics"]["error"] == "crossfit_concentrated"

    monkeypatch.setattr("vision.tests.references.admission.check_spatial_distribution", lambda *a, **k: (True, 6, 3))
    monkeypatch.setattr("vision.tests.references.admission.check_noncollinear", lambda *a, **k: False)
    res_col = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_col["status"] == "rejected" and res_col["reason"] == "anchor_unavailable"
    assert res_col["diagnostics"]["error"] == "crossfit_collinear"


def test_validate_perimeter_admission_sector_checks(monkeypatch):
    """Verify weak sector (<3 anchors) and sector p95 residual exceeded (>0.75 norm px)."""
    img = make_textured_image(640, 480)
    cand = [[1.0, 0.0, 2.0], [0.0, 1.0, 1.0], [0.0, 0.0, 1.0]]
    pts = np.array([[25.0, 25.0] for _ in range(40)], dtype=np.float64)
    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts, pts))
    monkeypatch.setattr("vision.tests.references.admission.check_spatial_distribution", lambda *a, **k: (True, 6, 3))
    monkeypatch.setattr("vision.tests.references.admission.check_noncollinear", lambda *a, **k: True)

    def fake_sectors_weak(*a, **k):
        return {
            "top_left": np.arange(40), "top_right": np.array([], dtype=int),
            "bottom_left": np.arange(3), "bottom_right": np.arange(3),
            "left_top": np.arange(3), "left_bottom": np.arange(3),
            "right_top": np.arange(3), "right_bottom": np.arange(3),
        }

    monkeypatch.setattr("vision.tests.references.admission.assign_points_to_sectors", fake_sectors_weak)
    res_weak = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_weak["status"] == "rejected" and res_weak["reason"] == "anchor_unavailable"
    assert res_weak["diagnostics"]["error"] == "weak_sector" and res_weak["diagnostics"]["failed_sector"] == "top_right"

    monkeypatch.setattr("vision.tests.references.admission.assign_points_to_sectors", lambda *a, **k: {s: np.arange(40) for s in SECTOR_NAMES})
    res_resid = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_resid["status"] == "rejected" and res_resid["reason"] == "anchor_disagreement"
    assert res_resid["diagnostics"]["error"] == "sector_p95_residual_exceeded"
    assert res_resid["diagnostics"]["sector_p95_residual"] > 0.75


def test_validate_perimeter_admission_anchor_crossfit_outcomes(monkeypatch):
    """Verify anchor crossfit outcomes: fold error, bounds error, disagreement, and probe displacement."""
    img = make_textured_image(640, 480)
    cand = identity_matrix()
    pts = np.tile(np.array([[20.0, 20.0]]), (40, 1))

    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts, pts))
    monkeypatch.setattr("vision.tests.references.admission.check_spatial_distribution", lambda *a, **k: (True, 6, 3))
    monkeypatch.setattr("vision.tests.references.admission.check_noncollinear", lambda *a, **k: True)
    monkeypatch.setattr("vision.tests.references.admission.assign_points_to_sectors", lambda *a, **k: {s: np.arange(40) for s in SECTOR_NAMES})

    monkeypatch.setattr("vision.tests.references.admission.crossfit_similarity", lambda *a, **k: (None, "crossfit_disagreement", {"info": "test"}))
    res_cf_dis = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_cf_dis["status"] == "rejected" and res_cf_dis["reason"] == "anchor_disagreement"

    monkeypatch.setattr("vision.tests.references.admission.crossfit_similarity", lambda *a, **k: (None, "rotation_out_of_bounds", {"info": "test"}))
    res_cf_rot = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_cf_rot["status"] == "rejected" and res_cf_rot["reason"] == "anchor_disagreement"

    monkeypatch.setattr("vision.tests.references.admission.crossfit_similarity", lambda *a, **k: (None, "crossfit_insufficient_folds", {"info": "test"}))
    res_cf_fold = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_cf_fold["status"] == "rejected" and res_cf_fold["reason"] == "anchor_unavailable"

    shifted_anchor = np.eye(3)
    shifted_anchor[0, 2] = 5.0
    monkeypatch.setattr("vision.tests.references.admission.crossfit_similarity", lambda *a, **k: (shifted_anchor, None, {"info": "test"}))
    res_probe = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_probe["status"] == "rejected" and res_probe["reason"] == "anchor_disagreement"
    assert res_probe["diagnostics"]["error"] == "probe_disagreement"


def test_validate_perimeter_admission_malformed_tracks_rejected(monkeypatch):
    """Verify rejection when tracks are malformed (non-finite, bad shape, mismatched lengths)."""
    img = make_textured_image(640, 480)
    cand = identity_matrix()
    pts_ok = np.tile(np.array([[20.0, 20.0]]), (40, 1))

    pts_nan = pts_ok.copy()
    pts_nan[0, 0] = float("nan")
    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts_nan, pts_ok))
    res = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res["status"] == "rejected" and res["reason"] == "anchor_unavailable" and res["diagnostics"]["error"] == "malformed_tracks"

    pts_inf = pts_ok.copy()
    pts_inf[0, 1] = float("inf")
    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts_ok, pts_inf))
    res = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res["status"] == "rejected" and res["reason"] == "anchor_unavailable" and res["diagnostics"]["error"] == "malformed_tracks"

    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts_ok, pts_ok[:30]))
    res = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res["status"] == "rejected" and res["reason"] == "anchor_unavailable" and res["diagnostics"]["error"] == "malformed_tracks"

    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (np.zeros((40, 3)), pts_ok))
    res = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res["status"] == "rejected" and res["reason"] == "anchor_unavailable" and res["diagnostics"]["error"] == "malformed_tracks"

    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: ("not_array", pts_ok))
    res = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res["status"] == "rejected" and res["reason"] == "anchor_unavailable" and res["diagnostics"]["error"] == "malformed_tracks"


def test_validate_perimeter_admission_unassigned_anchor(monkeypatch):
    """Verify that unassigned anchor evidence causes whole batch rejection."""
    img = make_textured_image(640, 480)
    cand = identity_matrix()
    pts = np.tile(np.array([[20.0, 20.0]]), (40, 1))

    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts, pts))
    monkeypatch.setattr("vision.tests.references.admission.check_spatial_distribution", lambda *a, **k: (True, 6, 3))
    monkeypatch.setattr("vision.tests.references.admission.check_noncollinear", lambda *a, **k: True)
    monkeypatch.setattr("vision.tests.references.admission.assign_points_to_sectors", lambda *a, **k: {s: np.arange(39) for s in SECTOR_NAMES})

    res = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res["status"] == "rejected" and res["reason"] == "anchor_unavailable"
    assert res["diagnostics"]["error"] == "unassigned_anchor"


def test_validate_perimeter_admission_nonfinite_residuals_and_disp(monkeypatch):
    """Verify rejection when sector residual, p95, or probe displacement is nonfinite."""
    img = make_textured_image(640, 480)
    cand = identity_matrix()
    pts = np.tile(np.array([[25.0, 25.0]]), (40, 1))

    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts, pts))
    monkeypatch.setattr("vision.tests.references.admission.check_spatial_distribution", lambda *a, **k: (True, 6, 3))
    monkeypatch.setattr("vision.tests.references.admission.check_noncollinear", lambda *a, **k: True)
    monkeypatch.setattr("vision.tests.references.admission.assign_points_to_sectors", lambda *a, **k: {s: np.arange(40) for s in SECTOR_NAMES})

    call_count = 0
    orig_apply = apply_similarity

    def fake_apply(mat, p):
        nonlocal call_count
        call_count += 1
        if call_count > 1:
            return np.full((len(p), 2), float("nan"))
        return orig_apply(mat, p)

    monkeypatch.setattr("vision.tests.references.admission.apply_similarity", fake_apply)
    res_nan_res = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_nan_res["status"] == "rejected" and res_nan_res["reason"] == "anchor_disagreement"
    assert res_nan_res["diagnostics"]["error"] == "sector_p95_residual_exceeded"

    monkeypatch.undo()
    monkeypatch.setattr("vision.tests.references.admission._track_precision_points", lambda *a, **k: (pts, pts))
    monkeypatch.setattr("vision.tests.references.admission.check_spatial_distribution", lambda *a, **k: (True, 6, 3))
    monkeypatch.setattr("vision.tests.references.admission.check_noncollinear", lambda *a, **k: True)
    monkeypatch.setattr("vision.tests.references.admission.assign_points_to_sectors", lambda *a, **k: {s: np.arange(40) for s in SECTOR_NAMES})
    monkeypatch.setattr("vision.tests.references.admission.crossfit_similarity", lambda *a, **k: (np.eye(3), None, {}))
    monkeypatch.setattr("vision.tests.references.admission.compute_probe_displacements", lambda *a, **k: float("nan"))
    res_nan_disp = validate_perimeter_admission(img, img, cand, profile={"version": 2})
    assert res_nan_disp["status"] == "rejected" and res_nan_disp["reason"] == "anchor_disagreement"
    assert res_nan_disp["diagnostics"]["error"] == "probe_disagreement"


def test_admission_v2_support_modes_and_track_branches():
    """Verify v2 support modes (sector_local_detection=False, patch_support_radius_px=0) and tracker branches."""
    img = make_textured_image(320, 240)
    cand = identity_matrix()

    # 1. validate_perimeter_admission with sector_local_detection=False and patch_support_radius_px=0
    res_v1_mode = validate_perimeter_admission(
        img, img, cand, profile={"version": 2, "sector_local_detection": False, "patch_support_radius_px": 0}
    )
    assert res_v1_mode["status"] in ("admitted", "rejected")

    # 2. create_sector_masks at full resolution with shrink_margin_px > 0
    s_full_shrink = create_sector_masks(100, 100, band_ratio=0.04, shrink_margin_px=5)
    assert len(s_full_shrink) == 8
    assert np.all(s_full_shrink["top_left"][:5, :] == 0)

    # 3. _track_precision_points with seed_points < min_supports
    prof = get_profile(None)
    gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)
    norm = prof["norm_long_edge"] / 320.0
    assert _track_precision_points(gray, gray, prof, 1.0, 1.0, norm, seed_points=np.zeros((5, 2))) is None

    # 4. _track_precision_points with sector_masks returning 0 points
    empty_masks = {s: np.zeros((240, 320), dtype=np.uint8) for s in SECTOR_NAMES}
    assert _track_precision_points(gray, gray, prof, 1.0, 1.0, norm, sector_masks=empty_masks) is None

    # 5. _track_precision_points with sector_masks returning fewer than min_supports unique points
    tiny_mask = np.zeros((240, 320), dtype=np.uint8)
    tiny_mask[20:30, 20:30] = 255
    sparse_masks = {s: tiny_mask for s in SECTOR_NAMES}
    assert _track_precision_points(gray, gray, prof, 1.0, 1.0, norm, sector_masks=sparse_masks) is None

    # 6. create_sector_masks with analysis_size and shrink_margin_px > 0
    s_scaled_shrink = create_sector_masks(200, 200, band_ratio=0.04, analysis_size=(100, 100), shrink_margin_px=5)
    assert len(s_scaled_shrink) == 8
    assert np.all(s_scaled_shrink["top_left"][:5, :] == 0)

    # 7. _track_precision_points with valid seed_points (>= min_supports)
    pts_valid = np.array([[float(x), float(y)] for x in range(30, 70, 5) for y in range(30, 70, 5)], dtype=np.float32)
    assert _track_precision_points(gray, gray, prof, 1.0, 1.0, norm, seed_points=pts_valid) is not None


def test_mandatory_cork_stationary_rim_fern_moving_10px_vetoed():
    """Confirmed false-fit control: stationary cork rim + 81% fern 10px translation must bypass."""
    ref, frame = make_cork_fern_control(width=1280, height=720, rim_ratio=0.05, fern_tx=10.0, fern_ty=0.0, seed=101)
    plan = plan_stabilization(2, lambda i: [ref, frame][i], admission_profile={"version": 2})
    assert plan["status"] == "bypassed" and plan["reason"] == "anchor_disagreement"
    assert plan["matrices"] == [identity_matrix(), identity_matrix()]
    assert plan["viewport"] == [0, 0, 1280, 720] and plan["retained_area"] == 1.0


def test_mandatory_cork_stationary_rim_8_frames_sequence():
    """Confirmed false-fit 8-frame control: stationary cork rim + moving fern bypasses to identity."""
    frames = []
    ref, frame_moved = make_cork_fern_control(width=1280, height=720, rim_ratio=0.05, fern_tx=10.0, fern_ty=0.0, seed=101)
    frames.append(ref)
    for _ in range(7):
        frames.append(frame_moved)
    res = stabilize_frames(frames, admission_profile={"version": 2})
    assert res["status"] == "bypassed" and res["reason"] == "anchor_disagreement"
    assert len(res["matrices"]) == 8 and all(is_identity_matrix(m) for m in res["matrices"])
    assert res["viewport"] == [0, 0, 1280, 720] and res["retained_area"] == 1.0
    assert res["frames"][0] is frames[0]


def test_mandatory_slate_stationary_rim_multidirectional():
    """Confirmed false-fit control: stationary slate rim (~78% interior) across multiple directions."""
    for tx, ty in [(6.0, 0.0), (-6.0, 0.0), (0.0, 4.0), (0.0, -4.0), (4.0, 3.0)]:
        ref, frame = make_slate_interior_control(width=1280, height=720, rim_ratio=0.06, tx=tx, ty=ty, seed=202)
        plan = plan_stabilization(2, lambda i: [ref, frame][i], admission_profile={"version": 2})
        assert plan["status"] == "bypassed" and plan["reason"] == "anchor_disagreement"
        assert plan["viewport"] == [0, 0, 1280, 720] and plan["retained_area"] == 1.0


def test_mandatory_true_whole_camera_moving_positive():
    """Positive controls: whole scene moves (1..6px translation, <1 deg rotation, 0.99..1.01 scale)."""
    w, h = 640, 480
    ref = make_textured_image(w, h, seed=42)

    mat_trans = np.array([[1.0, 0.0, 2.5], [0.0, 1.0, 1.2]], np.float32)
    moved_trans = cv2.warpAffine(ref, mat_trans, (w, h), borderMode=cv2.BORDER_REFLECT)
    plan_trans = plan_stabilization(2, lambda i: [ref, moved_trans][i], admission_profile={"version": 2})
    assert plan_trans["status"] == "aligned" and plan_trans["reason"] is None
    assert not is_identity_matrix(plan_trans["matrices"][1]) and plan_trans["retained_area"] >= 0.90

    mat_5px = np.array([[1.0, 0.0, 5.0], [0.0, 1.0, 0.0]], np.float32)
    moved_5px = cv2.warpAffine(ref, mat_5px, (w, h), borderMode=cv2.BORDER_REFLECT)
    plan_5px = plan_stabilization(2, lambda i: [ref, moved_5px][i], admission_profile={"version": 2})
    assert plan_5px["status"] == "aligned" and plan_5px["reason"] is None

    cx, cy = w / 2.0, h / 2.0
    rad = math.radians(0.35)
    rot = np.array([[math.cos(rad), -math.sin(rad)], [math.sin(rad), math.cos(rad)]])
    t = np.array([cx, cy]) - rot @ np.array([cx, cy])
    mat_rot = np.hstack([rot, t[:, None]]).astype(np.float32)
    moved_rot = cv2.warpAffine(ref, mat_rot, (w, h), borderMode=cv2.BORDER_REFLECT)
    plan_rot = plan_stabilization(2, lambda i: [ref, moved_rot][i], admission_profile={"version": 2})
    assert plan_rot["status"] == "aligned" and plan_rot["reason"] is None

    sc = 1.004
    sc_mat = np.array([[sc, 0.0], [0.0, sc]])
    tsc = np.array([cx, cy]) - sc_mat @ np.array([cx, cy])
    mat_sc = np.hstack([sc_mat, tsc[:, None]]).astype(np.float32)
    moved_sc = cv2.warpAffine(ref, mat_sc, (w, h), borderMode=cv2.BORDER_REFLECT)
    plan_sc = plan_stabilization(2, lambda i: [ref, moved_sc][i], admission_profile={"version": 2})
    assert plan_sc["status"] == "aligned" and plan_sc["reason"] is None


def test_mandatory_static_exposure_shadows_exact_identity():
    """Static illumination change snaps to exact identity baseline without calling admission."""
    img = make_textured_image(640, 480)
    shadow = np.clip(img.astype(np.float64) * 0.9, 0, 255).astype(np.uint8)
    plan = plan_stabilization(2, lambda i: [img, shadow][i], admission_profile={"version": 2})
    assert plan["status"] == "aligned" and plan["reason"] is None
    assert plan["matrices"] == [identity_matrix(), identity_matrix()]
    assert plan["viewport"] == [0, 0, 640, 480] and plan["retained_area"] == 1.0


def test_mandatory_missing_weak_perimeter_bypasses_unavailable():
    """Images with featureless borders cannot verify anchors across sectors -> anchor_unavailable."""
    w, h = 640, 480
    interior = make_textured_image(w - 60, h - 60, seed=55)
    ref = np.zeros((h, w, 3), dtype=np.uint8)
    ref[30 : h - 30, 30 : w - 30] = interior
    frame = np.zeros((h, w, 3), dtype=np.uint8)
    mat = np.array([[1.0, 0.0, 2.0], [0.0, 1.0, 1.0]], np.float32)
    interior_moved = cv2.warpAffine(interior, mat, (w - 60, h - 60), borderMode=cv2.BORDER_REFLECT)
    frame[30 : h - 30, 30 : w - 30] = interior_moved
    plan = plan_stabilization(2, lambda i: [ref, frame][i], admission_profile={"version": 2})
    assert plan["status"] == "bypassed" and plan["reason"] == "anchor_unavailable"
    assert plan["matrices"] == [identity_matrix(), identity_matrix()]
    assert plan["viewport"] == [0, 0, w, h]


def test_plan_lazy_releases_frames_with_admission():
    """Verify lazy memory peak remains <= 2 frames when admission guard runs."""
    ref, frame_moved = make_cork_fern_control(width=640, height=480, rim_ratio=0.05, fern_tx=5.0, seed=77)
    live = {"n": 0, "max": 0}
    refs = []

    def loader(index):
        img = ref.copy() if index == 0 else frame_moved.copy()
        live["n"] += 1
        live["max"] = max(live["max"], live["n"])
        refs.append(weakref.ref(img, lambda _r: live.__setitem__("n", live["n"] - 1)))
        return img

    plan = plan_stabilization(4, loader, admission_profile={"version": 2})
    assert plan["status"] in ("aligned", "bypassed")
    assert live["max"] <= 2 and live["n"] == 0


def test_stabilize_frames_with_admission_override():
    """Verify stabilize_frames passes through admission_profile overrides."""
    ref = make_textured_image(640, 480)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32), (640, 480), borderMode=cv2.BORDER_REFLECT)
    res = stabilize_frames([ref, moved], admission_profile={"version": 2, "agreement_probe_displacement": 1e-6})
    assert res["status"] == "bypassed" and res["reason"] == "anchor_disagreement"
