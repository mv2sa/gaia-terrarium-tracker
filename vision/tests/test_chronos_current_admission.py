"""Current-only admission entry points and clean production import closure."""
import json
import subprocess
import sys

import numpy as np
import pytest

from vision.stabilization_admission import get_admission_profile
from vision.stabilization_motion_admission import SequenceMotionAdmission, create_sequence_motion_admission
from vision.stabilization_validation_tracks import build_reference_sample
from vision.timelapse_stabilization import plan_stabilization, stabilize_frames


@pytest.mark.parametrize("version", [1, 2, 3, 4, 6, 0, True, "5", 5.5])
def test_reject_versions_before_shortcuts(version):
    profile = {"version": version}
    image = np.zeros((32, 32, 3), np.uint8)
    for frames in ([image], [image, image], [image, image[:16]]):
        with pytest.raises(ValueError, match="invalid_profile"):
            stabilize_frames(frames, admission_profile=profile)
        with pytest.raises(ValueError, match="invalid_profile"):
            plan_stabilization(len(frames), lambda i: frames[i], admission_profile=profile)
    for constructor in (SequenceMotionAdmission, create_sequence_motion_admission):
        with pytest.raises(ValueError, match="invalid_profile"):
            constructor(1, {}, profile)
    with pytest.raises(ValueError, match="invalid_profile"):
        build_reference_sample(image, profile)


@pytest.mark.parametrize("bad", [False, [], {"id": "timelapse-stabilization-admission-v4"},
                                  {"extra": 1}, {"version": float("nan")},
                                  {"min_support_tracks": True}, {"min_support_ratio": "bad"},
                                  {"min_support_ratio": float("inf")}, {"min_support_tracks": 0}])
def test_current_profile_rejects_invalid_values(bad):
    with pytest.raises(ValueError, match="invalid_profile"):
        get_admission_profile(bad)


def test_current_defaults_and_fresh_worker_closure():
    assert get_admission_profile({}) == get_admission_profile(None)
    assert get_admission_profile({"id": "timelapse-stabilization-admission-v5"})["version"] == 5
    sample = build_reference_sample(np.zeros((32, 32, 3), np.uint8))
    assert create_sequence_motion_admission(1, sample).finish()["status"] == "admitted"
    script = """
import json, sys
import vision.timelapse_stabilization_worker
from vision.timelapse_stabilization import stabilize_frames
import numpy as np
stabilize_frames([np.zeros((32,32,3),np.uint8)])
print(json.dumps(sorted(sys.modules)))
"""
    result = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, check=True)
    modules = json.loads(result.stdout)
    assert not any(name.startswith("vision.tests") for name in modules)
    assert "vision.stabilization_admission_v3" not in modules
    assert not any("qualification" in name for name in modules)
