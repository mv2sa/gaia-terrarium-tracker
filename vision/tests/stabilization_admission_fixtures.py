"""Fresh release admission fixtures for timelapse stabilization qualification.

Provides 12 deterministic synthetic admission test cases with exact analytical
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

from vision.tests import stabilization_admission_catalog as _catalog
from vision.tests.stabilization_admission_catalog import (
    ADMISSION_CATALOG,
    ADMISSION_FREEZE_VERSION,
    admission_case_catalog,
)

__all__ = [
    "ADMISSION_CATALOG",
    "ADMISSION_FREEZE_VERSION",
    "admission_case_catalog",
    "generate_admission_case",
    "build_admission_freeze_manifest",
    "verify_admission_freeze_manifest",
]


# --- Procedural Motifs Drawing ---


def _draw_scattered_engraved_tiles(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(36, 38, 42))
    tile_w = max(24, w // 16)
    tile_h = max(20, h // 14)
    cols = max(2, w // tile_w + 2)
    rows = max(2, h // tile_h + 2)
    tile_colors = [
        (130, 118, 102),
        (164, 150, 132),
        (98, 92, 84),
        (145, 128, 110),
        (175, 160, 140),
        (112, 106, 96),
    ]
    for r in range(rows):
        y0 = r * tile_h
        row_offset = (tile_w // 3) if r % 2 == 1 else 0
        for c in range(cols):
            x0 = c * tile_w - row_offset
            x1 = x0 + tile_w - 3
            y1 = y0 + tile_h - 3
            color = tile_colors[(r * 7 + c * 11) % len(tile_colors)]
            draw.rectangle([x0, y0, x1, y1], fill=color, outline=(24, 25, 28), width=2)
            cx = (x0 + x1) // 2
            cy = (y0 + y1) // 2
            inset_sz = max(3, min(tile_w, tile_h) // 4)
            shape_type = (r + c) % 3
            if shape_type == 0:
                draw.polygon(
                    [(cx, cy - inset_sz), (cx + inset_sz, cy), (cx, cy + inset_sz), (cx - inset_sz, cy)],
                    outline=(60, 52, 44),
                    width=1,
                )
            elif shape_type == 1:
                draw.line([(cx - inset_sz, cy), (cx + inset_sz, cy)], fill=(60, 52, 44), width=2)
                draw.line([(cx, cy - inset_sz), (cx, cy + inset_sz)], fill=(60, 52, 44), width=2)
            else:
                draw.ellipse(
                    [cx - inset_sz, cy - inset_sz, cx + inset_sz, cy + inset_sz],
                    outline=(60, 52, 44),
                    width=1,
                )


def _draw_line_drawn_pebbles(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(45, 42, 40))
    step_x = max(18, w // 20)
    step_y = max(14, h // 18)
    pebble_cols = [
        (110, 115, 120),
        (140, 130, 115),
        (90, 95, 88),
        (160, 150, 135),
        (80, 85, 92),
        (125, 110, 95),
    ]
    ny = max(2, h // step_y + 2)
    nx = max(2, w // step_x + 2)
    for iy in range(ny):
        stagger = (step_x // 2) if iy % 2 == 1 else 0
        for ix in range(nx):
            px = ix * step_x - stagger
            py = iy * step_y
            pw = max(12, int(step_x * 0.9))
            ph = max(10, int(step_y * 0.85))
            col = pebble_cols[(ix * 13 + iy * 17) % len(pebble_cols)]
            draw.ellipse([px, py, px + pw, py + ph], fill=col, outline=(22, 20, 20), width=2)
            cx = px + pw // 2
            cy = py + ph // 2
            rx = pw // 3
            ry = ph // 3
            draw.arc([cx - rx, cy - ry, cx + rx, cy + ry], start=20, end=160, fill=(50, 48, 45), width=1)
            draw.rectangle([cx - 1, cy - 1, cx + 1, cy + 1], fill=(210, 205, 195))


def _draw_staggered_mosaic(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(20, 20, 24))
    tessera_w = max(12, w // 30)
    tessera_h = max(10, h // 25)
    tessera_cols = [
        (45, 95, 135),
        (185, 110, 50),
        (35, 140, 120),
        (205, 175, 75),
        (145, 60, 50),
        (220, 215, 195),
    ]
    rows = max(2, h // tessera_h + 2)
    cols = max(2, w // tessera_w + 2)
    for r in range(rows):
        y0 = r * tessera_h
        offset = (tessera_w // 2) if r % 2 == 1 else 0
        for c in range(cols):
            x0 = c * tessera_w - offset
            col = tessera_cols[(r * 19 + c * 23) % len(tessera_cols)]
            draw.rectangle([x0, y0, x0 + tessera_w - 2, y0 + tessera_h - 2], fill=col, outline=(15, 15, 18), width=1)
            if (r + c) % 2 == 0:
                draw.rectangle([x0 + 3, y0 + 3, x0 + 5, y0 + 5], fill=(255, 255, 255))


def _draw_backlit_struts(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(30, 45, 60))
    for y in range(0, h, 8):
        v = int(40 + 35 * math.sin(y * 0.04))
        draw.line([(0, y), (w, y)], fill=(v // 2, v, v + 15), width=8)

    strut_w = max(14, w // 18)
    for x in range(0, w + strut_w, strut_w * 3):
        draw.rectangle([x, 0, x + strut_w, h], fill=(130, 125, 115), outline=(20, 20, 20), width=2)
        for y in range(strut_w // 2, h, max(20, h // 12)):
            draw.ellipse(
                [x + strut_w // 2 - 3, y - 3, x + strut_w // 2 + 3, y + 3],
                fill=(40, 40, 42),
                outline=(190, 185, 175),
            )

    brace_w = max(4, strut_w // 3)
    step = strut_w * 3
    for x in range(-h, w + h, step):
        draw.line([(x, 0), (x + h, h)], fill=(85, 80, 75), width=brace_w)
        draw.line([(x + h, 0), (x, h)], fill=(70, 68, 65), width=brace_w)


def _draw_dark_cork_rim(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(38, 28, 22))
    band_h = max(8, h // 20)
    for i, y in enumerate(range(0, h, band_h)):
        shade = (32, 22, 18) if i % 2 == 0 else (48, 36, 28)
        draw.rectangle([0, y, w, y + band_h], fill=shade)
    rng = np.random.RandomState(404)
    num_pores = max(30, (w * h) // 1200)
    for _ in range(num_pores):
        px = int(rng.rand() * w)
        py = int(rng.rand() * h)
        rx = 2 + int(rng.rand() * 6)
        ry = 1 + int(rng.rand() * 4)
        draw.ellipse([px - rx, py - ry, px + rx, py + ry], fill=(18, 12, 10))
    num_flecks = max(40, (w * h) // 1000)
    for _ in range(num_flecks):
        fx = int(rng.rand() * w)
        fy = int(rng.rand() * h)
        col = (72, 58, 44) if rng.rand() > 0.5 else (90, 74, 56)
        draw.rectangle([fx, fy, fx + 2, fy + 2], fill=col)


def _draw_weak_contrast_slate(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(108, 112, 116))
    rng = np.random.RandomState(505)
    band_h = max(12, h // 15)
    for i, y in enumerate(range(0, h, band_h)):
        delta = 3 if i % 2 == 0 else -3
        draw.rectangle([0, y, w, y + band_h], fill=(108 + delta, 112 + delta, 116 + delta))
    for _ in range(max(20, (w * h) // 2500)):
        sx = int(rng.rand() * w)
        sy = int(rng.rand() * h)
        r = 5 + int(rng.rand() * 8)
        draw.ellipse([sx - r, sy - r, sx + r, sy + r], fill=(114, 118, 122))


def _draw_flat_rim_canvas(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    draw.rectangle([0, 0, w, h], fill=(85, 88, 92))


def build_admission_world(motif: str, w: int, h: int) -> Image.Image:
    """Builds a deterministic PIL Image for the specified motif."""
    img = Image.new("RGB", (w, h), (32, 32, 32))
    draw = ImageDraw.Draw(img)
    if motif == "scattered_engraved_tiles":
        _draw_scattered_engraved_tiles(draw, w, h)
    elif motif == "line_drawn_pebbles":
        _draw_line_drawn_pebbles(draw, w, h)
    elif motif == "staggered_mosaic":
        _draw_staggered_mosaic(draw, w, h)
    elif motif == "backlit_struts":
        _draw_backlit_struts(draw, w, h)
    elif motif == "dark_cork_rim":
        _draw_dark_cork_rim(draw, w, h)
    elif motif == "weak_contrast_slate":
        _draw_weak_contrast_slate(draw, w, h)
    elif motif == "flat_rim_canvas":
        _draw_flat_rim_canvas(draw, w, h)
    else:
        _draw_scattered_engraved_tiles(draw, w, h)
    return img


# --- Geometric & Transform Helpers ---


def admission_overscan_margin(size: int) -> int:
    """Bounded overscan margin for rendering transformed positive frames."""
    return max(16, int(0.03 * size) + 8)


def admission_trajectory_factors(name: str, t: float) -> tuple[float, float, float, float]:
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


def admission_truth_matrix(w: int, h: int, tx: float, ty: float, rot_deg: float, scale: float) -> np.ndarray:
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
    mx = admission_overscan_margin(w)
    my = admission_overscan_margin(h)
    world = build_admission_world(conf["motif"], w + 2 * mx, h + 2 * my)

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
        fx, fy, fr, fs = admission_trajectory_factors(traj, t)
        g_mat = admission_truth_matrix(
            w, h, fx * max_tx, fy * max_ty, fr * max_rot, 1.0 + fs * (scale_max - 1.0)
        )
        truth.append(g_mat)
        m = offset @ np.linalg.inv(g_mat)
        data = _pixel_center_affine(m)
        img = world.transform(
            (w, h), Image.Transform.AFFINE, data=data, resample=Image.Resampling.BILINEAR
        )
        arr = np.array(img, dtype=np.uint8)
        arr = _apply_noise(arr, sigma, i, 4242)
        frames.append(arr)
    return frames, truth, mx, my


def _generate_bypass_frames(
    conf: dict[str, Any], w: int, h: int, n: int
) -> tuple[list[np.ndarray], list[np.ndarray], int, int]:
    identity = np.eye(3, dtype=np.float64)
    bg_img = build_admission_world(conf["background_motif"], w, h)

    rw = float(conf["rim_width"])
    bx = int(round(rw * w))
    by = int(round(rw * h))
    pw = w - 2 * bx
    ph = h - 2 * by

    x0 = bx
    y0 = by

    # Independent foreground texture source
    fg_source = build_admission_world(conf["foreground_motif"], pw + 40, ph + 40)
    patch = fg_source.crop((20, 20, 20 + pw, 20 + ph))

    motion = conf.get("motion_px", [5.0, 0.0])
    max_mx = float(motion[0])
    max_my = float(motion[1])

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
    base_img = build_admission_world(conf["motif"], w, h)
    base_arr = np.array(base_img, dtype=np.uint8)
    effect = conf.get("effect")

    frames: list[np.ndarray] = []
    for i in range(n):
        if i == 0:
            frames.append(base_arr.copy())
            continue
        t = i / float(n - 1) if n > 1 else 0.0
        if effect == "illumination":
            factor = 1.0 + 0.15 * math.sin(2.0 * math.pi * t)
            arr = np.clip(base_arr.astype(np.float32) * factor, 0, 255).astype(np.uint8)
            frames.append(arr)
        else:  # shadow
            im = base_img.copy()
            draw = ImageDraw.Draw(im, "RGBA")
            sx = int(0.15 * w + t * 0.70 * w)
            sy = int(0.50 * h)
            rx = max(25, int(0.20 * w))
            ry = max(20, int(0.25 * h))
            draw.ellipse([sx - rx, sy - ry, sx + rx, sy + ry], fill=(0, 0, 0, 80))
            frames.append(np.array(im.convert("RGB"), dtype=np.uint8))

    truth = [identity.copy() for _ in range(n)]
    return frames, truth, 0, 0


def generate_admission_case(case_id: str) -> dict[str, Any]:
    """Generates a deterministic admission test case dictionary with ground truth."""
    if case_id not in ADMISSION_CATALOG:
        raise KeyError(f"Unknown admission case_id: {case_id}")

    conf = ADMISSION_CATALOG[case_id]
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
        "stabilization_admission_catalog.py": _module_sha(os.path.abspath(_catalog.__file__)),
        "stabilization_admission_fixtures.py": _module_sha(os.path.abspath(__file__)),
        "test_stabilization_admission_fixtures.py": _module_sha(
            os.path.join(here, "test_stabilization_admission_fixtures.py")
        ),
    }


def build_admission_freeze_manifest() -> dict[str, Any]:
    """Builds canonical JSON-serializable freeze manifest over all 12 admission cases."""
    catalog = admission_case_catalog()
    cases_meta: list[dict[str, Any]] = []
    for entry in catalog:
        case = generate_admission_case(entry["id"])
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
        "version": ADMISSION_FREEZE_VERSION,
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
    provided_cases = {c.get("id"): c for c in provided.get("cases", [])}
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


def verify_admission_freeze_manifest(manifest: dict[str, Any]) -> None:
    """Verifies a freeze manifest against freshly generated data, raising ValueError on drift."""
    _compare_freeze_manifest(manifest, build_admission_freeze_manifest())
