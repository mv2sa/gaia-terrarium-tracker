"""Procedural motifs for stabilization admission v4 fixtures.

Deterministic, non-repetitive textures with enough observable features at every
scale, including intentionally dim backgrounds that remain genuinely textured.
Motifs are drawn independently of any candidate code; nothing here inspects a
candidate to select features, and no corner-density metadata is measured.

The helper functions avoid interior conditionals so their behaviour is a pure
function of the seed, size, and (for the visible-perimeter motif) an optional
frame rectangle.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

ADMISSION_V4_MOTIFS: tuple[str, ...] = (
    "jittered_shingle_tiles",
    "etched_mechanic_trace",
    "textured_dot_field",
    "mottled_grain",
    "hetero_perimeter_visible",
    "weak_stationary_rim",
    "dark_feature_rim",
)


def _shingle_palette(i: int) -> tuple[int, int, int]:
    palette = (
        (168, 150, 128),
        (92, 118, 140),
        (146, 88, 72),
        (182, 162, 92),
        (78, 130, 112),
        (124, 112, 104),
        (208, 196, 176),
        (96, 92, 106),
        (188, 132, 84),
        (132, 142, 158),
    )
    base = palette[i % len(palette)]
    shade = int(18 * math.sin(i * 1.7))
    return (
        max(0, min(255, base[0] + shade)),
        max(0, min(255, base[1] + shade)),
        max(0, min(255, base[2] + shade)),
    )


def _draw_jittered_shingle_tiles(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Irregular jittered shingle quads with per-cell glyph marks and interior specks."""
    draw.rectangle([0, 0, w, h], fill=(26, 28, 32))
    cw = max(22, w // 34)
    ch = max(18, h // 26)
    rows = max(2, h // ch + 2)
    cols = max(2, w // cw + 2)
    for r in range(rows):
        for c in range(cols):
            jx = int(math.sin(r * 3.3 + c * 4.7) * (cw * 0.24))
            jy = int(math.cos(r * 2.7 + c * 3.9) * (ch * 0.24))
            x0 = c * cw + jx
            y0 = r * ch + jy
            x1 = x0 + cw - 2
            y1 = y0 + ch - 2
            color = _shingle_palette(r * 13 + c * 29)
            draw.rectangle([x0, y0, x1, y1], fill=color, outline=(14, 15, 18), width=1)
            cx = (x0 + x1) // 2
            cy = (y0 + y1) // 2
            sz = max(3, min(cw, ch) // 5)
            # fixed decoration mix: diagonal, ellipse ring, and bright pip
            draw.line([(cx - sz, cy - sz), (cx + sz, cy + sz)], fill=(22, 22, 26), width=2)
            draw.ellipse([cx - sz, cy - sz, cx + sz, cy + sz], outline=(238, 232, 216), width=1)
            draw.rectangle([cx - 1, cy - 1, cx + 1, cy + 1], fill=(250, 248, 240))
            tx = x0 + max(2, cw // 6)
            ty = y1 - max(2, ch // 6)
            draw.rectangle([tx, ty, tx + 2, ty + 2], fill=(16, 16, 20))


def _draw_etched_mechanic_trace(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Fine etched traces, vertical rails, and circular pads; dense mechanical texture."""
    draw.rectangle([0, 0, w, h], fill=(38, 42, 48))
    step_y = max(12, h // 30)
    for y in range(0, h, step_y):
        v = 60 + int(26 * math.sin(y * 0.07))
        draw.line([(0, y), (w, y)], fill=(v, v + 3, v + 6), width=1)
        draw.line([(0, y + step_y // 2), (w, y + step_y // 2)], fill=(24, 26, 30), width=1)
    step_x = max(26, w // 24)
    for x in range(0, w + step_x, step_x):
        draw.line([(x, 0), (x, h)], fill=(150, 140, 118), width=2)
        draw.line([(x + 3, 0), (x + 3, h)], fill=(28, 30, 34), width=1)
        for y in range(step_x // 2, h, step_x):
            r = max(3, step_x // 8)
            draw.ellipse([x - r, y - r, x + r, y + r], fill=(222, 214, 190), outline=(20, 20, 24))
            draw.rectangle([x - 1, y - 1, x + 1, y + 1], fill=(40, 44, 50))
            draw.line([(x + 3, y), (x + step_x - 4, y)], fill=(196, 186, 158), width=1)


def _build_textured_dot_field(w: int, h: int) -> Image.Image:
    """Dense seeded speckle field with mid-scale dots; rich high-frequency detail.

    Every pixel varies, so a small rigid shift decorrelates most of the field,
    while sparse larger dots add observable mid-scale structure.
    """
    rng = np.random.RandomState(20260410)
    lum = (88 + rng.randint(-50, 51, (h, w))).astype(np.int16)
    n_dots = max(120, (w * h) // 900)
    for _ in range(n_dots):
        px = int(rng.rand() * w)
        py = int(rng.rand() * h)
        r = 1 + int(rng.rand() * 4)
        val = 210 if rng.rand() > 0.5 else 40
        lum[max(0, py - r) : min(h, py + r + 1), max(0, px - r) : min(w, px + r + 1)] = val
    lum = np.clip(lum, 0, 255)
    rgb = np.stack([lum, np.clip(lum + 6, 0, 255), np.clip(lum + 10, 0, 255)], axis=-1).astype(np.uint8)
    return Image.fromarray(rgb, "RGB")


def _build_mottled_grain(w: int, h: int) -> Image.Image:
    """Seeded multi-scale mottled grain; observably textured even where dim.

    Built with a coarse low-frequency layer upscaled by Pillow plus a full-frame
    fine layer, keeping peak memory proportional to a single frame rather than a
    kron-expanded stack.
    """
    rng = np.random.RandomState(424242)
    coarse = rng.randint(0, 256, (max(2, h // 9), max(2, w // 9))).astype(np.uint8)
    low = np.asarray(
        Image.fromarray(coarse, "L").resize((w, h), Image.Resampling.BILINEAR), dtype=np.float32
    )
    fine = rng.randint(0, 256, (h, w)).astype(np.float32)
    ripple = (
        14.0 * np.sin(np.arange(w, dtype=np.float32) * 0.021)[None, :]
        + 9.0 * np.cos(np.arange(h, dtype=np.float32) * 0.017)[:, None]
    ).astype(np.float32)
    lum = np.clip(60.0 + 0.30 * low + 0.30 * fine + ripple, 0, 255)
    rgb = np.stack(
        [lum, np.clip(lum * 0.98 + 4.0, 0, 255), np.clip(lum * 0.94 + 8.0, 0, 255)], axis=-1
    ).astype(np.uint8)
    return Image.fromarray(rgb, "RGB")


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


def _draw_hetero_perimeter_visible(
    draw: ImageDraw.ImageDraw, w: int, h: int, frame_rect: tuple[int, int, int, int] | None = None
) -> None:
    """Heterogeneous contrast bands painted on the VISIBLE frame perimeter inside the world.

    The world is overscanned; contrast is placed on the declared visible frame
    rectangle so the reference crop actually contains the known contrast. Bands
    move with the whole-world transform, keeping ground truth valid.
    """
    if frame_rect is None:
        fx0, fy0, fw, fh = 0, 0, w, h
    else:
        fx0, fy0, fw, fh = frame_rect

    draw.rectangle([0, 0, w, h], fill=(48, 50, 54))
    step = max(14, min(w, h) // 22)
    for y in range(step, h - step, step):
        v = 58 + int(26 * math.sin(y * 0.05))
        draw.line([(step, y), (w - step, y)], fill=(v, v + 2, v + 5), width=2)
    rng = np.random.RandomState(31337)
    for _ in range(max(40, (w * h) // 320)):
        px = step + int(rng.rand() * max(1, w - 2 * step))
        py = step + int(rng.rand() * max(1, h - 2 * step))
        col = (216, 210, 194) if rng.rand() > 0.5 else (22, 22, 26)
        draw.rectangle([px, py, px + 2, py + 2], fill=col)
        draw.line([(px - 3, py), (px + 3, py)], fill=(150, 146, 134), width=1)

    band = max(6, min(fw, fh) // 40)
    segments = [
        (18, 18, 20),
        (204, 200, 188),
        (26, 28, 32),
        (170, 150, 96),
        (32, 42, 54),
        (224, 220, 208),
        (14, 14, 16),
        (212, 207, 198),
    ]
    per = 2 * (fw + fh)
    n_seg = max(8, per // max(1, band * 6))
    for s in range(n_seg):
        c = segments[s % len(segments)]
        t0 = (s * per) // n_seg
        t1 = ((s + 1) * per) // n_seg
        for t in range(t0, max(t0 + 1, t1)):
            for dx, dy in _perimeter_pixel(t % per, fw, fh, band, fx0, fy0):
                draw.point((min(max(dx, 0), w - 1), min(max(dy, 0), h - 1)), fill=c)


def _draw_weak_stationary_rim(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Weakly contrasted, low-detail-yet-textured surface; observable, not featureless."""
    draw.rectangle([0, 0, w, h], fill=(112, 116, 120))
    band_h = max(10, h // 16)
    for i, y in enumerate(range(0, h, band_h)):
        delta = 3 if i % 2 == 0 else -3
        draw.rectangle([0, y, w, y + band_h], fill=(112 + delta, 116 + delta, 120 + delta))
    rng = np.random.RandomState(70707)
    for _ in range(max(40, (w * h) // 2200)):
        sx = int(rng.rand() * w)
        sy = int(rng.rand() * h)
        r = 2 + int(rng.rand() * 4)
        draw.ellipse([sx - r, sy - r, sx + r, sy + r], fill=(118, 122, 126))
    for x in range(0, w, max(24, w // 20)):
        draw.line([(x, 0), (x, h)], fill=(122, 126, 130), width=1)


def _draw_dark_feature_rim(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Dark, low-contrast, yet genuinely textured surface (observable structure)."""
    draw.rectangle([0, 0, w, h], fill=(36, 36, 38))
    rng = np.random.RandomState(80808)
    for y in range(0, h, 4):
        v = 36 + int(6 * math.sin(y * 0.3))
        draw.line([(0, y), (w, y)], fill=(v, v, v + 2), width=1)
    for _ in range(max(80, (w * h) // 1300)):
        px = int(rng.rand() * w)
        py = int(rng.rand() * h)
        v = 30 + int(rng.rand() * 30)
        draw.rectangle([px, py, px + 1, py + 1], fill=(v, v, v + 2))
    for _ in range(max(10, (w * h) // 36000)):
        kx = int(rng.rand() * w)
        ky = int(rng.rand() * h)
        draw.ellipse([kx - 4, ky - 4, kx + 4, ky + 4], outline=(56, 56, 58), width=1)


_DRAWERS: dict[str, Any] = {
    "jittered_shingle_tiles": _draw_jittered_shingle_tiles,
    "etched_mechanic_trace": _draw_etched_mechanic_trace,
    "hetero_perimeter_visible": _draw_hetero_perimeter_visible,
    "weak_stationary_rim": _draw_weak_stationary_rim,
    "dark_feature_rim": _draw_dark_feature_rim,
}


def build_admission_v4_world(
    motif: str, w: int, h: int, frame_rect: tuple[int, int, int, int] | None = None
) -> Image.Image:
    """Builds a deterministic PIL image for the specified admission v4 motif.

    Unknown motifs fall back to the jittered shingle tile world.
    """
    if motif == "mottled_grain":
        return _build_mottled_grain(w, h)
    if motif == "textured_dot_field":
        return _build_textured_dot_field(w, h)
    img = Image.new("RGB", (w, h), (30, 32, 36))
    draw = ImageDraw.Draw(img)
    if motif == "hetero_perimeter_visible":
        _draw_hetero_perimeter_visible(draw, w, h, frame_rect)
    else:
        _DRAWERS.get(motif, _draw_jittered_shingle_tiles)(draw, w, h)
    return img
