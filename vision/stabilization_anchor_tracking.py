"""Fixed-sector anchor tracking for admission v3 (TS-00).

The reference tracking footprint (a 7x7 single-scale Lucas-Kanade window plus a two-analysis-pixel
derivative/interpolation halo, half-extent 5) must be wholly contained by one of eight fixed
outer-boundary sectors. Seed candidates are local goodFeaturesToTrack corners selected directly
inside those footprint masks, so no anchor is chosen by its nearest-centre pixel alone.

Each anchor is initialised by a bounded, candidate-independent zero-mean normalized correlation
search whose integer box encloses the entire unchanged similarity envelope (1% translation, 1
degree rotation, 0.99..1.01 scale) derived analytically from the anchor coordinate. The accepting
peak must reach 0.90 correlation and beat every competing peak at Chebyshev distance greater than
two by at least 0.05; flat or ambiguous patches are unavailable. Only then is the *same* shared
single-scale LK tracker refined once forward and backward from that seed. Actual observable source
eligibility depends only on the real image bounds (radius 5), never on the reference strip or on
the candidate transform, so a contradictory but observable track is never discarded.

This is spatial corroboration with one tracker on unmodified images, not an independent physical
proof, and it carries no stationarity guarantee for arbitrary scenes.
"""

from __future__ import annotations

import math
from typing import Any, Mapping

import cv2
import numpy as np

from vision.stabilization_geometry import DEFAULT_PROFILE
from vision.stabilization_registration import _lk_track_full_res

FOOTPRINT_SECTOR_NAMES: tuple[str, ...] = (
    "top_left",
    "top_right",
    "bottom_left",
    "bottom_right",
    "left_top",
    "left_bottom",
    "right_top",
    "right_bottom",
)


def create_footprint_sector_masks(
    width: int,
    height: int,
    band_ratio: float,
    analysis_size: tuple[int, int],
    footprint_radius: int,
) -> dict[str, np.ndarray]:
    """Build analysis-resolution masks whose whole footprint maps inside the full-res sector.

    A mask pixel is set only when the entire ``footprint_radius`` analysis support of that pixel
    converts, through the exact INTER_AREA resize interval, to contributing full-resolution pixels
    wholly inside the fixed outer-boundary strip and the sector half. The footprint is therefore
    contained, not merely its nearest centre.
    """
    if (
        not isinstance(width, int)
        or not isinstance(height, int)
        or isinstance(width, bool)
        or isinstance(height, bool)
        or width < 4
        or height < 4
        or not isinstance(band_ratio, (int, float))
        or isinstance(band_ratio, bool)
        or not math.isfinite(band_ratio)
        or band_ratio <= 0.0
        or band_ratio >= 0.5
        or not isinstance(footprint_radius, int)
        or isinstance(footprint_radius, bool)
        or footprint_radius < 0
    ):
        raise ValueError("invalid_mask_geometry")
    if (
        not isinstance(analysis_size, (tuple, list))
        or len(analysis_size) != 2
        or not isinstance(analysis_size[0], int)
        or not isinstance(analysis_size[1], int)
        or isinstance(analysis_size[0], bool)
        or isinstance(analysis_size[1], bool)
        or analysis_size[0] < 1
        or analysis_size[1] < 1
    ):
        raise ValueError("invalid_mask_geometry")

    w_a, h_a = int(analysis_size[0]), int(analysis_size[1])
    scale_x = float(width) / float(w_a)
    scale_y = float(height) / float(h_a)

    bx = max(1, round(width * band_ratio))
    by = max(1, round(height * band_ratio))
    mid_x = width // 2
    mid_y = height // 2

    xs = np.arange(w_a, dtype=np.float64)
    ys = np.arange(h_a, dtype=np.float64)
    x_lo = np.floor((xs - footprint_radius) * scale_x).astype(int)
    x_hi = np.ceil((xs + footprint_radius + 1) * scale_x).astype(int) - 1
    y_lo = np.floor((ys - footprint_radius) * scale_y).astype(int)
    y_hi = np.ceil((ys + footprint_radius + 1) * scale_y).astype(int) - 1

    x_in_left = (x_lo >= 0) & (x_hi < mid_x)
    x_in_right = (x_lo >= mid_x) & (x_hi <= width - 1)
    y_in_top = (y_lo >= 0) & (y_hi < by)
    y_in_bottom = (y_lo >= height - by) & (y_hi <= height - 1)
    x_in_left_band = (x_lo >= 0) & (x_hi < bx)
    x_in_right_band = (x_lo >= width - bx) & (x_hi <= width - 1)
    y_in_top_half = (y_lo >= 0) & (y_hi < mid_y)
    y_in_bottom_half = (y_lo >= mid_y) & (y_hi <= height - 1)

    masks = {
        "top_left": y_in_top[:, None] & x_in_left[None, :],
        "top_right": y_in_top[:, None] & x_in_right[None, :],
        "bottom_left": y_in_bottom[:, None] & x_in_left[None, :],
        "bottom_right": y_in_bottom[:, None] & x_in_right[None, :],
        "left_top": y_in_top_half[:, None] & x_in_left_band[None, :],
        "left_bottom": y_in_bottom_half[:, None] & x_in_left_band[None, :],
        "right_top": y_in_top_half[:, None] & x_in_right_band[None, :],
        "right_bottom": y_in_bottom_half[:, None] & x_in_right_band[None, :],
    }
    return {
        name: np.where(mask, np.uint8(255), np.uint8(0)) for name, mask in masks.items()
    }


def anchor_search_half_extent(
    anchor_a: np.ndarray,
    scale_x: float,
    scale_y: float,
    width: int,
    height: int,
    profile: Mapping[str, Any] | None = None,
    margin: int = 2,
) -> tuple[int, int]:
    """Analytic candidate-independent integer search half extents (analysis pixels).

    The unchanged similarity envelope is bounded by translation plus the rotation/scale arc over
    the anchor's own radial distance from the image centre. It depends on the anchor coordinate and
    the fixed registration limits only; the candidate transform is never consulted. This is a
    conservative analytic bound, not a physical guarantee of capture.
    """
    reg = DEFAULT_PROFILE if profile is None else profile
    cx = (width - 1) / 2.0
    cy = (height - 1) / 2.0
    px = (float(anchor_a[0]) + 0.5) * scale_x - 0.5
    py = (float(anchor_a[1]) + 0.5) * scale_y - 0.5
    radius_full = math.hypot(px - cx, py - cy)
    rot_rad = math.radians(float(reg.get("max_rotation_deg", 1.0)))
    delta_scale = max(
        1.0 - float(reg.get("min_scale", 0.99)), float(reg.get("max_scale", 1.01)) - 1.0
    )
    arc = radius_full * (rot_rad + delta_scale)
    half_x_full = float(reg.get("max_translation_ratio_x", 0.01)) * width + arc
    half_y_full = float(reg.get("max_translation_ratio_y", 0.01)) * height + arc
    return int(math.ceil(half_x_full / scale_x)) + margin, int(math.ceil(half_y_full / scale_y)) + margin


def bounded_patch_search(
    gray_ref_a: np.ndarray,
    gray_frame_a: np.ndarray,
    anchor_a: np.ndarray,
    half_x: int,
    half_y: int,
    patch_radius: int,
    min_correlation: float,
    min_separation: float,
    suppress_radius: int,
) -> dict[str, Any] | None:
    """Bounded integer zero-mean normalized correlation search around a reference anchor.

    Returns the accepted integer source seed plus its correlation and peak separation, or ``None``
    when the patch is flat, the response is non-finite, or the best peak fails the correlation or
    separation gate. The frame search window is clipped to the loaded image; no unbounded patch
    stack is retained.
    """
    h_a, w_a = gray_ref_a.shape[:2]
    ax, ay = int(anchor_a[0]), int(anchor_a[1])
    pr = int(patch_radius)
    if ax - pr < 0 or ax + pr >= w_a or ay - pr < 0 or ay + pr >= h_a:
        return None

    template = gray_ref_a[ay - pr : ay + pr + 1, ax - pr : ax + pr + 1].astype(np.float32)
    if float(template.std()) <= 0.0:
        return None

    sx0 = max(pr, ax - int(half_x))
    sx1 = min(w_a - 1 - pr, ax + int(half_x))
    sy0 = max(pr, ay - int(half_y))
    sy1 = min(h_a - 1 - pr, ay + int(half_y))
    if sx1 < sx0 or sy1 < sy0:
        return None

    region = gray_frame_a[sy0 - pr : sy1 + pr + 1, sx0 - pr : sx1 + pr + 1].astype(np.float32)
    response = cv2.matchTemplate(region, template, cv2.TM_CCOEFF_NORMED)
    if response.size == 0 or not bool(np.isfinite(response).all()):
        return None

    bi, bj = np.unravel_index(int(np.argmax(response)), response.shape)
    best = float(response[bi, bj])

    suppressed = response.copy()
    r0 = max(0, bi - int(suppress_radius))
    r1 = min(response.shape[0], bi + int(suppress_radius) + 1)
    c0 = max(0, bj - int(suppress_radius))
    c1 = min(response.shape[1], bj + int(suppress_radius) + 1)
    suppressed[r0:r1, c0:c1] = -np.inf
    if bool(np.any(np.isfinite(suppressed))):
        second = float(np.max(suppressed))
        separation = best - second
    else:
        separation = 1.0

    return {
        "anchor": (ax, ay),
        "source": (int(sx0 + bj), int(sy0 + bi)),
        "correlation": best,
        "separation": float(separation),
        "accepted": bool(best >= float(min_correlation) and separation >= float(min_separation)),
    }


def assign_footprint_sectors(
    points_a: np.ndarray, masks: Mapping[str, np.ndarray]
) -> dict[str, np.ndarray]:
    """Assign analysis-coordinate points to every sector footprint mask that contains them."""
    h_a, w_a = next(iter(masks.values())).shape[:2]
    xs = np.round(np.asarray(points_a, dtype=np.float64)[:, 0]).astype(int)
    ys = np.round(np.asarray(points_a, dtype=np.float64)[:, 1]).astype(int)
    valid = (xs >= 0) & (xs < w_a) & (ys >= 0) & (ys < h_a)
    result: dict[str, np.ndarray] = {}
    for name, mask in masks.items():
        inside = np.zeros(len(xs), dtype=bool)
        inside[valid] = mask[ys[valid], xs[valid]] > 0
        result[name] = np.where(inside)[0]
    return result


def track_anchor_correspondences(
    reference_gray_a: np.ndarray,
    frame_gray_a: np.ndarray,
    width: int,
    height: int,
    profile: Mapping[str, Any],
    scale_ref_x: float,
    scale_ref_y: float,
    scale_frame_x: float,
    scale_frame_y: float,
    norm: float,
    registration_profile: Mapping[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Detect sector-local anchors, seed them by bounded search, and refine once with shared LK.

    Returns full-resolution ``(src_pts, dst_pts)`` correspondences (source frame, destination
    reference), the sector assignment of the destination anchors, and diagnostics; or ``None`` when
    no anchor survives detection, search, refinement, and image-only eligibility.
    """
    h_a, w_a = reference_gray_a.shape[:2]
    footprint_radius = int(profile["anchor_footprint_radius_px"])
    patch_radius = int(profile["anchor_patch_radius_px"])
    corner_budget = int(profile["gftt_max_corners"])
    min_distance = max(3.0, 10.0 * float(max(h_a, w_a)) / 1920.0)

    masks = create_footprint_sector_masks(
        width,
        height,
        float(profile["perimeter_band_ratio"]),
        (w_a, h_a),
        footprint_radius,
    )

    per_sector = max(1, corner_budget // len(masks))
    unique: list[np.ndarray] = []
    sector_of_anchor: list[str] = []
    seen: set[tuple[float, float]] = set()
    for name in profile["sectors"]:
        pts_s = cv2.goodFeaturesToTrack(
            reference_gray_a,
            maxCorners=per_sector,
            qualityLevel=float(profile["gftt_quality_level"]),
            minDistance=min_distance,
            mask=masks[name],
        )
        if pts_s is None or len(pts_s) == 0:
            continue
        for pt in pts_s.reshape(-1, 2):
            key = (round(float(pt[0]), 3), round(float(pt[1]), 3))
            if key not in seen:
                seen.add(key)
                unique.append(pt)
                sector_of_anchor.append(name)
    if not unique:
        return None
    anchors = [np.asarray(pt, dtype=np.float64) for pt in unique]

    kept: list[np.ndarray] = []
    kept_sector: list[str] = []
    inits: list[tuple[float, float]] = []
    for index, anchor in enumerate(anchors):
        half_x, half_y = anchor_search_half_extent(
            anchor, scale_ref_x, scale_ref_y, width, height, registration_profile
        )
        search = bounded_patch_search(
            reference_gray_a,
            frame_gray_a,
            anchor,
            half_x,
            half_y,
            patch_radius,
            float(profile["anchor_min_correlation"]),
            float(profile["anchor_peak_separation"]),
            int(profile["anchor_peak_suppress_radius"]),
        )
        if search is None or not search["accepted"]:
            continue
        # The integer seed must itself support the radius-5 analysis footprint in the real frame
        # image; a patch that only fits radius 3 is unavailable before the tracker runs.
        seed_x, seed_y = search["source"]
        if not (
            footprint_radius <= seed_x <= w_a - 1 - footprint_radius
            and footprint_radius <= seed_y <= h_a - 1 - footprint_radius
        ):
            continue
        kept.append(anchor)
        kept_sector.append(sector_of_anchor[index])
        inits.append(search["source"])
    if not kept:
        return None

    ref_pts_a = np.array(kept, dtype=np.float32).reshape(-1, 1, 2)
    init_pts_a = np.array(inits, dtype=np.float32).reshape(-1, 1, 2)

    frame_full, ref_full, back_full, status_fwd, status_bwd, valid = _lk_track_full_res(
        reference_gray_a,
        frame_gray_a,
        ref_pts_a,
        scale_frame_x,
        scale_frame_y,
        norm,
        profile,
        win_size=(int(profile["anchor_win_size"]), int(profile["anchor_win_size"])),
        max_level=int(profile["anchor_max_level"]),
        initial_pts_a=init_pts_a,
        # Anchor-only: seed the backward pass with the known original reference coordinates so the
        # backward read cannot drift onto frame-space pixels outside the fixed 2% region.
        initial_back_pts_a=ref_pts_a,
    )
    if not (
        np.all(np.isfinite(ref_full))
        and np.all(np.isfinite(frame_full[status_fwd == 1]))
        and np.all(np.isfinite(back_full[status_bwd == 1]))
    ):
        return None

    # Observable actual-source eligibility: only the real frame bounds matter (radius 5). A
    # contradictory track is never dropped for falling outside the reference strip or the candidate.
    valid &= np.isfinite(frame_full).all(axis=1) & np.isfinite(ref_full).all(axis=1)
    if int(valid.sum()) == 0:
        return None

    ref_a_valid = ref_full[valid]
    frame_a_valid = frame_full[valid]
    back_a_valid = back_full[valid]
    valid_sectors = [kept_sector[i] for i in np.flatnonzero(valid)]

    src_a_x = (frame_a_valid[:, 0] + 0.5) / scale_frame_x - 0.5
    src_a_y = (frame_a_valid[:, 1] + 0.5) / scale_frame_y - 0.5
    src_ok = (
        (src_a_x >= footprint_radius)
        & (src_a_x <= w_a - 1 - footprint_radius)
        & (src_a_y >= footprint_radius)
        & (src_a_y <= h_a - 1 - footprint_radius)
    )

    # Observable evidence restriction: the returned backward reference footprint must remain inside
    # the ORIGINAL fixed sector (never silently reassigned to a different one) before it is used.
    back_a_x = (back_a_valid[:, 0] + 0.5) / scale_ref_x - 0.5
    back_a_y = (back_a_valid[:, 1] + 0.5) / scale_ref_y - 0.5
    back_ok = np.zeros(len(back_a_valid), dtype=bool)
    for i in range(len(back_a_valid)):
        xlo, xhi = math.floor(back_a_x[i]), math.ceil(back_a_x[i])
        ylo, yhi = math.floor(back_a_y[i]), math.ceil(back_a_y[i])
        if (0 <= xlo <= xhi < w_a and 0 <= ylo <= yhi < h_a
                and np.all(masks[valid_sectors[i]][ylo:yhi + 1, xlo:xhi + 1] > 0)):
            back_ok[i] = True

    keep = src_ok & back_ok
    src_pts = frame_full[valid][keep]
    dst_pts = ref_a_valid[keep]
    if len(src_pts) == 0:
        return None

    dst_a_x = (dst_pts[:, 0] + 0.5) / scale_ref_x - 0.5
    dst_a_y = (dst_pts[:, 1] + 0.5) / scale_ref_y - 0.5
    sector_map = assign_footprint_sectors(np.column_stack([dst_a_x, dst_a_y]), masks)

    return {
        "src_pts": src_pts,
        "dst_pts": dst_pts,
        "sector_map": sector_map,
        "anchor_count": int(len(ref_pts_a)),
        "eligible_count": int(len(src_pts)),
        "footprint_radius_px": footprint_radius,
    }


__all__ = [
    "FOOTPRINT_SECTOR_NAMES",
    "anchor_search_half_extent",
    "assign_footprint_sectors",
    "bounded_patch_search",
    "create_footprint_sector_masks",
    "track_anchor_correspondences",
]
