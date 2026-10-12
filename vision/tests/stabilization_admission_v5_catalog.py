"""Catalog definitions for stabilization admission v5 qualification fixtures.

Provides 12 fresh release controls with labels fixed FIRST, before any candidate
is evaluated:

* six required positive whole-scene camera controls (odd 917x683, portrait
  720x1280, landscape 1280x720 with visible asymmetric perimeter contrast, square
  896, UHD 4K 3840x2160 at six frames, and a camera-plus-localized-foreground case
  whose 10-20% foreground excludes all nine background landmarks);
* one required bypass control: a dominant rich 2D foreground moving 5-8 px
  (under 1% of the axis) over a physically visible weak stationary rim;
* five identity/static controls: a stationary camera with an ordinary localized
  foreground, two SMALL localized distinct layers (identity, never bypass), a
  local shadow, a fully static scene, and a global exposure drift.

All positive cases use 6-8 frames with at least three non-identity comparisons and
stay inside the envelope (centre displacement <= 0.006 * axis, rotation <= 0.5 deg,
scale in [0.996, 1.004]).

Data-only: no image generation lives here. Independent from candidate code.
"""

from __future__ import annotations

from typing import Any

ADMISSION_V5_FREEZE_VERSION = "fresh-admission-v5"

ADMISSION_V5_CATALOG: dict[str, dict[str, Any]] = {
    # --- 6 Required Positive Whole-Scene Camera Controls ---
    "admission_v5_align_odd_917x683": {
        "id": "admission_v5_align_odd_917x683",
        "split": "fresh-admission-v5",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 917,
        "height": 683,
        "frame_count": 7,
        "description": "Odd 917x683 hatched plate weave, wobble camera drift",
        "motif": "hatched_plate_weave",
        "trajectory": "wobble",
        "trans_px": [4.3, -3.0],
        "rot_deg": -0.33,
        "scale": 1.0025,
    },
    "admission_v5_align_portrait_rings_720x1280": {
        "id": "admission_v5_align_portrait_rings_720x1280",
        "split": "fresh-admission-v5",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 720,
        "height": 1280,
        "frame_count": 6,
        "description": "Portrait 720x1280 concentric ring field, linear camera drift",
        "motif": "concentric_ring_field",
        "trajectory": "linear",
        "trans_px": [-3.7, 5.2],
        "rot_deg": -0.29,
        "scale": 1.0031,
    },
    "admission_v5_align_landscape_perimeter_1280x720": {
        "id": "admission_v5_align_landscape_perimeter_1280x720",
        "split": "fresh-admission-v5",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "1280x720 visible asymmetric perimeter contrast, smooth drift",
        "motif": "asymmetric_perimeter_bands",
        "trajectory": "smooth_drift",
        "trans_px": [5.5, -3.1],
        "rot_deg": 0.31,
        "scale": 1.0019,
    },
    "admission_v5_align_square_checker_896": {
        "id": "admission_v5_align_square_checker_896",
        "split": "fresh-admission-v5",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 896,
        "height": 896,
        "frame_count": 7,
        "description": "Square 896x896 fractal checker jitter, smooth translation drift",
        "motif": "fractal_checker_jitter",
        "trajectory": "smooth_drift",
        "trans_px": [4.4, 4.0],
        "rot_deg": 0.28,
        "scale": 1.0023,
    },
    "admission_v5_align_uhd_4k_3840x2160": {
        "id": "admission_v5_align_uhd_4k_3840x2160",
        "split": "fresh-admission-v5",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 3840,
        "height": 2160,
        "frame_count": 6,
        "description": "UHD 4K 3840x2160 speckled quartz gravel, smooth translation drift",
        "motif": "speckled_quartz_gravel",
        "trajectory": "smooth_drift",
        "trans_px": [18.5, 11.5],
        "rot_deg": 0.25,
        "scale": 1.0021,
    },
    "admission_v5_align_camera_local_foreground": {
        "id": "admission_v5_align_camera_local_foreground",
        "split": "fresh-admission-v5",
        "family": "positive",
        "expected": "align",
        "kind": "camera_local",
        "width": 1280,
        "height": 720,
        "frame_count": 8,
        "description": "1280x720 camera drift plus an independent localized foreground band (coverage computed from per-frame footprints)",
        "background_motif": "concentric_ring_field",
        "foreground_motif": "speckled_quartz_gravel",
        "foreground_rect": [0.04, 0.54, 0.96, 0.69],
        "foreground_motion_px": [5.5, 2.0],
        "trajectory": "smooth_drift",
        "trans_px": [5.0, -2.8],
        "rot_deg": 0.30,
        "scale": 1.0020,
    },
    # --- 1 Required Bypass Control ---
    "admission_v5_bypass_dominant_weak_rim": {
        "id": "admission_v5_bypass_dominant_weak_rim",
        "split": "fresh-admission-v5",
        "family": "bypass",
        "expected": "bypass",
        "kind": "dominant_negative",
        "width": 1152,
        "height": 720,
        "frame_count": 6,
        "description": "Dominant 81% rich 2D foreground moving 6px over a visible weak 4%/6% stationary rim",
        "background_motif": "weak_rim_ribbed",
        "foreground_motif": "speckled_quartz_gravel",
        "rim_fractions": [0.04, 0.06],
        "motion_px": [6.0, 0.0],
    },
    # --- 5 Identity / Static Controls ---
    "admission_v5_negative_local_foreground_identity": {
        "id": "admission_v5_negative_local_foreground_identity",
        "split": "fresh-admission-v5",
        "family": "identity",
        "expected": "identity",
        "kind": "localized_negative",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Stationary camera, ordinary localized foreground band; baseline identity",
        "background_motif": "dark_rim_granular",
        "foreground_motif": "speckled_quartz_gravel",
        "foreground_rect": [0.04, 0.54, 0.96, 0.69],
        "motion_px": [4.0, 2.0],
    },
    "admission_v5_negative_two_layer_localized_identity": {
        "id": "admission_v5_negative_two_layer_localized_identity",
        "split": "fresh-admission-v5",
        "family": "identity",
        "expected": "identity",
        "kind": "two_layer_negative",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Two small localized foreground layers with distinct motions; whole-frame geometry stays identity",
        "background_motif": "dark_rim_granular",
        "foreground_motif_a": "hatched_plate_weave",
        "foreground_motif_b": "concentric_ring_field",
        "rect_a": [0.06, 0.30, 0.34, 0.42],
        "rect_b": [0.62, 0.58, 0.92, 0.70],
        "motion_a": [5.0, 1.0],
        "motion_b": [-4.0, 2.0],
    },
    "admission_v5_negative_local_shadow": {
        "id": "admission_v5_negative_local_shadow",
        "split": "fresh-admission-v5",
        "family": "identity",
        "expected": "identity",
        "kind": "static_overlay",
        "width": 1024,
        "height": 768,
        "frame_count": 6,
        "description": "Static camera with a localized drifting shadow; geometry unchanged",
        "motif": "speckled_quartz_gravel",
        "effect": "shadow",
    },
    "admission_v5_identity_static_control": {
        "id": "admission_v5_identity_static_control",
        "split": "fresh-admission-v5",
        "family": "identity",
        "expected": "identity",
        "kind": "static_overlay",
        "width": 1024,
        "height": 640,
        "frame_count": 6,
        "description": "Fully stationary hatched plate weave scene; no change at all",
        "motif": "hatched_plate_weave",
        "effect": "static",
    },
    "admission_v5_identity_exposure_control": {
        "id": "admission_v5_identity_exposure_control",
        "split": "fresh-admission-v5",
        "family": "identity",
        "expected": "identity",
        "kind": "static_overlay",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Stationary speckled quartz gravel scene with global exposure drift",
        "motif": "speckled_quartz_gravel",
        "effect": "exposure",
    },
}


def admission_v5_catalog() -> list[dict[str, Any]]:
    """Returns the ordered public specification for all 12 admission v5 cases."""
    return [
        {
            "id": cid,
            "split": conf["split"],
            "family": conf["family"],
            "expected": conf["expected"],
            "width": conf["width"],
            "height": conf["height"],
            "frame_count": conf["frame_count"],
            "description": conf["description"],
        }
        for cid, conf in ADMISSION_V5_CATALOG.items()
    ]


def admission_v5_case_ids() -> list[str]:
    """Returns the catalog case ids in declared (canonical) order."""
    return list(ADMISSION_V5_CATALOG)
