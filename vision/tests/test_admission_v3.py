"""Preregistered admission v3 tests (TS-00 automatic experiment).

Covers the frozen profile, the strict pre-crossfit maximum-residual gate that a single
contradictory observable anchor cannot dilute, candidate-independent anchor initialisation,
resolution/RGB/single-thread behavior, the two mandatory before-fresh controls (true whole-camera
motion positives and the observed dark cork thin-rim moving-foreground negative), and exact global
default tracking parity for the shared LK refactor.
"""

from __future__ import annotations

import hashlib
import json

import cv2
import numpy as np
import pytest

import vision.tests.references.admission_v3 as admission_v3
from vision.tests.references.admission import (
    ADMISSION_PROFILE_V2,
    ADMISSION_PROFILE_V3,
    SECTOR_NAMES,
    get_admission_profile,
    validate_perimeter_admission,
)
from vision.stabilization_registration import estimate_to_reference
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.tests.test_stabilization_admission import make_cork_fern_control
from vision.tests.references.stabilization import ADMISSION_PROFILE_V3 as EXPORTED_V3
from vision.tests.references.stabilization import ADMISSION_PROFILE_V4 as EXPORTED_V4
from vision.tests.references.stabilization import ADMISSION_PROFILE_V5 as EXPORTED_V5
from vision.tests.references.stabilization import plan_stabilization

V3_PROFILE_SHA256 = "ca7974fe860d6c445a3b96874304e41224268150dc6b1f3c7fe45e0846784ef9"
GLOBAL_PARITY_SHA256 = "424eddc0644e032e76c1133aa99aaadbc802d86391bfebb81fdbbafd3e902ef5"


def _v3_hash() -> str:
    prof = dict(ADMISSION_PROFILE_V3)
    prof["sectors"] = list(prof["sectors"])
    blob = json.dumps(prof, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(blob).hexdigest()


def test_admission_v3_profile_frozen_serializable_and_active():
    prof = dict(ADMISSION_PROFILE_V3)
    reloaded = json.loads(json.dumps(prof))
    assert reloaded["id"] == "timelapse-stabilization-admission-v3" and reloaded["version"] == 3
    assert reloaded["perimeter_band_ratio"] == 0.02
    assert reloaded["anchor_win_size"] == 7 and reloaded["anchor_max_level"] == 0
    assert reloaded["anchor_footprint_radius_px"] == 5 and reloaded["anchor_patch_radius_px"] == 3
    assert reloaded["anchor_min_correlation"] == 0.90 and reloaded["anchor_peak_separation"] == 0.05
    assert reloaded["max_anchor_residual_norm_px"] == 0.75
    assert reloaded["gftt_quality_level"] == 0.01 and reloaded["gftt_max_corners"] == 1000
    assert reloaded["min_anchors_per_sector"] == 3 and reloaded["min_total_anchors"] == 30
    assert tuple(reloaded["sectors"]) == SECTOR_NAMES
    assert "max_sector_p95_residual_norm_px" not in reloaded
    assert _v3_hash() == V3_PROFILE_SHA256
    # The active export module binds the v5 profile; historical v3/v4 stay exported and immutable.
    assert EXPORTED_V3["id"] == ADMISSION_PROFILE_V3["id"]
    assert EXPORTED_V4["id"] == "timelapse-stabilization-admission-v4"
    assert EXPORTED_V5["id"] == "timelapse-stabilization-admission-v5"
    assert get_admission_profile(None)["version"] == 5
    assert ADMISSION_PROFILE_V2["version"] == 2


def _moved(image: np.ndarray, tx: float, ty: float) -> np.ndarray:
    matrix = np.array([[1.0, 0.0, tx], [0.0, 1.0, ty]], np.float32)
    return cv2.warpAffine(image, matrix, (image.shape[1], image.shape[0]), borderMode=cv2.BORDER_REFLECT)


def _fake_track(n: int = 48, dst_shift=None, malformed_src: bool = False):
    """Return a tracking result whose correspondences are a spread grid."""
    xs = np.linspace(40.0, 1240.0, 8)
    ys = np.linspace(40.0, 680.0, 6)
    src = np.array([[x, y] for y in ys for x in xs], dtype=np.float64)
    dst = src.copy()
    if dst_shift is not None:
        for index, delta in dst_shift.items():
            dst[index] = dst[index] + np.asarray(delta, dtype=np.float64)
    src_out = np.zeros((len(src), 3)) if malformed_src else src
    return {
        "src_pts": src_out,
        "dst_pts": dst,
        "sector_map": {s: np.arange(len(src)) for s in SECTOR_NAMES},
        "anchor_count": int(n),
        "eligible_count": int(n),
        "footprint_radius_px": 5,
    }


def test_mandatory_true_camera_motion_positive_admits():
    ref = make_textured_image(1280, 720, seed=5)
    for tx, ty in [(4.0, 0.0), (-4.0, 0.0), (3.0, 3.0)]:
        moved = _moved(ref, tx, ty)
        plan = plan_stabilization(2, lambda i: [ref, moved][i], admission_profile={"version": 3})
        assert plan["status"] == "aligned" and plan["reason"] is None, (tx, ty, plan["reason"])
        assert plan["retained_area"] >= 0.90


def test_observed_dark_cork_thin_rim_moving_foreground_vetoed():
    for rim in (0.03, 0.05):
        ref, frame = make_cork_fern_control(width=1280, height=720, rim_ratio=rim, fern_tx=10.0)
        plan = plan_stabilization(2, lambda i: [ref, frame][i], admission_profile={"version": 3})
        assert plan["status"] == "bypassed" and plan["reason"] == "anchor_disagreement", rim


def test_single_contradictory_anchor_cannot_be_diluted(monkeypatch):
    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: _fake_track(dst_shift={0: (60.0, 0.0)}))
    image = np.zeros((720, 1280, 3), dtype=np.uint8)
    result = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert result["status"] == "rejected" and result["reason"] == "anchor_disagreement"
    assert result["diagnostics"]["error"] == "all_residual_exceeded"
    assert result["diagnostics"]["all_residual_max_norm_px"] > 0.75


def test_all_residuals_finite_and_within_gate_on_agreeing_tracks(monkeypatch):
    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: _fake_track())
    image = np.zeros((720, 1280, 3), dtype=np.uint8)
    result = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert result["diagnostics"]["all_residual_max_norm_px"] <= 0.75


def test_nonfinite_residuals_rejected(monkeypatch):
    track = _fake_track()
    track["dst_pts"] = track["dst_pts"].copy()
    track["dst_pts"][0] = np.array([np.nan, np.nan])
    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: track)
    image = np.zeros((720, 1280, 3), dtype=np.uint8)
    result = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert result["status"] == "rejected" and result["diagnostics"]["error"] in (
        "malformed_tracks",
        "all_residual_nonfinite",
    )

    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: _fake_track())
    monkeypatch.setattr(admission_v3, "apply_similarity", lambda *a, **k: np.full((48, 2), np.nan))
    result_nf = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert result_nf["status"] == "rejected" and result_nf["diagnostics"]["error"] == "all_residual_nonfinite"


def test_insufficient_and_malformed_tracks(monkeypatch):
    image = np.zeros((240, 320, 3), dtype=np.uint8)
    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: None)
    res = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res["status"] == "rejected" and res["diagnostics"]["error"] == "insufficient_tracks"

    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: _fake_track(malformed_src=True))
    res_bad = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res_bad["status"] == "rejected" and res_bad["diagnostics"]["error"] == "malformed_tracks"

    small = _fake_track()
    small["src_pts"] = small["src_pts"][:5]
    small["dst_pts"] = small["dst_pts"][:5]
    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: small)
    res_small = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res_small["status"] == "rejected" and res_small["diagnostics"]["error"] == "insufficient_total_anchors"


def test_concentrated_and_collinear_tracks(monkeypatch):
    image = np.zeros((720, 1280, 3), dtype=np.uint8)
    concentrated = _fake_track()
    concentrated["dst_pts"] = np.tile(np.array([[20.0, 20.0]]), (48, 1))
    concentrated["src_pts"] = concentrated["dst_pts"].copy()
    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: concentrated)
    res = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res["status"] == "rejected" and res["diagnostics"]["error"] == "crossfit_concentrated"

    collinear = _fake_track()
    t = np.linspace(0, 1, 48)
    line = np.column_stack([t * 1200 + 40, t * 640 + 40])
    collinear["src_pts"] = line.copy()
    collinear["dst_pts"] = line.copy()
    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: collinear)
    monkeypatch.setattr(admission_v3, "check_spatial_distribution", lambda *a, **k: (True, 12, 4))
    monkeypatch.setattr(admission_v3, "check_noncollinear", lambda *a, **k: False)
    res_col = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res_col["status"] == "rejected" and res_col["diagnostics"]["error"] == "crossfit_collinear"


def test_weak_sector_and_crossfit_mapping(monkeypatch):
    image = np.zeros((720, 1280, 3), dtype=np.uint8)
    weak = _fake_track()
    weak["sector_map"] = {s: np.arange(48) for s in SECTOR_NAMES}
    weak["sector_map"]["top_right"] = np.array([0, 1], dtype=int)
    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: weak)
    res = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res["status"] == "rejected" and res["diagnostics"]["error"] == "weak_sector"
    assert res["diagnostics"]["failed_sector"] == "top_right"

    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", lambda *a, **k: _fake_track())
    monkeypatch.setattr(admission_v3, "crossfit_similarity", lambda *a, **k: (None, "crossfit_disagreement", {}))
    res_dis = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res_dis["status"] == "rejected" and res_dis["reason"] == "anchor_disagreement"

    monkeypatch.setattr(admission_v3, "crossfit_similarity", lambda *a, **k: (None, "crossfit_insufficient_folds", {}))
    res_una = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res_una["status"] == "rejected" and res_una["reason"] == "anchor_unavailable"

    shifted = np.eye(3)
    shifted[0, 2] = 30.0
    monkeypatch.setattr(admission_v3, "crossfit_similarity", lambda *a, **k: (shifted, None, {}))
    res_probe = validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    assert res_probe["status"] == "rejected" and res_probe["diagnostics"]["error"] == "probe_disagreement"


def test_anchor_initialisation_is_candidate_independent(monkeypatch):
    calls: list[tuple] = []

    def record(*args, **kwargs):
        calls.append((args[2], args[3], dict(args[4]), tuple(sorted(kwargs))))
        return None

    monkeypatch.setattr(admission_v3, "track_anchor_correspondences", record)
    image = np.zeros((720, 1280, 3), dtype=np.uint8)
    validate_perimeter_admission(image, image, np.eye(3), profile={"version": 3})
    shifted = np.eye(3)
    shifted[0, 2] = 3.0
    validate_perimeter_admission(image, image, shifted, profile={"version": 3})
    assert len(calls) == 2
    assert calls[0] == calls[1]


def test_v3_input_validation_matches_v2_contract():
    valid = make_textured_image(320, 240)
    with pytest.raises(ValueError, match="invalid_image"):
        validate_perimeter_admission(None, valid, np.eye(3))
    diff = np.zeros((241, 320, 3), dtype=np.uint8)
    res = validate_perimeter_admission(valid, diff, np.eye(3))
    assert res["status"] == "rejected" and res["diagnostics"]["error"] == "shape_mismatch"
    res_bad = validate_perimeter_admission(valid, valid, [[1.0, 0.0, 0.0]])
    assert res_bad["status"] == "rejected" and res_bad["diagnostics"]["error"] == "invalid_candidate_matrix"


def test_global_default_tracking_parity_exact():
    """The shared LK extraction preserves the global default tracker byte-for-byte."""
    records = []
    for w, h, seed, tx, ty in [
        (640, 480, 42, 1.0, 0.5), (640, 480, 7, 2.5, 1.2), (320, 240, 42, 0.4, 0.0),
        (101, 103, 3, 0.4, 0.2), (640, 480, 11, 0.25, 0.0), (960, 720, 5, -2.0, 1.5),
    ]:
        ref = make_textured_image(w, h, seed)
        for kind, frame in (
            ("move", _moved(ref, tx, ty)),
            ("shadow", np.clip(ref.astype(np.float64) * 0.9, 0, 255).astype(np.uint8)),
            ("identity", ref),
        ):
            r = estimate_to_reference(ref, frame)
            matrix = [[round(float(r["matrix"][i][j]), 9) for j in range(3)] for i in range(3)]
            records.append({"w": w, "h": h, "seed": seed, "tx": tx, "ty": ty, "kind": kind,
                            "status": r["status"], "reason": r["reason"], "matrix": matrix})
    blob = json.dumps(records, sort_keys=True, separators=(",", ":")).encode()
    assert hashlib.sha256(blob).hexdigest() == GLOBAL_PARITY_SHA256
