"""TS-00 child worker process execution, safe snapshot intake, and cropped staging.

The default (qualification) path plans stabilization from a lazy, re-validated snapshot loader so
only the reference and one current frame are ever held, then renders and stages one frame at a
time. An injected ``stabilize_fn`` keeps the legacy in-memory list path for tests only.
"""

from __future__ import annotations

import json
import os
import sys
import time
from typing import Any, Callable, Dict, List, Optional

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import numpy as np

from scripts.ts00_io import (
    DIR_MODE,
    FILE_MODE,
    compute_file_sha256,
    safe_write_json,
    validate_safe_snapshot_file,
)
from scripts.ts00_video import load_rgb_image, save_rgb_image
from vision.timelapse_stabilization import is_identity_matrix, plan_stabilization, render_crop


def process_peak_rss_kib(status_path: str = "/proc/self/status") -> int | None:
    """Read Linux's exec-reset memory-space high-water mark, never inherited rusage."""
    try:
        with open(status_path, encoding="ascii") as status:
            for line in status:
                if line.startswith("VmHWM:"):
                    parts = line.split()
                    if len(parts) != 3 or parts[2] != "kB" or not parts[1].isdigit():
                        return None
                    value = int(parts[1])
                    return value if value > 0 else None
    except (OSError, UnicodeError):
        return None
    return None


def _load_snapshot(entry: Dict[str, Any], snapshot_dir: str, timings: List[float]) -> np.ndarray:
    """Re-validate filesystem safety and hash, then decode one RGB snapshot frame."""
    started = time.monotonic()
    path = entry["path"]
    validate_safe_snapshot_file(path, snapshot_dir)
    if compute_file_sha256(path) != entry["sha256"]:
        raise ValueError(f"Snapshot hash mismatch for {path}")
    image = load_rgb_image(path)
    timings.append(time.monotonic() - started)
    return image


def _run_worker_lazy(
    entries: List[Dict[str, Any]],
    snapshot_dir: str,
    staging_dir: str,
    prof_dict: Optional[Dict[str, Any]],
) -> tuple[str, Any, Any, Any, float, List[str], Optional[float]]:
    """Plan from a lazy loader, then render/stage one frame at a time, releasing each."""
    timings: List[float] = []

    def loader(index: int) -> np.ndarray:
        return _load_snapshot(entries[index], snapshot_dir, timings)

    plan = plan_stabilization(len(entries), loader, profile=prof_dict)

    status = plan.get("status")
    if status not in ("aligned", "bypassed"):
        raise RuntimeError("invalid_plan_status")
    matrices = plan["matrices"]
    viewport = plan["viewport"]
    exact_snapshot = status == "bypassed" or all(is_identity_matrix(matrix) for matrix in matrices)

    staged_paths: List[str] = []
    for index, entry in enumerate(entries):
        frame = _load_snapshot(entry, snapshot_dir, timings)
        if not isinstance(frame, np.ndarray) or frame.dtype != np.uint8:
            raise RuntimeError("invalid_staged_frame")
        if exact_snapshot:
            output = frame
        else:
            output = render_crop(frame, matrices[index], viewport)
        # Re-verify source identity/hash immediately before private publication.
        validate_safe_snapshot_file(entry["path"], snapshot_dir)
        if compute_file_sha256(entry["path"]) != entry["sha256"]:
            raise ValueError(f"Snapshot hash mismatch for {entry['path']}")
        staged_path = os.path.join(staging_dir, f"staged_{index:04d}.png")
        save_rgb_image(staged_path, output)
        staged_paths.append(staged_path)
        del output, frame

    return (
        status,
        plan.get("reason"),
        matrices,
        viewport,
        float(plan.get("retained_area", 0.0)),
        staged_paths,
        max(timings, default=None),
    )


def _run_worker_legacy(
    entries: List[Dict[str, Any]],
    snapshot_dir: str,
    staging_dir: str,
    prof_dict: Optional[Dict[str, Any]],
    stabilize_fn: Callable[..., Dict[str, Any]],
) -> tuple[str, Any, Any, Any, float, List[str], Optional[float]]:
    """Legacy in-memory list path for injected test stabilizers only."""
    timings: List[float] = []
    frames = [_load_snapshot(entry, snapshot_dir, timings) for entry in entries]
    count = len(frames)
    height, width = frames[0].shape[0], frames[0].shape[1]

    try:
        result = stabilize_fn(frames, profile=prof_dict)
    except Exception as exc:
        result = {
            "status": "error",
            "reason": f"candidate_exception_{type(exc).__name__}",
            "matrices": [np.eye(3).tolist() for _ in range(count)],
            "viewport": [0, 0, width, height],
            "frames": frames,
            "retained_area": 1.0,
        }

    status = result.get("status", "bypassed")
    staged_paths: List[str] = []
    if status == "aligned":
        res_frames = result.get("frames", [])
        if len(res_frames) != count:
            raise RuntimeError(
                f"Candidate aligned status returned {len(res_frames)} frames, expected {count}"
            )
        for index, frame in enumerate(res_frames):
            path = os.path.join(staging_dir, f"staged_{index:04d}.png")
            save_rgb_image(path, frame)
            staged_paths.append(path)
    elif status == "bypassed":
        cand_frames = result.get("frames", [])
        if len(cand_frames) != count:
            raise RuntimeError("Candidate bypass must supply exactly matching source frame count")
        for index, candidate in enumerate(cand_frames):
            if not np.array_equal(candidate, frames[index]):
                raise RuntimeError(f"Candidate bypass corrupted source frame {index}")
        for index, frame in enumerate(frames):
            path = os.path.join(staging_dir, f"staged_{index:04d}.png")
            save_rgb_image(path, frame)
            staged_paths.append(path)

    return (
        status,
        result.get("reason"),
        result.get("matrices", []),
        result.get("viewport", [0, 0, width, height]),
        float(result.get("retained_area", 0.0)),
        staged_paths,
        max(timings, default=None),
    )


def run_worker(
    manifest_path: str,
    staging_dir: str,
    output_json_path: str,
    profile: Optional[str] = None,
    stabilize_fn: Optional[Callable[..., Dict[str, Any]]] = None,
) -> None:
    """Execute the worker lifecycle; default qualification uses the shared lazy planner."""
    t_start = time.monotonic()

    if not manifest_path or not os.path.isabs(manifest_path) or not os.path.exists(manifest_path):
        raise ValueError(f"Invalid manifest path: {manifest_path}")

    snapshot_dir = os.path.dirname(manifest_path)
    with open(manifest_path, "r", encoding="utf-8") as handle:
        manifest_entries = json.load(handle)

    if not manifest_entries or not isinstance(manifest_entries, list):
        raise ValueError("Manifest must contain a non-empty list of frame entries")

    entries = list(manifest_entries)
    count = len(entries)
    timestamps = [entries[index].get("timestamp", float(index)) for index in range(count)]
    source_ids = [entries[index].get("source_id", f"frame_{index}") for index in range(count)]

    prof_dict: Optional[Dict[str, Any]] = None
    if profile:
        prof_dict = json.loads(profile)

    os.makedirs(staging_dir, mode=DIR_MODE, exist_ok=True)
    os.chmod(staging_dir, DIR_MODE)

    if stabilize_fn is not None:
        status, reason, matrices, viewport, retained, staged_paths, max_spf = _run_worker_legacy(
            entries, snapshot_dir, staging_dir, prof_dict, stabilize_fn
        )
    else:
        status, reason, matrices, viewport, retained, staged_paths, max_spf = _run_worker_lazy(
            entries, snapshot_dir, staging_dir, prof_dict
        )

    total_elapsed = time.monotonic() - t_start
    avg_spf = total_elapsed / max(1, count)
    if max_spf is None:
        max_spf = avg_spf

    out_payload = {
        "status": status,
        "reason": reason,
        "matrices": matrices,
        "viewport": viewport,
        "retained_area": retained,
        "timestamps": timestamps,
        "source_ids": source_ids,
        "peak_rss_kib": process_peak_rss_kib(),
        "peak_rss_source": "proc_self_status_VmHWM",
        "elapsed_seconds": total_elapsed,
        "frame_count": count,
        "seconds_per_frame_avg": avg_spf,
        "decode_hash_seconds_per_frame_max": max_spf,
        "staged_frame_paths": staged_paths,
    }
    safe_write_json(output_json_path, out_payload, mode=FILE_MODE)
