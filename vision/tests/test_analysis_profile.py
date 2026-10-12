"""Canonical retained raster contract, independent of the retired analyzer."""

from dataclasses import replace
from unittest.mock import Mock

import cv2
import numpy as np
import pytest

from vision.analysis_profile import (
    ANALYSIS_PROFILE,
    AnalysisProfileError,
    decode_analysis_raster,
    validate_analysis_raster,
)


def test_profile_and_metadata(tmp_path):
    with pytest.raises(TypeError):
        ANALYSIS_PROFILE["max_long_edge"] = 1
    image = tmp_path / "frame.png"
    assert cv2.imwrite(str(image), np.full((100, 200, 3), 100, np.uint8))
    raster = decode_analysis_raster(image)
    assert validate_analysis_raster(raster) is raster
    assert raster.metadata() == {
        "profile": dict(ANALYSIS_PROFILE),
        "original_dimensions": {"width": 200, "height": 100},
        "analysis_dimensions": {"width": 200, "height": 100},
    }
    for changes in [
        {"profile_id": "other"}, {"original_width": 0}, {"original_height": 0},
        {"analysis_width": 201}, {"pixels": raster.pixels.astype(np.float32)},
        {"pixels": raster.pixels[:, :, 0]}, {"pixels": raster.pixels[:, :1, :]},
    ]:
        with pytest.raises(AnalysisProfileError, match="analysis_profile_mismatch"):
            validate_analysis_raster(replace(raster, **changes))
    for value, profile in [(None, ANALYSIS_PROFILE), (raster, {})]:
        with pytest.raises(AnalysisProfileError):
            validate_analysis_raster(value, profile)


def test_decode_errors(tmp_path, monkeypatch):
    with pytest.raises(AnalysisProfileError, match="invalid_image_path"):
        decode_analysis_raster(None)
    with pytest.raises(AnalysisProfileError, match="file_not_found"):
        decode_analysis_raster(tmp_path / "missing")
    image = tmp_path / "frame.png"
    image.write_bytes(b"corrupt")
    with pytest.raises(AnalysisProfileError, match="malformed_image"):
        decode_analysis_raster(image)
    monkeypatch.setattr(cv2, "getNumThreads", lambda: 2)
    with pytest.raises(AnalysisProfileError, match="analysis_profile_mismatch"):
        decode_analysis_raster(image)
    monkeypatch.undo()
    monkeypatch.setattr(cv2, "imread", Mock(side_effect=cv2.error("decode")))
    with pytest.raises(AnalysisProfileError, match="malformed_image"):
        decode_analysis_raster(image)


def test_large_raster_resize_and_failure(tmp_path, monkeypatch):
    image = tmp_path / "frame.png"
    assert cv2.imwrite(str(image), np.full((1000, 2000, 3), 100, np.uint8))
    raster = decode_analysis_raster(image)
    assert raster.pixels.shape == (960, 1920, 3)
    monkeypatch.setattr(cv2, "resize", Mock(side_effect=cv2.error("resize")))
    with pytest.raises(AnalysisProfileError, match="analysis_resize_failed"):
        decode_analysis_raster(image)
