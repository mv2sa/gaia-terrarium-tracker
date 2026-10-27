"""Current-only v5 render-stage stabilization over the shared lazy planner."""
from vision.stabilization_admission import ADMISSION_PROFILE_V5, get_admission_profile
from vision.stabilization_geometry import (
    DEFAULT_PROFILE, IDENTITY_MATRIX, choose_viewport, identity_matrix,
    is_identity_matrix, render_crop,
)
from vision.stabilization_motion_admission import create_sequence_motion_admission
from vision.stabilization_registration import estimate_to_reference
from vision.stabilization_validation_tracks import build_reference_sample, track_reference_sample
from vision.stabilization_planner import (
    SequenceSession, _validate_frames as _validate_frames, render_plan,
    plan_stabilization as _plan,
)

__all__ = ["ADMISSION_PROFILE_V5", "DEFAULT_PROFILE", "IDENTITY_MATRIX", "choose_viewport",
           "estimate_to_reference", "identity_matrix", "is_identity_matrix", "render_crop",
           "plan_stabilization", "stabilize_frames"]


def plan_stabilization(frame_count, load_frame, profile=None, admission_profile=None):
    resolved = get_admission_profile(admission_profile)

    def prepare(reference, count):
        return SequenceSession(reference, count, resolved, build_sample=build_reference_sample,
                               constructor=create_sequence_motion_admission, track=track_reference_sample)

    return _plan(frame_count, load_frame, profile, prepare,
                 estimate=estimate_to_reference, viewport=choose_viewport)


def stabilize_frames(frames, profile=None, admission_profile=None):
    # Validate the selector even for invalid/identity/poor-reference shortcut inputs.
    get_admission_profile(admission_profile)
    if not isinstance(frames, list) or len(frames) == 0:
        raise ValueError("invalid_frames")
    plan = plan_stabilization(len(frames), lambda index: frames[index], profile, admission_profile)
    return render_plan(frames, plan, render_crop)
