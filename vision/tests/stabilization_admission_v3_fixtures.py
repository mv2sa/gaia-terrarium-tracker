"""Fresh release admission v3 fixtures for timelapse stabilization qualification.

Provides 10 deterministic synthetic admission test cases with exact analytical
ground-truth transforms, landmarks, timestamps, and diverse procedural visual
motifs across positive, bypass, and identity families. Independent from candidate
geometry helpers, registration algorithms, and the v1/v2 fixture worlds.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from vision.tests import stabilization_admission_v3_catalog as _catalog
from vision.tests.stabilization_admission_v3_catalog import (
    ADMISSION_V3_CATALOG,
    ADMISSION_V3_FREEZE_VERSION,
    admission_v3_catalog,
)

__all__ = [
    "ADMISSION_V3_CATALOG",
    "ADMISSION_V3_FREEZE_VERSION",
    "admission_v3_catalog",
    "admission_v3_overscan_margin",
    "admission_v3_trajectory_factors",
    "admission_v3_truth_matrix",
    "build_admission_v3_freeze_manifest",
    "build_admission_v3_world",
    "generate_admission_v3_case",
    "verify_admission_v3_freeze_manifest",
]


# --- Procedural Motifs Drawing ---


def _draw_granular_stripes(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Fine granular bands with embedded knots; high unique-detail density."""
    draw.rectangle([0, 0, w, h], fill=(30, 32, 36))
    band_h = max(10, h // 26)
    palette = [
        (168, 158, 140),
        (96, 104, 116),
        (146, 118, 92),
        (188, 176, 120),
        (78, 120, 112),
        (132, 96, 108),
    ]
    y = 0
    idx = 0
    while y < h:
        col = palette[(idx * 5 + 3) % len(palette)]
        shade = int(20 * math.sin(idx * 1.7))
        band = (
            max(0, col[0] + shade),
            max(0, col[1] + shade),
            max(0, col[2] + shade),
        )
        draw.rectangle([0, y, w, y + band_h - 1], fill=band)
        draw.line([(0, y + band_h - 1), (w, y + band_h - 1)], fill=(18, 18, 20), width=1)
        # granular specks and short ticks inside the band
        n_specks = max(8, w // 14)
        for s in range(n_specks):
            sx = int((s * 97 + idx * 53) % max(1, w))
            sy = y + int((s * 31 + idx * 17) % band_h)
            if (s + idx) % 3 == 0:
                draw.rectangle([sx, sy, sx + 2, sy + 2], fill=(235, 232, 220))
            else:
                draw.rectangle([sx, sy, sx + 1, sy + 1], fill=(16, 17, 20))
        # embedded knot every few bands
        if idx % 4 == 0:
            kx = int(w * 0.5 + 0.22 * w * math.cos(idx * 1.3))
            draw.ellipse([kx - 6, y + band_h // 2 - 6, kx + 6, y + band_h // 2 + 6],
                         outline=(240, 236, 224), width=2)
            draw.line([(kx - 6, y + band_h // 2), (kx + 6, y + band_h // 2)], fill=(20, 20, 22), width=1)
        y += band_h
        idx += 1


def _draw_irregular_tiles(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Jittered quad tiles with varied sizes and embedded interior glyphs."""
    draw.rectangle([0, 0, w, h], fill=(24, 26, 30))
    base = max(26, min(w, h) // 22)
    palette = [
        (172, 162, 146),
        (108, 112, 122),
        (150, 122, 96),
        (92, 126, 118),
        (196, 184, 132),
        (124, 100, 112),
        (86, 92, 104),
    ]
    rows = max(2, h // base + 2)
    cols = max(2, w // base + 2)
    for r in range(rows):
        for c in range(cols):
            j1 = int(math.sin(r * 2.3 + c * 3.1) * base * 0.28)
            j2 = int(math.cos(r * 1.9 + c * 2.7) * base * 0.28)
            x0 = c * base + j1
            y0 = r * base + j2
            x1 = x0 + base - 2
            y1 = y0 + base - 2
            col = palette[(r * 11 + c * 17) % len(palette)]
            draw.polygon([(x0, y0), (x1, y0), (x1, y1), (x0, y1)], fill=col, outline=(16, 16, 18))
            cx = (x0 + x1) // 2
            cy = (y0 + y1) // 2
            g = (r * 3 + c * 5) % 4
            if g == 0:
                draw.rectangle([cx - 2, cy - 2, cx + 2, cy + 2], fill=(248, 246, 240))
            elif g == 1:
                draw.line([(cx - 4, cy), (cx + 4, cy)], fill=(22, 22, 26), width=2)
                draw.line([(cx, cy - 4), (cx, cy + 4)], fill=(22, 22, 26), width=2)
            elif g == 2:
                draw.ellipse([cx - 3, cy - 3, cx + 3, cy + 3], outline=(250, 248, 240), width=1)


def _draw_woven_knots_glyphs(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Interlaced knot lattice with embedded glyph marks; rich high-contrast detail."""
    draw.rectangle([0, 0, w, h], fill=(34, 30, 44))
    step = max(30, min(w, h) // 20)
    strand_a = (198, 176, 124)
    strand_b = (110, 148, 176)
    for x in range(-h, w + h, step):
        draw.line([(x, 0), (x + h, h)], fill=strand_a, width=max(2, step // 12))
        draw.line([(x + h, 0), (x, h)], fill=strand_b, width=max(1, step // 18))
    for gx in range(0, w + step, step):
        for gy in range(0, h + step, step):
            if (gx // step + gy // step) % 2 == 0:
                draw.ellipse([gx - step // 4, gy - step // 4, gx + step // 4, gy + step // 4],
                             outline=(240, 238, 228), width=2)
                draw.rectangle([gx - 2, gy - 2, gx + 2, gy + 2], fill=(30, 30, 34))
            else:
                draw.polygon(
                    [(gx, gy - step // 5), (gx + step // 5, gy), (gx, gy + step // 5), (gx - step // 5, gy)],
                    outline=(226, 214, 170),
                    width=2,
                )


def _draw_hetero_perimeter_contrast(
    draw: ImageDraw.ImageDraw, w: int, h: int, frame_rect: tuple[int, int, int, int] | None = None
) -> None:
    """Strongly heterogeneous dark/bright bands drawn on the VISIBLE FRAME perimeter.

    The world is larger than the visible frame (overscan margins). Contrast bands are
    placed on the declared visible frame rectangle inside the world, so the reference
    crop actually contains the known contrast. Because the bands are painted into the
    world, they move with the whole-world camera transform, keeping G ground truth valid.
    """
    if frame_rect is None:
        fx0, fy0, fw, fh = 0, 0, w, h
    else:
        fx0, fy0, fw, fh = frame_rect

    # Base texture across the FULL world (including overscan margins, so no black pad)
    draw.rectangle([0, 0, w, h], fill=(52, 54, 58))
    step = max(16, min(w, h) // 24)
    for y in range(step, h - step, step):
        v = 60 + int(28 * math.sin(y * 0.05))
        draw.line([(step, y), (w - step, y)], fill=(v, v + 2, v + 4), width=2)
    for x in range(step, w - step, step * 2):
        draw.line([(x, step), (x, h - step)], fill=(40, 42, 46), width=1)
    rng = np.random.RandomState(1201)
    for _ in range(max(40, (w * h) // 260)):
        px = step + int(rng.rand() * max(1, w - 2 * step))
        py = step + int(rng.rand() * max(1, h - 2 * step))
        if rng.rand() > 0.5:
            draw.rectangle([px, py, px + 2, py + 2], fill=(214, 208, 192))
        else:
            draw.rectangle([px, py, px + 1, py + 1], fill=(22, 22, 26))
        draw.line([(px - 3, py), (px + 3, py)], fill=(150, 146, 134), width=1)

    # Asymmetric heterogeneous contrast band on the visible FRAME perimeter
    band = max(6, min(fw, fh) // 40)
    segments = [
        (18, 18, 20),
        (200, 196, 184),
        (24, 26, 30),
        (168, 148, 96),
        (30, 40, 52),
        (222, 218, 206),
        (14, 14, 16),
        (210, 205, 196),
    ]
    n_seg = max(6, (2 * (fw + fh)) // max(1, band * 8))
    per = 2 * (fw + fh)
    for s in range(n_seg):
        c = segments[s % len(segments)]
        t0 = (s * per) // n_seg
        t1 = ((s + 1) * per) // n_seg
        for t in range(t0, max(t0 + 1, t1)):
            p = t % per
            for dx, dy in _perimeter_pixel(p, fw, fh, band, fx0, fy0):
                draw.point((min(max(dx, 0), w - 1), min(max(dy, 0), h - 1)), fill=c)


def _perimeter_pixel(p: int, w: int, h: int, band: int, ox: int = 0, oy: int = 0) -> list[tuple[int, int]]:
    """Returns the filled perimeter band (inner-to-outer) at arc-length p, offset by (ox, oy)."""
    pts: list[tuple[int, int]] = []
    if p < w:
        for k in range(band):
            pts.append((ox + p, oy + k))
    elif p < w + h:
        for k in range(band):
            pts.append((ox + w - 1 - k, oy + p - w))
    elif p < 2 * w + h:
        for k in range(band):
            pts.append((ox + 2 * w + h - p - 1, oy + h - 1 - k))
    else:
        for k in range(band):
            pts.append((ox + k, oy + 2 * w + 2 * h - p - 1))
    return pts


def _draw_dim_hetero_regions(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Several dim regions of heterogeneous brightness, each retaining texture."""
    draw.rectangle([0, 0, w, h], fill=(40, 42, 46))
    quads = [
        (0, 0, w // 2, h // 2, (34, 36, 40)),
        (w // 2, 0, w, h // 2, (58, 54, 50)),
        (0, h // 2, w // 2, h, (46, 50, 44)),
        (w // 2, h // 2, w, h, (30, 34, 38)),
    ]
    rng = np.random.RandomState(1301)
    for x0, y0, x1, y1, base in quads:
        draw.rectangle([x0, y0, x1, y1], fill=base)
        # keep observable high-frequency texture inside every dim region
        for _ in range(max(20, ((x1 - x0) * (y1 - y0)) // 160)):
            px = x0 + int(rng.rand() * max(1, x1 - x0))
            py = y0 + int(rng.rand() * max(1, y1 - y0))
            v = 12 + int(rng.rand() * 90)
            draw.rectangle([px, py, px + 1, py + 1], fill=(base[0] + v, base[1] + v, base[2] + v))
        # faint structural lines
        for ly in range(y0 + 12, y1, 24):
            draw.line([(x0, ly), (x1, ly)], fill=(base[0] + 18, base[1] + 18, base[2] + 18), width=1)
    # region separators with bright pips for corner density
    for x in (w // 2,):
        draw.line([(x, 0), (x, h)], fill=(20, 20, 24), width=2)
    for y in (h // 2,):
        draw.line([(0, y), (w, y)], fill=(20, 20, 24), width=2)


def _draw_dark_textured_rim(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Dark, low-contrast, yet genuinely textured surface (observable, not featureless)."""
    draw.rectangle([0, 0, w, h], fill=(34, 34, 36))
    rng = np.random.RandomState(1401)
    for y in range(0, h, 4):
        v = 34 + int(6 * math.sin(y * 0.3))
        draw.line([(0, y), (w, y)], fill=(v, v, v + 2), width=1)
    n = max(60, (w * h) // 1400)
    for _ in range(n):
        px = int(rng.rand() * w)
        py = int(rng.rand() * h)
        v = 30 + int(rng.rand() * 26)
        draw.rectangle([px, py, px + 1, py + 1], fill=(v, v, v + 2))
    # sparse low-contrast knots so structure is observable
    for _ in range(max(8, (w * h) // 40000)):
        kx = int(rng.rand() * w)
        ky = int(rng.rand() * h)
        draw.ellipse([kx - 4, ky - 4, kx + 4, ky + 4], outline=(52, 52, 54), width=1)


def build_admission_v3_world(
    motif: str, w: int, h: int, frame_rect: tuple[int, int, int, int] | None = None
) -> Image.Image:
    """Builds a deterministic PIL Image for the specified admission v3 motif."""
    img = Image.new("RGB", (w, h), (30, 32, 36))
    draw = ImageDraw.Draw(img)
    if motif == "granular_stripes":
        _draw_granular_stripes(draw, w, h)
    elif motif == "irregular_tiles":
        _draw_irregular_tiles(draw, w, h)
    elif motif == "woven_knots_glyphs":
        _draw_woven_knots_glyphs(draw, w, h)
    elif motif == "hetero_perimeter_contrast":
        _draw_hetero_perimeter_contrast(draw, w, h, frame_rect)
    elif motif == "dim_hetero_regions":
        _draw_dim_hetero_regions(draw, w, h)
    elif motif == "dark_textured_rim":
        _draw_dark_textured_rim(draw, w, h)
    else:
        _draw_granular_stripes(draw, w, h)
    return img


# --- Geometric & Transform Helpers ---


def admission_v3_overscan_margin(size: int) -> int:
    """Bounded overscan margin for rendering transformed positive frames."""
    return max(16, int(0.03 * size) + 8)


def admission_v3_trajectory_factors(name: str, t: float) -> tuple[float, float, float, float]:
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


def admission_v3_truth_matrix(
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
    mx = admission_v3_overscan_margin(w)
    my = admission_v3_overscan_margin(h)
    world = build_admission_v3_world(conf["motif"], w + 2 * mx, h + 2 * my, (mx, my, w, h))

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
        fx, fy, fr, fs = admission_v3_trajectory_factors(traj, t)
        g_mat = admission_v3_truth_matrix(
            w, h, fx * max_tx, fy * max_ty, fr * max_rot, 1.0 + fs * (scale_max - 1.0)
        )
        truth.append(g_mat)
        m = offset @ np.linalg.inv(g_mat)
        data = _pixel_center_affine(m)
        img = world.transform(
            (w, h), Image.Transform.AFFINE, data=data, resample=Image.Resampling.BILINEAR
        )
        arr = np.array(img, dtype=np.uint8)
        arr = _apply_noise(arr, sigma, i, 2468)
        frames.append(arr)
    return frames, truth, mx, my


def _generate_bypass_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int]:
    identity = np.eye(3, dtype=np.float64)
    bg_img = build_admission_v3_world(conf["background_motif"], w, h)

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

    # ONE fixed crop of the rich foreground source, pasted with known rigid motion
    fg_source = build_admission_v3_world(conf["foreground_motif"], pw + 2 * pad_x, ph + 2 * pad_y)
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
    base_img = build_admission_v3_world(conf["motif"], w, h)
    base_arr = np.array(base_img, dtype=np.uint8)
    effect = conf.get("effect")

    frames: list[np.ndarray] = []
    for i in range(n):
        if i == 0:
            frames.append(base_arr.copy())
            continue
        t = i / float(n - 1) if n > 1 else 0.0
        if effect == "exposure":
            factor = 1.0 + 0.18 * math.sin(2.0 * math.pi * t)
            arr = np.clip(base_arr.astype(np.float32) * factor, 0, 255).astype(np.uint8)
            frames.append(arr)
        else:  # shadow
            im = base_img.copy()
            draw = ImageDraw.Draw(im, "RGBA")
            sx = int(0.12 * w + t * 0.72 * w)
            sy = int(0.45 * h)
            rx = max(25, int(0.20 * w))
            ry = max(20, int(0.25 * h))
            draw.ellipse([sx - rx, sy - ry, sx + rx, sy + ry], fill=(0, 0, 0, 72))
            frames.append(np.array(im.convert("RGB"), dtype=np.uint8))

    truth = [identity.copy() for _ in range(n)]
    return frames, truth, 0, 0


def generate_admission_v3_case(case_id: str) -> dict[str, Any]:
    """Generates a deterministic admission v3 test case dictionary with ground truth."""
    if case_id not in ADMISSION_V3_CATALOG:
        raise KeyError(f"Unknown admission v3 case_id: {case_id}")

    conf = ADMISSION_V3_CATALOG[case_id]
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
        "dtype": "uint8",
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
        "stabilization_admission_v3_catalog.py": _module_sha(os.path.abspath(_catalog.__file__)),
        "stabilization_admission_v3_fixtures.py": _module_sha(os.path.abspath(__file__)),
        "test_stabilization_admission_v3_fixtures.py": _module_sha(
            os.path.join(here, "test_stabilization_admission_v3_fixtures.py")
        ),
    }


def build_admission_v3_freeze_manifest() -> dict[str, Any]:
    """Builds canonical JSON-serializable freeze manifest over all 10 admission v3 cases."""
    catalog = admission_v3_catalog()
    cases_meta: list[dict[str, Any]] = []
    for entry in catalog:
        case = generate_admission_v3_case(entry["id"])
        frame_shas = [_frame_sha(f) for f in case["frames"]]
        cases_meta.append({
            "id": entry["id"],
            "split": entry["split"],
            "family": entry["family"],
            "expected": entry["expected"],
            "width": entry["width"],
            "height": entry["height"],
            "frame_count": entry["frame_count"],
            "dtype": case["dtype"],
            "timestamps": case["timestamps"],
            "source_ids": case["source_ids"],
            "frame_sha256": frame_shas,
            "frame_aggregate_sha256": _stream_sha(s.encode("ascii") for s in frame_shas),
            "truth_sha256": _truth_sha(case["truth"]),
        })
    return {
        "version": ADMISSION_V3_FREEZE_VERSION,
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


def verify_admission_v3_freeze_manifest(manifest: dict[str, Any]) -> None:
    """Verifies a freeze manifest against freshly generated data, raising ValueError on drift."""
    _compare_freeze_manifest(manifest, build_admission_v3_freeze_manifest())
