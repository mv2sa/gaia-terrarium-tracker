"""Low-level I/O, file-descriptor validation, and image codec helpers for stabilization worker."""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import stat
from typing import Any

import cv2
import numpy as np
from PIL import Image

SAFE_FILENAME_RE = re.compile(r"^[0-9a-zA-Z._-]+$")
OUTPUT_FILENAME_RE = re.compile(r"^frame-\d{5}\.png$")
CHUNK_SIZE = 65536  # 64 KiB
MAX_SOURCE_FRAME_BYTES = 512 * 1024 * 1024  # 512 MiB


class WorkerIsolationError(Exception):
    """Raised when source or staging scratch violates isolation or ownership invariants."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code  # "source_changed", "source_unsafe", or "scratch_unsafe"
        self.message = message


class WorkerProtocolError(Exception):
    """Raised when protocol messages violate format, limit, or sequence invariants."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


def safe_open_dir(dir_path: str, expected_uid: int | None = None) -> int:
    """Open directory with O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK and verify private 0700 mode and UID."""
    if not isinstance(dir_path, str) or not os.path.isabs(dir_path) or not dir_path:
        raise WorkerIsolationError("scratch_unsafe", "Invalid directory path.")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
    try:
        dir_fd = os.open(dir_path, flags)
    except (OSError, ValueError) as err:
        raise WorkerIsolationError("scratch_unsafe", "Cannot open directory.") from err

    try:
        st = os.fstat(dir_fd)
        if not stat.S_ISDIR(st.st_mode):
            raise WorkerIsolationError("scratch_unsafe", "Path is not a directory.")
        if (st.st_mode & 0o777) != 0o700:
            raise WorkerIsolationError("scratch_unsafe", "Directory permissions must be 0700.")
        uid_to_check = expected_uid if expected_uid is not None else os.getuid()
        if st.st_uid != uid_to_check:
            raise WorkerIsolationError("scratch_unsafe", "Directory owner mismatch.")
        return dir_fd
    except Exception:
        os.close(dir_fd)
        raise


def safe_open_source_frame(
    relative_name: str,
    dir_fd: int,
    expected_uid: int | None = None,
    expected_size: int | None = None,
    expected_identity: str | None = None,
) -> tuple[int, os.stat_result]:
    """Open source frame relative to dir_fd using O_NOFOLLOW | O_NONBLOCK and verify 0600 mode, nlink 1, UID."""
    if not isinstance(relative_name, str) or not SAFE_FILENAME_RE.match(relative_name) or ".." in relative_name:
        raise WorkerIsolationError("source_unsafe", "Invalid relative frame name.")

    flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(relative_name, flags, dir_fd=dir_fd)
    except (OSError, ValueError) as err:
        raise WorkerIsolationError("source_unsafe", "Failed to open frame.") from err

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise WorkerIsolationError("source_unsafe", "Frame is not a regular file.")
        if st.st_nlink != 1:
            raise WorkerIsolationError("source_unsafe", "Frame nlink must be 1.")
        if (st.st_mode & 0o777) != 0o600:
            raise WorkerIsolationError("source_unsafe", "Frame permissions must be 0600.")
        uid_to_check = expected_uid if expected_uid is not None else os.getuid()
        if st.st_uid != uid_to_check:
            raise WorkerIsolationError("source_unsafe", "Frame owner mismatch.")
        if expected_size is not None and st.st_size != expected_size:
            raise WorkerIsolationError("source_changed", "Frame size changed.")
        if expected_identity is not None:
            parts = expected_identity.split(":")
            if len(parts) != 5:
                raise WorkerIsolationError("source_changed", "Frame identity format invalid.")
            exp_dev, exp_ino, exp_size = int(parts[0]), int(parts[1]), int(parts[2])
            if st.st_dev != exp_dev or st.st_ino != exp_ino or st.st_size != exp_size:
                raise WorkerIsolationError("source_changed", "Frame identity dev/ino/size mismatch.")
            exp_mtime_ms, exp_ctime_ms = float(parts[3]), float(parts[4])
            act_mtime_ms = st.st_mtime_ns / 1_000_000
            act_ctime_ms = st.st_ctime_ns / 1_000_000
            if abs(act_mtime_ms - exp_mtime_ms) > 1.0 or abs(act_ctime_ms - exp_ctime_ms) > 1.0:
                raise WorkerIsolationError("source_changed", "Frame timestamp identity mismatch.")
        return fd, st
    except Exception:
        os.close(fd)
        raise


def read_frame_bytes_and_verify_hash(
    fd: int,
    expected_hash: str,
    stat_before: os.stat_result,
) -> bytes:
    """Read all bytes from open descriptor in 64 KiB chunks, verify sha256 and fstat invariant."""
    if stat_before.st_size <= 0 or stat_before.st_size > MAX_SOURCE_FRAME_BYTES:
        raise WorkerIsolationError("source_unsafe", "Frame size exceeds limits.")

    os.lseek(fd, 0, os.SEEK_SET)
    hasher = hashlib.sha256()
    data = bytearray()
    remaining = stat_before.st_size

    while remaining > 0:
        to_read = min(CHUNK_SIZE, remaining)
        chunk = os.read(fd, to_read)
        if not chunk:
            raise WorkerIsolationError("source_changed", "Frame read truncated.")
        hasher.update(chunk)
        data.extend(chunk)
        remaining -= len(chunk)

    actual_hash = hasher.hexdigest()
    if actual_hash != expected_hash:
        raise WorkerIsolationError("source_changed", "Frame SHA-256 hash mismatch.")

    st_after = os.fstat(fd)
    if (
        st_after.st_dev != stat_before.st_dev
        or st_after.st_ino != stat_before.st_ino
        or st_after.st_size != stat_before.st_size
        or st_after.st_mtime_ns != stat_before.st_mtime_ns
        or st_after.st_ctime_ns != stat_before.st_ctime_ns
    ):
        raise WorkerIsolationError("source_changed", "Frame stat changed during read.")

    return data


def inspect_image_dim_pil(bytes_data: bytes, max_pixels: int = 8294400) -> tuple[int, int]:
    """Inspect raster dimensions via PIL without decoding full pixel array."""
    try:
        bio = io.BytesIO(bytes_data)
        with Image.open(bio) as img:
            width, height = img.size
    except Exception as err:
        raise ValueError("corrupted_image") from err

    if width < 4 or height < 4:
        raise ValueError("invalid_dimensions")
    if width * height > max_pixels:
        raise ValueError("max_pixels_exceeded")
    return width, height


def decode_rgb_cv2(bytes_data: bytes, expected_width: int, expected_height: int) -> np.ndarray:
    """Decode RGB uint8 raster via OpenCV and verify dimensions match PIL pre-check."""
    arr = np.frombuffer(bytes_data, dtype=np.uint8)
    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if bgr is None:
        raise ValueError("imdecode_failed")
    if bgr.shape[0] != expected_height or bgr.shape[1] != expected_width or bgr.shape[2] != 3:
        raise ValueError("imdecode_dim_mismatch")
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def compute_even_viewport(
    viewport: list[int] | tuple[int, int, int, int],
    ref_w: int,
    ref_h: int,
) -> tuple[int, int, int, int, float] | None:
    """Round viewport inward to integer even dimensions and recompute retained area."""
    vx, vy, vw, vh = (int(v) for v in viewport)
    new_vw = vw - (vw % 2)
    new_vh = vh - (vh % 2)
    new_vx = vx + (vw - new_vw) // 2
    new_vy = vy + (vh - new_vh) // 2
    too_small = new_vw < 4 or new_vh < 4
    actual_retained_area = float(new_vw * new_vh) / float(ref_w * ref_h)
    if too_small or actual_retained_area < 0.90:
        return None
    return (new_vx, new_vy, new_vw, new_vh, actual_retained_area)


def write_uncompressed_png(
    grant_dir_fd: int,
    relative_name: str,
    rgb_frame: np.ndarray,
    max_frame_bytes: int,
    cumulative_written: int,
    byte_limit: int,
) -> tuple[int, str]:
    """Encode compression 0 RGB PNG, check byte bounds, write exclusive 0600, fsync."""
    if not OUTPUT_FILENAME_RE.match(relative_name):
        raise ValueError("invalid_output_filename")

    bgr = cv2.cvtColor(rgb_frame, cv2.COLOR_RGB2BGR)
    success, encoded = cv2.imencode(".png", bgr, [cv2.IMWRITE_PNG_COMPRESSION, 0])
    if not success:
        raise RuntimeError("png_encode_failed")

    png_bytes = encoded.tobytes()
    size = len(png_bytes)
    if size > max_frame_bytes:
        raise ValueError("frame_bytes_exceeded")
    if cumulative_written + size > byte_limit:
        raise ValueError("byte_limit_exceeded")

    try:
        fd = os.open(
            relative_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
            dir_fd=grant_dir_fd,
        )
    except FileExistsError as err:
        raise WorkerIsolationError("scratch_unsafe", "Output frame already exists.") from err

    try:
        offset = 0
        while offset < size:
            written = os.write(fd, png_bytes[offset:])
            if written == 0:
                raise OSError("write_failed")
            offset += written
        os.fsync(fd)
    finally:
        os.close(fd)

    hasher = hashlib.sha256()
    hasher.update(png_bytes)
    return size, hasher.hexdigest()


def write_json_line(stream: Any, msg: dict[str, Any]) -> None:
    """Serialize msg as single JSON line and flush stream."""
    line = json.dumps(msg, allow_nan=False) + "\n"
    data = line.encode("utf-8")
    try:
        stream.write(data)
    except TypeError:
        stream.write(line)
    stream.flush()
