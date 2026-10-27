"""Integration tests for admission v4 sequence motion planning and dispatch."""

from __future__ import annotations

import hashlib
import json

import cv2
import numpy as np
import pytest

from vision.tests.references.admission import get_admission_profile, validate_perimeter_admission
from vision.tests.references.motion import ADMISSION_PROFILE_V4, create_sequence_motion_admission
from vision.stabilization_registration import estimate_to_reference
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.tests.references.stabilization import (
    ADMISSION_PROFILE_V4 as EXPORTED_V4,
)
from vision.tests.references.stabilization import (
    ADMISSION_PROFILE_V5 as EXPORTED_V5,
)
from vision.tests.references.stabilization import plan_stabilization, stabilize_frames

GLOBAL_PARITY_SHA256 = "424eddc0644e032e76c1133aa99aaadbc802d86391bfebb81fdbbafd3e902ef5"


def _moved(image: np.ndarray, tx: float, ty: float) -> np.ndarray:
    matrix = np.array([[1.0, 0.0, tx], [0.0, 1.0, ty]], np.float32)
    return cv2.warpAffine(image, matrix, (image.shape[1], image.shape[0]), borderMode=cv2.BORDER_REFLECT)


def test_v4_profile_active_and_exported():
    assert get_admission_profile(None)["version"] == 5
    assert get_admission_profile({"version": 4})["version"] == 4
    assert EXPORTED_V4["id"] == ADMISSION_PROFILE_V4["id"] == "timelapse-stabilization-admission-v4"
    assert EXPORTED_V5["id"] == "timelapse-stabilization-admission-v5"
    adm = create_sequence_motion_admission(2, {
        "points_a": np.zeros((1, 2)), "ids": np.array([0]), "cell_ids": np.array([0]),
        "width": 64, "height": 64,
    }, ADMISSION_PROFILE_V4)
    assert adm.profile["version"] == 4


def test_v4_whole_scene_camera_motion_admits():
    ref = make_textured_image(640, 480, seed=42)
    frames = [ref, _moved(ref, 1.0, 0.5), _moved(ref, -1.0, 0.6), _moved(ref, 0.8, -0.4)]
    plan = plan_stabilization(4, lambda i: frames[i])
    assert plan["status"] == "aligned" and plan["reason"] is None
    assert plan["retained_area"] >= 0.90
    assert not all(matrix == [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]] for matrix in plan["matrices"])

    rendered = stabilize_frames([ref, _moved(ref, 1.0, 0.5), _moved(ref, -1.0, 0.6), _moved(ref, 0.8, -0.4)])
    assert rendered["status"] == "aligned"


def test_v4_two_frame_nonidentity_bypasses_whole_job():
    ref = make_textured_image(640, 480, seed=42)
    plan = plan_stabilization(2, lambda i: [ref, _moved(ref, 1.0, 0.5)][i])
    assert plan["status"] == "bypassed" and plan["reason"] == "anchor_unavailable"
    assert all(matrix == [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]] for matrix in plan["matrices"])
    assert plan["viewport"] == [0, 0, 640, 480] and plan["retained_area"] == 1.0


def test_v4_identity_two_frame_keeps_exact_baseline():
    ref = make_textured_image(640, 480, seed=42)
    plan = plan_stabilization(2, lambda i: [ref, ref][i])
    assert plan["status"] == "aligned" and plan["reason"] is None
    assert plan["matrices"] == [[[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]] * 2
    assert plan["retained_area"] == 1.0


def test_explicit_historical_v3_still_admits_two_frame_camera_motion():
    ref = make_textured_image(1280, 720, seed=5)
    moved = _moved(ref, 4.0, 0.0)
    plan = plan_stabilization(2, lambda i: [ref, moved][i], admission_profile={"version": 3})
    assert plan["status"] == "aligned" and plan["reason"] is None


def test_validate_perimeter_admission_rejects_v4_matrix_api():
    image = make_textured_image(320, 240, seed=7)
    identity = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    with pytest.raises(ValueError, match="invalid_profile"):
        validate_perimeter_admission(image, image, identity, profile={"version": 4})


def test_global_default_tracking_parity_after_seam():
    """The narrow shared seam preserves the global default tracker byte-for-byte."""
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
