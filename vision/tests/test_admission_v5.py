"""Tests for admission v5 fixed fine-grid sampling (v4 policy, new sampler)."""

from __future__ import annotations

import hashlib
import json

import numpy as np
import pytest

from vision.stabilization_admission import get_admission_profile
from vision.tests.references.motion import ADMISSION_PROFILE_V4, build_reference_sample as reference_sample
from vision.tests.references.admission import get_admission_profile as reference_profile
from vision.stabilization_motion_admission import (
    ADMISSION_PROFILE_V5,
    create_sequence_motion_admission,
)
from vision.stabilization_validation_tracks import (
    FINE_QUOTA_NUMERATOR,
    FINE_SAMPLING_COLS,
    FINE_SAMPLING_ROWS,
    _coarse_cell_ids,
    _fine_cell_quota,
    build_reference_sample,
)
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.timelapse_stabilization import ADMISSION_PROFILE_V5 as EXPORTED_V5
from vision.timelapse_stabilization import plan_stabilization

V5_PROFILE_SHA256 = "9f841d480b193aa46f821a2c196b0f4e4359ede847975f7183ef02a8f6125b64"


def _v5_hash() -> str:
    prof = dict(ADMISSION_PROFILE_V5)
    return hashlib.sha256(json.dumps(prof, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def test_v5_capacity_rejected_before_detection():
    from vision.stabilization_validation_tracks import _fine_sample_capacity

    assert _fine_sample_capacity(32, 24) == 1000
    assert _fine_sample_capacity(64, 24) == 1768
    ref = make_textured_image(64, 64, seed=2)
    for bad in [
        {"version": 5, "sampling_cols": 64, "sampling_rows": 24},
        {"version": 5, "total_quota": 100},
    ]:
        with pytest.raises(ValueError, match="invalid_profile"):
            build_reference_sample(ref, bad)
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile(bad)
    assert get_admission_profile({"version": 5, "sampling_cols": 32, "sampling_rows": 24})["total_quota"] == 1000


def test_v5_profile_inherits_v4_policy_and_changes_only_sampling():
    v4 = dict(ADMISSION_PROFILE_V4)
    v5 = dict(ADMISSION_PROFILE_V5)
    assert v5["id"] == "timelapse-stabilization-admission-v5" and v5["version"] == 5
    assert v5["sampling_cols"] == 32 and v5["sampling_rows"] == 24
    assert EXPORTED_V5["id"] == ADMISSION_PROFILE_V5["id"]
    assert get_admission_profile(None)["version"] == 5
    for key, value in v4.items():
        if key in {"id", "version"}:
            continue
        assert v5[key] == value, key
    changed = {k for k in v5 if v4.get(k) != v5[k]}
    assert changed == {"id", "version", "sampling_cols", "sampling_rows"}
    assert _v5_hash() == V5_PROFILE_SHA256


def test_v5_fine_quota_partition_is_exact():
    quotas = [_fine_cell_quota(i, FINE_SAMPLING_COLS * FINE_SAMPLING_ROWS) for i in range(768)]
    assert quotas.count(2) == 232
    assert quotas.count(1) == 536
    assert sum(quotas) == 1000
    assert FINE_QUOTA_NUMERATOR == 232


def test_v5_sampler_calls_fine_cells_with_the_frozen_quotas(monkeypatch):
    quotas: list[int] = []

    def fake_gftt(image, maxCorners, qualityLevel, minDistance, mask):
        quotas.append(int(maxCorners))
        return np.array([[[1.0, 1.0]]], dtype=np.float32)

    monkeypatch.setattr("vision.stabilization_validation_tracks.cv2.goodFeaturesToTrack", fake_gftt)
    sample = build_reference_sample(np.zeros((48, 64, 3), dtype=np.uint8), ADMISSION_PROFILE_V5)
    assert len(quotas) == FINE_SAMPLING_COLS * FINE_SAMPLING_ROWS
    assert quotas.count(2) == 232 and quotas.count(1) == 536
    # IDs are sequential and every selected coordinate maps to a canonical coarse 4x3 cell.
    assert list(sample["ids"]) == list(range(len(sample["ids"])))
    assert set(int(c) for c in sample["cell_ids"]) <= set(range(12))
    assert sample["grid_cols"] == 4 and sample["grid_rows"] == 3
    assert len(sample["points_a"]) <= 1000


def test_v5_sampler_determinism_and_coarse_mapping():
    ref = make_textured_image(640, 480, seed=42)
    a = build_reference_sample(ref, ADMISSION_PROFILE_V5)
    b = build_reference_sample(ref, ADMISSION_PROFILE_V5)
    assert np.array_equal(a["points_a"], b["points_a"])
    assert np.array_equal(a["ids"], b["ids"])
    assert np.array_equal(a["cell_ids"], b["cell_ids"])
    assert len(a["points_a"]) <= 1000
    assert set(int(c) for c in a["cell_ids"]) <= set(range(12))
    # The admission constructor re-validates the canonical coarse cells.
    adm = create_sequence_motion_admission(4, a, ADMISSION_PROFILE_V5)
    assert adm.profile["sampling_cols"] == 32


def test_v5_sampler_subtile_coarse_boundary():
    # 64 wide, 4 coarse columns -> edges 0,16,32,48,64; the half-open rule assigns x=16 to col 1.
    points = [(15.9, 10.0), (16.0, 10.0), (31.9, 10.0), (32.0, 10.0)]
    assert _coarse_cell_ids(points, 64, 48, 4, 3) == [0, 1, 1, 2]


def test_v5_sampler_empty_and_sparse_cases(monkeypatch):
    monkeypatch.setattr(
        "vision.stabilization_validation_tracks.cv2.goodFeaturesToTrack", lambda *a, **k: None
    )
    empty = build_reference_sample(make_textured_image(64, 64, seed=3), ADMISSION_PROFILE_V5)
    assert len(empty["points_a"]) == 0 and len(empty["ids"]) == 0

    monkeypatch.undo()
    # A raster smaller than the fine grid forces many zero-area cells, which are skipped.
    tiny = build_reference_sample(np.random.default_rng(1).integers(0, 255, (6, 8, 3)).astype(np.uint8), ADMISSION_PROFILE_V5)
    assert tiny["points_a"].ndim == 2
    assert len(tiny["ids"]) == len(tiny["points_a"])


def test_v5_sampler_rejects_typed_fine_fields():
    ref = make_textured_image(64, 64, seed=2)
    for bad in [
        {"version": 5, "sampling_cols": 0},
        {"version": 5, "sampling_cols": 31},
        {"version": 5, "sampling_cols": True},
        {"version": 5, "sampling_rows": 25},
        {"version": 5, "sampling_rows": 0},
        {"version": 5, "total_quota": 0},
        {"version": 5, "grid_cols": 0},
    ]:
        with pytest.raises(ValueError, match="invalid_profile"):
            build_reference_sample(ref, bad)
    assert build_reference_sample(ref, {"version": 5, "sampling_cols": 8, "sampling_rows": 6})["points_a"].ndim == 2


def test_v5_weak_feature_adjacent_to_rich_is_retained_where_v4_omits(monkeypatch):
    """A weak feature in its own fine cell survives; the coarse cell only returns stronger points."""
    image = np.zeros((64, 64, 3), dtype=np.uint8)
    weak = (1.0, 1.0)

    def fake_gftt(img, maxCorners, qualityLevel, minDistance, mask):
        rows, cols = np.nonzero(mask)
        x0, y0 = int(cols.min()), int(rows.min())
        width = int(cols.max()) - x0 + 1
        if x0 == 0 and y0 == 0 and width <= 2:
            return np.array([[[weak[0], weak[1]]]], dtype=np.float32)
        return np.array([[[float(x0), float(y0)]]], dtype=np.float32)

    monkeypatch.setattr("vision.stabilization_validation_tracks.cv2.goodFeaturesToTrack", fake_gftt)
    v5 = build_reference_sample(image, ADMISSION_PROFILE_V5)
    v4 = reference_sample(image, ADMISSION_PROFILE_V4)
    assert any(abs(x - weak[0]) < 1e-6 and abs(y - weak[1]) < 1e-6 for x, y in v5["points_a"])
    assert not any(abs(x - weak[0]) < 1e-6 and abs(y - weak[1]) < 1e-6 for x, y in v4["points_a"])


def _moved(image: np.ndarray, tx: float, ty: float) -> np.ndarray:
    import cv2

    matrix = np.array([[1.0, 0.0, tx], [0.0, 1.0, ty]], np.float32)
    return cv2.warpAffine(image, matrix, (image.shape[1], image.shape[0]), borderMode=cv2.BORDER_REFLECT)


def test_v5_planner_admits_whole_scene_camera_motion():
    ref = make_textured_image(640, 480, seed=42)
    frames = [ref, _moved(ref, 1.0, 0.5), _moved(ref, -1.0, 0.6), _moved(ref, 0.8, -0.4)]
    plan = plan_stabilization(4, lambda i: frames[i])
    assert plan["status"] == "aligned" and plan["reason"] is None
    assert plan["retained_area"] >= 0.90


def test_v5_known_dominant_foreground_negative_bypasses_genuine_competitor():
    from vision.tests.test_stabilization_admission import make_cork_fern_control

    ref, frame = make_cork_fern_control(width=1280, height=720, rim_ratio=0.05, fern_tx=10.0)
    plan = plan_stabilization(4, lambda i: [ref, frame, frame, frame][i])
    assert plan["status"] == "bypassed" and plan["reason"] == "anchor_disagreement"
    # The same stationary scene without foreground motion keeps the exact baseline.
    stationary = plan_stabilization(4, lambda i: [ref, ref, ref, ref][i])
    assert stationary["status"] == "aligned" and stationary["reason"] is None


def test_explicit_v4_sampling_still_available():
    assert reference_profile({"version": 4})["version"] == 4
    ref = make_textured_image(640, 480, seed=42)
    v4_sample = reference_sample(ref, ADMISSION_PROFILE_V4)
    v5_sample = build_reference_sample(ref, ADMISSION_PROFILE_V5)
    assert len(v4_sample["points_a"]) <= 1000 and len(v5_sample["points_a"]) <= 1000
    # v4 uses the 4x3 coarse detector directly; v5 maps its fine grid onto coarse cells.
    assert v4_sample["grid_cols"] == 4 and v5_sample["grid_cols"] == 4
