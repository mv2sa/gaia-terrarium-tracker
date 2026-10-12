"""Procedural motifs, trajectories, and transform math for TS00 iteration fixtures.

Independent of any candidate geometry. Uses only NumPy/Pillow. All constructions
are deterministic and analytically defined; the overscanned world is drawn once
and each frame is a Pillow warp of it (no np.roll / wrap / padding in observed
areas).
"""

from __future__ import annotations

import math

import numpy as np
from PIL import Image, ImageDraw


def _shale_strata(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Layered shale strata: alternating bands, bright seams, cross cracks."""
    draw.rectangle([0, 0, w, h], fill=(58, 54, 50))
    band = max(10, h // 22)
    for i, y in enumerate(range(0, h, band)):
        shade = (74, 70, 64) if i % 2 == 0 else (46, 42, 38)
        skew = band // 3 if i % 3 == 0 else 0
        draw.polygon([(0, y), (w, y + skew), (w, y + band), (0, y + band)], fill=shade)
    seam = max(24, h // 26)
    for i, y in enumerate(range(seam, h, seam * 2)):
        dy = h // 40 if i % 2 == 0 else -(h // 40)
        draw.line([(0, y), (w, y + dy)], fill=(150, 140, 124), width=2)
    step = max(20, w // 12)
    for i, x in enumerate(range(0, w, step)):
        yy = (i * 53) % max(1, h)
        draw.line([(x, yy), (x + step // 2, yy + h // 10)], fill=(30, 28, 26), width=2)


def _fern_fronds(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Curved fern fronds with paired leaflets rising from the base."""
    draw.rectangle([0, 0, w, h], fill=(18, 34, 20))
    fronds = max(3, w // 220)
    for f in range(fronds):
        base_x = int((f + 0.5) * w / fronds)
        spine = []
        for k in range(0, 13):
            t = k / 12.0
            x = int(base_x + math.sin(t * 1.2 + f * 0.7) * w * 0.10)
            y = int(h - t * h * 0.92)
            spine.append((x, y))
        for p1, p2 in zip(spine[:-1], spine[1:]):
            draw.line([p1, p2], fill=(58, 118, 54), width=3)
        for k in range(1, 13):
            x, y = spine[k]
            leaf = max(10, w // 30)
            ang = 0.9 - (k / 12.0) * 0.6
            draw.line([(x, y), (x - int(leaf), y - int(leaf * ang))], fill=(92, 162, 82), width=2)
            draw.line([(x, y), (x + int(leaf), y - int(leaf * ang))], fill=(80, 150, 72), width=2)


def _moss_grain(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Fine granular moss speckle on a dark substrate."""
    draw.rectangle([0, 0, w, h], fill=(34, 56, 30))
    rng = np.random.RandomState(7)
    count = max(50, (w * h) // 240)
    for _ in range(count):
        x = int(rng.rand() * w)
        y = int(rng.rand() * h)
        r = 1 + int(rng.rand() * 3)
        g = 70 + int(rng.rand() * 90)
        draw.ellipse([x - r, y - r, x + r, y + r], fill=(g // 2, g, g * 3 // 5))


def _copper_ore(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Mottled copper ore: metallic and oxidised patches on dark rock."""
    draw.rectangle([0, 0, w, h], fill=(40, 36, 32))
    rng = np.random.RandomState(11)
    cols = [(150, 90, 40), (60, 140, 140), (190, 120, 60), (50, 100, 110)]
    count = max(40, (w * h) // 900)
    for k in range(count):
        x = rng.rand() * w
        y = rng.rand() * h
        r = 6 + rng.rand() * min(w, h) * 0.05
        draw.ellipse([x - r, y - r, x + r, y + r], fill=cols[k % len(cols)], outline=(20, 18, 16))


def _bamboo_screen(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Vertical bamboo poles with nodes and horizontal ties."""
    draw.rectangle([0, 0, w, h], fill=(60, 64, 40))
    pw = max(14, w // 14)
    for x in range(0, w, pw * 2):
        draw.rectangle([x, 0, x + pw, h], fill=(120, 140, 70), outline=(80, 95, 45))
        for y in range(0, h, max(40, h // 10)):
            draw.line([(x, y), (x + pw, y)], fill=(70, 85, 40), width=3)
    for y in range(h // 6, h, max(20, h // 3)):
        draw.line([(0, y), (w, y)], fill=(90, 70, 40), width=4)


def _cork_ribbon(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Cork ribbons: banded cork with speckle and wavy seams."""
    draw.rectangle([0, 0, w, h], fill=(120, 96, 66))
    rng = np.random.RandomState(3)
    rib = max(16, h // 16)
    for i, y in enumerate(range(0, h, rib)):
        col = (150, 124, 88) if i % 2 == 0 else (104, 82, 56)
        draw.rectangle([0, y, w, y + rib], fill=col)
        speck = max(10, w // 24)
        for _ in range(speck):
            x = rng.rand() * w
            yy = y + rng.rand() * rib
            draw.rectangle([x, yy, x + 2, yy + 2], fill=(80, 62, 42) if i % 2 == 0 else (170, 146, 110))
    for y in range(rib, h, rib * 3):
        pts = [(x, y + int(math.sin(x * 0.02) * rib * 0.5)) for x in range(0, w + 20, 20)]
        for p1, p2 in zip(pts[:-1], pts[1:]):
            draw.line([p1, p2], fill=(70, 54, 36), width=3)


def _lichen_crust(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Concentric lichen crust patches on a pale rock base."""
    draw.rectangle([0, 0, w, h], fill=(70, 74, 66))
    rng = np.random.RandomState(5)
    count = max(6, (w * h) // 6000)
    for _ in range(count):
        cx = rng.rand() * w
        cy = rng.rand() * h
        r = 8 + rng.rand() * min(w, h) * 0.06
        for ring in range(4, 0, -1):
            rr = r * ring / 4.0
            col = (140, 150, 120) if ring % 2 == 0 else (110, 124, 104)
            draw.ellipse([cx - rr, cy - rr * 0.8, cx + rr, cy + rr * 0.8], outline=col, width=2)
        draw.ellipse([cx - 3, cy - 3, cx + 3, cy + 3], fill=(170, 178, 150))


def _periodic_lowdetail(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Featureless low-detail canvas with a faint vertical sinusoidal gradient."""
    draw.rectangle([0, 0, w, h], fill=(128, 128, 128))
    step = max(4, w // 200)
    for x in range(0, w, step):
        v = int(128 + 3 * math.sin(x * 0.1))
        draw.line([(x, 0), (x, h)], fill=(v, v, v), width=step)


def build_iteration_world(motif: str, w: int, h: int) -> Image.Image:
    """Builds the overscanned analytic world image for the requested motif."""
    img = Image.new("RGB", (w, h), (32, 32, 32))
    draw = ImageDraw.Draw(img)
    if motif == "shale_strata":
        _shale_strata(draw, w, h)
    elif motif == "fern_fronds":
        _fern_fronds(draw, w, h)
    elif motif == "moss_grain":
        _moss_grain(draw, w, h)
    elif motif == "copper_ore":
        _copper_ore(draw, w, h)
    elif motif == "bamboo_screen":
        _bamboo_screen(draw, w, h)
    elif motif == "cork_ribbon":
        _cork_ribbon(draw, w, h)
    elif motif == "lichen_crust":
        _lichen_crust(draw, w, h)
    elif motif == "periodic_lowdetail":
        _periodic_lowdetail(draw, w, h)
    else:
        _shale_strata(draw, w, h)
    return img


def overscan_margin(size: int) -> int:
    """Bounded overscan margin: covers translation + rotation + scale extent."""
    return max(8, int(0.02 * size) + 4)


def trajectory_factors(name: str, t: float) -> tuple[float, float, float, float]:
    """Returns normalised (tx, ty, rot, scale) factors with value 0 at t=0."""
    if name == "triangle":
        s = 1.0 - abs(2.0 * t - 1.0)
        return (s, s, s, s)
    if name == "chirp":
        s = math.sin(2.0 * math.pi * (t + 1.5 * t * t))
        return (s, s, s, s)
    if name == "damped":
        s = math.exp(-2.5 * t) * math.sin(2.0 * math.pi * 3.0 * t)
        return (s, s, s, s)
    if name == "ease":
        s = t * t * (3.0 - 2.0 * t)
        return (s, s, s, s)
    if name == "zigzag":
        s = 1.0 - abs(2.0 * ((3.0 * t) % 1.0) - 1.0)
        return (s, s, s, s)
    if name == "spiral":
        r = t
        th = 4.0 * math.pi * t
        return (r * math.cos(th), r * math.sin(th), r, r)
    if name == "none":
        return (0.0, 0.0, 0.0, 0.0)
    return (0.0, 0.0, 0.0, 0.0)


def truth_matrix(w: int, h: int, tx: float, ty: float, rot_deg: float, scale: float) -> np.ndarray:
    """Reference pixel-center -> source pixel-center affine transform G_i.

    Rotation and scale are centred on the declared image pixel centre
    ((w-1)/2, (h-1)/2), then translation is applied. Integer coordinates are
    pixel centres (matches Pillow's AFFINE convention exactly).
    """
    cx = (w - 1) / 2.0
    cy = (h - 1) / 2.0
    rad = math.radians(rot_deg)
    c = math.cos(rad)
    s = math.sin(rad)
    s_mat = np.array([[scale, 0.0, cx * (1.0 - scale)], [0.0, scale, cy * (1.0 - scale)], [0.0, 0.0, 1.0]], dtype=np.float64)
    r_mat = np.array([[c, -s, cx - c * cx + s * cy], [s, c, cy - s * cx - c * cy], [0.0, 0.0, 1.0]], dtype=np.float64)
    t_mat = np.array([[1.0, 0.0, tx], [0.0, 1.0, ty], [0.0, 0.0, 1.0]], dtype=np.float64)
    return t_mat @ r_mat @ s_mat


def _pixel_center_affine(m: np.ndarray) -> tuple[float, float, float, float, float, float]:
    """Converts an index-space (pixel-centre) affine to Pillow AFFINE data.

    Pillow's ``Image.transform`` samples the input in corner-based coordinates:
    pixel *i* has its centre at continuous coordinate ``i + 0.5``. All truth
    matrices and reported coordinates here use pixel-centre indices (centre at
    integer ``i``). Feeding ``m`` to Pillow directly is therefore off by a
    half-pixel term that only cancels for pure translation; rotation and scale
    expose it (observed ~4e-3 px error at 0.75 deg / scale 1.005). Conjugating by
    a half-pixel shift, ``H(+0.5) @ m @ H(-0.5)``, makes the index-centre truth
    match the rendered output exactly for translations, rotations, and scales.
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
