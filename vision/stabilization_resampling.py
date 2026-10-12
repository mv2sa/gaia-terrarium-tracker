"""Exact float64 bilinear viewport resampling for the stabilization renderer.

OpenCV's ``warpAffine`` with ``INTER_LINEAR`` stores the inverse-map coefficients
in a 1/32-pixel fixed-point table. For a small in-plane motion that quantization
shifts the sampled pixel centre enough to move the rounded uint8 result by up to
about six intensity levels, which the independent bilinear verifier flags as a
per-pixel mismatch (it exceeds tolerance 6.0). ``INTER_LINEAR_EXACT`` is not
available for ``warpAffine`` on the pinned OpenCV build.

This module resamples the crop in float64 from the exact
``inverse_matrix @ [viewport_x + x, viewport_y + y, 1]`` source coordinates,
applies four-neighbour bilinear weights to the uint8 RGB source, and rounds to
uint8 exactly once (``floor(value + 0.5)``). That matches the analytic bilinear
reference bit-for-bit instead of quantizing the transform itself.

Only the non-identity render path uses this; an identity matrix keeps the exact
integer crop slice (see ``render_crop``). Sampling walks the output one row at a
time inside ``chunk_rows``-bounded chunks, so the peak scratch stays bounded by
``chunk_rows * viewport_width`` regardless of the frame height and no full-output
coordinate grid is ever materialised. A viewport pixel whose four-neighbour
support leaves the source raises ``geometry_out_of_bounds`` rather than being
clamped or edge-extrapolated.
"""

from __future__ import annotations

import numpy as np

CHUNK_ROWS = 64


def sample_viewport_bilinear(
    source: np.ndarray,
    inverse_matrix: np.ndarray,
    viewport_x: int,
    viewport_y: int,
    viewport_w: int,
    viewport_h: int,
    chunk_rows: int = CHUNK_ROWS,
) -> np.ndarray:
    """Bilinearly resample ``source`` into the viewport using exact float64 coordinates.

    ``inverse_matrix`` maps a reference (viewport) pixel centre at
    ``(viewport_x + x, viewport_y + y)`` to its source pixel centre. The result is
    a C-contiguous ``(viewport_h, viewport_w, 3)`` uint8 array. A viewport pixel
    whose four-neighbour support leaves the source raises ``geometry_out_of_bounds``
    instead of being clipped to an edge value.
    """
    if chunk_rows <= 0:
        raise ValueError("invalid_chunk_rows")
    h_src, w_src = source.shape[:2]
    a = float(inverse_matrix[0, 0])
    b = float(inverse_matrix[0, 1])
    tx = float(inverse_matrix[0, 2])
    c = float(inverse_matrix[1, 0])
    d = float(inverse_matrix[1, 1])
    ty = float(inverse_matrix[1, 2])

    out = np.empty((viewport_h, viewport_w, 3), dtype=np.uint8)
    xs = viewport_x + np.arange(viewport_w, dtype=np.float64)
    for row_start in range(0, viewport_h, chunk_rows):
        row_end = min(row_start + chunk_rows, viewport_h)
        for y in range(row_start, row_end):
            src_y = float(viewport_y + y)
            su = a * xs + b * src_y + tx
            sv = c * xs + d * src_y + ty

            u0 = np.floor(su)
            v0 = np.floor(sv)
            if (
                u0.min() < 0.0
                or v0.min() < 0.0
                or u0.max() > float(w_src - 2)
                or v0.max() > float(h_src - 2)
            ):
                raise ValueError("geometry_out_of_bounds")

            ui = u0.astype(np.intp)
            vi = v0.astype(np.intp)
            fu = (su - u0)[:, None]
            fv = (sv - v0)[:, None]

            c00 = source[vi, ui].astype(np.float64)
            c01 = source[vi, ui + 1].astype(np.float64)
            c10 = source[vi + 1, ui].astype(np.float64)
            c11 = source[vi + 1, ui + 1].astype(np.float64)

            blended = (
                (1.0 - fu) * (1.0 - fv) * c00
                + fu * (1.0 - fv) * c01
                + (1.0 - fu) * fv * c10
                + fu * fv * c11
            )
            out[y] = np.floor(blended + 0.5).astype(np.uint8)

    return out
