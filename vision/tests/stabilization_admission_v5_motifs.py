"""Procedural motifs for stabilization admission v5 fixtures.

A fresh, deterministic motif set (not a seed-reskin of the v1-v4 worlds): hatched
plates, concentric rings, a fractal checker, seeded quartz gravel, asymmetric
visible-perimeter bands, a weakly ribbed rim, and a dark granular rim. Every motif
carries observable high-frequency structure at all scales, including genuine 2D
support near the frame corners rather than unbacked corner-density metadata.

Motifs are drawn independently of any candidate code; nothing here inspects a
candidate. The helpers avoid interior conditionals except the explicit dispatch
and the visible-perimeter frame rectangle.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

ADMISSION_V5_MOTIFS: tuple[str, ...] = (
    "hatched_plate_weave",
    "concentric_ring_field",
    "fractal_checker_jitter",
    "speckled_quartz_gravel",
    "asymmetric_perimeter_bands",
    "weak_rim_ribbed",
    "dark_rim_granular",
)

_PALETTE: tuple[tuple[int, int, int], ...] = (
    (176, 166, 148),
    (104, 120, 142),
    (152, 96, 80),
    (198, 180, 110),
    (84, 134, 116),
    (128, 116, 110),
    (214, 204, 184),
    (100, 96, 112),
)


def _palette_color(i: int) -> tuple[int, int, int]:
    base = _PALETTE[i % len(_PALETTE)]
    shade = int(16 * math.sin(i * 1.9))
    return (
        max(0, min(255, base[0] + shade)),
        max(0, min(255, base[1] + shade)),
        max(0, min(255, base[2] + shade)),
    )


def _draw_hatched_plate_weave(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Diagonal double hatch under a lattice of tinted plates with rivets."""
    draw.rectangle([0, 0, w, h], fill=(30, 32, 38))
    step = max(26, min(w, h) // 18)
    for x in range(-h, w + h, step):
        draw.line([(x, 0), (x + h, h)], fill=(96, 104, 118), width=max(1, step // 14))
        draw.line([(x + h, 0), (x, h)], fill=(56, 64, 76), width=max(1, step // 20))
    cw = max(24, w // 22)
    ch = max(20, h // 18)
    rows = max(2, h // ch + 2)
    cols = max(2, w // cw + 2)
    for r in range(rows):
        for c in range(cols):
            jx = int(math.sin(r * 3.1 + c * 4.3) * (cw * 0.20))
            jy = int(math.cos(r * 2.3 + c * 3.7) * (ch * 0.20))
            x0 = c * cw + jx
            y0 = r * ch + jy
            x1 = x0 + cw - 2
            y1 = y0 + ch - 2
            col = _palette_color(r * 7 + c * 13)
            draw.rectangle([x0, y0, x1, y1], outline=col, width=2)
            cx = (x0 + x1) // 2
            cy = (y0 + y1) // 2
            draw.rectangle([cx - 2, cy - 2, cx + 2, cy + 2], fill=(240, 236, 224))
            draw.line([(x0 + 3, y1 - 3), (x1 - 3, y1 - 3)], fill=(22, 22, 26), width=1)


def _draw_concentric_ring_field(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Lattice of concentric rings with bright cross ticks."""
    draw.rectangle([0, 0, w, h], fill=(40, 44, 52))
    step = max(30, min(w, h) // 16)
    for gy in range(0, h + step, step):
        for gx in range(0, w + step, step):
            for k in range(1, 4):
                r = max(2, step * k // 8)
                shade = 60 + ((gx // step + gy // step + k) % 4) * 30
                draw.ellipse([gx - r, gy - r, gx + r, gy + r], outline=(shade, shade + 6, shade + 12), width=1)
            draw.line([(gx - step // 4, gy), (gx + step // 4, gy)], fill=(200, 196, 180), width=2)
            draw.line([(gx, gy - step // 4), (gx, gy + step // 4)], fill=(200, 196, 180), width=2)


def _draw_fractal_checker_jitter(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Jittered checker of alternating tints with nested sub-cell outlines."""
    draw.rectangle([0, 0, w, h], fill=(22, 24, 28))
    big = max(40, min(w, h) // 10)
    rows = max(2, h // big + 2)
    cols = max(2, w // big + 2)
    for r in range(rows):
        for c in range(cols):
            x0 = c * big
            y0 = r * big
            fill = _palette_color(r * 5 + c * 9) if (r + c) % 2 == 0 else (26, 28, 32)
            draw.rectangle([x0, y0, x0 + big - 1, y0 + big - 1], fill=fill)
            sub = max(6, big // 3)
            for sr in range(3):
                for sc in range(3):
                    jx = int(math.sin(r * 2.1 + sr * 1.7 + c * 1.3 + sc * 2.9) * sub * 0.3)
                    jy = int(math.cos(r * 1.9 + sr * 2.3 + c * 2.7 + sc * 1.1) * sub * 0.3)
                    sx = x0 + sc * sub + jx
                    sy = y0 + sr * sub + jy
                    shade = (sx * 7 + sy * 13) % 256
                    draw.rectangle(
                        [sx, sy, sx + max(2, sub // 2), sy + max(2, sub // 2)],
                        outline=(shade, shade, shade),
                        width=1,
                    )


def _build_speckled_quartz_gravel(w: int, h: int) -> Image.Image:
    """Seeded full-frame gravel: per-pixel variation plus bright/dark quartz grains."""
    rng = np.random.RandomState(515151)
    lum = (96 + rng.randint(-45, 46, (h, w))).astype(np.int16)
    n_grains = max(200, (w * h) // 700)
    for _ in range(n_grains):
        px = int(rng.rand() * w)
        py = int(rng.rand() * h)
        r = 1 + int(rng.rand() * 4)
        val = 228 if rng.rand() > 0.5 else 28
        lum[max(0, py - r) : min(h, py + r + 1), max(0, px - r) : min(w, px + r + 1)] = val
    lum = np.clip(lum, 0, 255)
    rgb = np.stack(
        [lum, np.clip(lum + 5, 0, 255), np.clip(lum + 9, 0, 255)], axis=-1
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


def _draw_asymmetric_perimeter_bands(
    draw: ImageDraw.ImageDraw, w: int, h: int, frame_rect: tuple[int, int, int, int] | None = None
) -> None:
    """Asymmetric bright/dark contrast bands painted on the VISIBLE frame perimeter.

    The world is overscanned; bands sit on the declared visible frame rectangle so
    the reference crop truly contains the contrast (they are never cropped out).
    """
    if frame_rect is None:
        fx0, fy0, fw, fh = 0, 0, w, h
    else:
        fx0, fy0, fw, fh = frame_rect

    draw.rectangle([0, 0, w, h], fill=(46, 48, 54))
    step = max(14, min(w, h) // 20)
    for y in range(step, h - step, step):
        v = 60 + int(26 * math.sin(y * 0.06))
        draw.line([(step, y), (w - step, y)], fill=(v, v + 3, v + 7), width=2)
    rng = np.random.RandomState(828282)
    for _ in range(max(50, (w * h) // 300)):
        px = step + int(rng.rand() * max(1, w - 2 * step))
        py = step + int(rng.rand() * max(1, h - 2 * step))
        col = (224, 218, 200) if rng.rand() > 0.5 else (20, 20, 24)
        draw.rectangle([px, py, px + 2, py + 2], fill=col)
        draw.line([(px - 3, py), (px + 3, py)], fill=(150, 146, 134), width=1)

    band = max(6, min(fw, fh) // 36)
    segments = [
        (16, 16, 18),
        (212, 206, 190),
        (24, 26, 32),
        (176, 152, 92),
        (30, 44, 58),
        (226, 222, 210),
        (12, 12, 14),
        (206, 202, 192),
        (40, 70, 60),
        (232, 230, 220),
    ]
    per = 2 * (fw + fh)
    n_seg = max(10, per // max(1, band * 6))
    for s in range(n_seg):
        c = segments[s % len(segments)]
        t0 = (s * per) // n_seg
        t1 = ((s + 1) * per) // n_seg
        for t in range(t0, max(t0 + 1, t1)):
            for dx, dy in _perimeter_pixel(t % per, fw, fh, band, fx0, fy0):
                draw.point((min(max(dx, 0), w - 1), min(max(dy, 0), h - 1)), fill=c)


def _draw_weak_rim_ribbed(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Weakly contrasted ribbed surface with faint diagonal 2D support (genuine at corners)."""
    draw.rectangle([0, 0, w, h], fill=(118, 122, 126))
    band_h = max(10, h // 18)
    for i, y in enumerate(range(0, h, band_h)):
        delta = 3 if i % 2 == 0 else -3
        draw.rectangle([0, y, w, y + band_h], fill=(118 + delta, 122 + delta, 126 + delta))
    step = max(22, min(w, h) // 14)
    for x in range(-h, w + h, step):
        draw.line([(x, 0), (x + h, h)], fill=(126, 130, 134), width=1)
        draw.line([(x + h, 0), (x, h)], fill=(110, 114, 118), width=1)
    rng = np.random.RandomState(616161)
    for _ in range(max(60, (w * h) // 1500)):
        sx = int(rng.rand() * w)
        sy = int(rng.rand() * h)
        r = 1 + int(rng.rand() * 3)
        draw.ellipse([sx - r, sy - r, sx + r, sy + r], fill=(122, 126, 130))


def _draw_dark_rim_granular(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Dark, low-contrast, genuinely granular surface (observable structure)."""
    draw.rectangle([0, 0, w, h], fill=(34, 34, 36))
    rng = np.random.RandomState(717171)
    for y in range(0, h, 4):
        v = 34 + int(7 * math.sin(y * 0.27))
        draw.line([(0, y), (w, y)], fill=(v, v, v + 2), width=1)
    for _ in range(max(90, (w * h) // 1200)):
        px = int(rng.rand() * w)
        py = int(rng.rand() * h)
        v = 30 + int(rng.rand() * 28)
        draw.rectangle([px, py, px + 1, py + 1], fill=(v, v, v + 2))
    for _ in range(max(12, (w * h) // 40000)):
        kx = int(rng.rand() * w)
        ky = int(rng.rand() * h)
        draw.ellipse([kx - 4, ky - 4, kx + 4, ky + 4], outline=(58, 58, 60), width=1)


_DRAWERS: dict[str, Any] = {
    "hatched_plate_weave": _draw_hatched_plate_weave,
    "concentric_ring_field": _draw_concentric_ring_field,
    "fractal_checker_jitter": _draw_fractal_checker_jitter,
    "weak_rim_ribbed": _draw_weak_rim_ribbed,
    "dark_rim_granular": _draw_dark_rim_granular,
}


def build_admission_v5_world(
    motif: str, w: int, h: int, frame_rect: tuple[int, int, int, int] | None = None
) -> Image.Image:
    """Builds a deterministic PIL image for the specified admission v5 motif.

    Unknown motifs fall back to the hatched plate weave world.
    """
    if motif == "speckled_quartz_gravel":
        return _build_speckled_quartz_gravel(w, h)
    img = Image.new("RGB", (w, h), (30, 32, 38))
    draw = ImageDraw.Draw(img)
    if motif == "asymmetric_perimeter_bands":
        _draw_asymmetric_perimeter_bands(draw, w, h, frame_rect)
    else:
        _DRAWERS.get(motif, _draw_hatched_plate_weave)(draw, w, h)
    return img
