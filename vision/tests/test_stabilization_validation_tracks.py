"""Tests for the fixed reference sample and raw validation tracks (admission v4)."""

from __future__ import annotations

import numpy as np
import pytest

from vision.tests.references.motion import ADMISSION_PROFILE_V4, build_reference_sample
from vision.stabilization_validation_tracks import (
    REFERENCE_CELL_QUOTA_PRIMARY,
    REFERENCE_CELL_QUOTA_SECONDARY,
    track_reference_sample,
)
from vision.tests.stabilization_test_helpers import make_textured_image


def test_build_reference_sample_quadas_and_ids(monkeypatch):
    """The per-cell quota is fixed: 84 for the first four cells, 83 for the remaining eight."""
    quotas: list[int] = []
    calls = {"n": 0}

    def fake_gftt(image, maxCorners, qualityLevel, minDistance, mask):
        quotas.append(int(maxCorners))
        calls["n"] += 1
        return np.array([[[5.0, 5.0]]], dtype=np.float32)

    monkeypatch.setattr("vision.stabilization_validation_tracks.cv2.goodFeaturesToTrack", fake_gftt)
    sample = build_reference_sample(np.zeros((8, 8, 3), dtype=np.uint8), ADMISSION_PROFILE_V4)
    assert calls["n"] == 12
    assert quotas[:4] == [REFERENCE_CELL_QUOTA_PRIMARY] * 4
    assert quotas[4:] == [REFERENCE_CELL_QUOTA_SECONDARY] * 8
    # IDs are sequential and stable; cell IDs identify the 12 half-open grid cells.
    assert list(sample["ids"]) == list(range(12))
    assert sorted(set(int(c) for c in sample["cell_ids"])) == list(range(12))
    assert sample["points_a"].shape == (12, 2)


def test_build_reference_sample_deterministic_and_content():
    ref = make_textured_image(640, 480, seed=42)
    a = build_reference_sample(ref, ADMISSION_PROFILE_V4)
    b = build_reference_sample(ref, ADMISSION_PROFILE_V4)
    assert np.array_equal(a["points_a"], b["points_a"])
    assert np.array_equal(a["ids"], b["ids"])
    assert np.array_equal(a["cell_ids"], b["cell_ids"])
    assert len(a["ids"]) == len(a["points_a"]) <= 1000
    assert a["width"] == 640 and a["height"] == 480
    assert a["reference_gray"].shape == (480, 640)


def test_build_reference_sample_defaults_and_empty_cells():
    ref = np.random.default_rng(0).integers(0, 255, (8, 8, 3)).astype(np.uint8)
    # No profile supplied exercises the active v5 default; coarse-grid behaviour is pinned to v4.
    sample = build_reference_sample(ref, None)
    assert sample["points_a"].ndim == 2
    # More columns than pixels forces half-open cells with zero width, which are skipped.
    sparse = build_reference_sample(ref, {"version": 4, "grid_cols": 12, "grid_rows": 3})
    assert sparse["points_a"].shape[1] == 2


def test_build_reference_sample_rejects_malformed_source_and_profile():
    for bad in [
        np.zeros((10, 10, 3), dtype=np.float32),
        np.zeros((3, 4, 3), dtype=np.uint8),
        "not_an_array",
    ]:
        with pytest.raises(ValueError):
            build_reference_sample(bad, ADMISSION_PROFILE_V4)
    ref = make_textured_image(64, 64, seed=2)
    for bad_profile in [
        {"version": 4, "grid_cols": 0},
        {"version": 4, "grid_rows": 0},
        {"version": 4, "cell_quota_primary": 0},
        {"version": 4, "cell_quota_secondary": 0},
    ]:
        with pytest.raises(ValueError, match="invalid_profile"):
            build_reference_sample(ref, bad_profile)


def test_build_reference_sample_handles_missing_features(monkeypatch):
    monkeypatch.setattr(
        "vision.stabilization_validation_tracks.cv2.goodFeaturesToTrack", lambda *a, **k: None
    )
    sample = build_reference_sample(make_textured_image(64, 64, seed=3), ADMISSION_PROFILE_V4)
    assert len(sample["points_a"]) == 0
    assert len(sample["ids"]) == 0


@pytest.mark.parametrize("overrides", [
    {"grid_cols": 0}, {"grid_rows": 0}, {"sampling_cols": 0},
    {"sampling_rows": 0}, {"total_quota": 0},
    {"sampling_cols": 31}, {"sampling_rows": 23}, {"total_quota": 1},
])
def test_internal_fine_sampler_rejects_invalid_resolved_policy(overrides):
    # Public resolution rejects these first; the shared engine still defends its
    # already-resolved policy boundary before invoking image detection.
    from vision.stabilization_validation_tracks import _build_reference_sample_fine

    with pytest.raises(ValueError, match="^invalid_profile$"):
        _build_reference_sample_fine(np.zeros((64, 64, 3), dtype=np.uint8), overrides)


def test_track_reference_sample_returns_raw_tracks():
    ref = make_textured_image(640, 480, seed=42)
    sample = build_reference_sample(ref, ADMISSION_PROFILE_V4)
    import cv2

    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 2.0], [0.0, 1.0, 1.0]], np.float32),
                           (640, 480), borderMode=cv2.BORDER_REFLECT)
    tracks = track_reference_sample(sample, moved, ADMISSION_PROFILE_V4)
    assert tracks is not None
    assert tracks["src_pts"].shape == tracks["dst_pts"].shape
    assert len(tracks["ref_ids"]) == len(tracks["src_pts"])
    assert len(tracks["cell_ids"]) == len(tracks["src_pts"])
    delta = np.median(tracks["dst_pts"] - tracks["src_pts"], axis=0)
    assert abs(delta[0] + 2.0) < 0.6 and abs(delta[1] + 1.0) < 0.6


def test_track_reference_sample_missing_keys_and_empty_points():
    frame = make_textured_image(64, 64, seed=4)
    with pytest.raises(ValueError, match="invalid_reference_sample"):
        track_reference_sample({}, frame, ADMISSION_PROFILE_V4)
    with pytest.raises(ValueError, match="invalid_reference_sample"):
        track_reference_sample(
            {"reference_gray": None, "points_a": np.zeros((3,)), "ids": np.array([0]),
             "cell_ids": np.array([0]), "width": 64, "height": 64},
            frame,
            ADMISSION_PROFILE_V4,
        )
    empty = {
        "reference_gray": np.zeros((64, 64), dtype=np.uint8),
        "points_a": np.zeros((0, 2), dtype=np.float64),
        "ids": np.array([], dtype=np.int64),
        "cell_ids": np.array([], dtype=np.int64),
        "width": 64,
        "height": 64,
    }
    assert track_reference_sample(empty, frame, ADMISSION_PROFILE_V4) is None


def _sample_for_stub(width=100, height=100):
    return {
        "reference_gray": np.zeros((height, width), dtype=np.uint8),
        "points_a": np.array([[20.0, 20.0], [40.0, 40.0]], dtype=np.float64),
        "ids": np.array([0, 1], dtype=np.int64),
        "cell_ids": np.array([0, 1], dtype=np.int64),
        "width": width,
        "height": height,
    }


def _stub_lk(frame_full, ref_full, valid, status=1):
    n = len(frame_full)
    status_arr = np.full(n, status, dtype=np.uint8)
    return (
        np.asarray(frame_full, dtype=np.float64).reshape(n, 2),
        np.asarray(ref_full, dtype=np.float64).reshape(n, 2),
        np.asarray(ref_full, dtype=np.float64).reshape(n, 2),
        status_arr,
        status_arr,
        np.asarray(valid, dtype=bool),
    )


def test_track_reference_sample_nonfinite_returns_none(monkeypatch):
    monkeypatch.setattr(
        "vision.stabilization_validation_tracks._track_supplied_points",
        lambda *a, **k: _stub_lk([[np.nan, 20.0], [40.0, 40.0]], [[20.0, 20.0], [40.0, 40.0]], [True, True]),
    )
    assert track_reference_sample(_sample_for_stub(), np.zeros((100, 100, 3), np.uint8), None) is None


def test_track_reference_sample_status_and_bounds(monkeypatch):
    frame = np.zeros((100, 100, 3), np.uint8)
    # No available track -> None.
    monkeypatch.setattr(
        "vision.stabilization_validation_tracks._track_supplied_points",
        lambda *a, **k: _stub_lk([[20.0, 20.0], [40.0, 40.0]], [[20.0, 20.0], [40.0, 40.0]], [False, False]),
    )
    assert track_reference_sample(_sample_for_stub(), frame, None) is None

    # Valid status but source coordinates outside the image -> unavailable.
    monkeypatch.setattr(
        "vision.stabilization_validation_tracks._track_supplied_points",
        lambda *a, **k: _stub_lk([[500.0, 20.0], [600.0, 40.0]], [[20.0, 20.0], [40.0, 40.0]], [True, True]),
    )
    assert track_reference_sample(_sample_for_stub(), frame, None) is None

    # Valid status but reference coordinates outside the image -> unavailable.
    monkeypatch.setattr(
        "vision.stabilization_validation_tracks._track_supplied_points",
        lambda *a, **k: _stub_lk([[20.0, 20.0], [40.0, 40.0]], [[-5.0, 20.0], [-6.0, 40.0]], [True, True]),
    )
    assert track_reference_sample(_sample_for_stub(), frame, None) is None

    # In bounds and finite -> one available track.
    monkeypatch.setattr(
        "vision.stabilization_validation_tracks._track_supplied_points",
        lambda *a, **k: _stub_lk([[20.0, 20.0], [500.0, 20.0]], [[20.0, 20.0], [40.0, 40.0]], [True, True]),
    )
    tracks = track_reference_sample(_sample_for_stub(), frame, None)
    assert tracks is not None
    assert len(tracks["src_pts"]) == 1
    assert int(tracks["ref_ids"][0]) == 0
