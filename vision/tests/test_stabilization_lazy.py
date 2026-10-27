"""Memory-only tests for the shared lazy stabilization planner."""

from __future__ import annotations

import gc
import weakref

import cv2
import numpy as np
import pytest

from vision.stabilization_geometry import identity_matrix, render_crop
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.timelapse_stabilization import plan_stabilization, stabilize_frames
from vision.tests.references.stabilization import (
    plan_stabilization as reference_plan, stabilize_frames as reference_stabilize,
)


def _moved(image, tx=1.0, ty=0.5):
    matrix = np.array([[1.0, 0.0, tx], [0.0, 1.0, ty]], np.float32)
    return cv2.warpAffine(image, matrix, (image.shape[1], image.shape[0]), borderMode=cv2.BORDER_REFLECT)


def test_plan_matches_in_memory_list_for_aligned_render():
    ref = make_textured_image(640, 480)
    moved = _moved(ref)
    # Planner/renderer parity uses the historical admission policy, not v3 qualification.
    list_result = reference_stabilize([ref, moved], admission_profile={"version": 2})
    plan = reference_plan(2, lambda index: [ref, moved][index], admission_profile={"version": 2})

    assert plan["status"] == list_result["status"] == "aligned"
    assert plan["matrices"] == list_result["matrices"]
    assert plan["viewport"] == list_result["viewport"]
    assert plan["retained_area"] == list_result["retained_area"]
    rendered = [
        render_crop(frame, matrix, plan["viewport"])
        for frame, matrix in zip([ref, moved], plan["matrices"])
    ]
    assert all(np.array_equal(a, b) for a, b in zip(rendered, list_result["frames"]))


def test_plan_identity_and_bypass_match_in_memory_list():
    ref = make_textured_image(320, 240)
    list_identity = stabilize_frames([ref, ref])
    plan_identity = plan_stabilization(2, lambda index: [ref, ref][index])
    assert plan_identity == {key: list_identity[key]
                             for key in ("status", "reason", "matrices", "viewport", "retained_area")}

    flat = np.full((100, 100, 3), 128, np.uint8)
    plan_poor = plan_stabilization(2, lambda index: [flat, flat][index])
    assert plan_poor["status"] == "bypassed" and plan_poor["reason"] == "poor_reference"
    assert plan_poor["matrices"] == [identity_matrix(), identity_matrix()]
    assert plan_poor["viewport"] == [0, 0, 100, 100]


def test_plan_lazy_releases_frames_and_peaks_at_two():
    reference = make_textured_image(320, 240)
    moved = _moved(reference)
    live = {"n": 0, "max": 0}
    refs = []

    def loader(index):
        frame = reference.copy() if index == 0 else moved.copy()
        live["n"] += 1
        live["max"] = max(live["max"], live["n"])
        refs.append(weakref.ref(frame, lambda _r: live.__setitem__("n", live["n"] - 1)))
        return frame

    plan = plan_stabilization(4, loader)
    gc.collect()
    assert plan["status"] in ("aligned", "bypassed")
    # At most the frozen reference and one current frame are ever decoded at once.
    assert live["max"] <= 2
    # Every loaded frame was released: no decoded array is retained after planning.
    assert live["n"] == 0


def test_plan_rejects_later_malformed_frame():
    ref = np.zeros((20, 20, 3), np.uint8)
    malformed = np.zeros((20, 20, 3), np.float32)
    with pytest.raises(ValueError, match="invalid_frames"):
        plan_stabilization(3, lambda index: [ref, ref, malformed][index])


def test_plan_heterogeneous_geometry_whole_bypass():
    ref = np.zeros((20, 20, 3), np.uint8)
    other = np.zeros((21, 20, 3), np.uint8)
    plan = plan_stabilization(2, lambda index: [ref, other][index])
    assert plan["status"] == "bypassed" and plan["reason"] == "geometry_mismatch"
    assert plan["matrices"] == [identity_matrix(), identity_matrix()]
    assert plan["viewport"] == [0, 0, 20, 20]
    assert plan["retained_area"] == 1.0


def test_plan_invalid_frame_count_and_raster():
    for bad in [True, False, 0, -1, "x", 1.5]:
        with pytest.raises(ValueError, match="invalid_frames"):
            plan_stabilization(bad, lambda index: np.zeros((20, 20, 3), np.uint8))
    with pytest.raises(ValueError, match="invalid_frames"):
        plan_stabilization(1, lambda index: "not_an_array")


def test_plan_unsupported_frame_and_crop_budget_bypass():
    ref = make_textured_image(320, 240)
    spun = cv2.warpAffine(ref, cv2.getRotationMatrix2D((160, 120), 45, 1.0), (320, 240))
    plan_unsupported = plan_stabilization(2, lambda index: [ref, spun][index])
    assert plan_unsupported["status"] == "bypassed" and plan_unsupported["reason"] is not None

    big = make_textured_image(640, 480)
    moved = _moved(big)
    plan_crop = reference_plan(
        2, lambda index: [big, moved][index], profile={"min_retained_area": 0.99999},
        admission_profile={"version": 2},
    )
    assert plan_crop["status"] == "bypassed" and plan_crop["reason"] == "crop_budget_exceeded"


def test_stabilize_frames_rejects_invalid_sequences():
    with pytest.raises(ValueError, match="invalid_frames"):
        stabilize_frames("not_a_list")
    with pytest.raises(ValueError, match="invalid_frames"):
        stabilize_frames([])
