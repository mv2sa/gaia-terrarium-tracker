"""Pure test helpers for stabilization worker protocol tests.

These helpers build staged fixtures and explicit, valid nonidentity plans for protocol unit
tests. They contain no production profile overrides and no arbitrary metrics: the plan mirrors a
known source translation so the worker proceeds to its real grant/render/write stages.
"""

from __future__ import annotations

import hashlib
import io
import os

import numpy as np
from PIL import Image


def make_jpeg_bytes(img: np.ndarray, quality: int = 95) -> bytes:
    pil_img = Image.fromarray(img)
    bio = io.BytesIO()
    pil_img.save(bio, format="JPEG", quality=quality)
    return bio.getvalue()


def setup_stage_dir(tmp_path, frames: list[np.ndarray]) -> tuple[str, list[dict], str]:
    stg_dir = tmp_path / "staged"
    stg_dir.mkdir(mode=0o700, exist_ok=True)
    os.chmod(str(stg_dir), 0o700)

    frame_entries = []
    for i, img in enumerate(frames):
        rel_name = f"{i}.jpg"
        p = stg_dir / rel_name
        data = make_jpeg_bytes(img)
        p.write_bytes(data)
        os.chmod(str(p), 0o600)
        st = os.stat(str(p))
        h = hashlib.sha256(data).hexdigest()
        mtime_ms = st.st_mtime_ns / 1_000_000
        ctime_ms = st.st_ctime_ns / 1_000_000
        identity = f"{st.st_dev}:{st.st_ino}:{st.st_size}:{mtime_ms}:{ctime_ms}"
        frame_entries.append({
            "index": i,
            "relativeName": rel_name,
            "size": len(data),
            "sha256": h,
            "identity": identity,
        })

    derived_dir = tmp_path / "derived"
    derived_dir.mkdir(mode=0o700, exist_ok=True)
    os.chmod(str(derived_dir), 0o700)

    return str(stg_dir), frame_entries, str(derived_dir)


def make_valid_nonidentity_plan(
    frame_count: int,
    raster_w: int,
    raster_h: int,
    tx: float = 1.0,
    ty: float = 0.5,
) -> dict:
    """Build an explicitly valid nonidentity plan for protocol unit tests.

    The last frame's matrix is the inverse of the applied source translation (``tx``, ``ty``),
    so it is nonidentity while remaining a valid similarity. The viewport is centered, even,
    and retains >=90% of the raster. All frames render to the same canvas dimensions.
    """
    identity = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    correction = [[1.0, 0.0, -tx], [0.0, 1.0, -ty], [0.0, 0.0, 1.0]]
    matrices = [[row[:] for row in identity] for _ in range(frame_count)]
    matrices[-1] = [row[:] for row in correction]

    margin = 8
    vw = raster_w - 2 * margin - ((raster_w - 2 * margin) % 2)
    vh = raster_h - 2 * margin - ((raster_h - 2 * margin) % 2)
    vx = (raster_w - vw) // 2
    vy = (raster_h - vh) // 2
    retained_area = (vw * vh) / (raster_w * raster_h)

    return {
        "status": "aligned",
        "reason": None,
        "matrices": matrices,
        "viewport": [vx, vy, vw, vh],
        "retained_area": retained_area,
    }
