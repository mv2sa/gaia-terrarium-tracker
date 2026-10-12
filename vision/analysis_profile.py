"""One bounded, versioned raster shared by every classical analysis stage."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, Mapping

import cv2
import numpy as np

ANALYSIS_PROFILE_ID = "bounded-inter-area-1920-v1"
ANALYSIS_PROFILE_VERSION = 1
ANALYSIS_LONG_EDGE = 1920
ANALYSIS_PROFILE = MappingProxyType(
    {
        "id": ANALYSIS_PROFILE_ID,
        "version": ANALYSIS_PROFILE_VERSION,
        "max_long_edge": ANALYSIS_LONG_EDGE,
        "resize_interpolation": "INTER_AREA",
        "opencv_threads": 1,
    }
)


class AnalysisProfileError(ValueError):
    """Raised when an image cannot satisfy the immutable analysis profile."""


@dataclass(frozen=True)
class AnalysisRaster:
    """A decoded image reduced to the canonical bounded analysis representation."""

    path: Path
    pixels: np.ndarray
    original_width: int
    original_height: int
    analysis_width: int
    analysis_height: int
    profile_id: str = ANALYSIS_PROFILE_ID

    def metadata(self) -> dict[str, Any]:
        """Return JSON-safe immutable-profile and dimension metadata."""
        return {
            "profile": dict(ANALYSIS_PROFILE),
            "original_dimensions": {
                "width": self.original_width,
                "height": self.original_height,
            },
            "analysis_dimensions": {
                "width": self.analysis_width,
                "height": self.analysis_height,
            },
        }


def _analysis_dimensions(width: int, height: int) -> tuple[int, int]:
    long_edge = max(width, height)
    if long_edge <= ANALYSIS_LONG_EDGE:
        return width, height
    scale = ANALYSIS_LONG_EDGE / long_edge
    return max(1, round(width * scale)), max(1, round(height * scale))


def validate_analysis_raster(
    raster: AnalysisRaster,
    profile: Mapping[str, Any] = ANALYSIS_PROFILE,
) -> AnalysisRaster:
    """Fail closed when pixels, dimensions, or profile differ from the contract."""
    if not isinstance(raster, AnalysisRaster) or dict(profile) != dict(ANALYSIS_PROFILE):
        raise AnalysisProfileError("analysis_profile_mismatch")
    expected = _analysis_dimensions(raster.original_width, raster.original_height)
    if (
        raster.profile_id != ANALYSIS_PROFILE_ID
        or raster.original_width < 1
        or raster.original_height < 1
        or (raster.analysis_width, raster.analysis_height) != expected
        or raster.pixels.dtype != np.uint8
        or raster.pixels.ndim != 3
        or raster.pixels.shape != (raster.analysis_height, raster.analysis_width, 3)
        or max(raster.analysis_width, raster.analysis_height) > ANALYSIS_LONG_EDGE
    ):
        raise AnalysisProfileError("analysis_profile_mismatch")
    return raster


def decode_analysis_raster(image_path: str | Path) -> AnalysisRaster:
    """Decode once, derive one INTER_AREA raster, and release the original decode."""
    try:
        path = Path(image_path)
    except TypeError as error:
        raise AnalysisProfileError("invalid_image_path") from error
    if not path.is_file():
        raise AnalysisProfileError("file_not_found")
    cv2.setNumThreads(ANALYSIS_PROFILE["opencv_threads"])
    if cv2.getNumThreads() != ANALYSIS_PROFILE["opencv_threads"]:
        raise AnalysisProfileError("analysis_profile_mismatch")
    try:
        decoded = cv2.imread(str(path), cv2.IMREAD_COLOR)
    except cv2.error as error:
        raise AnalysisProfileError("malformed_image") from error
    if decoded is None or decoded.size == 0 or decoded.ndim != 3 or decoded.shape[2] != 3:
        raise AnalysisProfileError("malformed_image")
    original_height, original_width = decoded.shape[:2]
    analysis_width, analysis_height = _analysis_dimensions(original_width, original_height)
    if (analysis_width, analysis_height) == (original_width, original_height):
        pixels = decoded
    else:
        try:
            pixels = cv2.resize(
                decoded,
                (analysis_width, analysis_height),
                interpolation=cv2.INTER_AREA,
            )
        except cv2.error as error:
            raise AnalysisProfileError("analysis_resize_failed") from error
        finally:
            del decoded
    raster = AnalysisRaster(
        path=path,
        pixels=pixels,
        original_width=original_width,
        original_height=original_height,
        analysis_width=analysis_width,
        analysis_height=analysis_height,
    )
    return validate_analysis_raster(raster)
