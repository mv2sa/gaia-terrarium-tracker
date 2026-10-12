"""TS00 local synthetic qualification fixtures for timelapse stabilization.

Provides procedurally generated test cases with exact analytical ground-truth
transforms, landmarks, timestamps, and diverse visual motifs across tuning and
heldout splits. Independent from candidate geometry helpers.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from vision.tests.stabilization_fixtures_catalog import (
    CATALOG_DEFINITIONS,
    case_catalog,
)

__all__ = ["case_catalog", "generate_case"]


def _draw_geometric_motif(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Draw geometric shapes, diagonal stripes, and grid patterns."""
    draw.rectangle([0, 0, w, h], fill=(42, 50, 58))
    # Diagonal stripes
    stripe_w = max(16, min(w, h) // 16)
    for x in range(-h, w + h, stripe_w * 2):
        draw.line([(x, 0), (x + h, h)], fill=(56, 66, 76), width=stripe_w)
    # Concentric circles
    cx, cy = w // 2, h // 2
    for r in range(min(w, h) // 4, 10, -max(12, min(w, h) // 20)):
        draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=(80, 110, 140), width=3)
    # High-contrast rectangles
    rw, rh = max(20, w // 6), max(20, h // 6)
    draw.rectangle([w // 6, h // 6, w // 6 + rw, h // 6 + rh], fill=(170, 130, 50), outline=(220, 190, 80), width=2)
    draw.rectangle([w - w // 3, h - h // 3, w - w // 3 + rw, h - h // 3 + rh], fill=(50, 140, 120), outline=(80, 200, 170), width=2)
    # Crosshairs
    draw.line([(0, cy), (w, cy)], fill=(100, 115, 125), width=2)
    draw.line([(cx, 0), (cx, h)], fill=(100, 115, 125), width=2)


def _draw_naturalistic_leaves_motif(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Draw organic foliage motifs with overlapping leaves and veins."""
    draw.rectangle([0, 0, w, h], fill=(22, 38, 24))
    leaf_cols = [(35, 75, 40), (48, 105, 52), (65, 135, 70), (80, 95, 45)]
    nx = max(4, w // 40)
    ny = max(4, h // 40)
    for iy in range(ny):
        for ix in range(nx):
            px = int((ix + 0.5) * (w / nx))
            py = int((iy + 0.5) * (h / ny))
            col = leaf_cols[(ix * 7 + iy * 13) % len(leaf_cols)]
            rad = max(10, min(w, h) // 14)
            # Leaf polygon
            poly = [
                (px, py - rad),
                (px + int(rad * 0.7), py),
                (px, py + rad),
                (px - int(rad * 0.7), py),
            ]
            draw.polygon(poly, fill=col, outline=(90, 160, 95))
            draw.line([(px, py - rad), (px, py + rad)], fill=(110, 185, 115), width=1)


def _draw_rock_bark_motif(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Draw rock and bark terrarium wall motif with fissures and mineral speckles."""
    draw.rectangle([0, 0, w, h], fill=(48, 36, 28))
    # Horizontal fissures
    step_y = max(12, h // 18)
    for y in range(0, h, step_y):
        fill_col = (28, 20, 15) if (y // step_y) % 2 == 0 else (72, 58, 46)
        draw.rectangle([0, y, w, y + max(3, step_y // 3)], fill=fill_col)
    # Rock facets
    facet_cols = [(85, 80, 75), (110, 105, 95), (65, 60, 55)]
    for i in range(12):
        fx = (i * 97) % max(1, w - 40)
        fy = (i * 73) % max(1, h - 30)
        f_col = facet_cols[i % len(facet_cols)]
        draw.polygon([(fx, fy), (fx + 35, fy + 8), (fx + 25, fy + 26), (fx - 5, fy + 18)], fill=f_col, outline=(30, 25, 20))
    # Mineral speckles
    for j in range(25):
        sx = (j * 137) % w
        sy = (j * 89) % h
        draw.rectangle([sx, sy, sx + 2, sy + 2], fill=(175, 165, 155))


def _draw_substrate_sand_motif(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Draw substrate sand motif with pebble ellipses and granular tones."""
    draw.rectangle([0, 0, w, h], fill=(140, 120, 90))
    # Dune shading bands
    band_h = max(24, h // 8)
    for y in range(0, h, band_h):
        shade = (128, 108, 80) if (y // band_h) % 2 == 0 else (148, 128, 98)
        draw.rectangle([0, y, w, y + band_h], fill=shade)
    # Scattered pebbles
    pebble_cols = [(95, 80, 60), (175, 155, 125), (115, 98, 72), (200, 185, 150)]
    for k in range(50):
        px = (k * 71) % max(1, w - 12)
        py = (k * 109) % max(1, h - 8)
        pw = 4 + (k % 8)
        ph = 3 + ((k * 3) % 6)
        p_col = pebble_cols[k % len(pebble_cols)]
        draw.ellipse([px, py, px + pw, py + ph], fill=p_col, outline=(70, 58, 44))


def _draw_canopy_vines_motif(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Draw canopy vines with curved trails and wire mesh background."""
    draw.rectangle([0, 0, w, h], fill=(18, 30, 24))
    # Wire mesh screen
    mesh_step = max(10, min(w, h) // 25)
    for x in range(0, w, mesh_step):
        draw.line([(x, 0), (x, h)], fill=(32, 46, 38), width=1)
    for y in range(0, h, mesh_step):
        draw.line([(0, y), (w, y)], fill=(32, 46, 38), width=1)
    # Continuous vines
    vine_cols = [(65, 100, 48), (90, 68, 38), (48, 80, 36)]
    for v in range(4):
        y_start = (v + 1) * (h // 5)
        points = []
        for x in range(0, w + 30, max(20, w // 10)):
            offset_y = int(math.sin((x + v * 45) * 0.04) * (h // 12))
            points.append((x, y_start + offset_y))
        for p1, p2 in zip(points[:-1], points[1:]):
            draw.line([p1, p2], fill=vine_cols[v % len(vine_cols)], width=max(3, min(w, h) // 50))


def _draw_wood_driftwood_motif(draw: ImageDraw.ImageDraw, w: int, h: int) -> None:
    """Draw driftwood log motif with knot ellipses, concentric rings, and lichen."""
    draw.rectangle([0, 0, w, h], fill=(92, 66, 46))
    # Wood grain bands
    grain_step = max(8, h // 25)
    for y in range(0, h, grain_step):
        col = (78, 54, 36) if (y // grain_step) % 2 == 0 else (105, 78, 55)
        draw.rectangle([0, y, w, y + max(2, grain_step // 2)], fill=col)
    # Knot ellipses with concentric rings
    knots = [(w // 3, h // 3), (2 * w // 3, 2 * h // 3)]
    for kx, ky in knots:
        for r in range(max(15, min(w, h) // 8), 4, -max(4, min(w, h) // 35)):
            draw.ellipse([kx - r * 2, ky - r, kx + r * 2, ky + r], outline=(50, 32, 20), width=2)
        draw.ellipse([kx - 8, ky - 4, kx + 8, ky + 4], fill=(35, 22, 12))
    # Lichen spots
    lichen_cols = [(140, 158, 126), (168, 184, 148)]
    for li in range(8):
        lx = (li * 113) % max(1, w - 25)
        ly = (li * 97) % max(1, h - 20)
        draw.ellipse([lx, ly, lx + 20, ly + 14], fill=lichen_cols[li % len(lichen_cols)])


def _create_world_background(motif: str, w: int, h: int) -> Image.Image:
    """Creates overscanned world background image for the requested motif."""
    img = Image.new("RGB", (w, h), (30, 30, 30))
    draw = ImageDraw.Draw(img)
    if motif == "tuning_geometric":
        _draw_geometric_motif(draw, w, h)
    elif motif == "tuning_naturalistic_leaves":
        _draw_naturalistic_leaves_motif(draw, w, h)
    elif motif == "tuning_rock_bark":
        _draw_rock_bark_motif(draw, w, h)
    elif motif == "heldout_substrate_sand":
        _draw_substrate_sand_motif(draw, w, h)
    elif motif == "heldout_canopy_vines":
        _draw_canopy_vines_motif(draw, w, h)
    elif motif == "heldout_wood_driftwood":
        _draw_wood_driftwood_motif(draw, w, h)
    elif motif == "periodic_lowdetail":
        # Low-detail featureless canvas with faint sinusoidal gradient
        draw.rectangle([0, 0, w, h], fill=(128, 128, 128))
        for x in range(0, w, 4):
            v = int(128 + 3 * math.sin(x * 0.1))
            draw.line([(x, 0), (x, h)], fill=(v, v, v), width=4)
    else:
        # Default fallback motif
        _draw_geometric_motif(draw, w, h)
    return img


def _compute_truth_matrix(
    w: int,
    h: int,
    tx: float,
    ty: float,
    rot_deg: float,
    scale: float,
) -> np.ndarray:
    """Builds 3x3 reference-to-source ground truth matrix G_i."""
    cx = w / 2.0
    cy = h / 2.0
    rad = math.radians(rot_deg)
    cos_a = math.cos(rad)
    sin_a = math.sin(rad)

    # Scale around center
    s_mat = np.array([
        [scale, 0.0, cx * (1.0 - scale)],
        [0.0, scale, cy * (1.0 - scale)],
        [0.0, 0.0, 1.0],
    ], dtype=np.float64)

    # Rotate around center
    r_mat = np.array([
        [cos_a, -sin_a, cx * (1.0 - cos_a) + cy * sin_a],
        [sin_a, cos_a, cy * (1.0 - cos_a) - cx * sin_a],
        [0.0, 0.0, 1.0],
    ], dtype=np.float64)

    # Translation
    t_mat = np.array([
        [1.0, 0.0, tx],
        [0.0, 1.0, ty],
        [0.0, 0.0, 1.0],
    ], dtype=np.float64)

    # Composite: G_i = T * R * S
    return t_mat @ r_mat @ s_mat


def generate_case(case_id: str) -> dict[str, Any]:
    """Generates synthetic qualification case with ground-truth data.

    Returns:
        dict with id, split, family, expected, frames, truth, landmarks,
        timestamps, source_ids, width, height, description.
    """
    if case_id not in CATALOG_DEFINITIONS:
        raise KeyError(f"Unknown case_id: {case_id}")

    conf = CATALOG_DEFINITIONS[case_id]
    w = int(conf["width"])
    h = int(conf["height"])
    n_frames = int(conf["frame_count"])
    traj = conf.get("trajectory", "none")
    bg_name = conf.get("background", "tuning_geometric")

    # Compute overscanned world dimensions with margin
    mx = max(32, int(w * 0.20))
    my = max(24, int(h * 0.20))
    world_w = w + 2 * mx
    world_h = h + 2 * my

    # Landmarks distributed in interior 9-point grid in reference frame
    landmarks = [
        [round(px, 2), round(py, 2)]
        for py in [0.25 * h, 0.50 * h, 0.75 * h]
        for px in [0.25 * w, 0.50 * w, 0.75 * w]
    ]

    timestamps = [round(i * 1.5, 3) for i in range(n_frames)]
    source_ids = [f"{case_id}_f{i:03d}" for i in range(n_frames)]

    # Handle negative cases with special generators
    if bg_name == "unrelated_histogram":
        frames: list[np.ndarray] = []
        truth: list[np.ndarray] = []
        motifs = ["tuning_geometric", "tuning_naturalistic_leaves", "tuning_rock_bark", "heldout_substrate_sand"]
        for i in range(n_frames):
            img = _create_world_background(motifs[i % len(motifs)], w, h)
            frames.append(np.array(img, dtype=np.uint8))
            truth.append(np.eye(3, dtype=np.float64))
        return {
            "id": case_id,
            "split": conf["split"],
            "family": conf["family"],
            "expected": conf["expected"],
            "frames": frames,
            "truth": truth,
            "landmarks": landmarks,
            "timestamps": timestamps,
            "source_ids": source_ids,
            "width": w,
            "height": h,
            "description": conf["description"],
        }

    if bg_name == "mismatch_middle":
        frames = []
        truth = []
        world_img = _create_world_background("tuning_rock_bark", world_w, world_h)
        for i in range(n_frames):
            if i == 2:
                # Corrupted / mismatched middle frame (inverted noise block)
                corrupt_img = Image.new("RGB", (w, h), (240, 10, 10))
                draw_c = ImageDraw.Draw(corrupt_img)
                draw_c.rectangle([10, 10, w - 10, h - 10], fill=(20, 240, 20))
                frames.append(np.array(corrupt_img, dtype=np.uint8))
            else:
                m_aff = (1.0, 0.0, float(mx), 0.0, 1.0, float(my))
                frame_img = world_img.transform((w, h), Image.Transform.AFFINE, data=m_aff, resample=Image.Resampling.BILINEAR)
                frames.append(np.array(frame_img, dtype=np.uint8))
            truth.append(np.eye(3, dtype=np.float64))
        return {
            "id": case_id,
            "split": conf["split"],
            "family": conf["family"],
            "expected": conf["expected"],
            "frames": frames,
            "truth": truth,
            "landmarks": landmarks,
            "timestamps": timestamps,
            "source_ids": source_ids,
            "width": w,
            "height": h,
            "description": conf["description"],
        }

    world_img = _create_world_background(bg_name, world_w, world_h)
    frames = []
    truth = []

    # Max motion targets
    trans_pct = conf.get("trans_pct", (0.0, 0.0))
    trans_px = conf.get("trans_px", None)
    max_tx = trans_px[0] if trans_px is not None else trans_pct[0] * w
    max_ty = trans_px[1] if trans_px is not None else trans_pct[1] * h
    target_rot = float(conf.get("rot_deg", 0.0))
    target_scale = float(conf.get("scale", 1.0))

    if bg_name == "crop_violation":
        max_tx = 0.18 * w
        max_ty = 0.15 * h
    elif bg_name == "ramp_drift":
        max_tx = 0.16 * w
        max_ty = 0.12 * h

    for i in range(n_frames):
        if i == 0:
            factor = 0.0
        elif traj == "step":
            factor = 0.0 if i < 4 else 1.0
        elif traj == "alternating":
            factor = 1.0 if (i % 2 == 1) else -1.0
        elif traj == "sinusoid":
            factor = math.sin(2.0 * math.pi * i / (n_frames - 1))
        elif traj == "persistent":
            factor = i / (n_frames - 1)
        elif traj == "return":
            factor = math.sin(math.pi * i / (n_frames - 1))
        else:
            factor = 0.0

        if bg_name in ("crop_violation", "ramp_drift"):
            factor = float(i) / max(1, n_frames - 1)

        tx_i = factor * max_tx
        ty_i = factor * max_ty
        rot_i = factor * target_rot
        scale_i = 1.0 + factor * (target_scale - 1.0)

        if bg_name == "reflection":
            # Non-rigid reflection across vertical center axis
            factor_refl = float(i) / max(1, n_frames - 1)
            g_mat = np.array([
                [-1.0 if factor_refl > 0.0 else 1.0, 0.0, float(w) if factor_refl > 0.0 else 0.0],
                [0.0, 1.0, 0.0],
                [0.0, 0.0, 1.0],
            ], dtype=np.float64)
        elif bg_name == "shear":
            # Affine shear matrix
            shear_val = 0.15 * (float(i) / max(1, n_frames - 1))
            g_mat = np.array([
                [1.0, shear_val, 0.0],
                [0.0, 1.0, 0.0],
                [0.0, 0.0, 1.0],
            ], dtype=np.float64)
        elif bg_name == "perspective":
            # Projective perspective distortion
            persp_val = 0.0004 * (float(i) / max(1, n_frames - 1))
            g_mat = np.array([
                [1.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [persp_val, 0.0, 1.0],
            ], dtype=np.float64)
        else:
            g_mat = _compute_truth_matrix(w, h, tx_i, ty_i, rot_i, scale_i)

        truth.append(g_mat)

        # Invert G_i to map source pixel coordinates to reference, then add world offset (mx, my)
        inv_g = np.linalg.inv(g_mat)
        offset_mat = np.array([
            [1.0, 0.0, float(mx)],
            [0.0, 1.0, float(my)],
            [0.0, 0.0, 1.0],
        ], dtype=np.float64)
        m_src_to_world = offset_mat @ inv_g

        if bg_name == "perspective" and i > 0:
            persp_data = (
                float(m_src_to_world[0, 0]),
                float(m_src_to_world[0, 1]),
                float(m_src_to_world[0, 2]),
                float(m_src_to_world[1, 0]),
                float(m_src_to_world[1, 1]),
                float(m_src_to_world[1, 2]),
                float(m_src_to_world[2, 0]),
                float(m_src_to_world[2, 1]),
            )
            frame_img = world_img.transform(
                (w, h),
                Image.Transform.PERSPECTIVE,
                data=persp_data,
                resample=Image.Resampling.BILINEAR,
            )
        else:
            m_aff = (
                float(m_src_to_world[0, 0]),
                float(m_src_to_world[0, 1]),
                float(m_src_to_world[0, 2]),
                float(m_src_to_world[1, 0]),
                float(m_src_to_world[1, 1]),
                float(m_src_to_world[1, 2]),
            )
            frame_img = world_img.transform(
                (w, h),
                Image.Transform.AFFINE,
                data=m_aff,
                resample=Image.Resampling.BILINEAR,
            )

        # Apply specific dynamic layer or effect if configured
        if traj == "exposure":
            # Exposure drift
            exp_factor = 1.0 + 0.15 * math.sin(i * math.pi / max(1, n_frames - 1))
            arr = np.array(frame_img, dtype=np.float32)
            arr = np.clip(arr * exp_factor, 0, 255).astype(np.uint8)
            frame_img = Image.fromarray(arr)
        elif traj == "shadow":
            # Moving soft shadow ellipse
            draw_sh = ImageDraw.Draw(frame_img, "RGBA")
            sx = int(0.15 * w + i * (0.65 * w / max(1, n_frames - 1)))
            sy = int(0.50 * h)
            rx, ry = max(25, int(0.20 * w)), max(20, int(0.25 * h))
            draw_sh.ellipse([sx - rx, sy - ry, sx + rx, sy + ry], fill=(0, 0, 0, 90))
        elif traj == "foreground":
            # Moving foreground creature silhouette
            draw_fg = ImageDraw.Draw(frame_img)
            fx = int(0.10 * w + i * (0.75 * w / max(1, n_frames - 1)))
            fy = int(0.60 * h)
            body_w, body_h = max(18, int(0.12 * w)), max(10, int(0.06 * h))
            draw_fg.ellipse([fx - body_w, fy - body_h, fx + body_w, fy + body_h], fill=(40, 90, 45), outline=(20, 50, 25))
            draw_fg.ellipse([fx + body_w - 4, fy - body_h // 2, fx + body_w + 10, fy + body_h // 2], fill=(60, 110, 55))
        elif bg_name == "dominant_moving_layer":
            # Huge moving rectangle covering >75% of view
            draw_dm = ImageDraw.Draw(frame_img)
            bx = int(-0.2 * w + i * (0.4 * w / max(1, n_frames - 1)))
            by = int(0.05 * h)
            draw_dm.rectangle([bx, by, bx + int(0.85 * w), by + int(0.85 * h)], fill=(180, 40, 40), outline=(230, 80, 80))

        frame_arr = np.array(frame_img.convert("RGB"), dtype=np.uint8)

        # Apply sensor noise if configured
        noise_sigma = conf.get("noise_sigma", 0.0)
        if noise_sigma > 0.0:
            # Deterministic noise pattern derived from frame index
            rng = np.random.RandomState(seed=42 + i * 17)
            noise = rng.normal(0.0, noise_sigma, frame_arr.shape)
            frame_arr = np.clip(frame_arr.astype(np.float32) + noise, 0, 255).astype(np.uint8)

        frames.append(frame_arr)

    return {
        "id": case_id,
        "split": conf["split"],
        "family": conf["family"],
        "expected": conf["expected"],
        "frames": frames,
        "truth": truth,
        "landmarks": landmarks,
        "timestamps": timestamps,
        "source_ids": source_ids,
        "width": w,
        "height": h,
        "description": conf["description"],
    }
