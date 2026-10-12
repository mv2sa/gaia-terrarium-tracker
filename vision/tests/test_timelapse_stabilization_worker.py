"""Tests for vision.timelapse_stabilization_worker and vision.stabilization_worker_io."""

from __future__ import annotations

import hashlib
import io
import json
import os
import stat
import subprocess
import sys
from unittest.mock import patch

import cv2  # noqa: F401  # patched by name in write_uncompressed_png tests
import numpy as np
import pytest
from PIL import Image

from vision.stabilization_worker_io import (
    WorkerIsolationError,
    WorkerProtocolError,
    compute_even_viewport,
    decode_rgb_cv2,
    inspect_image_dim_pil,
    read_frame_bytes_and_verify_hash,
    safe_open_dir,
    safe_open_source_frame,
    write_json_line,
    write_uncompressed_png,
)
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.tests.worker_protocol_test_helpers import setup_stage_dir as _setup_stage_dir
from vision.timelapse_stabilization_worker import (
    _bounded_limit,
    _is_all_identity,
    _read_json_line,
    map_public_reason,
)


# ---------------------------------------------------------------------------
# Unit tests for stabilization_worker_io
# ---------------------------------------------------------------------------

def test_worker_errors():
    err1 = WorkerIsolationError("source_unsafe", "msg1")
    assert err1.code == "source_unsafe"
    assert str(err1) == "msg1"

    err2 = WorkerProtocolError("msg2")
    assert str(err2) == "msg2"


def test_safe_open_dir(tmp_path):
    # Non-string or relative or empty
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_dir("")
    assert exc.value.code == "scratch_unsafe"

    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_dir("relative/dir")
    assert exc.value.code == "scratch_unsafe"

    # Non-existent
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_dir(str(tmp_path / "nonexistent"))
    assert exc.value.code == "scratch_unsafe"

    # File not directory
    file_p = tmp_path / "file.txt"
    file_p.write_text("hello")
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_dir(str(file_p))
    assert exc.value.code == "scratch_unsafe"

    # Wrong permissions (0755)
    dir_p = tmp_path / "test_dir"
    dir_p.mkdir(mode=0o755)
    os.chmod(str(dir_p), 0o755)
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_dir(str(dir_p))
    assert exc.value.code == "scratch_unsafe"

    # UID mismatch
    os.chmod(str(dir_p), 0o700)
    current_uid = os.getuid() if hasattr(os, "getuid") else 0
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_dir(str(dir_p), expected_uid=current_uid + 999)
    assert exc.value.code == "scratch_unsafe"

    # fstat reports not a directory
    fake_st = os.stat_result((stat.S_IFREG | 0o700, 0, 0, 1, current_uid, 0, 0, 0, 0, 0))
    with patch("os.fstat", return_value=fake_st):
        with pytest.raises(WorkerIsolationError) as exc:
            safe_open_dir(str(dir_p), expected_uid=current_uid)
        assert exc.value.code == "scratch_unsafe"

    # Valid directory
    fd = safe_open_dir(str(dir_p), expected_uid=current_uid)
    assert fd >= 0
    os.close(fd)


def test_safe_open_source_frame(tmp_path):
    dir_p = tmp_path / "stage_frame_test"
    dir_p.mkdir(mode=0o700)
    os.chmod(str(dir_p), 0o700)
    dir_fd = safe_open_dir(str(dir_p))

    frame_p = dir_p / "0.jpg"
    frame_p.write_bytes(b"12345")
    os.chmod(str(frame_p), 0o600)
    st = os.stat(str(frame_p))

    current_uid = os.getuid() if hasattr(os, "getuid") else 0

    # Invalid relative name
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("../bad.jpg", dir_fd)
    assert exc.value.code == "source_unsafe"

    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("sub/dir.jpg", dir_fd)
    assert exc.value.code == "source_unsafe"

    # Non-existent
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("missing.jpg", dir_fd)
    assert exc.value.code == "source_unsafe"

    # Subdirectory not regular file
    subdir = dir_p / "sub"
    subdir.mkdir(mode=0o700)
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("sub", dir_fd)
    assert exc.value.code == "source_unsafe"

    # Hardlink nlink > 1
    hardlink_p = dir_p / "hl.jpg"
    os.link(str(frame_p), str(hardlink_p))
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("hl.jpg", dir_fd)
    assert exc.value.code == "source_unsafe"
    os.unlink(str(hardlink_p))

    # Permissions not 0600
    os.chmod(str(frame_p), 0o644)
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("0.jpg", dir_fd)
    assert exc.value.code == "source_unsafe"
    os.chmod(str(frame_p), 0o600)

    # UID mismatch
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("0.jpg", dir_fd, expected_uid=current_uid + 999)
    assert exc.value.code == "source_unsafe"

    # Size mismatch
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("0.jpg", dir_fd, expected_size=999)
    assert exc.value.code == "source_changed"

    # Identity invalid format (not 5 parts)
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("0.jpg", dir_fd, expected_identity="1:2:3")
    assert exc.value.code == "source_changed"

    # Identity dev/ino/size mismatch
    bad_id = f"{st.st_dev + 1}:{st.st_ino}:{st.st_size}:0:0"
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("0.jpg", dir_fd, expected_identity=bad_id)
    assert exc.value.code == "source_changed"

    # Identity timestamp mismatch
    bad_time_id = f"{st.st_dev}:{st.st_ino}:{st.st_size}:0:0"
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("0.jpg", dir_fd, expected_identity=bad_time_id)
    assert exc.value.code == "source_changed"

    # Valid frame open - re-stat to ensure ctime matches after chmod
    st = os.stat(str(frame_p))
    good_id = f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns / 1e6}:{st.st_ctime_ns / 1e6}"
    fd, opened_st = safe_open_source_frame("0.jpg", dir_fd, expected_uid=current_uid, expected_size=5, expected_identity=good_id)
    assert fd >= 0
    assert opened_st.st_size == 5
    os.close(fd)

    # Valid frame open with no expected_identity or expected_size
    fd2, opened_st2 = safe_open_source_frame("0.jpg", dir_fd, expected_uid=current_uid)
    assert fd2 >= 0
    os.close(fd2)
    os.close(dir_fd)


def test_read_frame_bytes_and_verify_hash(tmp_path):
    p = tmp_path / "test.bin"
    # Large data (> 64 KiB)
    data = b"x" * 70000
    p.write_bytes(data)
    os.chmod(str(p), 0o600)
    fd = os.open(str(p), os.O_RDONLY)
    st = os.fstat(fd)
    good_hash = hashlib.sha256(data).hexdigest()

    # Hash mismatch
    with pytest.raises(WorkerIsolationError) as exc:
        read_frame_bytes_and_verify_hash(fd, "0" * 64, st)
    assert exc.value.code == "source_changed"

    # Stat mismatch (mock modified stat)
    class FakeStat:
        def __init__(self, real):
            self.st_dev = real.st_dev
            self.st_ino = real.st_ino
            self.st_size = real.st_size + 1
            self.st_mtime_ns = real.st_mtime_ns
            self.st_ctime_ns = real.st_ctime_ns

    with pytest.raises(WorkerIsolationError) as exc:
        read_frame_bytes_and_verify_hash(fd, good_hash, FakeStat(st))
    assert exc.value.code == "source_changed"

    # Success
    read_data = read_frame_bytes_and_verify_hash(fd, good_hash, st)
    assert read_data == data
    os.close(fd)


def test_read_frame_bytes_rejects_empty_and_oversized(tmp_path):
    p = tmp_path / "small.bin"
    p.write_bytes(b"abc")
    os.chmod(str(p), 0o600)
    fd = os.open(str(p), os.O_RDONLY)
    class EmptyStat:
        st_size = 0

    with pytest.raises(WorkerIsolationError) as exc:
        read_frame_bytes_and_verify_hash(fd, hashlib.sha256(b"").hexdigest(), EmptyStat())
    assert exc.value.code == "source_unsafe"

    class OversizedStat:
        st_size = 512 * 1024 * 1024 + 1

    with pytest.raises(WorkerIsolationError) as exc:
        read_frame_bytes_and_verify_hash(fd, hashlib.sha256(b"abc").hexdigest(), OversizedStat())
    assert exc.value.code == "source_unsafe"
    os.close(fd)


def test_read_frame_bytes_truncated_stream(tmp_path):
    p = tmp_path / "trunc.bin"
    p.write_bytes(b"abcdef")
    os.chmod(str(p), 0o600)
    fd = os.open(str(p), os.O_RDONLY)
    st = os.fstat(fd)
    # Claim more bytes than the file has to hit the truncated-read guard.
    class TruncateClaim:
        st_dev = st.st_dev
        st_ino = st.st_ino
        st_size = 100
        st_mtime_ns = st.st_mtime_ns
        st_ctime_ns = st.st_ctime_ns

    with pytest.raises(WorkerIsolationError) as exc:
        read_frame_bytes_and_verify_hash(fd, "0" * 64, TruncateClaim())
    assert exc.value.code == "source_changed"
    assert "truncated" in str(exc.value)
    os.close(fd)


def test_read_frame_bytes_stat_change_after_valid_hash(tmp_path):
    p = tmp_path / "stat.bin"
    p.write_bytes(b"abcdef")
    os.chmod(str(p), 0o600)
    fd = os.open(str(p), os.O_RDONLY)
    st = os.fstat(fd)
    good_hash = hashlib.sha256(b"abcdef").hexdigest()

    class FlippedStat:
        st_dev = st.st_dev
        st_ino = st.st_ino
        st_size = st.st_size
        st_mtime_ns = st.st_mtime_ns + 5_000_000
        st_ctime_ns = st.st_ctime_ns + 5_000_000

    with pytest.raises(WorkerIsolationError) as exc:
        read_frame_bytes_and_verify_hash(fd, good_hash, FlippedStat())
    assert exc.value.code == "source_changed"
    assert "stat changed" in str(exc.value)
    os.close(fd)


def test_compute_even_viewport():
    # Odd viewport shrinks inward and recenters.
    result = compute_even_viewport([4, 3, 632, 474], 640, 480)
    assert result is not None
    vx, vy, vw, vh, retained = result
    assert (vw, vh) == (632, 474)
    assert (vx, vy) == (4, 3)
    assert retained >= 0.90

    odd = compute_even_viewport([1, 1, 63, 63], 64, 64)
    assert odd is not None
    vx, vy, vw, vh, retained = odd
    assert (vw, vh) == (62, 62)
    assert (vx, vy) == (1, 1)
    assert retained >= 0.90

    # Shrinking below the retained-area floor is rejected.
    assert compute_even_viewport([1, 1, 61, 61], 64, 64) is None

    # Too-small even result is rejected.
    assert compute_even_viewport([0, 0, 5, 5], 64, 64) is None

    # Width rounding to below the 4px floor is rejected before the area check.
    assert compute_even_viewport([2, 2, 4, 4], 64, 64) is None

    # Height-only rounding below the 4px floor is rejected before the area check.
    assert compute_even_viewport([2, 2, 60, 4], 128, 128) is None


def test_compute_even_viewport_rejects_low_retained_area():
    assert compute_even_viewport([0, 0, 10, 10], 1000, 1000) is None


def test_inspect_image_dim_pil():
    # Corrupted
    with pytest.raises(ValueError, match="corrupted_image"):
        inspect_image_dim_pil(b"not an image")

    # Tiny (< 4x4)
    tiny_img = Image.new("RGB", (3, 3))
    bio = io.BytesIO()
    tiny_img.save(bio, format="PNG")
    with pytest.raises(ValueError, match="invalid_dimensions"):
        inspect_image_dim_pil(bio.getvalue())

    # Exceeds max_pixels
    normal_img = Image.new("RGB", (100, 100))
    bio2 = io.BytesIO()
    normal_img.save(bio2, format="PNG")
    with pytest.raises(ValueError, match="max_pixels_exceeded"):
        inspect_image_dim_pil(bio2.getvalue(), max_pixels=5000)

    # Valid
    w, h = inspect_image_dim_pil(bio2.getvalue(), max_pixels=20000)
    assert (w, h) == (100, 100)


def test_decode_rgb_cv2():
    # Not decodable
    with pytest.raises(ValueError, match="imdecode_failed"):
        decode_rgb_cv2(b"not image bytes", 10, 10)

    # Decoded dimension mismatch
    img = Image.new("RGB", (20, 30))
    bio = io.BytesIO()
    img.save(bio, format="PNG")
    with pytest.raises(ValueError, match="imdecode_dim_mismatch"):
        decode_rgb_cv2(bio.getvalue(), 40, 50)

    # Valid decode
    arr = decode_rgb_cv2(bio.getvalue(), 20, 30)
    assert arr.shape == (30, 20, 3)
    assert arr.dtype == np.uint8


def test_write_uncompressed_png_existing_file_is_isolation(tmp_path):
    grant_dir = tmp_path / "grant_exist"
    grant_dir.mkdir(mode=0o700)
    os.chmod(str(grant_dir), 0o700)
    grant_fd = safe_open_dir(str(grant_dir))
    img = np.zeros((32, 32, 3), dtype=np.uint8)

    # Pre-create the target so O_EXCL collides.
    existing = grant_dir / "frame-00000.png"
    existing.write_bytes(b"already here")
    os.chmod(str(existing), 0o600)

    with pytest.raises(WorkerIsolationError) as exc:
        write_uncompressed_png(grant_fd, "frame-00000.png", img, 100000, 0, 100000)
    assert exc.value.code == "scratch_unsafe"
    os.close(grant_fd)


def test_write_uncompressed_png(tmp_path):
    grant_dir = tmp_path / "grant"
    grant_dir.mkdir(mode=0o700)
    grant_fd = safe_open_dir(str(grant_dir))

    img = np.zeros((32, 32, 3), dtype=np.uint8)

    # Bad filename regex
    with pytest.raises(ValueError, match="invalid_output_filename"):
        write_uncompressed_png(grant_fd, "not_frame.png", img, 100000, 0, 100000)

    # Encoded frame size exceeds max_frame_bytes
    with pytest.raises(ValueError, match="frame_bytes_exceeded"):
        write_uncompressed_png(grant_fd, "frame-00000.png", img, 10, 0, 100000)

    # Cumulative bytes exceeds byte_limit
    with pytest.raises(ValueError, match="byte_limit_exceeded"):
        write_uncompressed_png(grant_fd, "frame-00000.png", img, 100000, 99990, 100000)

    # imencode fails
    with patch("cv2.imencode", return_value=(False, None)):
        with pytest.raises(RuntimeError, match="png_encode_failed"):
            write_uncompressed_png(grant_fd, "frame-00000.png", img, 100000, 0, 100000)

    # os.write returns 0
    real_open = os.open
    real_fd = real_open(str(grant_dir / "frame-00000.png"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with patch("os.open", return_value=real_fd), patch("os.write", return_value=0):
            with pytest.raises(OSError, match="write_failed"):
                write_uncompressed_png(grant_fd, "frame-00000.png", img, 100000, 0, 100000)
    finally:
        try:
            os.close(real_fd)
        except OSError:
            pass

    (grant_dir / "frame-00000.png").unlink(missing_ok=True)

    # Valid write
    size, sha = write_uncompressed_png(grant_fd, "frame-00000.png", img, 100000, 0, 100000)
    assert size > 0
    assert len(sha) == 64
    out_file = grant_dir / "frame-00000.png"
    assert out_file.exists()
    assert (os.stat(str(out_file)).st_mode & 0o777) == 0o600

    # Existing output file collision is isolation, not budget exceeded.
    with pytest.raises(WorkerIsolationError) as exc:
        write_uncompressed_png(grant_fd, "frame-00000.png", img, 100000, 0, 100000)
    assert exc.value.code == "scratch_unsafe"

    os.close(grant_fd)


def test_write_json_line():
    # Stream with bytes
    b_stream = io.BytesIO()
    write_json_line(b_stream, {"hello": "world"})
    assert b_stream.getvalue() == b'{"hello": "world"}\n'

    # Stream with text
    t_stream = io.StringIO()
    write_json_line(t_stream, {"foo": 123})
    assert t_stream.getvalue() == '{"foo": 123}\n'


# ---------------------------------------------------------------------------
# Unit tests for timelapse_stabilization_worker helpers
# ---------------------------------------------------------------------------

def test_map_public_reason():
    assert map_public_reason("geometry_mismatch") == "unsupported_frames"
    assert map_public_reason("poor_reference") == "unsupported_frames"
    assert map_public_reason("insufficient_inliers") == "unsupported_frames"
    assert map_public_reason("unsupported_frames") == "unsupported_frames"

    assert map_public_reason("large_displacement") == "crop_budget_exceeded"
    assert map_public_reason("poor_crop") == "crop_budget_exceeded"
    assert map_public_reason("insufficient_retained_area") == "crop_budget_exceeded"
    assert map_public_reason("crop_budget_exceeded") == "crop_budget_exceeded"
    assert map_public_reason("translation_out_of_bounds") == "crop_budget_exceeded"
    assert map_public_reason("scale_out_of_bounds") == "crop_budget_exceeded"
    assert map_public_reason("rotation_out_of_bounds") == "crop_budget_exceeded"

    assert map_public_reason("budget_exceeded") == "budget_exceeded"
    assert map_public_reason("unknown_fallback") == "unsupported_frames"


def test_bounded_limit_clamps_worker_supplied_values():
    assert _bounded_limit(5, 100) == 5
    assert _bounded_limit(5000, 100) == 100
    assert _bounded_limit(0, 100) == 100
    assert _bounded_limit(-3, 100) == 100
    assert _bounded_limit(True, 100) == 100
    assert _bounded_limit("9", 100) == 100
    assert _bounded_limit(None, 100) == 100


def test_is_all_identity():
    id_mat = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    non_id = [[1.0, 0.0, 1.5], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    assert _is_all_identity([id_mat, id_mat]) is True
    assert _is_all_identity([id_mat, non_id]) is False


def test_read_json_line():
    # Empty
    assert _read_json_line(io.BytesIO(b""), 100) is None

    # Length exceeded
    with pytest.raises(ValueError, match="line_length_exceeded"):
        _read_json_line(io.BytesIO(b"12345\n"), 3)

    # Invalid JSON
    with pytest.raises(json.JSONDecodeError):
        _read_json_line(io.BytesIO(b"{bad\n"), 100)

    # Not a dict
    with pytest.raises(ValueError, match="invalid_json_type"):
        _read_json_line(io.BytesIO(b"[1, 2, 3]\n"), 100)

    # Valid bytes
    assert _read_json_line(io.BytesIO(b'{"key": 1}\n'), 100) == {"key": 1}

    # Valid text
    assert _read_json_line(io.StringIO('{"key": 2}\n'), 100) == {"key": 2}


# ---------------------------------------------------------------------------
# Integration tests for serve_stabilization_worker
# ---------------------------------------------------------------------------

def test_output_fd_pin_symlink_and_nonblock(tmp_path):
    # safe_open_dir and safe_open_source_frame both use O_NOFOLLOW | O_NONBLOCK.
    stg = tmp_path / "pin"
    stg.mkdir(mode=0o700)
    os.chmod(str(stg), 0o700)
    target = stg / "0.jpg"
    target.write_bytes(b"data")
    os.chmod(str(target), 0o600)

    link = stg / "link.jpg"
    os.symlink(str(target), str(link))

    dir_fd = safe_open_dir(str(stg))
    with pytest.raises(WorkerIsolationError) as exc:
        safe_open_source_frame("link.jpg", dir_fd)
    assert exc.value.code == "source_unsafe"
    os.close(dir_fd)


def test_worker_main_cli_subprocess(tmp_path):
    ref = make_textured_image(320, 240)
    stg_dir, frames, _ = _setup_stage_dir(tmp_path, [ref, ref])
    job = {"type": "job", "directory": stg_dir, "frames": frames}

    proc = subprocess.run(
        [sys.executable, "-B", "-m", "vision.timelapse_stabilization_worker"],
        input=json.dumps(job).encode() + b"\n",
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    assert proc.returncode == 0
    lines = [json.loads(line) for line in proc.stdout.splitlines()]
    assert lines[-1]["type"] == "complete"
    assert lines[-1]["status"] == "aligned"
    assert lines[-1]["alignedFrames"] == 0


def test_worker_main_module():
    import runpy
    import types
    import warnings
    stdin_mock = types.SimpleNamespace(buffer=io.BytesIO(b""))
    stdout_mock = types.SimpleNamespace(buffer=io.BytesIO())
    stderr_mock = types.SimpleNamespace(buffer=io.BytesIO())
    with patch("sys.stdin", stdin_mock), patch("sys.stdout", stdout_mock), patch("sys.stderr", stderr_mock), patch("sys.exit") as mock_exit:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)
            runpy.run_module("vision.timelapse_stabilization_worker", run_name="__main__")
        mock_exit.assert_called_with(0)
