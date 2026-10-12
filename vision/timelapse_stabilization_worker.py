"""Production subprocess worker for timelapse stabilization."""

from __future__ import annotations

import json
import os
import sys
from typing import Any

import numpy as np

from vision.stabilization_worker_io import (
    WorkerIsolationError,
    compute_even_viewport,
    decode_rgb_cv2,
    inspect_image_dim_pil,
    read_frame_bytes_and_verify_hash,
    safe_open_dir,
    safe_open_source_frame,
    write_json_line,
    write_uncompressed_png,
)
from vision.timelapse_stabilization import plan_stabilization, render_crop

DEFAULT_MAX_FRAMES = 10000
DEFAULT_MAX_PIXELS = 8294400  # 3840 * 2160 (exact 4K)
DEFAULT_MAX_RECORD_BYTES = 16384  # 16 KiB
DEFAULT_MAX_MANIFEST_BYTES = 8388608  # 8 MiB


def _bounded_limit(value: Any, hard_max: int) -> int:
    """Clamp a worker-supplied limit to the hard maximum; never let a loosened job raise it."""
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return hard_max
    return min(value, hard_max)


def map_public_reason(reason: str | None) -> str:
    """Map internal stabilization reason to public protocol reason whitelist."""
    if reason in ("geometry_mismatch", "poor_reference", "insufficient_inliers", "unsupported_frames"):
        return "unsupported_frames"
    if reason in (
        "large_displacement",
        "poor_crop",
        "insufficient_retained_area",
        "crop_budget_exceeded",
        "translation_out_of_bounds",
        "scale_out_of_bounds",
        "rotation_out_of_bounds",
    ):
        return "crop_budget_exceeded"
    if reason == "budget_exceeded":
        return "budget_exceeded"
    return "unsupported_frames"


def _is_all_identity(matrices: list[list[list[float]]], tol: float = 1e-9) -> bool:
    """Check if all 3x3 matrices in plan are within tolerance of identity."""
    identity = [
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ]
    for m in matrices:
        for r in range(3):
            for c in range(3):
                if abs(m[r][c] - identity[r][c]) > tol:
                    return False
    return True


def _read_json_line(stream: Any, max_bytes: int) -> dict[str, Any] | None:
    """Read single line up to max_bytes and parse JSON."""
    raw = stream.readline(max_bytes + 1)
    if not raw:
        return None
    if len(raw) > max_bytes:
        raise ValueError("line_length_exceeded")
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8")
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("invalid_json_type")
    return parsed


def serve_stabilization_worker(
    input_stream: Any,
    output_stream: Any,
    error_stream: Any = None,
) -> int:
    """Run JSON lines worker protocol over input/output streams."""
    try:
        job = _read_json_line(input_stream, DEFAULT_MAX_MANIFEST_BYTES)
    except Exception:
        return 2

    if job is None:
        return 0

    if job.get("type") != "job":
        return 2

    directory = job.get("directory")
    frames = job.get("frames")
    limits = job.get("limits") or {}

    max_frames = _bounded_limit(limits.get("maxFrames", DEFAULT_MAX_FRAMES), DEFAULT_MAX_FRAMES)
    max_pixels = _bounded_limit(limits.get("maxPixels", DEFAULT_MAX_PIXELS), DEFAULT_MAX_PIXELS)
    record_limit = _bounded_limit(limits.get("maxRecordBytes", DEFAULT_MAX_RECORD_BYTES), DEFAULT_MAX_RECORD_BYTES)

    if (
        not isinstance(directory, str)
        or not os.path.isabs(directory)
        or not isinstance(frames, list)
        or not (1 <= len(frames) <= max_frames)
    ):
        return 2

    # Verify frame index sequence and integrity of records
    for i, frame in enumerate(frames):
        if (
            not isinstance(frame, dict)
            or frame.get("index") != i
            or not isinstance(frame.get("relativeName"), str)
            or not isinstance(frame.get("size"), int)
            or frame.get("size") <= 0
            or not isinstance(frame.get("sha256"), str)
            or len(frame.get("sha256")) != 64
            or not isinstance(frame.get("identity"), str)
        ):
            return 2

    # For count > ~300 auto safe fallback to budget_exceeded before admission
    if len(frames) > 300:
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": "budget_exceeded",
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        return 0

    try:
        dir_fd = safe_open_dir(directory)
    except WorkerIsolationError as err:
        write_json_line(output_stream, {"type": "error", "code": err.code, "message": err.message})
        return 1

    # Pass 1: Validate raster dimensions without full pixel decoding
    frame_dims: list[tuple[int, int]] = []
    try:
        for frame in frames:
            fd, st = safe_open_source_frame(
                frame["relativeName"],
                dir_fd,
                expected_size=frame["size"],
                expected_identity=frame["identity"],
            )
            try:
                data = read_frame_bytes_and_verify_hash(fd, frame["sha256"], st)
            finally:
                os.close(fd)
            w, h = inspect_image_dim_pil(data, max_pixels=max_pixels)
            frame_dims.append((w, h))
    except WorkerIsolationError as err:
        write_json_line(output_stream, {"type": "error", "code": err.code, "message": err.message})
        os.close(dir_fd)
        return 1
    except Exception:
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": "unsupported_frames",
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(dir_fd)
        return 0

    # Heterogeneous dimensions whole-job bypasses
    ref_w, ref_h = frame_dims[0]
    if any((w, h) != (ref_w, ref_h) for w, h in frame_dims):
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": "unsupported_frames",
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(dir_fd)
        return 0

    # Send admission message with inspected dimensions
    dimensions = [{"width": w, "height": h} for w, h in frame_dims]
    write_json_line(
        output_stream,
        {
            "type": "admission",
            "dimensions": dimensions,
            "frameCount": len(frames),
        },
    )

    # Pass 2: Lazy loader holding only reference + current frame
    def loader(index: int) -> np.ndarray:
        frame = frames[index]
        fd, st = safe_open_source_frame(
            frame["relativeName"],
            dir_fd,
            expected_size=frame["size"],
            expected_identity=frame["identity"],
        )
        try:
            data = read_frame_bytes_and_verify_hash(fd, frame["sha256"], st)
        finally:
            os.close(fd)
        exp_w, exp_h = frame_dims[index]
        return decode_rgb_cv2(data, exp_w, exp_h)

    write_json_line(
        output_stream,
        {"type": "progress", "phase": "planning", "current": 0, "total": len(frames)},
    )
    try:
        plan = plan_stabilization(len(frames), loader)
    except WorkerIsolationError as err:
        write_json_line(output_stream, {"type": "error", "code": err.code, "message": err.message})
        os.close(dir_fd)
        return 1
    except Exception:
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": "unsupported_frames",
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(dir_fd)
        return 0

    if plan["status"] == "bypassed":
        pub_reason = map_public_reason(plan.get("reason"))
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": pub_reason,
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(dir_fd)
        return 0

    if _is_all_identity(plan["matrices"]):
        # All identity: no rendered PNGs needed; caller reuses original snapshots
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "aligned",
                "reason": None,
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(dir_fd)
        return 0

    # Non-identity aligned: compute even viewport rounded inward for H264
    even_vp = compute_even_viewport(plan["viewport"], ref_w, ref_h)
    if even_vp is None:
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": "crop_budget_exceeded",
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(dir_fd)
        return 0

    new_vx, new_vy, new_vw, new_vh, actual_retained_area = even_vp
    rendered_viewport = [new_vx, new_vy, new_vw, new_vh]

    # Non-identity aligned: wait for grant before writing derived PNGs
    try:
        grant_msg = _read_json_line(input_stream, record_limit)
    except Exception:
        os.close(dir_fd)
        return 2

    if grant_msg is None:
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": "worker_failed",
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(dir_fd)
        return 0

    if grant_msg.get("type") == "grant_denied":
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": map_public_reason(grant_msg.get("reason", "budget_exceeded")),
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(dir_fd)
        return 0

    if grant_msg.get("type") != "grant":
        os.close(dir_fd)
        return 2

    grant_dir = grant_msg.get("directory")
    byte_limit = grant_msg.get("byteLimit")
    if not isinstance(grant_dir, str) or not isinstance(byte_limit, int) or byte_limit <= 0:
        os.close(dir_fd)
        return 2

    try:
        grant_fd = safe_open_dir(grant_dir)
    except WorkerIsolationError as err:
        write_json_line(output_stream, {"type": "error", "code": err.code, "message": err.message})
        os.close(dir_fd)
        return 1

    try:
        cumulative_written = 0
        max_frame_bytes = 4 * ref_w * ref_h + 65536
        for i in range(len(frames)):
            write_json_line(
                output_stream,
                {
                    "type": "progress",
                    "phase": "rendering",
                    "current": i,
                    "total": len(frames),
                },
            )
            frame_rgb = loader(i)
            rendered = render_crop(frame_rgb, plan["matrices"][i], rendered_viewport)
            del frame_rgb
            frame_name = f"frame-{i:05d}.png"
            size, sha256_hex = write_uncompressed_png(
                grant_fd,
                frame_name,
                rendered,
                max_frame_bytes,
                cumulative_written,
                byte_limit,
            )
            cumulative_written += size
            write_json_line(
                output_stream,
                {
                    "type": "output",
                    "index": i,
                    "relativeName": frame_name,
                    "size": size,
                    "sha256": sha256_hex,
                    "width": rendered.shape[1],
                    "height": rendered.shape[0],
                },
            )
            del rendered
    except WorkerIsolationError as err:
        write_json_line(output_stream, {"type": "error", "code": err.code, "message": err.message})
        os.close(grant_fd)
        os.close(dir_fd)
        return 1
    except Exception:
        write_json_line(
            output_stream,
            {
                "type": "complete",
                "status": "bypassed",
                "reason": "budget_exceeded",
                "alignedFrames": 0,
                "retainedArea": 1.0,
            },
        )
        os.close(grant_fd)
        os.close(dir_fd)
        return 0

    os.close(grant_fd)
    os.close(dir_fd)

    write_json_line(
        output_stream,
        {
            "type": "complete",
            "status": "aligned",
            "reason": None,
            "alignedFrames": len(frames),
            "retainedArea": float(actual_retained_area),
        },
    )
    return 0


if __name__ == "__main__":
    sys.exit(serve_stabilization_worker(sys.stdin.buffer, sys.stdout.buffer, sys.stderr.buffer))
