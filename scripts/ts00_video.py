"""TS-00 video encoding, concat list generation, color space handling, and artifact comparison."""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import time
from typing import Any, Dict, List, Sequence, Tuple

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import cv2
import numpy as np

from scripts.ts00_io import DIR_MODE, FILE_MODE, compute_file_sha256, safe_write_bytes

HOLD_RATIO = 0.70
TRANSITION_RATIO = 0.30
ENCODE_TIMEOUT_SECONDS = 60.0
PROBE_TIMEOUT_SECONDS = 30.0


def quote_ffmpeg_concat_path(file_path: str) -> str:
    """Escapes single quotes in absolute paths for FFmpeg concat demuxer lists."""
    resolved = os.path.abspath(file_path)
    escaped = resolved.replace("'", "'\\''")
    return f"'{escaped}'"


def build_hardcut_concat_script(frame_paths: Sequence[str], duration: float = 0.5) -> str:
    """Builds an FFmpeg concat script presenting each frame for duration seconds."""
    if not frame_paths:
        return ""
    lines = []
    dur_str = f"{duration:.6f}"
    for p in frame_paths:
        lines.append(f"file {quote_ffmpeg_concat_path(p)}")
        lines.append(f"duration {dur_str}")
    lines.append(f"file {quote_ffmpeg_concat_path(frame_paths[-1])}")
    return "\n".join(lines) + "\n"


def build_crossfade_concat_script(frame_paths: Sequence[str], duration: float = 0.5) -> str:
    """Builds an FFmpeg concat script conforming to the 70% hold / 30% transition blend contract."""
    if not frame_paths:
        return ""
    if len(frame_paths) == 1:
        return build_hardcut_concat_script(frame_paths, duration)
    lines = []
    hold_d = f"{duration * HOLD_RATIO:.6f}"
    xfade_d = f"{duration * TRANSITION_RATIO:.6f}"
    dur_str = f"{duration:.6f}"
    for p in frame_paths[:-1]:
        q = quote_ffmpeg_concat_path(p)
        lines.append(f"file {q}")
        lines.append(f"duration {hold_d}")
        lines.append(f"file {q}")
        lines.append(f"duration {xfade_d}")
    last_q = quote_ffmpeg_concat_path(frame_paths[-1])
    lines.append(f"file {last_q}")
    lines.append(f"duration {dur_str}")
    lines.append(f"file {last_q}")
    return "\n".join(lines) + "\n"


def save_rgb_image(path: str, rgb_arr: np.ndarray) -> None:
    """Converts RGB numpy array to BGR and writes PNG with mode 0600."""
    if not isinstance(rgb_arr, np.ndarray) or rgb_arr.ndim != 3 or rgb_arr.shape[2] != 3:
        raise ValueError(f"Invalid RGB image array shape: {getattr(rgb_arr, 'shape', None)}")
    bgr = cv2.cvtColor(rgb_arr, cv2.COLOR_RGB2BGR)
    success, buf = cv2.imencode(".png", bgr)
    if not success or buf is None:
        raise ValueError(f"Failed to encode image to PNG for {path}")
    safe_write_bytes(path, buf.tobytes(), mode=FILE_MODE)


def load_rgb_image(path: str) -> np.ndarray:
    """Reads PNG image file and converts from BGR to RGB."""
    bgr = cv2.imread(path, cv2.IMREAD_COLOR)
    if bgr is None:
        raise ValueError(f"Failed to decode image from {path}")
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def crop_before_frame(img: np.ndarray, viewport: Sequence[int]) -> np.ndarray:
    """Crops full-FOV input frame to viewport [x, y, w, h], rejecting out-of-bounds requests."""
    if len(viewport) != 4:
        raise ValueError(f"Invalid viewport format: expected [x, y, w, h], got {viewport}")
    x_vp, y_vp, w_vp, h_vp = [int(v) for v in viewport]
    im_h, im_w = img.shape[:2]
    if x_vp < 0 or y_vp < 0 or w_vp <= 0 or h_vp <= 0 or (x_vp + w_vp) > im_w or (y_vp + h_vp) > im_h:
        raise ValueError(
            f"Viewport [{x_vp}, {y_vp}, {w_vp}, {h_vp}] exceeds frame bounds {im_w}x{im_h}"
        )
    return img[y_vp : y_vp + h_vp, x_vp : x_vp + w_vp]


def get_tool_version(cmd: List[str], timeout: float = 10.0) -> str:
    """Queries tool version string with timeout."""
    try:
        res = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            check=True,
            timeout=timeout,
        )
        return res.stdout.strip().split("\n")[0]
    except Exception as e:
        return f"unavailable ({e})"


def run_ffmpeg_encode(cmd: List[str], timeout: float = ENCODE_TIMEOUT_SECONDS) -> float:
    """Executes FFmpeg encoding command with bounded execution time."""
    t0 = time.monotonic()
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _, stderr = proc.communicate(timeout=timeout)
    except (subprocess.TimeoutExpired, KeyboardInterrupt):
        proc.kill()
        proc.communicate()
        raise
    if proc.returncode != 0:
        err_msg = stderr.strip()[-2048:] if stderr else "unknown"
        raise RuntimeError(f"FFmpeg encode failed ({proc.returncode}): {err_msg}")
    return time.monotonic() - t0


def probe_video_file(
    video_path: str, ffprobe_cmd: str = "ffprobe", timeout: float = PROBE_TIMEOUT_SECONDS
) -> Dict[str, Any]:
    """Inspects encoded video stream using ffprobe to extract PTS, frame count, and duration."""
    cmd = [
        ffprobe_cmd,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "frame=pts,pts_time,pkt_pts,pkt_pts_time",
        "-show_entries",
        "stream=nb_frames,duration",
        "-of",
        "json",
        video_path,
    ]
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except (subprocess.TimeoutExpired, KeyboardInterrupt):
        proc.kill()
        proc.communicate()
        raise
    if proc.returncode != 0:
        err_msg = stderr.strip()[-2048:] if stderr else "unknown"
        raise RuntimeError(f"FFprobe failed ({proc.returncode}): {err_msg}")

    parsed = json.loads(stdout)
    frames_data = parsed.get("frames", [])
    pts_list: List[float] = []
    for f in frames_data:
        pts_time = f.get("pts_time")
        if pts_time is None:
            pts_time = f.get("pkt_pts_time")
        if pts_time is not None:
            try:
                pts_list.append(float(pts_time))
            except (ValueError, TypeError):
                pass

    frame_count = len(frames_data)
    stream_data = parsed.get("streams", [{}])[0] if parsed.get("streams") else {}
    if frame_count == 0 and "nb_frames" in stream_data:
        try:
            frame_count = int(stream_data["nb_frames"])
        except ValueError:
            pass

    duration = 0.0
    if "duration" in stream_data:
        try:
            duration = float(stream_data["duration"])
        except ValueError:
            pass

    return {
        "frame_count": frame_count,
        "pts": pts_list,
        "duration_seconds": duration,
    }


def compare_paired_clips(clip_before: Dict[str, Any], clip_after: Dict[str, Any]) -> Dict[str, bool]:
    """Compares actual PTS, frame count, and duration between before and after clips."""
    fc_match = clip_before["frame_count"] == clip_after["frame_count"]
    dur_match = math.isclose(
        clip_before["duration_seconds"],
        clip_after["duration_seconds"],
        abs_tol=0.1,
    )
    pts_b = clip_before.get("pts", [])
    pts_a = clip_after.get("pts", [])
    pts_match = len(pts_b) == len(pts_a) and all(
        math.isclose(tb, ta, abs_tol=1e-3) for tb, ta in zip(pts_b, pts_a)
    )
    return {
        "frame_count_match": fc_match,
        "duration_match": dur_match,
        "pts_match": pts_match,
    }


def generate_case_videos(
    before_frames: List[np.ndarray],
    after_frames: List[np.ndarray],
    viewport: Sequence[int],
    work_dir: str,
    ffmpeg_cmd: str = "ffmpeg",
    ffprobe_cmd: str = "ffprobe",
) -> Dict[str, Any]:
    """Renders 7 video artifacts (hard cuts, crossfades, side-by-side, and full-FOV baseline)."""
    if len(viewport) != 4:
        raise ValueError(f"Invalid viewport: {viewport}")
    x_vp, y_vp, w_vp, h_vp = [int(v) for v in viewport]

    # Validate AFTER frames have exact viewport dimensions (no double-cropping!)
    for idx, af in enumerate(after_frames):
        if af.shape[0] != h_vp or af.shape[1] != w_vp:
            raise ValueError(
                f"After frame {idx} dimensions {af.shape[1]}x{af.shape[0]} do not match viewport {w_vp}x{h_vp}"
            )

    # Crop BEFORE frames to match declared viewport
    cropped_before = [crop_before_frame(f, viewport) for f in before_frames]
    cropped_after = after_frames
    full_fov = before_frames

    frames_dir = os.path.join(work_dir, "video_frames")
    os.makedirs(frames_dir, mode=DIR_MODE, exist_ok=True)

    before_paths: List[str] = []
    after_paths: List[str] = []
    full_fov_paths: List[str] = []

    for i in range(len(before_frames)):
        pb = os.path.join(frames_dir, f"before_crop_{i:04d}.png")
        pa = os.path.join(frames_dir, f"after_crop_{i:04d}.png")
        pf = os.path.join(frames_dir, f"full_fov_{i:04d}.png")
        save_rgb_image(pb, cropped_before[i])
        save_rgb_image(pa, cropped_after[i])
        save_rgb_image(pf, full_fov[i])
        before_paths.append(pb)
        after_paths.append(pa)
        full_fov_paths.append(pf)

    concat_dir = os.path.join(work_dir, "concat_scripts")
    os.makedirs(concat_dir, mode=DIR_MODE, exist_ok=True)

    hard_before_txt = os.path.join(concat_dir, "hard_before.txt")
    hard_after_txt = os.path.join(concat_dir, "hard_after.txt")
    hard_full_txt = os.path.join(concat_dir, "hard_full.txt")
    xfade_before_txt = os.path.join(concat_dir, "xfade_before.txt")
    xfade_after_txt = os.path.join(concat_dir, "xfade_after.txt")

    safe_write_bytes(hard_before_txt, build_hardcut_concat_script(before_paths).encode("utf-8"))
    safe_write_bytes(hard_after_txt, build_hardcut_concat_script(after_paths).encode("utf-8"))
    safe_write_bytes(hard_full_txt, build_hardcut_concat_script(full_fov_paths).encode("utf-8"))
    safe_write_bytes(xfade_before_txt, build_crossfade_concat_script(before_paths).encode("utf-8"))
    safe_write_bytes(xfade_after_txt, build_crossfade_concat_script(after_paths).encode("utf-8"))

    clips_dir = os.path.join(work_dir, "videos")
    os.makedirs(clips_dir, mode=DIR_MODE, exist_ok=True)

    # Choose yuv444p if viewport dimensions are odd, else standard yuv420p
    pix_fmt = "yuv444p" if (w_vp % 2 != 0 or h_vp % 2 != 0) else "yuv420p"

    # Full FOV pixel format (may have different dimensions)
    full_w, full_h = full_fov[0].shape[1], full_fov[0].shape[0]
    full_pix_fmt = "yuv444p" if (full_w % 2 != 0 or full_h % 2 != 0) else "yuv420p"

    clip_defs: List[Tuple[str, str, bool, str]] = [
        ("before_hardcut", hard_before_txt, False, pix_fmt),
        ("after_hardcut", hard_after_txt, False, pix_fmt),
        ("full_fov_baseline", hard_full_txt, False, full_pix_fmt),
        ("before_crossfade", xfade_before_txt, True, pix_fmt),
        ("after_crossfade", xfade_after_txt, True, pix_fmt),
    ]

    artifacts: Dict[str, Any] = {}

    for name, concat_file, is_crossfade, fmt in clip_defs:
        out_mp4 = os.path.join(clips_dir, f"{name}.mp4")
        cmd = [
            ffmpeg_cmd,
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            concat_file,
        ]
        if is_crossfade:
            cmd.extend(["-vf", "minterpolate=fps=30:mi_mode=blend:scd=none"])
        cmd.extend([
            "-pix_fmt",
            fmt,
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            out_mp4,
        ])
        elapsed = run_ffmpeg_encode(cmd)
        os.chmod(out_mp4, FILE_MODE)
        probe = probe_video_file(out_mp4, ffprobe_cmd=ffprobe_cmd)
        artifacts[name] = {
            "path": f"videos/{name}.mp4",
            "sha256": compute_file_sha256(out_mp4),
            "pix_fmt": fmt,
            "frame_count": probe["frame_count"],
            "pts": probe["pts"],
            "duration_seconds": probe["duration_seconds"],
            "encode_seconds": elapsed,
        }

    # Side-by-side hard cut
    sbs_hard_mp4 = os.path.join(clips_dir, "sidebyside_hardcut.mp4")
    cmd_sbs_hard = [
        ffmpeg_cmd,
        "-y",
        "-i",
        os.path.join(clips_dir, "before_hardcut.mp4"),
        "-i",
        os.path.join(clips_dir, "after_hardcut.mp4"),
        "-filter_complex",
        "[0:v][1:v]hstack=inputs=2[v]",
        "-map",
        "[v]",
        "-pix_fmt",
        pix_fmt,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        sbs_hard_mp4,
    ]
    elapsed = run_ffmpeg_encode(cmd_sbs_hard)
    os.chmod(sbs_hard_mp4, FILE_MODE)
    probe_sbs_hard = probe_video_file(sbs_hard_mp4, ffprobe_cmd=ffprobe_cmd)
    artifacts["sidebyside_hardcut"] = {
        "path": "videos/sidebyside_hardcut.mp4",
        "sha256": compute_file_sha256(sbs_hard_mp4),
        "pix_fmt": pix_fmt,
        "frame_count": probe_sbs_hard["frame_count"],
        "pts": probe_sbs_hard["pts"],
        "duration_seconds": probe_sbs_hard["duration_seconds"],
        "encode_seconds": elapsed,
    }

    # Side-by-side crossfade
    sbs_xfade_mp4 = os.path.join(clips_dir, "sidebyside_crossfade.mp4")
    cmd_sbs_xfade = [
        ffmpeg_cmd,
        "-y",
        "-i",
        os.path.join(clips_dir, "before_crossfade.mp4"),
        "-i",
        os.path.join(clips_dir, "after_crossfade.mp4"),
        "-filter_complex",
        "[0:v][1:v]hstack=inputs=2[v]",
        "-map",
        "[v]",
        "-pix_fmt",
        pix_fmt,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        sbs_xfade_mp4,
    ]
    elapsed = run_ffmpeg_encode(cmd_sbs_xfade)
    os.chmod(sbs_xfade_mp4, FILE_MODE)
    probe_sbs_xfade = probe_video_file(sbs_xfade_mp4, ffprobe_cmd=ffprobe_cmd)
    artifacts["sidebyside_crossfade"] = {
        "path": "videos/sidebyside_crossfade.mp4",
        "sha256": compute_file_sha256(sbs_xfade_mp4),
        "pix_fmt": pix_fmt,
        "frame_count": probe_sbs_xfade["frame_count"],
        "pts": probe_sbs_xfade["pts"],
        "duration_seconds": probe_sbs_xfade["duration_seconds"],
        "encode_seconds": elapsed,
    }

    # Automatic comparison of before vs after
    artifacts["comparison_hardcut"] = compare_paired_clips(
        artifacts["before_hardcut"], artifacts["after_hardcut"]
    )
    artifacts["comparison_crossfade"] = compare_paired_clips(
        artifacts["before_crossfade"], artifacts["after_crossfade"]
    )

    return artifacts
