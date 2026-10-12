"""Tests for stabilization geometry, profile bounds, matrix validation, viewport and cropping."""

from __future__ import annotations

import math

import numpy as np
import pytest

from vision.stabilization_geometry import (
    DEFAULT_PROFILE,
    IDENTITY_MATRIX,
    _check_corner_validity,
    check_similarity_bounds,
    choose_viewport,
    compute_probe_displacements,
    get_profile,
    identity_matrix,
    is_identity_matrix,
    map_points_to_full_res,
    render_crop,
    to_json_matrix,
    validate_matrix,
)


def test_profile_metadata_and_immutable():
    assert DEFAULT_PROFILE["id"] == "timelapse-stabilization-v2"
    assert DEFAULT_PROFILE["version"] == 2
    assert DEFAULT_PROFILE["reference_mode"] == "first_frame"
    with pytest.raises(TypeError):
        DEFAULT_PROFILE["version"] = 2

    copy_prof = get_profile(None)
    assert copy_prof["version"] == 2
    assert isinstance(copy_prof, dict)

    with pytest.raises(ValueError, match="invalid_profile"):
        get_profile("not_a_mapping")

    with pytest.raises(ValueError, match="invalid_profile"):
        get_profile({"unknown_key_xyz": 123})

    # Removed v1 ORB keys are no longer known profile keys.
    for removed in [{"orb_features_max": 1200}, {"orb_ratio_threshold": 0.75}, {"lk_fb_threshold_px": 0.5}]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_profile(removed)

    for bad_meta in [
        {"id": "timelapse-stabilization-v1"},
        {"version": 1},
        {"reference_mode": "last_frame"},
    ]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_profile(bad_meta)


def test_profile_numeric_ranges_and_nans():
    for bad_val in [float("nan"), float("inf"), float("-inf"), True, False, "string"]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_profile({"max_rotation_deg": bad_val})
        with pytest.raises(ValueError, match="invalid_profile"):
            get_profile({"tracking_fb_threshold_norm_px": bad_val})
        with pytest.raises(ValueError, match="invalid_profile"):
            get_profile({"ransac_threshold_norm_px": bad_val})
        with pytest.raises(ValueError, match="invalid_profile"):
            get_profile({"crossfit_min_inliers": bad_val})

    invalid_overrides = [
        {"max_translation_ratio_x": 0.0},
        {"max_translation_ratio_x": 0.15},
        {"max_translation_ratio_y": 0.0},
        {"max_translation_ratio_y": 0.15},
        {"max_rotation_deg": 0.0},
        {"max_rotation_deg": 20.0},
        {"min_scale": 0.4},
        {"min_scale": 1.1},
        {"max_scale": 0.9},
        {"max_scale": 2.5},
        {"min_scale": 1.05, "max_scale": 1.01},  # min > max
        {"deadband_probe_displacement": -0.1},
        {"deadband_probe_displacement": 15.0},
        {"agreement_probe_displacement": 0.0},
        {"agreement_probe_displacement": 25.0},
        {"deadband_probe_displacement": 2.0, "agreement_probe_displacement": 1.0},  # dead > agree
        {"min_retained_area": 0.0},
        {"min_retained_area": 1.1},
        {"min_support_points": 2},
        {"min_support_points": 30.5},
        {"min_inlier_ratio": 0.0},
        {"min_inlier_ratio": 1.1},
        {"grid_cols": 0},
        {"grid_rows": 0},
        {"min_grid_cells": 0},
        {"min_grid_cells": 20, "grid_cols": 3, "grid_rows": 3},  # cells > cols*rows
        {"min_quadrants": 0},
        {"min_quadrants": 5},
        {"gftt_max_corners": 5},
        {"tracking_fb_threshold_norm_px": 0.0},
        {"tracking_fb_threshold_norm_px": 20.0},
        {"ransac_threshold_norm_px": 0.0},
        {"ransac_threshold_norm_px": 20.0},
        {"crossfit_min_inliers": 2},
        {"crossfit_min_inliers": 40},  # greater than min_support_points
        {"norm_long_edge": 50.0},
        {"max_analysis_long_edge": 50},
    ]

    for bad in invalid_overrides:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_profile(bad)

    # Valid tuning override within safe ranges (never NaN-disable a guard).
    valid_tune = get_profile(
        {
            "min_retained_area": 0.85,
            "min_support_points": 35,
            "tracking_fb_threshold_norm_px": 0.4,
            "ransac_threshold_norm_px": 0.6,
            "crossfit_min_inliers": 15,
        }
    )
    assert valid_tune["min_retained_area"] == 0.85
    assert valid_tune["min_support_points"] == 35
    assert valid_tune["tracking_fb_threshold_norm_px"] == 0.4
    assert valid_tune["ransac_threshold_norm_px"] == 0.6
    assert valid_tune["crossfit_min_inliers"] == 15


def test_identity_matrix_and_aliasing():
    # Global IDENTITY_MATRIX is immutable tuple of tuples
    assert isinstance(IDENTITY_MATRIX, tuple)
    with pytest.raises(TypeError):
        IDENTITY_MATRIX[0] = (2.0, 0.0, 0.0)

    # identity_matrix() creates fresh unaliased list of lists
    m1 = identity_matrix()
    m2 = identity_matrix()
    assert m1 == m2
    m1[0][0] = 999.0
    assert m2[0][0] == 1.0

    # to_json_matrix returns fresh unaliased list of lists
    arr = np.eye(3, dtype=np.float64)
    j1 = to_json_matrix(arr)
    j2 = to_json_matrix(arr)
    j1[0][0] = 888.0
    assert j2[0][0] == 1.0


def test_validate_matrix_strict():
    assert np.allclose(validate_matrix(identity_matrix()), np.eye(3))
    assert np.allclose(validate_matrix(IDENTITY_MATRIX), np.eye(3))

    for invalid in [
        None,
        "not_a_matrix",
        [1, 2, 3],
        np.zeros((2, 2)),
        [[1, 0, 0], [0, 1, 0]],
        [[np.nan, 0, 0], [0, 1, 0], [0, 0, 1]],
        [[np.inf, 0, 0], [0, 1, 0], [0, 0, 1]],
        [[1, 0, 0], [0, 1, 0], [0.1, 0, 1]],  # perspective
        [[1, 0, 0], [0, 1, 0], [0, 0.1, 1]],  # perspective
        [[1, 0, 0], [0, 1, 0], [0, 0, 0.9]],  # not 1.0
        [[0, 0, 0], [0, 0, 0], [0, 0, 1]],  # singular
        [[-1, 0, 0], [0, 1, 0], [0, 0, 1]],  # reflection
        [[1, 0, 0], [0, 1.05, 0], [0, 0, 1]],  # shear a != d
        [[1, 0.05, 0], [0, 1, 0], [0, 0, 1]],  # shear b != -c
    ]:
        with pytest.raises(ValueError, match="invalid_matrix"):
            validate_matrix(invalid)


def test_is_identity_matrix():
    assert is_identity_matrix(IDENTITY_MATRIX) is True
    assert is_identity_matrix(np.eye(3)) is True
    non_id = [[1.0, 0.0, 1.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    assert is_identity_matrix(non_id) is False


def test_check_similarity_bounds_with_nan():
    w, h = 640, 480
    prof = get_profile(None)

    # NaN in translation must be rejected
    m_nan_tx = np.array([[1.0, 0.0, np.nan], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
    ok, reason, _ = check_similarity_bounds(m_nan_tx, w, h, prof)
    assert ok is False
    assert reason == "nonfinite_matrix"

    m_nan_lin = np.array([[np.nan, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
    ok, reason, _ = check_similarity_bounds(m_nan_lin, w, h, prof)
    assert ok is False
    assert reason == "nonfinite_matrix"

    # Singular / reflection
    m_zero = np.array([[0.0, 0.0, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, 1.0]])
    ok, reason, _ = check_similarity_bounds(m_zero, w, h, prof)
    assert ok is False
    assert reason == "reflection_or_singular"

    # Shear
    m_shear1 = np.array([[1.0, 0.0, 0.0], [0.0, 1.05, 0.0], [0.0, 0.0, 1.0]])
    ok, reason, _ = check_similarity_bounds(m_shear1, w, h, prof)
    assert ok is False
    assert reason == "shear_detected"

    # Scale out of bounds
    m_scale_lo = np.array([[0.95, 0.0, 0.0], [0.0, 0.95, 0.0], [0.0, 0.0, 1.0]])
    ok, reason, _ = check_similarity_bounds(m_scale_lo, w, h, prof)
    assert ok is False
    assert reason == "scale_out_of_bounds"

    m_scale_hi = np.array([[1.05, 0.0, 0.0], [0.0, 1.05, 0.0], [0.0, 0.0, 1.0]])
    ok, reason, _ = check_similarity_bounds(m_scale_hi, w, h, prof)
    assert ok is False
    assert reason == "scale_out_of_bounds"

    # Rotation out of bounds
    rad = math.radians(2.0)
    m_rot = np.array(
        [
            [math.cos(rad), -math.sin(rad), 0.0],
            [math.sin(rad), math.cos(rad), 0.0],
            [0.0, 0.0, 1.0],
        ]
    )
    ok, reason, _ = check_similarity_bounds(m_rot, w, h, prof)
    assert ok is False
    assert reason == "rotation_out_of_bounds"

    # Translation out of bounds
    m_tx_hi = np.array([[1.0, 0.0, 10.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
    ok, reason, _ = check_similarity_bounds(m_tx_hi, w, h, prof)
    assert ok is False
    assert reason == "translation_out_of_bounds"

    m_ty_hi = np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 10.0], [0.0, 0.0, 1.0]])
    ok, reason, _ = check_similarity_bounds(m_ty_hi, w, h, prof)
    assert ok is False
    assert reason == "translation_out_of_bounds"

    # Valid
    ok, reason, diag = check_similarity_bounds(np.eye(3), w, h, prof)
    assert ok is True
    assert reason is None
    assert diag["scale"] == 1.0


def test_render_crop_exact_translation_pixel_slice():
    w, h = 100, 100
    src = np.zeros((h, w, 3), dtype=np.uint8)
    # Set unique color at source (40, 50)
    src[50, 40] = [200, 150, 100]

    # Source to reference has translation +2.0 in x, +1.0 in y
    # ref = src + [2, 1] => pixel in reference is at (42, 51)
    tx, ty = 2.0, 1.0
    m = [[1.0, 0.0, tx], [0.0, 1.0, ty], [0.0, 0.0, 1.0]]

    # Viewport starts at (10, 15), size (60, 60)
    # Inside viewport canvas: pixel should be at x = 42 - 10 = 32, y = 51 - 15 = 36
    vx, vy, vw, vh = 10, 15, 60, 60
    rendered = render_crop(src, m, [vx, vy, vw, vh])

    assert rendered.shape == (vh, vw, 3)
    # Verify the exact pixel landed at (36, 32)
    assert np.array_equal(rendered[36, 32], [200, 150, 100])

    # Direct slicing for identity comparison
    src_id = np.arange(h * w * 3, dtype=np.uint8).reshape((h, w, 3))
    crop_id = render_crop(src_id, IDENTITY_MATRIX, [vx, vy, vw, vh])
    expected_slice = src_id[vy : vy + vh, vx : vx + vw]
    assert np.array_equal(crop_id, expected_slice)


def test_render_crop_rotation_and_odd_size():
    # Odd sized image
    w, h = 101, 103
    src = np.zeros((h, w, 3), dtype=np.uint8)
    src[51, 50] = [255, 255, 255]

    # 0.5 deg rotation around center
    rad = math.radians(0.5)
    cx, cy = w / 2.0, h / 2.0
    cos_t, sin_t = math.cos(rad), math.sin(rad)
    rot_m = [
        [cos_t, -sin_t, cx * (1 - cos_t) + cy * sin_t],
        [sin_t, cos_t, cy * (1 - cos_t) - cx * sin_t],
        [0.0, 0.0, 1.0],
    ]
    viewport = [10, 10, 80, 80]
    out = render_crop(src, rot_m, viewport)
    assert out.shape == (80, 80, 3)


def test_render_crop_malformed_and_out_of_bounds():
    img = np.zeros((50, 50, 3), dtype=np.uint8)

    for bad_src in [
        "string",
        np.zeros((50, 50), dtype=np.uint8),
        img.astype(np.float32),
        np.zeros((3, 3, 3), dtype=np.uint8),
    ]:
        with pytest.raises(ValueError, match="invalid_source"):
            render_crop(bad_src, IDENTITY_MATRIX, [5, 5, 20, 20])

    for bad_vp in [
        "bad",
        [1, 2, 3],
        [-1, 0, 20, 20],
        [0, -1, 20, 20],
        [0, 0, 0, 20],
        [0, 0, 20, 0],
        [40, 0, 20, 20],
    ]:
        with pytest.raises(ValueError, match="invalid_viewport"):
            render_crop(img, IDENTITY_MATRIX, bad_vp)

    # Geometry out of bounds (viewport touches outer boundary)
    with pytest.raises(ValueError, match="geometry_out_of_bounds"):
        render_crop(img, IDENTITY_MATRIX, [0, 0, 50, 50])


def test_choose_viewport_enforces_profile_bounds():
    w, h = 640, 480
    # Matrix with rotation exceeding 1 deg
    rad = math.radians(2.0)
    m_rot = [
        [math.cos(rad), -math.sin(rad), 0.0],
        [math.sin(rad), math.cos(rad), 0.0],
        [0.0, 0.0, 1.0],
    ]
    res = choose_viewport(w, h, [m_rot])
    assert res["status"] == "unsupported"
    assert res["reason"] == "rotation_out_of_bounds"


def test_choose_viewport_dimensions_and_cases():
    for w, h in [(3, 100), (100, 3), ("100", 100)]:
        with pytest.raises(ValueError, match="invalid_dimensions"):
            choose_viewport(w, h, [identity_matrix()])

    with pytest.raises(ValueError, match="invalid_matrices"):
        choose_viewport(100, 100, [])
    with pytest.raises(ValueError, match="invalid_matrices"):
        choose_viewport(100, 100, "not_a_list")

    # Center out of bounds
    m_huge = [[1.0, 0.0, 300.0], [0.0, 1.0, 300.0], [0.0, 0.0, 1.0]]
    res_huge = choose_viewport(
        100,
        100,
        [m_huge],
        profile={"max_translation_ratio_x": 0.09, "max_translation_ratio_y": 0.09},
    )
    assert res_huge["status"] == "unsupported"
    assert res_huge["reason"] == "translation_out_of_bounds"

    # Extreme translation inside bounds but pushing center outside
    m_ext = [[1.0, 0.0, 8.0], [0.0, 1.0, 8.0], [0.0, 0.0, 1.0]]
    res_ext = choose_viewport(
        10,
        10,
        [m_ext],
        profile={"max_translation_ratio_x": 0.09, "max_translation_ratio_y": 0.09},
    )
    assert res_ext["status"] == "unsupported"

    # du == 0 and dv == 0 corner test
    m_zero_delta = [[1.0, 1.0, -10.0], [1.0, -1.0, 10.0], [0.0, 0.0, 1.0]]
    # Sheared matrix fails validation directly
    with pytest.raises(ValueError, match="invalid_matrix"):
        choose_viewport(20, 20, [m_zero_delta])

    # Valid supported viewport
    res_id = choose_viewport(640, 480, [identity_matrix()])
    assert res_id["status"] == "supported"
    assert res_id["reason"] is None
    assert res_id["retained_area"] >= 0.90

    # Inward decrement branch: W=18, H=22, ty=1.1
    m_dec = [[1.0, 0.0, 0.0], [0.0, 1.0, 1.1], [0.0, 0.0, 1.0]]
    res_dec = choose_viewport(18, 22, [m_dec], profile={"max_translation_ratio_y": 0.06})
    assert res_dec["status"] == "unsupported"

    # W=4, H=4 triggers s_max = 0, h_crop <= 0
    res_4 = choose_viewport(4, 4, [identity_matrix()])
    assert res_4["status"] == "unsupported"
    assert res_4["viewport"] == [0, 0, 0, 0]


def test_corner_validity():
    w, h = 100, 100
    corners_in = np.array([[10, 10], [90, 10], [90, 90], [10, 90]], dtype=np.float64)
    assert _check_corner_validity(corners_in, [np.eye(3)], w, h) is True

    # Corner x < 1.0
    corners_out_xmin = np.array([[0.5, 10], [90, 10], [90, 90], [0.5, 90]], dtype=np.float64)
    assert _check_corner_validity(corners_out_xmin, [np.eye(3)], w, h) is False

    # Corner x > w - 2
    corners_out_xmax = np.array([[10, 10], [99.0, 10], [99.0, 90], [10, 90]], dtype=np.float64)
    assert _check_corner_validity(corners_out_xmax, [np.eye(3)], w, h) is False

    # Corner y < 1.0
    corners_out_ymin = np.array([[10, 0.5], [90, 0.5], [90, 90], [10, 90]], dtype=np.float64)
    assert _check_corner_validity(corners_out_ymin, [np.eye(3)], w, h) is False

    # Corner y > h - 2
    corners_out_ymax = np.array([[10, 10], [90, 10], [90, 99.0], [10, 99.0]], dtype=np.float64)
    assert _check_corner_validity(corners_out_ymax, [np.eye(3)], w, h) is False


def test_map_points_to_full_res():
    assert map_points_to_full_res(np.empty((0, 2)), 2.0, 2.0).shape == (0, 2)
    pts = np.array([[0.0, 0.0], [10.0, 20.0]])
    mapped = map_points_to_full_res(pts, 2.0, 3.0)
    assert math.isclose(mapped[0, 0], (0.0 + 0.5) * 2.0 - 0.5)


def test_probe_displacements():
    w, h = 1920, 1080
    m_a = np.eye(3)
    m_b = np.array([[1.0, 0.0, 2.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
    disp = compute_probe_displacements(m_a, m_b, w, h, 1920.0)
    assert math.isclose(disp, 2.0, rel_tol=1e-5)
