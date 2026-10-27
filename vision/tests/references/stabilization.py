"""Historical profile constructors over the one shared planner, never a production dependency."""
from vision.tests.references.admission import (
    ADMISSION_PROFILE_V1 as ADMISSION_PROFILE_V1,
    ADMISSION_PROFILE_V2 as ADMISSION_PROFILE_V2,
    ADMISSION_PROFILE_V3 as ADMISSION_PROFILE_V3,
    ADMISSION_PROFILE_V4 as ADMISSION_PROFILE_V4,
    ADMISSION_PROFILE_V5 as ADMISSION_PROFILE_V5,
    get_admission_profile, validate_perimeter_admission,
)
from vision.tests.references.motion import create_sequence_motion_admission, build_reference_sample
from vision.stabilization_validation_tracks import track_reference_sample
from vision.stabilization_registration import estimate_to_reference
from vision.stabilization_geometry import (
    DEFAULT_PROFILE as DEFAULT_PROFILE,
    IDENTITY_MATRIX as IDENTITY_MATRIX,
    identity_matrix as identity_matrix,
    choose_viewport, is_identity_matrix, render_crop,
)
from vision.stabilization_planner import (
    SequenceSession, render_plan,
    plan_stabilization as _plan,
)


class PerimeterSession:
    def __init__(self, reference, profile):
        self.reference = reference
        self.profile = profile

    def observe(self, index, frame, matrix):
        if not is_identity_matrix(matrix):
            return validate_perimeter_admission(self.reference, frame, matrix, profile=self.profile)
        return None

    def finish(self):
        return {"status": "admitted"}


def plan_stabilization(frame_count, load_frame, profile=None, admission_profile=None):
    def prepare(reference, count):
        resolved = get_admission_profile(admission_profile)
        if int(resolved["version"]) in (4, 5):
            return SequenceSession(reference, count, resolved, build_sample=build_reference_sample,
                                   constructor=create_sequence_motion_admission, track=track_reference_sample)
        return PerimeterSession(reference, admission_profile)

    return _plan(frame_count, load_frame, profile, prepare,
                 estimate=estimate_to_reference, viewport=choose_viewport)


def stabilize_frames(frames, profile=None, admission_profile=None):
    if not isinstance(frames, list) or len(frames) == 0:
        raise ValueError("invalid_frames")
    plan = plan_stabilization(len(frames), lambda index: frames[index], profile, admission_profile)
    return render_plan(frames, plan, render_crop)
