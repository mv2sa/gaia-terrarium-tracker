"""Retained timelapse measurements, safe reads and bounded streaming protocol."""

import io
import json
import os
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import cv2
import numpy as np
import pytest

from vision import timelapse_quality as worker
from vision.analysis_profile import AnalysisProfileError, decode_analysis_raster
from vision.timelapse_quality_metrics import focus_variance, measure_raster


def image(tmp_path, pixels=None):
    path = tmp_path / "synthetic.png"
    if pixels is None:
        pixels = np.full((80, 100, 3), 100, dtype=np.uint8)
    assert cv2.imwrite(str(path), pixels)
    return path


def test_flat_image_is_measured_but_out_of_focus(tmp_path):
    result = worker.measure_frame(image(tmp_path))
    assert result == {
        "status": "measured",
        "reason": None,
        "metrics": {
            "brightness_mean": 100.0,
            "condensation_pct": 0.0,
            "detail_score": 0.0,
            "focus_score": 0.0,
            "saturation_mean": 0.0,
            "underexposed_pixel_pct": 0.0,
        },
        "out_of_focus": True,
    }


def test_focus_variance():
    gray = np.full((20, 20), 100, dtype=np.uint8)
    assert focus_variance(gray) == 0.0


def test_brightness_mean_measurements():
    # Mid-gray image has brightness 128.0
    mid_gray = np.full((40, 40, 3), 128, dtype=np.uint8)
    m_mid_gray, _ = measure_raster(mid_gray)
    assert m_mid_gray["brightness_mean"] == 128.0

    # Black image has brightness 0.0
    black = np.zeros((40, 40, 3), dtype=np.uint8)
    m_black, _ = measure_raster(black)
    assert m_black["brightness_mean"] == 0.0


def test_detail_score_and_saturation_mean_measurements():
    # Saturated all-245 pixel image: detail 0.0, saturation 0.0, condensation 100.0
    bright = np.full((50, 50, 3), 245, dtype=np.uint8)
    m_bright, _ = measure_raster(bright)
    assert m_bright["detail_score"] == 0.0
    assert m_bright["saturation_mean"] == 0.0
    assert m_bright["condensation_pct"] == 100.0

    # Synthetic edges image: detail > 0
    edges = np.zeros((50, 50, 3), dtype=np.uint8)
    edges[:, :25] = 255
    m_edges, _ = measure_raster(edges)
    assert m_edges["detail_score"] > 0
    assert m_edges["saturation_mean"] == 0.0

    # Color image: saturation > 0
    color = np.zeros((50, 50, 3), dtype=np.uint8)
    color[:, :, 0] = 255
    m_color, _ = measure_raster(color)
    assert m_color["saturation_mean"] > 0
    assert m_color["detail_score"] == 0.0


@pytest.mark.parametrize("raw,blur", [(24.99999, True), (25.0, False), (25.00001, False)])
def test_raw_focus_threshold_not_rounded_metric(monkeypatch, raw, blur):
    class MockLap:
        def var(self):
            return raw

        def __abs__(self):
            return self

        def mean(self):
            return 1.0

    laplacian = Mock(return_value=MockLap())
    monkeypatch.setattr(cv2, "Laplacian", laplacian)
    metrics, out_of_focus = measure_raster(np.full((10, 10, 3), 40, dtype=np.uint8))
    assert metrics["focus_score"] == 25.0
    assert metrics["detail_score"] == 1.0
    assert out_of_focus is blur
    assert laplacian.call_args.args[1] == cv2.CV_64F


@pytest.mark.parametrize("dark_count,expected", [(349999, 34.9999), (350000, 35.0)])
def test_dark_threshold_pixels_below_40_and_four_decimals(dark_count, expected):
    pixels = np.full((1000, 1000, 3), 40, dtype=np.uint8)
    pixels.reshape(-1, 3)[:dark_count] = 39
    metrics, _ = measure_raster(pixels)
    assert metrics["underexposed_pixel_pct"] == expected


@pytest.mark.parametrize("bright_count,expected", [(249999, 24.9999), (250000, 25.0)])
def test_condensation_threshold_pixels_at_or_above_245_and_four_decimals(bright_count, expected):
    pixels = np.full((1000, 1000, 3), 40, dtype=np.uint8)
    pixels.reshape(-1, 3)[:bright_count] = 245
    metrics, _ = measure_raster(pixels)
    assert metrics["condensation_pct"] == expected


def test_localized_corner_condensation_and_small_dimension_fallback():
    # Corner condensation weighted up to 2.5x
    pixels = np.full((100, 100, 3), 40, dtype=np.uint8)
    # Bottom-left corner (bottom 25%, left 25%) -> 25x25 = 625 pixels
    # Set all of bottom-left corner to 245 -> corner is 100% bright, whole is 6.25%
    pixels[75:, :25] = 245
    metrics, _ = measure_raster(pixels)
    # corners = 100%, clamped to 100.0%
    assert metrics["condensation_pct"] == 100.0

    # Half of corner bright -> 50% * 2.5 = 125 -> clamped to 100.0%
    # 10% of corner bright -> 10% * 2.5 = 25.0%
    pixels2 = np.full((100, 100, 3), 40, dtype=np.uint8)
    pixels2[75:, :2] = 245  # 25 rows * 2 cols = 50 of 625 pixels = 8% of corner -> 8% * 2.5 = 20.0%
    metrics2, _ = measure_raster(pixels2)
    assert metrics2["condensation_pct"] == 20.0

    # Small dimension fallback when h < 4 or w < 4
    tiny_h = np.full((3, 10, 3), 245, dtype=np.uint8)
    m_tiny_h, _ = measure_raster(tiny_h)
    assert m_tiny_h["condensation_pct"] == 100.0

    tiny_w = np.full((10, 3, 3), 245, dtype=np.uint8)
    m_tiny_w, _ = measure_raster(tiny_w)
    assert m_tiny_w["condensation_pct"] == 100.0


@pytest.mark.parametrize("shape,expected", [((100, 80, 3), (100, 80, 3)),
                                           ((2160, 3840, 3), (1080, 1920, 3))])
def test_canonical_single_decode_bounded_no_enlargement(tmp_path, monkeypatch, shape, expected):
    path = image(tmp_path, np.full(shape, 100, dtype=np.uint8))
    imread = Mock(wraps=cv2.imread)
    resize = Mock(wraps=cv2.resize)
    monkeypatch.setattr(cv2, "imread", imread)
    monkeypatch.setattr(cv2, "resize", resize)
    rasters = []

    def decode(filename):
        raster = decode_analysis_raster(filename)
        rasters.append(raster)
        return raster

    assert worker.measure_frame(path, decode=decode)["status"] == "measured"
    assert rasters[0].pixels.shape == expected
    assert imread.call_count == 1
    assert cv2.getNumThreads() == 1
    if shape == expected:
        resize.assert_not_called()
    else:
        assert resize.call_args.kwargs["interpolation"] == cv2.INTER_AREA


def test_unavailable_files_symlinks_parents_and_nonregular(tmp_path):
    good = image(tmp_path)
    link = tmp_path / "link.png"
    link.symlink_to(good)
    linked_dir = tmp_path / "linked-dir"
    linked_dir.symlink_to(tmp_path, target_is_directory=True)
    corrupt = tmp_path / "corrupt.png"
    corrupt.write_bytes(b"not an image")
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    for path in [tmp_path / "missing", link, linked_dir / good.name, tmp_path, "relative", "/",
                 fifo, str(tmp_path / ".." / "escape"), "bad\x00path"]:
        result = worker.measure_frame(path)
        assert result["status"] == "unavailable"
        assert result["metrics"] is None
        assert str(tmp_path) not in json.dumps(result)
    assert worker.measure_frame(corrupt)["reason"] == "decode_unavailable"


def test_changed_frame_and_decode_error_are_unavailable(tmp_path):
    path = image(tmp_path)

    def changing_decode(filename):
        raster = decode_analysis_raster(filename)
        with path.open("ab") as destination:
            destination.write(b"changed")
        return raster

    assert worker.measure_frame(path, decode=changing_decode)["reason"] == "file_changed"
    failing = Mock(side_effect=AnalysisProfileError("private/path"))
    assert worker.measure_frame(path, decode=failing)["reason"] == "decode_unavailable"


def test_replaced_path_while_descriptor_is_held_is_unavailable(tmp_path):
    path = image(tmp_path)

    def replacing_decode(filename):
        raster = decode_analysis_raster(filename)
        path.rename(tmp_path / "old.png")
        path.write_bytes(b"new identity")
        return raster

    assert worker.measure_frame(path, decode=replacing_decode)["reason"] == "file_changed"


def test_expected_descriptor_identity_rejects_restored_path_aba(tmp_path, monkeypatch):
    original = image(tmp_path)
    expected = worker._identity(os.stat(original))
    replacement = tmp_path / "replacement.png"
    assert cv2.imwrite(str(replacement), np.full((80, 100, 3), 120, dtype=np.uint8))
    real_open = worker._open_frame
    monkeypatch.setattr(worker, "_open_frame", lambda _path: real_open(replacement))
    decode = Mock()
    result = worker.measure_frame(original, decode=decode, expected_identity=expected)
    assert result["reason"] == "file_changed"
    decode.assert_not_called()
    assert worker._identity(os.stat(original)) == expected


def test_jsonl_flushes_each_response_and_never_emits_private_paths(tmp_path):
    path = image(tmp_path)
    source = io.BytesIO((json.dumps({"id": "1", "path": str(path)}) + "\n" +
                         json.dumps({"id": "2", "path": str(tmp_path / "missing")}) + "\n").encode())
    destination = Mock(wraps=io.StringIO())
    assert worker.serve(source, destination) == 0
    assert destination.flush.call_count == 2
    responses = [json.loads(call.args[0]) for call in destination.write.call_args_list]
    assert [entry["id"] for entry in responses] == ["1", "2"]
    assert [entry["status"] for entry in responses] == ["measured", "unavailable"]
    assert str(tmp_path) not in json.dumps(responses)


@pytest.mark.parametrize("line", [b"{\n", b"\xff\n", b"{}", b"[]\n", b"{}\n",
                                  b'x' * 16385 + b'\n',
                                  b'{"id":1,"path":"/x"}\n',
                                  b'{"id":"","path":"/x"}\n',
                                  b'{"id":"1","path":null}\n',
                                  b'{"id":"1","path":""}\n',
                                  b'{"id":"1","path":"/x","extra":1}\n',
                                  b'{"id":"1","path":"/x","expected_identity":1}\n',
                                  b'{"id":"1","path":"/x","expected_identity":"1:2:3"}\n'])
def test_invalid_protocol_fails_without_output(line):
    destination = io.StringIO()
    assert worker.serve(io.BytesIO(line), destination) == 2
    assert destination.getvalue() == ""


def test_legacy_and_bound_identity_requests_are_supported(tmp_path):
    path = image(tmp_path)
    identity = ":".join(str(value) for value in worker._identity(os.stat(path)))
    source = io.BytesIO((json.dumps({"id": "legacy", "path": str(path)}) + "\n" +
                         json.dumps({"id": "bound", "path": str(path), "expected_identity": identity}) + "\n").encode())
    destination = Mock(wraps=io.StringIO())
    assert worker.serve(source, destination) == 0
    responses = [json.loads(call.args[0]) for call in destination.write.call_args_list]
    assert [response["status"] for response in responses] == ["measured", "measured"]


def test_module_entrypoint_exits_with_protocol_status(monkeypatch):
    monkeypatch.delitem(sys.modules, "vision.timelapse_quality")
    monkeypatch.setattr(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(b"{}\n")))
    monkeypatch.setattr(sys, "stdout", io.StringIO())
    with pytest.raises(SystemExit) as exit_info:
        runpy.run_module("vision.timelapse_quality", run_name="__main__")
    assert exit_info.value.code == 2
