"""Fresh release admission v2 fixtures for timelapse stabilization qualification.

Provides 10 deterministic synthetic admission test cases with exact analytical
ground truth transforms, landmarks, timestamps, and diverse procedural visual
motifs across positive, bypass, and identity families. Independent from candidate
geometry helpers and registration algorithms.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from vision.tests import stabilization_admission_v2_catalog as _catalog
from vision.tests.stabilization_admission_v2_catalog import (
    ADMISSION_V2_CATALOG,
    ADMISSION_V2_FREEZE_VERSION,
    admission_v2_catalog,
)

__all__ = [
    "ADMISSION_V2_CATALOG",
    "ADMISSION_V2_FREEZE_VERSION",
    "admission_v2_catalog",
    "admission_v2_overscan_margin",
    "admission_v2_trajectory_factors",
    "admission_v2_truth_matrix",
    "build_admission_v2_freeze_manifest",
    "build_admission_v2_world",
    "generate_admission_v2_case",
    "verify_admission_v2_freeze_manifest",
]


# --- Procedural Motifs Drawing ---


def _draw_asymmetric_glyph_grid(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(28, 30, 34))
    cell_ws = [44, 60, 52, 68, 48, 56]
    cell_hs = [38, 52, 42, 58, 46]

    glyph_colors = [
        (215, 220, 228),
        (175, 185, 198),
        (230, 210, 160),
        (140, 205, 190),
        (225, 160, 140),
        (190, 195, 205),
    ]

    y = 0
    row = 0
    while y < h:
        cell_h = cell_hs[row % len(cell_hs)]
        x = 0
        col = 0
        while x < w:
            cell_w = cell_ws[col % len(cell_ws)]
            x1 = min(w, x + cell_w)
            y1 = min(h, y + cell_h)
            cw = x1 - x
            ch = y1 - y

            # Cell perimeter border
            draw.rectangle([x, y, x1 - 1, y1 - 1], outline=(48, 52, 60), width=1)

            # L-bracket tick marks in cell corners
            tick = max(3, min(cw, ch) // 6)
            tick_col = (130, 140, 155)
            draw.line([(x + 2, y + 2), (x + 2 + tick, y + 2)], fill=tick_col, width=1)
            draw.line([(x + 2, y + 2), (x + 2, y + 2 + tick)], fill=tick_col, width=1)
            draw.line([(x1 - 3, y1 - 3), (x1 - 3 - tick, y1 - 3)], fill=tick_col, width=1)
            draw.line([(x1 - 3, y1 - 3), (x1 - 3, y1 - 3 - tick)], fill=tick_col, width=1)

            cx = (x + x1) // 2
            cy = (y + y1) // 2
            sz = max(4, min(cw, ch) // 4)
            glyph_type = (row * 7 + col * 11) % 6
            color = glyph_colors[(row * 5 + col * 13) % len(glyph_colors)]

            if glyph_type == 0:
                # Crosshair with central circle
                draw.line([(cx - sz, cy), (cx + sz, cy)], fill=color, width=2)
                draw.line([(cx, cy - sz), (cx, cy + sz)], fill=color, width=2)
                r_circ = max(2, sz // 2)
                draw.ellipse(
                    [cx - r_circ, cy - r_circ, cx + r_circ, cy + r_circ],
                    outline=color,
                    width=1,
                )
            elif glyph_type == 1:
                # Diamond with interior core pip
                draw.polygon(
                    [(cx, cy - sz), (cx + sz, cy), (cx, cy + sz), (cx - sz, cy)],
                    outline=color,
                    width=2,
                )
                draw.rectangle([cx - 1, cy - 1, cx + 1, cy + 1], fill=(255, 255, 255))
            elif glyph_type == 2:
                # Diagonal cross with 4 corner pips
                draw.line([(cx - sz, cy - sz), (cx + sz, cy + sz)], fill=color, width=2)
                draw.line([(cx - sz, cy + sz), (cx + sz, cy - sz)], fill=color, width=2)
                draw.rectangle([cx - sz, cy - sz, cx - sz + 2, cy - sz + 2], fill=color)
                draw.rectangle([cx + sz - 2, cy + sz - 2, cx + sz, cy + sz], fill=color)
            elif glyph_type == 3:
                # Concentric nested box
                draw.rectangle([cx - sz, cy - sz, cx + sz, cy + sz], outline=color, width=2)
                inner = max(2, sz // 2)
                draw.rectangle([cx - inner, cy - inner, cx + inner, cy + inner], fill=color)
            elif glyph_type == 4:
                # Double chevron
                draw.line([(cx - sz, cy - sz // 2), (cx, cy), (cx + sz, cy - sz // 2)], fill=color, width=2)
                draw.line([(cx - sz, cy), (cx, cy + sz // 2), (cx + sz, cy)], fill=color, width=2)
            else:
                # Bracket and central accent square
                draw.line([(cx - sz, cy - sz), (cx - sz, cy + sz), (cx - sz + 3, cy + sz)], fill=color, width=2)
                draw.line([(cx + sz, cy - sz), (cx + sz, cy + sz), (cx + sz - 3, cy + sz)], fill=color, width=2)
                draw.rectangle([cx - 2, cy - 2, cx + 2, cy + 2], fill=(255, 255, 255))

            x += cell_w
            col += 1
        y += cell_h
        row += 1


def _draw_seeded_asymmetric_mosaic(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(20, 20, 22))
    cw = max(24, w // 36)
    ch = max(20, h // 28)

    tessera_palette = [
        (165, 148, 128),
        (88, 115, 138),
        (142, 78, 64),
        (178, 158, 85),
        (72, 126, 110),
        (118, 108, 98),
        (205, 192, 172),
        (96, 90, 102),
        (190, 130, 80),
        (130, 140, 155),
    ]

    rows = max(2, h // ch + 2)
    cols = max(2, w // cw + 2)

    for r in range(rows):
        for c in range(cols):
            jx = int(math.sin(r * 3.7 + c * 5.1) * (cw * 0.22))
            jy = int(math.cos(r * 4.3 + c * 2.9) * (ch * 0.22))
            x0 = c * cw + jx
            y0 = r * ch + jy
            x1 = x0 + cw - 2
            y1 = y0 + ch - 2

            col_idx = (r * 17 + c * 29) % len(tessera_palette)
            color = tessera_palette[col_idx]
            draw.rectangle([x0, y0, x1, y1], fill=color, outline=(14, 14, 16), width=1)

            cx = (x0 + x1) // 2
            cy = (y0 + y1) // 2
            decor = (r * 3 + c * 7) % 4
            if decor == 0:
                draw.rectangle([cx - 2, cy - 2, cx + 2, cy + 2], fill=(255, 255, 255))
            elif decor == 1:
                draw.line([(cx - 3, cy - 3), (cx + 3, cy + 3)], fill=(25, 25, 28), width=2)
            elif decor == 2:
                draw.ellipse([cx - 2, cy - 2, cx + 2, cy + 2], fill=(30, 30, 35))


def _draw_heterogeneous_perimeter_contrast(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    # Base split: dark, low-contrast on left half; brighter, high-contrast on right half
    draw.rectangle([0, 0, w // 2, h], fill=(24, 26, 30))
    draw.rectangle([w // 2, 0, w, h], fill=(48, 52, 60))

    mid = w // 2
    step_y = max(24, h // 18)

    # 1. Left side (darker, lower contrast, sparse vias & traces)
    for y in range(0, h + step_y, step_y):
        trace_col = (42, 45, 52)
        draw.line([(0, y), (mid, y)], fill=trace_col, width=2)
        if (y // step_y) % 2 == 1:
            draw.line([(0, y), (mid // 2, y + step_y)], fill=trace_col, width=1)
        for vx in range(mid // 4, mid, mid // 4):
            draw.ellipse([vx - 3, y - 3, vx + 3, y + 3], fill=(35, 38, 44), outline=(50, 54, 62))

    # 2. Right side (bright, high contrast, dense solder pads, dual rails, IC chips)
    grid_x = max(32, w // 24)
    for x in range(mid, w + grid_x, grid_x):
        rail_col = (205, 195, 145)
        draw.line([(x, 0), (x, h)], fill=rail_col, width=3)
        draw.line([(x + 6, 0), (x + 6, h)], fill=(120, 125, 135), width=1)

        for y in range(step_y // 2, h, step_y):
            # Solder pad cluster
            draw.rectangle([x - 5, y - 5, x + 5, y + 5], fill=(230, 235, 245), outline=(20, 22, 26), width=1)
            draw.ellipse([x - 2, y - 2, x + 2, y + 2], fill=(50, 50, 55))

            # Chip outlines with pin markings
            if (x // grid_x + y // step_y) % 3 == 0:
                cx = x + grid_x // 2
                cy = y
                draw.rectangle([cx - 8, cy - 12, cx + 8, cy + 12], fill=(30, 32, 36), outline=(220, 225, 235), width=2)
                for pin_y in [cy - 8, cy, cy + 8]:
                    draw.line([(cx - 12, pin_y), (cx - 8, pin_y)], fill=(240, 240, 245), width=1)
                    draw.line([(cx + 8, pin_y), (cx + 12, pin_y)], fill=(240, 240, 245), width=1)

    # 3. Cross-boundary bridges connecting dark and light sectors
    for y in range(step_y, h - step_y, step_y * 2):
        draw.line([(mid - 40, y), (mid + 40, y)], fill=(190, 180, 130), width=2)
        draw.rectangle([mid - 10, y - 4, mid + 10, y + 4], fill=(210, 215, 225), outline=(15, 16, 18), width=1)


def _draw_dense_geometric_truss(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(34, 36, 40))

    step_x = max(40, w // 14)
    step_y = max(32, h // 10)

    # Background diagonal bracing
    for x in range(-h, w + h, step_x):
        draw.line([(x, 0), (x + h, h)], fill=(65, 68, 74), width=2)
        draw.line([(x + h, 0), (x, h)], fill=(58, 62, 68), width=2)

    # Horizontal chords
    for y in range(0, h + step_y, step_y):
        draw.line([(0, y), (w, y)], fill=(155, 150, 140), width=4)
        draw.line([(0, y + 4), (w, y + 4)], fill=(45, 48, 52), width=1)

    # Vertical vertical uprights
    for x in range(0, w + step_x, step_x):
        draw.line([(x, 0), (x, h)], fill=(140, 135, 125), width=4)

    # Gusset plates and rivet arrays at intersections
    gusset_sz = max(8, min(step_x, step_y) // 4)
    for x in range(0, w + step_x, step_x):
        for y in range(0, h + step_y, step_y):
            draw.polygon(
                [
                    (x - gusset_sz, y),
                    (x, y - gusset_sz),
                    (x + gusset_sz, y),
                    (x, y + gusset_sz),
                ],
                fill=(180, 175, 165),
                outline=(22, 24, 26),
                width=1,
            )
            # 4 rivets per gusset plate
            d = max(2, gusset_sz // 2)
            for rx, ry in [(x - d, y), (x + d, y), (x, y - d), (x, y + d)]:
                draw.ellipse([rx - 1, ry - 1, rx + 1, ry + 1], fill=(40, 42, 46), outline=(245, 245, 250))


def _draw_flecked_crystalline_granite(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(68, 70, 74))

    # Directional fracture lines
    step = max(30, (w + h) // 30)
    for i in range(-h, w + h, step):
        col = (52, 54, 58) if (i // step) % 2 == 0 else (84, 88, 94)
        draw.line([(i, 0), (i + int(h * 0.6), h)], fill=col, width=2)

    rng = np.random.RandomState(777)
    num_flecks = min(3200, max(120, (w * h) // 450))

    # Quartz crystals (bright)
    for _ in range(num_flecks // 3):
        fx = int(rng.rand() * w)
        fy = int(rng.rand() * h)
        r = 1 + int(rng.rand() * 4)
        draw.rectangle([fx - r, fy - r, fx + r, fy + r], fill=(225, 228, 235), outline=(30, 32, 35))

    # Biotite flakes (dark)
    for _ in range(num_flecks // 3):
        fx = int(rng.rand() * w)
        fy = int(rng.rand() * h)
        rx = 1 + int(rng.rand() * 5)
        ry = 1 + int(rng.rand() * 3)
        draw.ellipse([fx - rx, fy - ry, fx + rx, fy + ry], fill=(20, 22, 25))

    # Feldspar mineral patches (warm tan)
    for _ in range(num_flecks // 3):
        fx = int(rng.rand() * w)
        fy = int(rng.rand() * h)
        sz = 2 + int(rng.rand() * 4)
        draw.rectangle([fx, fy, fx + sz, fy + sz], fill=(162, 138, 122), outline=(45, 42, 40))


def _draw_fine_stipple_slate_rim(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(104, 108, 114))

    # Faint horizontal stratification bands
    band_h = max(8, h // 20)
    for i, y in enumerate(range(0, h, band_h)):
        delta = 3 if i % 2 == 0 else -3
        draw.rectangle([0, y, w, y + band_h], fill=(104 + delta, 108 + delta, 114 + delta))

    rng = np.random.RandomState(888)
    num_stipples = min(800, max(40, (w * h) // 1800))
    for _ in range(num_stipples):
        sx = int(rng.rand() * w)
        sy = int(rng.rand() * h)
        r = 1 + int(rng.rand() * 3)
        draw.ellipse([sx - r, sy - r, sx + r, sy + r], fill=(116, 120, 126))


def _draw_brushed_metal_rim(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(120, 124, 128))

    # Fine horizontal brushed grain
    for y in range(0, h, 3):
        val = 118 + int(6.0 * math.sin(y * 0.25))
        draw.line([(0, y), (w, y)], fill=(val, val + 2, val + 5), width=2)

    rng = np.random.RandomState(999)
    num_scratches = min(300, max(20, (w * h) // 3000))
    for _ in range(num_scratches):
        sx = int(rng.rand() * w)
        sy = int(rng.rand() * h)
        slen = 6 + int(rng.rand() * 18)
        draw.line([(sx, sy), (min(w, sx + slen), sy)], fill=(142, 146, 150), width=1)


def build_admission_v2_world(motif: str, w: int, h: int) -> Image.Image:
    """Builds a deterministic PIL Image for the specified admission v2 motif."""
    img = Image.new("RGB", (w, h), (28, 30, 34))
    draw = ImageDraw.Draw(img)
    if motif == "asymmetric_glyph_grid":
        _draw_asymmetric_glyph_grid(draw, w, h)
    elif motif == "seeded_asymmetric_mosaic":
        _draw_seeded_asymmetric_mosaic(draw, w, h)
    elif motif == "heterogeneous_perimeter_contrast":
        _draw_heterogeneous_perimeter_contrast(draw, w, h)
    elif motif == "dense_geometric_truss":
        _draw_dense_geometric_truss(draw, w, h)
    elif motif == "flecked_crystalline_granite":
        _draw_flecked_crystalline_granite(draw, w, h)
    elif motif == "fine_stipple_slate_rim":
        _draw_fine_stipple_slate_rim(draw, w, h)
    elif motif == "brushed_metal_rim":
        _draw_brushed_metal_rim(draw, w, h)
    else:
        _draw_asymmetric_glyph_grid(draw, w, h)
    return img


# --- Geometric & Transform Helpers ---


def admission_v2_overscan_margin(size: int) -> int:
    """Bounded overscan margin for rendering transformed positive frames."""
    return max(16, int(0.03 * size) + 8)


def admission_v2_trajectory_factors(name: str, t: float) -> tuple[float, float, float, float]:
    """Returns normalized (tx, ty, rot, scale) factors with value 0 at t=0."""
    if name == "linear":
        return (t, t, t, t)
    if name == "smooth_drift":
        s = t * t * (3.0 - 2.0 * t)
        return (s, s, s, s)
    if name == "wobble":
        s = math.sin(math.pi * t)
        return (s, s, s, s)
    if name == "spiral_drift":
        r = t
        th = 2.0 * math.pi * t
        return (r * math.cos(th), r * math.sin(th), r, r)
    return (0.0, 0.0, 0.0, 0.0)


def admission_v2_truth_matrix(
    w: int, h: int, tx: float, ty: float, rot_deg: float, scale: float
) -> np.ndarray:
    """Reference pixel-center -> source pixel-center affine transform G_i.

    Rotation and scale are centred on the declared image pixel centre
    ((w-1)/2, (h-1)/2), then translation is applied.
    """
    cx = (w - 1) / 2.0
    cy = (h - 1) / 2.0
    rad = math.radians(rot_deg)
    c = math.cos(rad)
    s = math.sin(rad)
    s_mat = np.array(
        [[scale, 0.0, cx * (1.0 - scale)], [0.0, scale, cy * (1.0 - scale)], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    r_mat = np.array(
        [[c, -s, cx - c * cx + s * cy], [s, c, cy - s * cx - c * cy], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    t_mat = np.array(
        [[1.0, 0.0, tx], [0.0, 1.0, ty], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    return t_mat @ r_mat @ s_mat


def _pixel_center_affine(m: np.ndarray) -> tuple[float, float, float, float, float, float]:
    """Converts an index-space (pixel-centre) affine to Pillow AFFINE data.

    Conjugates by half-pixel shift: H(+0.5) @ m @ H(-0.5).
    """
    a = float(m[0, 0])
    b = float(m[0, 1])
    c = float(m[0, 2])
    d = float(m[1, 0])
    e = float(m[1, 1])
    f = float(m[1, 2])
    return (
        a,
        b,
        c - 0.5 * a - 0.5 * b + 0.5,
        d,
        e,
        f - 0.5 * d - 0.5 * e + 0.5,
    )


def _apply_noise(arr: np.ndarray, sigma: float, i: int, seed: int) -> np.ndarray:
    """Applies sensor noise if sigma > 0. Frame 0 is always clean."""
    if sigma <= 0.0 or i == 0:
        return arr
    rng = np.random.RandomState(seed + i)
    noisy = arr.astype(np.float32) + rng.normal(0.0, sigma, arr.shape)
    return np.clip(noisy, 0, 255).astype(np.uint8)


# --- Case Generators ---


def _generate_positive_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int]:
    mx = admission_v2_overscan_margin(w)
    my = admission_v2_overscan_margin(h)
    world = build_admission_v2_world(conf["motif"], w + 2 * mx, h + 2 * my)

    trans_px = conf.get("trans_px", [0.0, 0.0])
    max_tx = float(trans_px[0])
    max_ty = float(trans_px[1])
    max_rot = float(conf.get("rot_deg", 0.0))
    scale_max = float(conf.get("scale", 1.0))
    traj = conf.get("trajectory", "none")
    sigma = float(conf.get("noise_sigma", 0.0))
    offset = np.array(
        [[1.0, 0.0, float(mx)], [0.0, 1.0, float(my)], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )

    frames: list[np.ndarray] = []
    truth: list[np.ndarray] = []
    for i in range(n):
        t = i / float(n - 1) if n > 1 else 0.0
        fx, fy, fr, fs = admission_v2_trajectory_factors(traj, t)
        g_mat = admission_v2_truth_matrix(
            w, h, fx * max_tx, fy * max_ty, fr * max_rot, 1.0 + fs * (scale_max - 1.0)
        )
        truth.append(g_mat)
        m = offset @ np.linalg.inv(g_mat)
        data = _pixel_center_affine(m)
        img = world.transform(
            (w, h), Image.Transform.AFFINE, data=data, resample=Image.Resampling.BILINEAR
        )
        arr = np.array(img, dtype=np.uint8)
        arr = _apply_noise(arr, sigma, i, 9876)
        frames.append(arr)
    return frames, truth, mx, my


def _generate_bypass_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int]:
    identity = np.eye(3, dtype=np.float64)
    bg_img = build_admission_v2_world(conf["background_motif"], w, h)

    rw = float(conf["rim_width"])
    bx = int(round(rw * w))
    by = int(round(rw * h))
    pw = w - 2 * bx
    ph = h - 2 * by

    x0 = bx
    y0 = by

    motion = conf.get("motion_px", [5.0, 0.0])
    max_mx = float(motion[0])
    max_my = float(motion[1])
    pad_x = 20
    pad_y = 20

    # Fixed crop of foreground texture source pasted with known rigid motion
    fg_source = build_admission_v2_world(conf["foreground_motif"], pw + 2 * pad_x, ph + 2 * pad_y)
    patch = fg_source.crop((pad_x, pad_y, pad_x + pw, pad_y + ph))

    frames: list[np.ndarray] = []
    for i in range(n):
        t = i / float(n - 1) if n > 1 else 0.0
        shift_x = int(round(t * max_mx))
        shift_y = int(round(t * max_my))
        frame = bg_img.copy()
        frame.paste(patch, (x0 + shift_x, y0 + shift_y))
        frames.append(np.array(frame, dtype=np.uint8))

    truth = [identity.copy() for _ in range(n)]
    return frames, truth, 0, 0


def _generate_identity_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int]:
    identity = np.eye(3, dtype=np.float64)
    base_img = build_admission_v2_world(conf["motif"], w, h)
    base_arr = np.array(base_img, dtype=np.uint8)
    effect = conf.get("effect")

    frames: list[np.ndarray] = []
    for i in range(n):
        if i == 0:
            frames.append(base_arr.copy())
            continue
        t = i / float(n - 1) if n > 1 else 0.0
        if effect == "illumination":
            factor = 1.0 + 0.16 * math.sin(2.0 * math.pi * t)
            arr = np.clip(base_arr.astype(np.float32) * factor, 0, 255).astype(np.uint8)
            frames.append(arr)
        else:  # shadow
            im = base_img.copy()
            draw = ImageDraw.Draw(im, "RGBA")
            sx = int(0.15 * w + t * 0.70 * w)
            sy = int(0.50 * h)
            rx = max(25, int(0.20 * w))
            ry = max(20, int(0.25 * h))
            draw.ellipse([sx - rx, sy - ry, sx + rx, sy + ry], fill=(0, 0, 0, 75))
            frames.append(np.array(im.convert("RGB"), dtype=np.uint8))

    truth = [identity.copy() for _ in range(n)]
    return frames, truth, 0, 0


def generate_admission_v2_case(case_id: str) -> dict[str, Any]:
    """Generates a deterministic admission v2 test case dictionary with ground truth."""
    if case_id not in ADMISSION_V2_CATALOG:
        raise KeyError(f"Unknown admission v2 case_id: {case_id}")

    conf = ADMISSION_V2_CATALOG[case_id]
    w = int(conf["width"])
    h = int(conf["height"])
    n = int(conf["frame_count"])
    fam = conf["family"]

    if fam == "positive":
        frames, truth, mx, my = _generate_positive_frames(conf, w, h, n)
    elif fam == "bypass":
        frames, truth, mx, my = _generate_bypass_frames(conf, w, h, n)
    else:  # identity
        frames, truth, mx, my = _generate_identity_frames(conf, w, h, n)

    xs = [0.25 * (w - 1), 0.50 * (w - 1), 0.75 * (w - 1)]
    ys = [0.25 * (h - 1), 0.50 * (h - 1), 0.75 * (h - 1)]
    landmarks = [[round(x, 2), round(y, 2)] for y in ys for x in xs]

    return {
        "id": case_id,
        "split": conf["split"],
        "family": conf["family"],
        "expected": conf["expected"],
        "frames": frames,
        "truth": truth,
        "landmarks": landmarks,
        "referencepoints": [[lx + mx, ly + my] for lx, ly in landmarks],
        "timestamps": [round(float(i), 3) for i in range(n)],
        "source_ids": [f"{case_id}_f{i:03d}" for i in range(n)],
        "width": w,
        "height": h,
        "description": conf["description"],
        "overscan": [mx, my],
    }


# --- Freeze Manifest Helpers ---


def _frame_sha(frame: np.ndarray) -> str:
    h = hashlib.sha256()
    h.update(memoryview(np.ascontiguousarray(frame, dtype=np.uint8)))
    return h.hexdigest()


def _stream_sha(chunks: Any) -> str:
    h = hashlib.sha256()
    for chunk in chunks:
        h.update(chunk)
    return h.hexdigest()


def _truth_sha(truth: list[np.ndarray]) -> str:
    return _stream_sha(mat.astype(np.float64).tobytes() for mat in truth)


def _module_sha(path: str) -> str:
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def _module_fingerprints() -> dict[str, str]:
    here = os.path.dirname(os.path.abspath(__file__))
    return {
        "stabilization_admission_v2_catalog.py": _module_sha(os.path.abspath(_catalog.__file__)),
        "stabilization_admission_v2_fixtures.py": _module_sha(os.path.abspath(__file__)),
        "test_stabilization_admission_v2_fixtures.py": _module_sha(
            os.path.join(here, "test_stabilization_admission_v2_fixtures.py")
        ),
    }


def build_admission_v2_freeze_manifest() -> dict[str, Any]:
    """Builds canonical JSON-serializable freeze manifest over all 10 admission v2 cases."""
    catalog = admission_v2_catalog()
    cases_meta: list[dict[str, Any]] = []
    for entry in catalog:
        case = generate_admission_v2_case(entry["id"])
        frame_shas = [_frame_sha(f) for f in case["frames"]]
        cases_meta.append({
            "id": entry["id"],
            "split": entry["split"],
            "family": entry["family"],
            "expected": entry["expected"],
            "width": entry["width"],
            "height": entry["height"],
            "frame_count": entry["frame_count"],
            "timestamps": case["timestamps"],
            "source_ids": case["source_ids"],
            "frame_sha256": frame_shas,
            "frame_aggregate_sha256": _stream_sha(s.encode("ascii") for s in frame_shas),
            "truth_sha256": _truth_sha(case["truth"]),
        })
    return {
        "version": ADMISSION_V2_FREEZE_VERSION,
        "catalog": catalog,
        "cases": cases_meta,
        "modules": _module_fingerprints(),
    }


def _compare_freeze_manifest(provided: dict[str, Any], fresh: dict[str, Any]) -> None:
    if not isinstance(provided, dict):
        raise ValueError("freeze manifest must be a mapping")
    if provided.get("version") != fresh["version"]:
        raise ValueError("freeze manifest version drift")
    if provided.get("catalog") != fresh["catalog"]:
        raise ValueError("freeze manifest catalog drift")
    if provided.get("modules") != fresh["modules"]:
        raise ValueError("freeze manifest module drift")
    provided_cases = {c.get("id"): c for c in provided.get("cases", []) if isinstance(c, dict)}
    fresh_cases = {c["id"]: c for c in fresh["cases"]}
    if set(provided_cases) != set(fresh_cases):
        raise ValueError("freeze manifest case-set drift")
    for cid, fresh_case in fresh_cases.items():
        provided_case = provided_cases[cid]
        if provided_case.get("frame_sha256") != fresh_case["frame_sha256"]:
            raise ValueError(f"freeze manifest frame drift for {cid}")
        if provided_case.get("frame_aggregate_sha256") != fresh_case["frame_aggregate_sha256"]:
            raise ValueError(f"freeze manifest frame aggregate drift for {cid}")
        if provided_case.get("truth_sha256") != fresh_case["truth_sha256"]:
            raise ValueError(f"freeze manifest truth drift for {cid}")
    if json.dumps(provided, sort_keys=True) != json.dumps(fresh, sort_keys=True):
        raise ValueError("freeze manifest canonical metadata drift")


def verify_admission_v2_freeze_manifest(manifest: dict[str, Any]) -> None:
    """Verifies a freeze manifest against freshly generated data, raising ValueError on drift."""
    _compare_freeze_manifest(manifest, build_admission_v2_freeze_manifest())
