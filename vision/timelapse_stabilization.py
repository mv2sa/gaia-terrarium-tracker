"""Opt-in render-stage 2D timelapse stabilization prototype.

The stabilization decisions live in one shared planning path. ``plan_stabilization`` needs only a
frame count and an index loader that returns one RGB frame at a time, so it never retains the whole
decoded sequence: it keeps the frozen first reference plus one current frame. ``stabilize_frames``
is the in-memory compatibility wrapper over the same planner for callers that already hold a list.
"""

from __future__ import annotations

from typing import Any, Callable, Mapping

import numpy as np

from vision.stabilization_admission import (
    ADMISSION_PROFILE_V1,
    ADMISSION_PROFILE_V2,
    ADMISSION_PROFILE_V3,
    ADMISSION_PROFILE_V4,
    ADMISSION_PROFILE_V5,
    get_admission_profile,
    validate_perimeter_admission,
)
from vision.stabilization_geometry import (
    DEFAULT_PROFILE,
    IDENTITY_MATRIX,
    choose_viewport,
    get_profile,
    identity_matrix,
    is_identity_matrix,
    render_crop,
)
from vision.stabilization_motion_admission import create_sequence_motion_admission
from vision.stabilization_registration import estimate_to_reference
from vision.stabilization_validation_tracks import build_reference_sample, track_reference_sample

__all__ = [
    "ADMISSION_PROFILE_V1",
    "ADMISSION_PROFILE_V2",
    "ADMISSION_PROFILE_V3",
    "ADMISSION_PROFILE_V4",
    "ADMISSION_PROFILE_V5",
    "DEFAULT_PROFILE",
    "IDENTITY_MATRIX",
    "choose_viewport",
    "estimate_to_reference",
    "identity_matrix",
    "is_identity_matrix",
    "plan_stabilization",
    "render_crop",
    "stabilize_frames",
    "validate_perimeter_admission",
]


def _validate_raster(frame: Any) -> tuple[int, int]:
    """Validate one RGB uint8 raster, returning (height, width); raise on any malformed input."""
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
    """Validate a frame sequence, returning ((h, w), all_same_shape) exactly as before."""
    if not isinstance(frames, list) or len(frames) == 0:
        raise ValueError("invalid_frames")

    shape: tuple[int, int] | None = None
    all_same_shape = True
    for frame in frames:
        current = _validate_raster(frame)
        if shape is None:
            shape = current
        elif current != shape:
            all_same_shape = False
    assert shape is not None
    return shape, all_same_shape


def _bypass(frame_count: int, reason: str, width: int, height: int) -> dict[str, Any]:
    """Whole-job baseline: fresh identity matrices and the full viewport, no image arrays."""
    return {
        "status": "bypassed",
        "reason": reason,
        "matrices": [identity_matrix() for _ in range(frame_count)],
        "viewport": [0, 0, width, height],
        "retained_area": 1.0,
    }


def plan_stabilization(
    frame_count: int,
    load_frame: Callable[[int], np.ndarray],
    profile: Mapping[str, Any] | None = None,
    admission_profile: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Plan stabilization from a lazy index loader; returns metadata only, never frame arrays.

    The frozen first frame is the reference. Every raster is validated (a malformed frame raises
    even when it is late); any heterogeneous geometry whole-job bypasses. Only the reference and the
    current frame are held at once: the current frame is released before the next one is loaded.
    """
    if isinstance(frame_count, bool) or not isinstance(frame_count, int) or frame_count <= 0:
        raise ValueError("invalid_frames")

    prof = get_profile(profile)
    reference = load_frame(0)
    ref_height, ref_width = _validate_raster(reference)
    reference_shape = reference.shape

    # Pass 1: validate every raster (malformed dominates) and detect heterogeneous geometry.
    mismatch = False
    for index in range(1, frame_count):
        frame = load_frame(index)
        _validate_raster(frame)
        if frame.shape != reference_shape:
            mismatch = True
        del frame
    if mismatch:
        return _bypass(frame_count, "geometry_mismatch", ref_width, ref_height)

    reference_check = estimate_to_reference(reference, reference, profile=prof)
    if reference_check["status"] != "supported":
        return _bypass(frame_count, "poor_reference", ref_width, ref_height)

    resolved_admission = get_admission_profile(admission_profile)
    sequence_mode = int(resolved_admission["version"]) in (4, 5)
    if sequence_mode:
        # The v4 validation reference sample is detected once and reused for the whole sequence.
        validation_sample = build_reference_sample(reference, resolved_admission)
        motion_admission = create_sequence_motion_admission(
            frame_count, validation_sample, resolved_admission
        )

    # Pass 2: estimate one matrix per frame against the retained reference, releasing each frame.
    matrices: list[list[list[float]]] = [identity_matrix()]
    for index in range(1, frame_count):
        frame = load_frame(index)
        _validate_raster(frame)
        result = estimate_to_reference(reference, frame, profile=prof)
        if result["status"] != "supported":
            del frame
            return _bypass(frame_count, result["reason"], ref_width, ref_height)

        matrix = result["matrix"]
        if sequence_mode:
            if is_identity_matrix(matrix):
                motion_admission.observe(index, matrix, None)
            else:
                raw_tracks = track_reference_sample(validation_sample, frame, resolved_admission)
                motion_admission.observe(index, matrix, raw_tracks)
        elif not is_identity_matrix(matrix):
            admission = validate_perimeter_admission(
                reference, frame, matrix, profile=admission_profile
            )
            if admission["status"] != "admitted":
                del frame
                return _bypass(frame_count, admission["reason"], ref_width, ref_height)

        del frame
        matrices.append(matrix)

    if sequence_mode:
        decision = motion_admission.finish()
        if decision["status"] != "admitted":
            return _bypass(frame_count, decision["reason"], ref_width, ref_height)

    if all(is_identity_matrix(matrix) for matrix in matrices):
        return {
            "status": "aligned",
            "reason": None,
            "matrices": matrices,
            "viewport": [0, 0, ref_width, ref_height],
            "retained_area": 1.0,
        }

    viewport_result = choose_viewport(ref_width, ref_height, matrices, profile=prof)
    if viewport_result["status"] != "supported":
        return _bypass(frame_count, viewport_result["reason"], ref_width, ref_height)

    return {
        "status": "aligned",
        "reason": None,
        "matrices": matrices,
        "viewport": viewport_result["viewport"],
        "retained_area": viewport_result["retained_area"],
    }


def stabilize_frames(
    frames: list[np.ndarray],
    profile: Mapping[str, Any] | None = None,
    admission_profile: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """In-memory compatibility wrapper: plan via the shared path, then render the held list."""
    if not isinstance(frames, list) or len(frames) == 0:
        raise ValueError("invalid_frames")

    plan = plan_stabilization(
        len(frames),
        lambda index: frames[index],
        profile=profile,
        admission_profile=admission_profile,
    )
    if plan["status"] == "aligned" and not all(is_identity_matrix(m) for m in plan["matrices"]):
        rendered = [
            render_crop(frame, matrix, plan["viewport"])
            for frame, matrix in zip(frames, plan["matrices"])
        ]
    else:
        rendered = frames
    return {**plan, "frames": rendered}
