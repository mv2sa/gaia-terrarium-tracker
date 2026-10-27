"""Tests for admission v3 fixed-sector anchor tracking (TS-00)."""

from __future__ import annotations

import math
from unittest.mock import Mock

import cv2
import numpy as np
import pytest

from vision.tests.stabilization_test_helpers import make_textured_image
from vision.stabilization_anchor_tracking import (
    FOOTPRINT_SECTOR_NAMES,
    anchor_search_half_extent,
    assign_footprint_sectors,
    bounded_patch_search,
    create_footprint_sector_masks,
    track_anchor_correspondences,
)
from vision.tests.references.admission import get_admission_profile
from vision.stabilization_registration import _lk_track_full_res, _track_precision_points


def _gray(width: int = 1280, height: int = 720, seed: int = 5) -> np.ndarray:
    return cv2.cvtColor(make_textured_image(width, height, seed), cv2.COLOR_RGB2GRAY)


def test_footprint_sector_mask_validation():
    for bad in [
        (3, 100, 0.02, (10, 10), 5),
        (100, 3, 0.02, (10, 10), 5),
        (True, 100, 0.02, (10, 10), 5),
        (100, 100, 0.0, (10, 10), 5),
        (100, 100, 0.5, (10, 10), 5),
        (100, 100, float("nan"), (10, 10), 5),
        (100, 100, True, (10, 10), 5),
        (100, 100, 0.02, (10, 10), -1),
        (100, 100, 0.02, (0, 10), 5),
        (100, 100, 0.02, (10, -1), 5),
        (100, 100, 0.02, (True, 10), 5),
        (100, 100, 0.02, "bad", 5),
        (100, 100, 0.02, (1, 2, 3), 5),
    ]:
        with pytest.raises(ValueError, match="invalid_mask_geometry"):
            create_footprint_sector_masks(*bad)


def test_footprint_mask_contains_entire_interval_not_nearest_centre():
    """A 2% band thinner than the footprint rejects centres whose nearest pixel is inside."""
    width, height, w_a, h_a = 3650, 2050, 1920, 1078
    masks = create_footprint_sector_masks(width, height, 0.02, (w_a, h_a), 5)
    assert set(masks) == set(FOOTPRINT_SECTOR_NAMES)
    assert all(m.dtype == np.uint8 and m.shape == (h_a, w_a) for m in masks.values())

    scale_y = float(height) / float(h_a)
    by = max(1, round(height * 0.02))

    # Exact INTER_AREA contributing-full-row interval for one analysis footprint.
    for ya in (5, 13):
        lo = int(math.floor((ya - 5) * scale_y))
        hi = int(math.ceil((ya + 5 + 1) * scale_y)) - 1
        assert 0 <= lo and hi < by
        assert masks["top_left"][ya, 5] > 0

    # Analysis row 16: its nearest-centre projection is inside the band, but the whole footprint
    # interval is not, so the mask refuses it (footprint containment, not centre containment).
    centre_row = (16 + 0.5) * scale_y - 0.5
    assert centre_row < by
    assert int(math.ceil((16 + 5 + 1) * scale_y)) - 1 >= by
    assert masks["top_left"][16, 5] == 0

    # A corner pixel belongs to both overlapping sector masks (not eight independent models).
    assert masks["top_left"][5, 5] > 0 and masks["left_top"][5, 5] > 0


def test_footprint_sector_masks_cover_all_eight_sectors():
    masks = create_footprint_sector_masks(1280, 720, 0.02, (1280, 720), 5)
    for name in FOOTPRINT_SECTOR_NAMES:
        assert int((masks[name] > 0).sum()) > 0


def test_anchor_search_half_extent_is_candidate_independent_and_monotonic():
    reg = get_admission_profile({"version": 3})
    near = anchor_search_half_extent(np.array([100.0, 100.0]), 1.0, 1.0, 1280, 720, reg)
    far = anchor_search_half_extent(np.array([640.0, 360.0]), 1.0, 1.0, 1280, 720, reg)
    assert all(isinstance(v, int) for v in near + far)
    # The corner anchor can be displaced further by the rotation/scale arc than the centre one.
    assert min(near) >= min(far)
    assert max(near) >= max(far)
    # No candidate transform is accepted by this function at all.
    assert anchor_search_half_extent(np.array([100.0, 100.0]), 1.0, 1.0, 1280, 720, reg) == near


def test_bounded_patch_search_flat_and_out_of_bounds():
    flat = np.full((240, 320), 128, dtype=np.uint8)
    assert bounded_patch_search(flat, flat, np.array([100.0, 100.0]), 8, 8, 3, 0.9, 0.05, 2) is None
    textured = _gray(320, 240)
    assert bounded_patch_search(textured, textured, np.array([1.0, 1.0]), 8, 8, 3, 0.9, 0.05, 2) is None


def test_bounded_patch_search_finds_unique_seed():
    ref = _gray(640, 480, seed=13)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 3.0], [0.0, 1.0, -2.0]], np.float32),
                           (640, 480), borderMode=cv2.BORDER_REFLECT)
    res = bounded_patch_search(ref, moved, np.array([200.0, 200.0]), 10, 10, 3, 0.9, 0.05, 2)
    assert res is not None and res["accepted"] is True
    assert res["correlation"] >= 0.9
    assert res["source"] == (203, 198)


def test_bounded_patch_search_ambiguity_and_nonfinite(monkeypatch):
    ref = _gray(200, 200)

    ambiguous = np.full((5, 5), 0.5, dtype=np.float32)
    ambiguous[2, 2] = 0.95
    ambiguous[2, 3] = 0.94  # within Chebyshev radius 2 -> suppressed, best still stands alone
    monkeypatch.setattr(cv2, "matchTemplate", lambda *a, **k: ambiguous)
    alone = bounded_patch_search(ref, ref, np.array([100.0, 100.0]), 2, 2, 3, 0.9, 0.05, 2)
    assert alone is not None and alone["accepted"] is True

    competing = np.full((5, 5), 0.10, dtype=np.float32)
    competing[0, 0] = 0.95
    competing[4, 4] = 0.93  # Chebyshev distance 4 > 2 and separation 0.02 < 0.05 -> ambiguous
    monkeypatch.setattr(cv2, "matchTemplate", lambda *a, **k: competing)
    amb = bounded_patch_search(ref, ref, np.array([100.0, 100.0]), 2, 2, 3, 0.9, 0.05, 2)
    assert amb is not None and amb["accepted"] is False

    nonfinite = np.full((5, 5), float("nan"), dtype=np.float32)
    monkeypatch.setattr(cv2, "matchTemplate", lambda *a, **k: nonfinite)
    assert bounded_patch_search(ref, ref, np.array([100.0, 100.0]), 2, 2, 3, 0.9, 0.05, 2) is None


def test_assign_footprint_sectors_membership_and_bounds():
    masks = create_footprint_sector_masks(1280, 720, 0.02, (1280, 720), 5)
    points = np.array([[5.0, 5.0], [640.0, 360.0], [5000.0, 5000.0]], dtype=np.float64)
    result = assign_footprint_sectors(points, masks)
    assert set(result) == set(FOOTPRINT_SECTOR_NAMES)
    assert 0 in result["top_left"] and 0 in result["left_top"]
    assert all(1 not in result[name] for name in FOOTPRINT_SECTOR_NAMES)
    assert all(2 not in result[name] for name in FOOTPRINT_SECTOR_NAMES)


def test_track_anchor_correspondences_flat_returns_none():
    flat = np.full((240, 320), 128, dtype=np.uint8)
    prof = get_admission_profile({"version": 3})
    assert track_anchor_correspondences(flat, flat, 320, 240, prof, 1.0, 1.0, 1.0, 1.0, 3.0) is None


def test_track_anchor_correspondences_true_motion_is_sector_local():
    ref = _gray(1280, 720, seed=5)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 4.0], [0.0, 1.0, 0.0]], np.float32),
                           (1280, 720), borderMode=cv2.BORDER_REFLECT)
    prof = get_admission_profile({"version": 3})
    norm = prof["norm_long_edge"] / 1280.0
    result = track_anchor_correspondences(ref, moved, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, norm)
    assert result is not None
    assert result["eligible_count"] == len(result["src_pts"]) == len(result["dst_pts"])
    assert result["eligible_count"] >= prof["min_total_anchors"]
    delta = np.median(result["dst_pts"] - result["src_pts"], axis=0)
    assert abs(delta[0] + 4.0) < 0.5 and abs(delta[1]) < 0.5


def test_bounded_patch_search_clipped_window_returns_none():
    ref = _gray(200, 200)
    assert bounded_patch_search(ref, ref, np.array([100.0, 100.0]), -1, -1, 3, 0.9, 0.05, 2) is None


def test_track_anchor_correspondences_no_corners(monkeypatch):
    ref = _gray(1280, 720, seed=5)
    prof = get_admission_profile({"version": 3})
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.cv2.goodFeaturesToTrack", lambda *a, **k: None
    )
    assert track_anchor_correspondences(ref, ref, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, 1.5) is None


def test_track_anchor_correspondences_rejects_all_searches(monkeypatch):
    ref = _gray(1280, 720, seed=5)
    prof = get_admission_profile({"version": 3})
    corners = np.array([[[100.0, 100.0]]], dtype=np.float32)
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.cv2.goodFeaturesToTrack", lambda *a, **k: corners
    )
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.bounded_patch_search", lambda *a, **k: None
    )
    assert track_anchor_correspondences(ref, ref, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, 1.5) is None


def _fake_lk(frame_full, ref_full, valid):
    shape = (len(frame_full), 2)
    return (
        np.array(frame_full, dtype=np.float64).reshape(shape),
        np.array(ref_full, dtype=np.float64).reshape(shape),
        np.array(ref_full, dtype=np.float64).reshape(shape),
        np.ones(len(frame_full), dtype=np.uint8),
        np.ones(len(frame_full), dtype=np.uint8),
        np.array(valid, dtype=bool),
    )


def _stub_search(monkeypatch, corners):
    prof = get_admission_profile({"version": 3})
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.cv2.goodFeaturesToTrack",
        lambda *a, **k: corners,
    )
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.bounded_patch_search",
        lambda *a, **k: {"anchor": (100, 100), "source": (100, 100), "correlation": 0.99,
                         "separation": 0.5, "accepted": True},
    )
    return prof


def test_track_anchor_correspondences_nonfinite_lk_fails_closed(monkeypatch):
    ref = _gray(1280, 720, seed=5)
    corners = np.array([[[100.0, 100.0]], [[200.0, 200.0]]], dtype=np.float32)
    prof = _stub_search(monkeypatch, corners)
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking._lk_track_full_res",
        lambda *a, **k: _fake_lk([[np.nan, 100.0]], [[100.0, 100.0]], [True]),
    )
    assert track_anchor_correspondences(ref, ref, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, 1.5) is None


def test_track_anchor_correspondences_zero_valid_fails_closed(monkeypatch):
    ref = _gray(1280, 720, seed=5)
    corners = np.array([[[100.0, 100.0]]], dtype=np.float32)
    prof = _stub_search(monkeypatch, corners)
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking._lk_track_full_res",
        lambda *a, **k: _fake_lk([[100.0, 100.0]], [[100.0, 100.0]], [False]),
    )
    assert track_anchor_correspondences(ref, ref, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, 1.5) is None


def test_track_anchor_correspondences_source_out_of_image(monkeypatch):
    ref = _gray(1280, 720, seed=5)
    corners = np.array([[[100.0, 100.0]]], dtype=np.float32)
    prof = _stub_search(monkeypatch, corners)
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking._lk_track_full_res",
        lambda *a, **k: _fake_lk([[1e6, 1e6]], [[100.0, 100.0]], [True]),
    )
    assert track_anchor_correspondences(ref, ref, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, 1.5) is None



def test_anchor_lk_seeds_forward_and_backward(monkeypatch):
    """Anchor LK seeds BOTH passes by initial flow; the backward pass uses the known refs."""
    calls: list[tuple] = []
    orig = cv2.calcOpticalFlowPyrLK

    def wrapper(prev, nxt, prevPts, nextPts, *args, **kwargs):
        calls.append(
            (
                None if nextPts is None else np.array(nextPts, dtype=np.float64).reshape(-1, 2),
                int(kwargs.get("flags", 0)),
                np.array(prevPts, dtype=np.float64).reshape(-1, 2),
            )
        )
        return orig(prev, nxt, prevPts, nextPts, *args, **kwargs)

    monkeypatch.setattr(cv2, "calcOpticalFlowPyrLK", wrapper)
    ref = _gray(1280, 720, seed=5)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 4.0], [0.0, 1.0, 0.0]], np.float32),
                           (1280, 720), borderMode=cv2.BORDER_REFLECT)
    prof = get_admission_profile({"version": 3})
    norm = prof["norm_long_edge"] / 1280.0
    result = track_anchor_correspondences(ref, moved, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, norm)
    assert result is not None
    assert len(calls) == 2
    fwd_next, fwd_flags, fwd_prev = calls[0]
    bwd_next, bwd_flags, _ = calls[1]
    assert fwd_next is not None and fwd_flags == cv2.OPTFLOW_USE_INITIAL_FLOW
    assert bwd_next is not None and bwd_flags == cv2.OPTFLOW_USE_INITIAL_FLOW
    # The backward pass is initialised at the known original reference coordinates, not the frame.
    assert fwd_prev.shape == bwd_next.shape
    assert np.allclose(fwd_prev, bwd_next)


def test_global_lk_stays_unseeded_call_shape(monkeypatch):
    """The global/historical tracker passes no nextPts and flags 0 on both passes."""
    calls: list[tuple] = []
    orig = cv2.calcOpticalFlowPyrLK

    def wrapper(prev, nxt, prevPts, nextPts, *args, **kwargs):
        calls.append((nextPts, int(kwargs.get("flags", 0))))
        return orig(prev, nxt, prevPts, nextPts, *args, **kwargs)

    monkeypatch.setattr(cv2, "calcOpticalFlowPyrLK", wrapper)
    ref = _gray(640, 480, seed=42)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32),
                           (640, 480), borderMode=cv2.BORDER_REFLECT)
    prof = get_admission_profile({"version": 3})
    _track_precision_points(ref, moved, prof, 1.0, 1.0, prof["norm_long_edge"] / 640.0)
    assert len(calls) == 2
    assert all(next_pts is None and flags == 0 for next_pts, flags in calls)


def test_seed_radius3_fits_but_radius5_is_unavailable_before_lk(monkeypatch):
    ref = _gray(1280, 720, seed=5)
    corners = np.array([[[100.0, 100.0]]], dtype=np.float32)
    prof = get_admission_profile({"version": 3})
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.cv2.goodFeaturesToTrack", lambda *a, **k: corners
    )
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.bounded_patch_search",
        lambda *a, **k: {"anchor": (100, 100), "source": (4, 100), "correlation": 0.99,
                         "separation": 0.5, "accepted": True},
    )
    lk = Mock(side_effect=AssertionError("Unsupported seed must not reach LK"))
    monkeypatch.setattr("vision.stabilization_anchor_tracking._lk_track_full_res", lk)
    # seed x=4 supports the radius-3 template but not the radius-5 footprint -> no tracker call.
    assert track_anchor_correspondences(ref, ref, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, 1.5) is None
    lk.assert_not_called()


def test_backward_reference_outside_original_sector_rejected(monkeypatch):
    ref = _gray(1280, 720, seed=5)
    corners = np.array([[[100.0, 7.0]]], dtype=np.float32)
    prof = get_admission_profile({"version": 3})
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.cv2.goodFeaturesToTrack", lambda *a, **k: corners
    )
    monkeypatch.setattr(
        "vision.stabilization_anchor_tracking.bounded_patch_search",
        lambda *a, **k: {"anchor": (100, 7), "source": (100, 11), "correlation": 0.99,
                         "separation": 0.5, "accepted": True},
    )
    seen = {"kwargs": None}

    def lk(*a, **k):
        seen["kwargs"] = k
        frame_full = np.array([[100.0, 11.0]])
        ref_full = np.array([[100.0, 7.0]])
        back_full = np.array([[500.0, 500.0]])  # drifted to the interior, outside top_left
        return (frame_full, ref_full, back_full, np.ones(1, np.uint8), np.ones(1, np.uint8),
                np.array([True]))

    monkeypatch.setattr("vision.stabilization_anchor_tracking._lk_track_full_res", lk)
    assert track_anchor_correspondences(ref, ref, 1280, 720, prof, 1.0, 1.0, 1.0, 1.0, 1.5) is None
    assert seen["kwargs"] is not None
    assert seen["kwargs"].get("initial_back_pts_a") is not None


def test_fractional_resize_interval_bound_is_exact():
    width, height, w_a, h_a = 3650, 2050, 1920, 1078
    scale_y = float(height) / float(h_a)
    by = max(1, round(height * 0.02))
    masks = create_footprint_sector_masks(width, height, 0.02, (w_a, h_a), 5)
    for ya in range(h_a):
        lo = int(math.floor((ya - 5) * scale_y))
        hi = int(math.ceil((ya + 5 + 1) * scale_y)) - 1
        expected = lo >= 0 and hi < by
        assert bool(masks["top_left"][ya, 5] > 0) == expected


def test_mutable_lk_seeds_do_not_alias_original_references(monkeypatch):
    references = np.array([[[100.0, 7.0]], [[150.0, 7.0]], [[200.0, 7.0]]], np.float32)
    originals = references.copy()
    initial_source = references + [0.0, 4.0]
    initial_originals = initial_source.copy()
    calls = []

    def mutating_lk(_first, _second, previous, next_points, **kwargs):
        calls.append(kwargs)
        next_points[:] = previous + ([0.0, 4.0] if len(calls) == 1 else [0.0, -3.6])
        return next_points, np.ones((3, 1), np.uint8), None

    monkeypatch.setattr(cv2, "calcOpticalFlowPyrLK", mutating_lk)
    image = np.zeros((720, 1280), np.uint8)
    _, reference_full, backward_full, _, _, valid = _lk_track_full_res(
        image, image, references, 1.0, 1.0, 1.5,
        {"tracking_fb_threshold_norm_px": 0.5}, win_size=(7, 7), max_level=0,
        initial_pts_a=initial_source, initial_back_pts_a=references,
    )
    assert np.array_equal(references, originals)
    assert np.array_equal(initial_source, initial_originals)
    assert np.array_equal(reference_full, originals.reshape(-1, 2))
    assert np.allclose(backward_full[:, 1] - reference_full[:, 1], 0.4, atol=1e-5)
    assert not valid.any()  # Actual 0.6-normalized-pixel backward error exceeds 0.5.


@pytest.mark.parametrize("width,height,back_y,expected", [
    (1280, 720, 8.2, False),
    (1280, 720, 7.2, True),
    (3650, 2050, 15.2, False),
    (3650, 2050, 14.2, True),
])
def test_fractional_backward_footprint_stays_in_original_sector(monkeypatch, width, height, back_y, expected):
    analysis_width = min(width, 1920)
    analysis_height = round(height * analysis_width / width)
    sx, sy = width / analysis_width, height / analysis_height
    reference_y = math.floor(back_y)
    corners = np.array([[[100.0, reference_y]]], np.float32)
    prof = get_admission_profile({"version": 3})
    monkeypatch.setattr(cv2, "goodFeaturesToTrack", lambda *args, **kwargs: corners)
    monkeypatch.setattr("vision.stabilization_anchor_tracking.bounded_patch_search",
                        lambda *args, **kwargs: {"accepted": True, "source": (100.0, reference_y)})

    def full_points(y):
        return np.array([[(100.5) * sx - 0.5, (y + 0.5) * sy - 0.5]])

    def lk(*args, **kwargs):
        return (full_points(reference_y), full_points(reference_y), full_points(back_y),
                np.ones(1, np.uint8), np.ones(1, np.uint8), np.array([True]))

    monkeypatch.setattr("vision.stabilization_anchor_tracking._lk_track_full_res", lk)
    image = np.zeros((analysis_height, analysis_width), np.uint8)
    result = track_anchor_correspondences(image, image, width, height, prof, sx, sy, sx, sy, 1920 / width)
    assert (result is not None) is expected
