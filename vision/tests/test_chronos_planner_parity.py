"""Single-engine adapter timing, injection, and pre-extraction current v5 golden parity."""
import hashlib
import json

import numpy as np
import pytest

from vision.stabilization_admission import get_admission_profile
from vision.stabilization_geometry import identity_matrix
from vision.tests.stabilization_test_helpers import make_textured_image
from vision import timelapse_stabilization as current
from vision.tests.references import stabilization as reference
from vision.tests.references import motion


@pytest.mark.parametrize("kind,status,reason,size,digest", [
    ("identity", "aligned", None, (320, 240), "f287c33e63d448cc5a1fd799b844dd237633958d595405877bea8a63f3b42a8e"),
    ("poor", "bypassed", "poor_reference", (32, 32), "e80232b4d18d0bb7e794be263ba937626f383f9917d4b8a737ba893a8f752293"),
])
def test_pre_extraction_v5_golden(kind, status, reason, size, digest):
    image = make_textured_image(320, 240, seed=17) if kind == "identity" else np.zeros((32, 32, 3), np.uint8)
    result = current.stabilize_frames([image] * 3)
    assert {k: v for k, v in result.items() if k != "frames"} == {
        "status": status, "reason": reason, "matrices": [identity_matrix()] * 3,
        "viewport": [0, 0, *size], "retained_area": 1.0,
    }
    assert [hashlib.sha256(frame.tobytes()).hexdigest() for frame in result["frames"]] == [digest] * 3
    assert hashlib.sha256(json.dumps(get_admission_profile(None), sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest() == "9f841d480b193aa46f821a2c196b0f4e4359ede847975f7183ef02a8f6125b64"


def test_reference_injected_failure_executes_and_is_immediate(monkeypatch):
    image = np.zeros((32, 32, 3), np.uint8)
    matrix = [[1., 0., 1.], [0., 1., 0.], [0., 0., 1.]]
    estimates = []
    vetoes = []

    def estimate(ref, frame, profile):
        estimates.append(frame)
        return {"status": "supported", "matrix": identity_matrix() if len(estimates) == 1 else matrix}

    def veto(*args, **kwargs):
        vetoes.append(kwargs["profile"])
        return {"status": "rejected", "reason": "anchor_disagreement"}

    monkeypatch.setattr(reference, "estimate_to_reference", estimate)
    monkeypatch.setattr(reference, "validate_perimeter_admission", veto)
    result = reference.stabilize_frames([image] * 4, admission_profile={"version": 2})
    assert result["reason"] == "anchor_disagreement"
    assert len(estimates) == 2 and vetoes == [{"version": 2}]
    monkeypatch.setattr(reference, "estimate_to_reference", lambda *a, **k: {"status": "supported", "matrix": identity_matrix()})
    assert reference.stabilize_frames([image] * 2, admission_profile={"version": 2})["status"] == "aligned"
    assert len(vetoes) == 1


def test_sequence_waits_for_finish_and_wrapper_ports_are_live(monkeypatch):
    events = []
    image = np.zeros((32, 32, 3), np.uint8)
    matrix = [[1., 0., 1.], [0., 1., 0.], [0., 0., 1.]]

    class Admission:
        def observe(self, index, candidate, tracks):
            events.append((index, tracks))

        def finish(self):
            events.append("finish")
            return {"status": "rejected", "reason": "anchor_disagreement"}

    monkeypatch.setattr(current, "estimate_to_reference", lambda *a, **k: {"status": "supported", "matrix": matrix})
    monkeypatch.setattr(current, "build_reference_sample", lambda *a: {})
    monkeypatch.setattr(current, "track_reference_sample", lambda *a: "injected_tracks")
    monkeypatch.setattr(current, "create_sequence_motion_admission", lambda *a: Admission())
    assert current.stabilize_frames([image] * 4)["reason"] == "anchor_disagreement"
    assert events == [(1, "injected_tracks"), (2, "injected_tracks"), (3, "injected_tracks"), "finish"]


def test_reference_constructor_and_wrapper_invalid_inputs():
    sample = motion.build_reference_sample(np.zeros((32, 32, 3), np.uint8))
    assert motion.create_sequence_motion_admission(1, sample).finish()["status"] == "admitted"
    for frames in ([], "invalid"):
        with pytest.raises(ValueError, match="invalid_frames"):
            reference.stabilize_frames(frames)
