"""Version-neutral, fixed-reference lazy planning and render-once mechanics.

Admission factories prepare(reference, count) -> session. observe may immediately veto;
sequence sessions instead retain sticky evidence and decide only at finish.
"""
from __future__ import annotations

from typing import Any

import numpy as np

from vision.stabilization_geometry import get_profile, identity_matrix, is_identity_matrix


def _validate_raster(frame: Any) -> tuple[int, int]:
    """Validate one RGB uint8 raster; malformed late frames must still raise."""
    if (
        not isinstance(frame, np.ndarray)
        or frame.dtype != np.uint8
        or frame.ndim != 3
        or frame.shape[2] != 3
        or frame.shape[0] < 4
        or frame.shape[1] < 4
    ):
        raise ValueError("invalid_frames")
    return frame.shape[0], frame.shape[1]


def _validate_frames(frames: Any) -> tuple[tuple[int, int], bool]:
    if not isinstance(frames, list) or len(frames) == 0:
        raise ValueError("invalid_frames")
    shape = None
    all_same_shape = True
    for frame in frames:
        current = _validate_raster(frame)
        if shape is None:
            shape = current
        elif current != shape:
            all_same_shape = False
    assert shape is not None
    return shape, all_same_shape


def _bypass(frame_count, reason, width, height):
    return {"status": "bypassed", "reason": reason,
            "matrices": [identity_matrix() for _ in range(frame_count)],
            "viewport": [0, 0, width, height], "retained_area": 1.0}


def plan_stabilization(frame_count, load_frame, profile, admission_factory, *, estimate, viewport):
    """One engine; dependencies are supplied by wrappers at invocation time."""
    if isinstance(frame_count, bool) or not isinstance(frame_count, int) or frame_count <= 0:
        raise ValueError("invalid_frames")
    prof = get_profile(profile)
    reference = load_frame(0)
    ref_height, ref_width = _validate_raster(reference)
    mismatch = False
    for index in range(1, frame_count):
        frame = load_frame(index)
        _validate_raster(frame)
        if frame.shape != reference.shape:
            mismatch = True
        del frame
    if mismatch:
        return _bypass(frame_count, "geometry_mismatch", ref_width, ref_height)
    reference_check = estimate(reference, reference, profile=prof)
    if reference_check["status"] != "supported":
        return _bypass(frame_count, "poor_reference", ref_width, ref_height)
    admission = admission_factory(reference, frame_count)
    matrices = [identity_matrix()]
    for index in range(1, frame_count):
        frame = load_frame(index)
        _validate_raster(frame)
        result = estimate(reference, frame, profile=prof)
        if result["status"] != "supported":
            del frame
            return _bypass(frame_count, result["reason"], ref_width, ref_height)
        matrix = result["matrix"]
        decision = admission.observe(index, frame, matrix)
        if decision is not None and decision["status"] != "admitted":
            del frame
            return _bypass(frame_count, decision["reason"], ref_width, ref_height)
        del frame
        matrices.append(matrix)
    decision = admission.finish()
    if decision["status"] != "admitted":
        return _bypass(frame_count, decision["reason"], ref_width, ref_height)
    if all(is_identity_matrix(matrix) for matrix in matrices):
        return {"status": "aligned", "reason": None, "matrices": matrices,
                "viewport": [0, 0, ref_width, ref_height], "retained_area": 1.0}
    viewport_result = viewport(ref_width, ref_height, matrices, profile=prof)
    if viewport_result["status"] != "supported":
        return _bypass(frame_count, viewport_result["reason"], ref_width, ref_height)
    return {"status": "aligned", "reason": None, "matrices": matrices,
            "viewport": viewport_result["viewport"], "retained_area": viewport_result["retained_area"]}


def render_plan(frames, plan, render):
    if plan["status"] == "aligned" and not all(is_identity_matrix(m) for m in plan["matrices"]):
        rendered = [render(frame, matrix, plan["viewport"])
                    for frame, matrix in zip(frames, plan["matrices"])]
    else:
        rendered = frames
    return {**plan, "frames": rendered}


class SequenceSession:
    """Frame-to-track adapter only; sequence math and sticky state remain in their shared module."""
    def __init__(self, reference, count, profile, *, build_sample, constructor, track):
        self.sample = build_sample(reference, profile)
        self.admission = constructor(count, self.sample, profile)
        self.profile = profile
        self.track = track

    def observe(self, index, frame, matrix):
        tracks = None if is_identity_matrix(matrix) else self.track(self.sample, frame, self.profile)
        self.admission.observe(index, matrix, tracks)

    def finish(self):
        return self.admission.finish()
