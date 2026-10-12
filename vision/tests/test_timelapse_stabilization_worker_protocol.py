"""Protocol-level tests for vision.timelapse_stabilization_worker.serve_stabilization_worker.

These are protocol unit tests: they exercise the worker's real file-descriptor validation, crop,
write, and protocol state handling. Grant/render fault tests inject an explicit valid nonidentity
plan (patching only the worker's imported ``plan_stabilization``) so the worker reaches its grant
and render stages without depending on automatic-admission outcomes. The real aligned pipeline
test (``test_serve_real_aligned_render_pipeline``) remains unmocked.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
from unittest.mock import patch

import cv2
import numpy as np

from vision.stabilization_worker_io import WorkerIsolationError
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.tests.worker_protocol_test_helpers import (
    make_valid_nonidentity_plan,
    setup_stage_dir as _setup_stage_dir,
)
from vision.timelapse_stabilization_worker import serve_stabilization_worker

_PLAN_PATCH = "vision.timelapse_stabilization_worker.plan_stabilization"
_WRITE_PATCH = "vision.timelapse_stabilization_worker.write_uncompressed_png"


def _file_sha256(path: str) -> str:
    with open(path, "rb") as handle:
        return hashlib.sha256(handle.read()).hexdigest()


def _source_hashes(stg_dir: str, frames: list[dict]) -> dict[str, str]:
    return {f["relativeName"]: _file_sha256(os.path.join(stg_dir, f["relativeName"])) for f in frames}


def _two_frame_job(tmp_path):
    ref = make_textured_image(640, 480)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32),
                           (640, 480), borderMode=cv2.BORDER_REFLECT)
    stg_dir, frames, derived_dir = _setup_stage_dir(tmp_path, [ref, moved])
    job = {"type": "job", "directory": stg_dir, "frames": frames}
    return job, derived_dir


def test_serve_empty_or_malformed_job():
    out = io.BytesIO()
    assert serve_stabilization_worker(io.BytesIO(b""), out) == 0
    assert out.getvalue() == b""

    out = io.BytesIO()
    assert serve_stabilization_worker(io.BytesIO(b"{invalid\n"), out) == 2

    out = io.BytesIO()
    assert serve_stabilization_worker(io.BytesIO(b'{"type": "other"}\n'), out) == 2

    out = io.BytesIO()
    assert serve_stabilization_worker(io.BytesIO(b'{"type": "job", "directory": 123}\n'), out) == 2

    out = io.BytesIO()
    assert serve_stabilization_worker(io.BytesIO(b'{"type": "job", "directory": "/valid", "frames": []}\n'), out) == 2

    out = io.BytesIO()
    bad_frame = {"type": "job", "directory": "/valid", "frames": [{"index": 1}]}
    assert serve_stabilization_worker(io.BytesIO(json.dumps(bad_frame).encode() + b"\n"), out) == 2


def test_serve_count_over_cap_early_bypass(tmp_path):
    stg = tmp_path / "many"
    stg.mkdir(mode=0o700)
    os.chmod(str(stg), 0o700)

    frames = []
    for i in range(301):
        p = stg / f"{i}.jpg"
        data = b"x"
        p.write_bytes(data)
        os.chmod(str(p), 0o600)
        st = os.stat(str(p))
        frames.append({
            "index": i,
            "relativeName": f"{i}.jpg",
            "size": 1,
            "sha256": hashlib.sha256(data).hexdigest(),
            "identity": f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns / 1e6}:{st.st_ctime_ns / 1e6}",
        })

    job = {"type": "job", "directory": str(stg), "frames": frames}
    out = io.BytesIO()
    code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 0
    resp = json.loads(out.getvalue())
    assert resp["type"] == "complete"
    assert resp["status"] == "bypassed"
    assert resp["reason"] == "budget_exceeded"


def test_serve_scratch_unsafe(tmp_path):
    stg = tmp_path / "bad_stg"
    stg.mkdir(mode=0o755)
    os.chmod(str(stg), 0o755)
    job = {
        "type": "job",
        "directory": str(stg),
        "frames": [{
            "index": 0,
            "relativeName": "0.jpg",
            "size": 100,
            "sha256": "0" * 64,
            "identity": "1:2:3:4:5",
        }],
    }
    out = io.BytesIO()
    code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 1
    resp = json.loads(out.getvalue())
    assert resp["type"] == "error"
    assert resp["code"] == "scratch_unsafe"


def test_serve_pass1_source_unsafe_and_changed(tmp_path):
    ref = make_textured_image(320, 240)
    stg_dir, frames, _ = _setup_stage_dir(tmp_path, [ref])

    frames[0]["sha256"] = "f" * 64
    job = {"type": "job", "directory": stg_dir, "frames": frames}
    out = io.BytesIO()
    code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 1
    resp = json.loads(out.getvalue())
    assert resp["type"] == "error"
    assert resp["code"] == "source_changed"


def test_serve_pass1_image_corrupted_or_exceeds_max_pixels(tmp_path):
    stg_dir = tmp_path / "stg_corrupt"
    stg_dir.mkdir(mode=0o700)
    os.chmod(str(stg_dir), 0o700)
    bad_file = stg_dir / "0.jpg"
    bad_file.write_bytes(b"not a valid image")
    os.chmod(str(bad_file), 0o600)
    st = os.stat(str(bad_file))
    h = hashlib.sha256(b"not a valid image").hexdigest()
    frames = [{
        "index": 0,
        "relativeName": "0.jpg",
        "size": len(b"not a valid image"),
        "sha256": h,
        "identity": f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns / 1e6}:{st.st_ctime_ns / 1e6}",
    }]
    job = {"type": "job", "directory": str(stg_dir), "frames": frames}
    out = io.BytesIO()
    code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 0
    resp = json.loads(out.getvalue())
    assert resp["type"] == "complete"
    assert resp["status"] == "bypassed"
    assert resp["reason"] == "unsupported_frames"


def test_serve_heterogeneous_dimensions(tmp_path):
    f1 = make_textured_image(320, 240)
    f2 = make_textured_image(320, 241)
    stg_dir, frames, _ = _setup_stage_dir(tmp_path, [f1, f2])
    job = {"type": "job", "directory": stg_dir, "frames": frames}
    out = io.BytesIO()
    code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 0
    resp = json.loads(out.getvalue())
    assert resp["type"] == "complete"
    assert resp["status"] == "bypassed"
    assert resp["reason"] == "unsupported_frames"


def test_serve_planning_exception_bypasses(tmp_path):
    ref = make_textured_image(320, 240)
    stg_dir, frames, _ = _setup_stage_dir(tmp_path, [ref, ref])
    job = {"type": "job", "directory": stg_dir, "frames": frames}
    out = io.BytesIO()

    with patch(_PLAN_PATCH, side_effect=RuntimeError("plan fail")):
        code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 0
    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    assert lines[0]["type"] == "admission"
    assert lines[1]["type"] == "progress"
    assert lines[2]["type"] == "complete"
    assert lines[2]["status"] == "bypassed"
    assert lines[2]["reason"] == "unsupported_frames"


def test_serve_planning_loader_isolation_error(tmp_path):
    ref = make_textured_image(320, 240)
    stg_dir, frames, _ = _setup_stage_dir(tmp_path, [ref, ref])
    job = {"type": "job", "directory": stg_dir, "frames": frames}
    out = io.BytesIO()

    with patch("vision.timelapse_stabilization_worker.decode_rgb_cv2", side_effect=WorkerIsolationError("source_unsafe", "tampered")):
        code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 1
    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    assert lines[-1]["type"] == "error"
    assert lines[-1]["code"] == "source_unsafe"


def test_serve_planning_bypassed_maps_reason(tmp_path):
    flat = np.full((100, 100, 3), 128, dtype=np.uint8)
    stg_dir, frames, _ = _setup_stage_dir(tmp_path, [flat, flat])
    job = {"type": "job", "directory": stg_dir, "frames": frames}
    out = io.BytesIO()
    code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 0
    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    assert lines[0]["type"] == "admission"
    assert lines[-1]["type"] == "complete"
    assert lines[-1]["status"] == "bypassed"
    assert lines[-1]["reason"] == "unsupported_frames"


def test_serve_all_identity_aligned(tmp_path):
    ref = make_textured_image(320, 240)
    stg_dir, frames, _ = _setup_stage_dir(tmp_path, [ref, ref])
    job = {"type": "job", "directory": stg_dir, "frames": frames}
    out = io.BytesIO()
    code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 0
    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    assert lines[0]["type"] == "admission"
    assert lines[-1]["type"] == "complete"
    assert lines[-1]["status"] == "aligned"
    assert lines[-1]["alignedFrames"] == 0
    assert lines[-1]["retainedArea"] == 1.0


def test_serve_real_aligned_render_pipeline(tmp_path):
    """Real aligned pipeline with three frames: reference plus two small same-camera transforms.

    The active v5 sequence motion admission requires at least two validated non-identity
    comparisons (``min_validated_nonidentity == 2``), so a two-frame job abstains by design (see
    ``test_serve_real_two_frame_abstains_under_v5``). Three frames give the unmocked worker two
    comparisons and let it proceed through real fd validation, JPEG decode, crop, grant, and
    derived-PNG writes.
    """
    ref = make_textured_image(640, 480)
    moved1 = cv2.warpAffine(ref, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32),
                            (640, 480), borderMode=cv2.BORDER_REFLECT)
    moved2 = cv2.warpAffine(ref, np.array([[1.0, 0.0, 0.5], [0.0, 1.0, 1.0]], np.float32),
                            (640, 480), borderMode=cv2.BORDER_REFLECT)
    stg_dir, frames, derived_dir = _setup_stage_dir(tmp_path, [ref, moved1, moved2])
    source_before = _source_hashes(stg_dir, frames)

    job = {"type": "job", "directory": stg_dir, "frames": frames}
    grant = json.dumps({"type": "grant", "directory": derived_dir, "byteLimit": 10000000})

    inp = io.BytesIO(json.dumps(job).encode() + b"\n" + grant.encode() + b"\n")
    out = io.BytesIO()
    code = serve_stabilization_worker(inp, out)
    assert code == 0

    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    admission = next(line for line in lines if line["type"] == "admission")
    assert admission["frameCount"] == 3
    assert len(admission["dimensions"]) == 3
    assert admission["dimensions"][0] == {"width": 640, "height": 480}

    outputs = [line for line in lines if line["type"] == "output"]
    assert len(outputs) == 3
    assert [o["relativeName"] for o in outputs] == [
        "frame-00000.png", "frame-00001.png", "frame-00002.png"
    ]

    # Derived output metadata must match the real files: size and sha256 are the file's own bytes.
    output_dims = set()
    for o in outputs:
        p = os.path.join(derived_dir, o["relativeName"])
        assert os.path.exists(p)
        assert os.stat(p).st_size == o["size"]
        assert _file_sha256(p) == o["sha256"]
        output_dims.add((o["width"], o["height"]))
    assert len(output_dims) == 1
    (out_w, out_h), = output_dims
    assert out_w % 2 == 0 and out_h % 2 == 0
    assert out_w >= 4 and out_h >= 4

    complete = next(line for line in lines if line["type"] == "complete")
    assert complete["status"] == "aligned"
    assert complete["alignedFrames"] == 3
    assert complete["retainedArea"] > 0.9
    # Derived output metadata aligns with the reported crop area (>= 90% of the source raster).
    derived_area = (out_w * out_h) / (640 * 480)
    assert derived_area >= 0.9
    assert abs(derived_area - complete["retainedArea"]) < 1e-9

    # Source JPEGs stay byte-identical: the worker only validates and reads them.
    assert _source_hashes(stg_dir, frames) == source_before


def test_serve_real_two_frame_abstains_under_v5(tmp_path):
    """Real two-frame job abstains whole-baseline under the active v5 admission policy.

    v5 requires two validated non-identity comparisons, so a two-frame job (reference plus one
    transformed frame) cannot reach the threshold and must bypass as a whole baseline: no derived
    outputs are written, the staged source stays byte-identical, and the internal
    ``anchor_unavailable`` reason maps to the public ``unsupported_frames`` reason.
    """
    ref = make_textured_image(640, 480)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32),
                           (640, 480), borderMode=cv2.BORDER_REFLECT)
    stg_dir, frames, derived_dir = _setup_stage_dir(tmp_path, [ref, moved])
    source_before = _source_hashes(stg_dir, frames)

    job = {"type": "job", "directory": stg_dir, "frames": frames}
    grant = json.dumps({"type": "grant", "directory": derived_dir, "byteLimit": 10000000})

    inp = io.BytesIO(json.dumps(job).encode() + b"\n" + grant.encode() + b"\n")
    out = io.BytesIO()
    code = serve_stabilization_worker(inp, out)
    assert code == 0

    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    admission = next(line for line in lines if line["type"] == "admission")
    assert admission["frameCount"] == 2

    # Whole baseline: no derived outputs are produced.
    assert [line for line in lines if line["type"] == "output"] == []
    assert not os.path.exists(os.path.join(derived_dir, "frame-00000.png"))

    complete = lines[-1]
    assert complete["type"] == "complete"
    assert complete["status"] == "bypassed"
    assert complete["reason"] == "unsupported_frames"
    assert complete["alignedFrames"] == 0
    assert complete["retainedArea"] == 1.0

    # Source immutability: the whole-baseline abstention leaves the staged source untouched.
    assert _source_hashes(stg_dir, frames) == source_before


def test_serve_grant_denied_path(tmp_path):
    job, _ = _two_frame_job(tmp_path)
    plan = make_valid_nonidentity_plan(2, 640, 480)
    denial = json.dumps({"type": "grant_denied", "reason": "budget_exceeded"})
    inp = io.BytesIO(json.dumps(job).encode() + b"\n" + denial.encode() + b"\n")
    out = io.BytesIO()
    with patch(_PLAN_PATCH, return_value=plan):
        code = serve_stabilization_worker(inp, out)
    assert code == 0
    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    assert lines[-1]["type"] == "complete"
    assert lines[-1]["status"] == "bypassed"
    assert lines[-1]["reason"] == "budget_exceeded"


def test_serve_even_viewport_none_bypasses(tmp_path):
    job, _ = _two_frame_job(tmp_path)
    plan = make_valid_nonidentity_plan(2, 640, 480)
    out = io.BytesIO()
    with patch(_PLAN_PATCH, return_value=plan), \
            patch("vision.timelapse_stabilization_worker.compute_even_viewport", return_value=None):
        code = serve_stabilization_worker(io.BytesIO(json.dumps(job).encode() + b"\n"), out)
    assert code == 0
    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    assert lines[-1]["type"] == "complete"
    assert lines[-1]["status"] == "bypassed"
    assert lines[-1]["reason"] == "crop_budget_exceeded"


def test_serve_motion_grant_denied_or_eof(tmp_path):
    job, _ = _two_frame_job(tmp_path)
    plan = make_valid_nonidentity_plan(2, 640, 480)

    with patch(_PLAN_PATCH, return_value=plan):
        # 1. EOF before grant
        inp_eof = io.BytesIO(json.dumps(job).encode() + b"\n")
        out = io.BytesIO()
        assert serve_stabilization_worker(inp_eof, out) == 0
        lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
        assert lines[-1]["type"] == "complete"
        assert lines[-1]["status"] == "bypassed"
        assert lines[-1]["reason"] == "worker_failed"

        # 2. Grant denied
        denial = json.dumps({"type": "grant_denied", "reason": "budget_exceeded"})
        inp_denied = io.BytesIO(json.dumps(job).encode() + b"\n" + denial.encode() + b"\n")
        out2 = io.BytesIO()
        assert serve_stabilization_worker(inp_denied, out2) == 0
        lines2 = [json.loads(line) for line in out2.getvalue().decode().splitlines()]
        assert lines2[-1]["type"] == "complete"
        assert lines2[-1]["status"] == "bypassed"
        assert lines2[-1]["reason"] == "budget_exceeded"

        # 3. Grant invalid message
        bad_grant = json.dumps({"type": "not_grant"})
        inp_bad = io.BytesIO(json.dumps(job).encode() + b"\n" + bad_grant.encode() + b"\n")
        out3 = io.BytesIO()
        assert serve_stabilization_worker(inp_bad, out3) == 2

        # 4. Grant missing directory or byteLimit <= 0
        bad_grant2 = json.dumps({"type": "grant", "directory": 123, "byteLimit": -1})
        inp_bad2 = io.BytesIO(json.dumps(job).encode() + b"\n" + bad_grant2.encode() + b"\n")
        out4 = io.BytesIO()
        assert serve_stabilization_worker(inp_bad2, out4) == 2

        # 5. Grant malformed JSON (line read error)
        inp_bad_json = io.BytesIO(json.dumps(job).encode() + b"\n" + b"{bad_grant\n")
        out5 = io.BytesIO()
        assert serve_stabilization_worker(inp_bad_json, out5) == 2


def test_serve_motion_grant_dir_unsafe(tmp_path):
    job, derived_dir = _two_frame_job(tmp_path)
    plan = make_valid_nonidentity_plan(2, 640, 480)
    os.chmod(derived_dir, 0o755)  # unsafe permissions
    grant = json.dumps({"type": "grant", "directory": derived_dir, "byteLimit": 10000000})
    inp = io.BytesIO(json.dumps(job).encode() + b"\n" + grant.encode() + b"\n")
    out = io.BytesIO()
    with patch(_PLAN_PATCH, return_value=plan):
        assert serve_stabilization_worker(inp, out) == 1
    lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    assert lines[-1]["type"] == "error"
    assert lines[-1]["code"] == "scratch_unsafe"


def _fault_on_second_write(outcome):
    """Return a write_uncompressed_png replacement that writes frame 0 and faults on frame 1."""
    import vision.timelapse_stabilization_worker as worker_module
    real_write = worker_module.write_uncompressed_png
    state = {"calls": 0}

    def faulting_write(*args, **kwargs):
        state["calls"] += 1
        if state["calls"] >= 2:
            raise outcome()
        return real_write(*args, **kwargs)

    return faulting_write


def test_serve_motion_rendering_exception_and_isolation_error(tmp_path):
    plan = make_valid_nonidentity_plan(2, 640, 480)

    # Rendering fault on the second frame: frame 0 uses the real fd/crop/write path, then the
    # byte_limit fault drives the bypassed budget_exceeded branch.
    base1 = tmp_path / "io_fault"
    base1.mkdir()
    job, derived_dir = _two_frame_job(base1)
    grant = json.dumps({"type": "grant", "directory": derived_dir, "byteLimit": 10000000})
    with patch(_PLAN_PATCH, return_value=plan), \
            patch(_WRITE_PATCH, side_effect=_fault_on_second_write(lambda: ValueError("byte_limit_exceeded"))):
        inp = io.BytesIO(json.dumps(job).encode() + b"\n" + grant.encode() + b"\n")
        out = io.BytesIO()
        assert serve_stabilization_worker(inp, out) == 0
        lines = [json.loads(line) for line in out.getvalue().decode().splitlines()]
        assert lines[-1]["type"] == "complete"
        assert lines[-1]["status"] == "bypassed"
        assert lines[-1]["reason"] == "budget_exceeded"
        assert len([line for line in lines if line["type"] == "output"]) == 1

    # Rendering isolation fault on the second frame drives the unsafe writing failure branch.
    base2 = tmp_path / "iso_fault"
    base2.mkdir()
    job2, derived_dir2 = _two_frame_job(base2)
    grant2 = json.dumps({"type": "grant", "directory": derived_dir2, "byteLimit": 10000000})
    with patch(_PLAN_PATCH, return_value=plan), \
            patch(_WRITE_PATCH, side_effect=_fault_on_second_write(lambda: WorkerIsolationError("source_unsafe", "unsafe write"))):
        inp2 = io.BytesIO(json.dumps(job2).encode() + b"\n" + grant2.encode() + b"\n")
        out2 = io.BytesIO()
        assert serve_stabilization_worker(inp2, out2) == 1
        lines2 = [json.loads(line) for line in out2.getvalue().decode().splitlines()]
        assert lines2[-1]["type"] == "error"
        assert lines2[-1]["code"] == "source_unsafe"
        assert len([line for line in lines2 if line["type"] == "output"]) == 1
