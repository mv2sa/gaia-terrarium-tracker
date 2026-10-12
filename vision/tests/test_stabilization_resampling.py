"""Tests for exact float64 bilinear viewport resampling.

The expected values are produced by an independent scalar bilinear oracle written
here, not by importing production resampling math. The two regression receipts
are observed v4 admission matrices/viewports rendered from the frozen v4 fixture
source, checked with the independent render verifier.
"""

from __future__ import annotations

import math
import tracemalloc
from typing import Any

import numpy as np
import pytest

from vision.stabilization_geometry import IDENTITY_MATRIX, render_crop
from vision.stabilization_resampling import CHUNK_ROWS, sample_viewport_bilinear
from vision.tests.stabilization_admission_v4_fixtures import generate_admission_v4_case
from vision.tests.stabilization_verifier import _verify_resampled_frame


def _inv_similarity(angle_deg: float, tx: float, ty: float, scale: float = 1.0) -> np.ndarray:
    """Reference-pixel -> source-pixel similarity with rotation, scale and translation."""
    rad = math.radians(angle_deg)
    cos_t = math.cos(rad) * scale
    sin_t = math.sin(rad) * scale
    return np.array(
        [[cos_t, -sin_t, tx], [sin_t, cos_t, ty], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )


def _scalar_pixel(source: np.ndarray, u: float, v: float) -> list[int]:
    """Independent scalar bilinear of one RGB pixel; integer coords are pixel centres."""
    u0 = math.floor(u)
    v0 = math.floor(v)
    fu = u - u0
    fv = v - v0
    out: list[int] = []
    for ch in range(3):
        value = (
            (1.0 - fu) * (1.0 - fv) * float(source[v0, u0, ch])
            + fu * (1.0 - fv) * float(source[v0, u0 + 1, ch])
            + (1.0 - fu) * fv * float(source[v0 + 1, u0, ch])
            + fu * fv * float(source[v0 + 1, u0 + 1, ch])
        )
        out.append(int(math.floor(value + 0.5)))
    return out


def _oracle_crop(source: np.ndarray, inverse_matrix: np.ndarray, viewport: Any) -> np.ndarray:
    """Independent per-pixel bilinear crop used as the expected render."""
    vx, vy, vw, vh = (int(v) for v in viewport)
    expected = np.empty((vh, vw, 3), dtype=np.uint8)
    for y in range(vh):
        for x in range(vw):
            ref_x = float(vx + x)
            ref_y = float(vy + y)
            u = inverse_matrix[0, 0] * ref_x + inverse_matrix[0, 1] * ref_y + inverse_matrix[0, 2]
            v = inverse_matrix[1, 0] * ref_x + inverse_matrix[1, 1] * ref_y + inverse_matrix[1, 2]
            expected[y, x] = _scalar_pixel(source, u, v)
    return expected


def _pattern(height: int, width: int) -> np.ndarray:
    """Deterministic RGB test raster with per-channel ramps and a high-contrast channel."""
    yy, xx = np.indices((height, width))
    src = np.empty((height, width, 3), dtype=np.uint8)
    src[..., 0] = (xx * 5) % 256
    src[..., 1] = (yy * 7) % 256
    src[..., 2] = (((xx + 2 * yy) % 3) * 127).astype(np.uint8)
    return src


def test_scalar_oracle_matches_channel_high_contrast():
    source = _pattern(40, 52)
    inverse = _inv_similarity(1.0, 1.3, -0.7)
    viewport = [6, 5, 38, 28]

    got = sample_viewport_bilinear(source, inverse, *viewport)
    expected = _oracle_crop(source, inverse, viewport)

    assert got.dtype == np.uint8
    assert got.shape == (28, 38, 3)
    assert got.flags["C_CONTIGUOUS"]
    assert np.array_equal(got, expected)


def test_analytic_float_ramp_odd_portrait_matches_oracle():
    source = _pattern(203, 101)  # odd portrait raster
    inverse = _inv_similarity(0.5, 0.6, 0.4)
    viewport = [10, 20, 80, 160]

    got = sample_viewport_bilinear(source, inverse, *viewport)
    expected = _oracle_crop(source, inverse, viewport)

    assert got.shape == (160, 80, 3)
    assert np.array_equal(got, expected)


def test_native_4k_rgb_region_matches_oracle():
    source = _pattern(2160, 3840)  # native 4K RGB raster
    inverse = _inv_similarity(0.0, 0.5, 0.25)
    viewport = [10, 10, 32, 24]

    got = sample_viewport_bilinear(source, inverse, *viewport)
    expected = _oracle_crop(source, inverse, viewport)

    assert got.shape == (24, 32, 3)
    assert got.dtype == np.uint8
    assert np.array_equal(got, expected)


def test_identity_render_crop_is_byte_exact_slice():
    source = _pattern(60, 70)
    viewport = [5, 6, 40, 30]

    out = render_crop(source, IDENTITY_MATRIX, viewport)
    expected = source[6 : 6 + 30, 5 : 5 + 40]

    assert np.array_equal(out, expected)
    assert out is not expected
    out[0, 0, 0] = 255
    assert expected[0, 0, 0] != 255


def test_support_outside_halo_raises_geometry_out_of_bounds():
    source = _pattern(20, 20)

    # Source coordinates pushed past the far edge and past the near edge both fail closed.
    for tx in (50.0, -50.0):
        inverse = _inv_similarity(0.0, tx, 0.0)
        with pytest.raises(ValueError, match="geometry_out_of_bounds"):
            sample_viewport_bilinear(source, inverse, 0, 0, 8, 8)

    # render_crop keeps its own corner validation error for the same bad transform.
    matrix = np.linalg.inv(_inv_similarity(0.0, 50.0, 0.0))
    with pytest.raises(ValueError, match="geometry_out_of_bounds"):
        render_crop(source, matrix, [0, 0, 20, 20])


def test_chunk_boundary_equivalence():
    source = _pattern(90, 70)
    inverse = _inv_similarity(0.8, 0.9, -0.5)
    viewport = [7, 9, 60, 55]  # height 55 is not a multiple of the chunk sizes

    base = sample_viewport_bilinear(source, inverse, *viewport, chunk_rows=CHUNK_ROWS)
    for chunk_rows in (1, 2, 7, 13, 54, 55, 128):
        got = sample_viewport_bilinear(source, inverse, *viewport, chunk_rows=chunk_rows)
        assert np.array_equal(got, base), chunk_rows


def test_peak_scratch_bounded_for_large_viewport():
    source = _pattern(2160, 3840)
    inverse = _inv_similarity(0.0, 0.5, 0.25)
    viewport = [10, 10, 3800, 2100]
    full_grid_bytes = viewport[2] * viewport[3] * 8  # one float64 coordinate plane

    tracemalloc.start()
    out = sample_viewport_bilinear(source, inverse, *viewport, chunk_rows=CHUNK_ROWS)
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    assert out.shape == (2100, 3800, 3)
    assert peak < 48 * 2**20
    assert peak < full_grid_bytes

    # The wide per-row scratch must still match the independent scalar oracle.
    rng = np.random.default_rng(7)
    for _ in range(200):
        x = int(rng.integers(0, viewport[2]))
        y = int(rng.integers(0, viewport[3]))
        ref_x = float(viewport[0] + x)
        ref_y = float(viewport[1] + y)
        u = inverse[0, 0] * ref_x + inverse[0, 1] * ref_y + inverse[0, 2]
        v = inverse[1, 0] * ref_x + inverse[1, 1] * ref_y + inverse[1, 2]
        assert list(out[y, x]) == _scalar_pixel(source, u, v)


_OBSERVED_V4_RECEIPTS = [
    pytest.param(
        {
            "case": "admission_v4_align_portrait_tiles_720x1280",
            "frame": 2,
            "viewport": [10, 17, 700, 1246],
            "matrix": [
                [0.9987171349529768, -0.0020929830869790096, 3.3129086128271865],
                [0.0020929830869790113, 0.9987171349529768, -2.081411176182087],
                [0.0, 0.0, 1.0],
            ],
            "pixel": [634, 224],
            "channel": 1,
            "value": 234,
        },
        id="portrait_tiles_frame2_green",
    ),
    pytest.param(
        {
            "case": "admission_v4_align_camera_local_foreground",
            "frame": 6,
            "viewport": [14, 8, 1251, 704],
            "matrix": [
                [0.9980987210873171, 0.00493708476480548, -5.254802719230497],
                [-0.00493708476480548, 0.9980987210873171, 6.4999743986547855],
                [0.0, 0.0, 1.0],
            ],
            "pixel": [989, 259],
            "channel": 0,
            "value": 220,
        },
        id="camera_local_frame6_red",
    ),
]


@pytest.mark.parametrize("receipt", _OBSERVED_V4_RECEIPTS)
def test_observed_v4_positive_render_regression(receipt: dict[str, Any]):
    case = generate_admission_v4_case(receipt["case"])
    frame = case["frames"][receipt["frame"]]
    matrix = np.array(receipt["matrix"], dtype=np.float64)
    vx, vy, vw, vh = receipt["viewport"]

    out = render_crop(frame, matrix, receipt["viewport"])

    px, py = receipt["pixel"]
    assert int(out[py, px, receipt["channel"]]) == receipt["value"]

    invalid, mismatches, max_diff = _verify_resampled_frame(
        matrix, frame, out, vx, vy, vw, vh, frame.shape[1], frame.shape[0], 64
    )
    assert invalid == 0
    assert mismatches == 0
    assert max_diff <= 6.0
@pytest.mark.parametrize("chunk_rows", [-1, 0])
def test_nonpositive_chunk_size_fails_before_allocating_output(chunk_rows):
    source = np.full((8, 8, 3), 128, np.uint8)
    with pytest.raises(ValueError, match="invalid_chunk_rows"):
        sample_viewport_bilinear(source, np.eye(3), 1, 1, 2, 2, chunk_rows=chunk_rows)
