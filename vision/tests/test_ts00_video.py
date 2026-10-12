"""Tests for ts00_video: video encoding, concat scripts, probing, color space, and clips."""

from __future__ import annotations

import json
import subprocess
import sys
from unittest.mock import Mock, patch

import numpy as np
import pytest

from scripts.ts00_io import safe_write_bytes
from scripts.ts00_video import (
    build_crossfade_concat_script,
    build_hardcut_concat_script,
    compare_paired_clips,
    crop_before_frame,
    generate_case_videos,
    get_tool_version,
    load_rgb_image,
    probe_video_file,
    quote_ffmpeg_concat_path,
    run_ffmpeg_encode,
    save_rgb_image,
)


def make_dummy_rgb_frames(count: int = 3, h: int = 64, w: int = 64) -> list[np.ndarray]:
    """Generates synthetic RGB frames with distinctive color and corner markings."""
    frames = []
    for i in range(count):
        img = np.zeros((h, w, 3), dtype=np.uint8)
        img[:, :, 0] = 50 + i * 10
        img[:, :, 1] = 100 + i * 5
        img[:, :, 2] = 150
        img[5 + i * 2 : 25 + i * 2, 5 + i * 2 : 25 + i * 2] = [220, 180, 40]
        frames.append(img)
    return frames


def test_quote_ffmpeg_concat_path():
    p = "/tmp/dir with space/and 'single' quote/f.png"
    q = quote_ffmpeg_concat_path(p)
    assert q.startswith("'") and q.endswith("'")
    assert "'\\''single'\\''" in q


def test_build_concat_scripts():
    assert build_hardcut_concat_script([]) == ""
    assert build_crossfade_concat_script([]) == ""

    single = ["/a/f1.png"]
    hc1 = build_hardcut_concat_script(single, duration=1.0)
    xf1 = build_crossfade_concat_script(single, duration=1.0)
    assert "duration 1.000000" in hc1
    assert hc1 == xf1

    multi = ["/a/f1.png", "/a/f2.png"]
    hc_multi = build_hardcut_concat_script(multi, duration=0.5)
    xf_multi = build_crossfade_concat_script(multi, duration=0.5)
    assert "duration 0.500000" in hc_multi
    assert "duration 0.350000" in xf_multi
    assert "duration 0.150000" in xf_multi


def test_save_and_load_rgb_image(tmp_path):
    with pytest.raises(ValueError, match="Invalid RGB image"):
        save_rgb_image(str(tmp_path / "bad.png"), np.zeros((10, 10), dtype=np.uint8))

    img_rgb = np.zeros((20, 20, 3), dtype=np.uint8)
    img_rgb[:, :, 0] = 255
    p = str(tmp_path / "red.png")
    save_rgb_image(p, img_rgb)

    with patch("cv2.imencode", return_value=(False, None)):
        with pytest.raises(ValueError, match="Failed to encode image"):
            save_rgb_image(str(tmp_path / "fail.png"), img_rgb)

    loaded = load_rgb_image(p)
    assert np.array_equal(loaded, img_rgb)

    corrupt_file = tmp_path / "corrupt.png"
    safe_write_bytes(str(corrupt_file), b"not an image")
    with pytest.raises(ValueError, match="Failed to decode image"):
        load_rgb_image(str(corrupt_file))


def test_crop_before_frame():
    img = np.zeros((100, 100, 3), dtype=np.uint8)

    with pytest.raises(ValueError, match="Invalid viewport format"):
        crop_before_frame(img, [0, 0, 10])

    for bad_bounds in [
        [-5, 0, 50, 50],
        [0, -5, 50, 50],
        [0, 0, 0, 50],
        [0, 0, 50, 0],
        [0, 0, 150, 50],
        [0, 0, 50, 150],
    ]:
        with pytest.raises(ValueError, match="exceeds frame bounds"):
            crop_before_frame(img, bad_bounds)

    cropped = crop_before_frame(img, [10, 10, 40, 30])
    assert cropped.shape == (30, 40, 3)


def test_get_tool_version():
    ver = get_tool_version([sys.executable, "--version"])
    assert "Python" in ver
    fail_ver = get_tool_version(["__nonexistent_tool_xyz__"])
    assert "unavailable" in fail_ver


def test_run_ffmpeg_encode():
    dur = run_ffmpeg_encode([sys.executable, "-c", "import sys; sys.exit(0)"])
    assert dur >= 0.0

    # Returncode != 0 with stderr
    with pytest.raises(RuntimeError, match="FFmpeg encode failed \\(1\\): encode error"):
        run_ffmpeg_encode([
            sys.executable,
            "-c",
            "import sys; sys.stderr.write('encode error'); sys.exit(1)",
        ])

    # Returncode != 0 without stderr
    with pytest.raises(RuntimeError, match="FFmpeg encode failed \\(2\\): unknown"):
        run_ffmpeg_encode([
            sys.executable,
            "-c",
            "import sys; sys.exit(2)",
        ])

    # Timeout
    mock_proc = Mock()
    mock_proc.communicate.side_effect = [
        subprocess.TimeoutExpired(cmd="test", timeout=1.0),
        ("", ""),
    ]
    with patch("subprocess.Popen", return_value=mock_proc):
        with pytest.raises(subprocess.TimeoutExpired):
            run_ffmpeg_encode(["dummy"], timeout=1.0)


def test_probe_video_file():
    with pytest.raises(RuntimeError, match="FFprobe failed"):
        probe_video_file("dummy.mp4", ffprobe_cmd="false")

    # Error without stderr
    mock_err_proc = Mock(returncode=1)
    mock_err_proc.communicate.return_value = ("", "")
    with patch("subprocess.Popen", return_value=mock_err_proc):
        with pytest.raises(RuntimeError, match="FFprobe failed \\(1\\): unknown"):
            probe_video_file("dummy.mp4")

    # Timeout
    mock_proc = Mock()
    mock_proc.communicate.side_effect = [
        subprocess.TimeoutExpired(cmd="probe", timeout=1.0),
        ("", ""),
    ]
    with patch("subprocess.Popen", return_value=mock_proc):
        with pytest.raises(subprocess.TimeoutExpired):
            probe_video_file("dummy.mp4")

    # Frames data parsing
    mock_out = json.dumps({
        "frames": [
            {"pts_time": "0.000000"},
            {"pkt_pts_time": "0.500000"},
            {"pts_time": None, "pkt_pts_time": None},
            {"pts_time": "not_a_float"},
        ],
        "streams": [{"duration": "1.000000", "nb_frames": "2"}],
    })
    mock_ok_proc = Mock(returncode=0)
    mock_ok_proc.communicate.return_value = (mock_out, "")
    with patch("subprocess.Popen", return_value=mock_ok_proc):
        res = probe_video_file("dummy.mp4")
        assert res["frame_count"] == 4
        assert res["pts"] == [0.0, 0.5]
        assert res["duration_seconds"] == 1.0

    # Fallback to streams nb_frames and duration
    mock_out_stream = json.dumps({
        "frames": [],
        "streams": [{"nb_frames": "10", "duration": "invalid_num"}],
    })
    mock_stream_proc = Mock(returncode=0)
    mock_stream_proc.communicate.return_value = (mock_out_stream, "")
    with patch("subprocess.Popen", return_value=mock_stream_proc):
        res2 = probe_video_file("dummy.mp4")
        assert res2["frame_count"] == 10
        assert res2["duration_seconds"] == 0.0

    # Streams with invalid nb_frames
    mock_out_empty = json.dumps({
        "frames": [],
        "streams": [{"nb_frames": "not_int"}],
    })
    mock_empty_proc = Mock(returncode=0)
    mock_empty_proc.communicate.return_value = (mock_out_empty, "")
    with patch("subprocess.Popen", return_value=mock_empty_proc):
        res3 = probe_video_file("dummy.mp4")
        assert res3["frame_count"] == 0
        assert res3["duration_seconds"] == 0.0


def test_compare_paired_clips():
    c_b = {"frame_count": 5, "duration_seconds": 2.5, "pts": [0.0, 0.5, 1.0]}
    c_a = {"frame_count": 5, "duration_seconds": 2.51, "pts": [0.0, 0.5, 1.0]}
    comp = compare_paired_clips(c_b, c_a)
    assert comp["frame_count_match"] is True
    assert comp["duration_match"] is True
    assert comp["pts_match"] is True

    c_diff = {"frame_count": 6, "duration_seconds": 3.5, "pts": [0.0, 1.0]}
    comp_diff = compare_paired_clips(c_b, c_diff)
    assert comp_diff["frame_count_match"] is False
    assert comp_diff["duration_match"] is False
    assert comp_diff["pts_match"] is False


def test_generate_case_videos_dimensions_and_pixel_formats(tmp_path):
    with pytest.raises(ValueError, match="Invalid viewport"):
        generate_case_videos([], [], [0, 0], str(tmp_path))

    frames_odd = make_dummy_rgb_frames(2, 65, 65)

    bad_after = [np.zeros((60, 60, 3), dtype=np.uint8) for _ in frames_odd]
    with pytest.raises(ValueError, match="do not match viewport"):
        generate_case_videos(frames_odd, bad_after, [0, 0, 65, 65], str(tmp_path / "odd_w"))

    # Odd dimensions triggers yuv444p
    artifacts_odd = generate_case_videos(
        frames_odd, frames_odd, [0, 0, 65, 65], str(tmp_path / "odd_w")
    )
    assert artifacts_odd["before_hardcut"]["pix_fmt"] == "yuv444p"
    assert artifacts_odd["full_fov_baseline"]["pix_fmt"] == "yuv444p"
    assert artifacts_odd["comparison_hardcut"]["frame_count_match"] is True

    # Even dimensions triggers yuv420p
    frames_even = make_dummy_rgb_frames(2, 64, 64)
    artifacts_even = generate_case_videos(
        frames_even, frames_even, [0, 0, 64, 64], str(tmp_path / "even_w")
    )
    assert artifacts_even["before_hardcut"]["pix_fmt"] == "yuv420p"
    assert artifacts_even["full_fov_baseline"]["pix_fmt"] == "yuv420p"

    # Even full-fov with odd viewport
    frames_mix = make_dummy_rgb_frames(2, 64, 64)
    after_odd_vp = [np.zeros((61, 61, 3), dtype=np.uint8) for _ in frames_mix]
    artifacts_mix = generate_case_videos(
        frames_mix, after_odd_vp, [1, 1, 61, 61], str(tmp_path / "mix_w")
    )
    assert artifacts_mix["before_hardcut"]["pix_fmt"] == "yuv444p"
    assert artifacts_mix["full_fov_baseline"]["pix_fmt"] == "yuv420p"
