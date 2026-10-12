"""Catalog definitions for stabilization admission v4 qualification fixtures.

Provides 12 fresh release controls that probe whole-scene validation with
competing motion:

* six required positive whole-scene camera controls, including a camera motion
  plus an ordinary localized foreground that shifts independently;
* four required negatives: a stationary camera with an ordinary localized
  foreground (baseline identity preserved), a dominant foreground moving over a
  physically visible weak stationary rim, two spatially separated coherent
  foreground layers whose distinct motions create ambiguity, and a static camera
  with a localized shadow whose geometry is unchanged;
* two explicit identity static/exposure controls.

Independent from candidate geometry helpers, candidate motion admission, and the
v1/v2/v3 fixture worlds. Data-only: no image generation lives here.
"""

from __future__ import annotations

from typing import Any

ADMISSION_V4_FREEZE_VERSION = "fresh-admission-v4"

# Positive envelope (mirrors the existing whole-scene contract):
#   centre displacement <= 0.006 * axis, rotation <= 0.5 deg,
#   scale in [0.996, 1.004].
ADMISSION_V4_CATALOG: dict[str, dict[str, Any]] = {
    # --- 6 Required Positive Whole-Scene Camera Controls ---
    "admission_v4_align_odd_901x677": {
        "id": "admission_v4_align_odd_901x677",
        "split": "fresh-admission-v4",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 901,
        "height": 677,
        "frame_count": 7,
        "description": "Odd 901x677 etched mechanic trace, wobble camera drift",
        "motif": "etched_mechanic_trace",
        "trajectory": "wobble",
        "trans_px": [4.2, -3.1],
        "rot_deg": -0.34,
        "scale": 1.0026,
    },
    "admission_v4_align_portrait_tiles_720x1280": {
        "id": "admission_v4_align_portrait_tiles_720x1280",
        "split": "fresh-admission-v4",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 720,
        "height": 1280,
        "frame_count": 6,
        "description": "Portrait 720x1280 jittered shingle tiles, linear camera drift",
        "motif": "jittered_shingle_tiles",
        "trajectory": "linear",
        "trans_px": [-3.8, 5.4],
        "rot_deg": -0.30,
        "scale": 1.0032,
    },
    "admission_v4_align_landscape_perimeter_1280x720": {
        "id": "admission_v4_align_landscape_perimeter_1280x720",
        "split": "fresh-admission-v4",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "1280x720 visible-perimeter heterogeneous contrast, smooth drift",
        "motif": "hetero_perimeter_visible",
        "trajectory": "smooth_drift",
        "trans_px": [5.6, -3.2],
        "rot_deg": 0.32,
        "scale": 1.0018,
    },
    "admission_v4_align_square_dots_900": {
        "id": "admission_v4_align_square_dots_900",
        "split": "fresh-admission-v4",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 900,
        "height": 900,
        "frame_count": 7,
        "description": "Square 900x900 textured dot field, smooth translation drift",
        "motif": "textured_dot_field",
        "trajectory": "smooth_drift",
        "trans_px": [4.5, 4.1],
        "rot_deg": 0.29,
        "scale": 1.0024,
    },
    "admission_v4_align_uhd_4k_3840x2160": {
        "id": "admission_v4_align_uhd_4k_3840x2160",
        "split": "fresh-admission-v4",
        "family": "positive",
        "expected": "align",
        "kind": "positive",
        "width": 3840,
        "height": 2160,
        "frame_count": 6,
        "description": "UHD 4K 3840x2160 mottled grain, smooth translation drift",
        "motif": "mottled_grain",
        "trajectory": "smooth_drift",
        "trans_px": [19.0, 12.0],
        "rot_deg": 0.26,
        "scale": 1.0022,
    },
    "admission_v4_align_camera_local_foreground": {
        "id": "admission_v4_align_camera_local_foreground",
        "split": "fresh-admission-v4",
        "family": "positive",
        "expected": "align",
        "kind": "camera_local",
        "width": 1280,
        "height": 720,
        "frame_count": 8,
        "description": "1280x720 camera drift plus an independent localized foreground band, about 16% reference-frame foreground coverage (about 17% when the later-frame footprint is clipped at the frame edge)",
        "background_motif": "jittered_shingle_tiles",
        "foreground_motif": "textured_dot_field",
        "foreground_rect": [0.04, 0.54, 0.96, 0.69],
        "foreground_motion_px": [6.0, 2.0],
        "trajectory": "smooth_drift",
        "trans_px": [5.0, -2.8],
        "rot_deg": 0.30,
        "scale": 1.0020,
    },
    # --- 4 Required Negatives ---
    "admission_v4_negative_local_foreground_identity": {
        "id": "admission_v4_negative_local_foreground_identity",
        "split": "fresh-admission-v4",
        "family": "negative",
        "expected": "identity",
        "kind": "localized_negative",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Stationary camera, ordinary localized foreground band; baseline identity must be preserved",
        "background_motif": "dark_feature_rim",
        "foreground_motif": "textured_dot_field",
        "foreground_rect": [0.04, 0.54, 0.96, 0.69],
        "motion_px": [4.0, 2.0],
    },
    "admission_v4_negative_dominant_foreground_weak_rim": {
        "id": "admission_v4_negative_dominant_foreground_weak_rim",
        "split": "fresh-admission-v4",
        "family": "negative",
        "expected": "bypass",
        "kind": "dominant_negative",
        "width": 1152,
        "height": 720,
        "frame_count": 6,
        "description": "Dominant 81% foreground moving 6px over a physically visible weak 4%/6% stationary rim",
        "background_motif": "weak_stationary_rim",
        "foreground_motif": "textured_dot_field",
        "rim_fractions": [0.04, 0.06],
        "motion_px": [6.0, 0.0],
    },
    "admission_v4_negative_two_layer_competing_motion": {
        "id": "admission_v4_negative_two_layer_competing_motion",
        "split": "fresh-admission-v4",
        "family": "negative",
        "expected": "identity",
        "kind": "two_layer_negative",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Two spatially separated localized foreground layers (each <5%, about 8.9% total) with distinct motions; whole-frame geometry stays identity",
        "background_motif": "dark_feature_rim",
        "foreground_motif_a": "jittered_shingle_tiles",
        "foreground_motif_b": "etched_mechanic_trace",
        "rect_a": [0.06, 0.30, 0.36, 0.44],
        "rect_b": [0.60, 0.58, 0.94, 0.72],
        "motion_a": [5.0, 1.0],
        "motion_b": [-4.0, 2.0],
    },
    "admission_v4_negative_static_shadow_geometry": {
        "id": "admission_v4_negative_static_shadow_geometry",
        "split": "fresh-admission-v4",
        "family": "negative",
        "expected": "identity",
        "kind": "static_overlay",
        "width": 1024,
        "height": 768,
        "frame_count": 6,
        "description": "Static camera with a localized drifting shadow; geometry unchanged",
        "motif": "mottled_grain",
        "effect": "shadow",
    },
    # --- 2 Explicit Identity Static/Exposure Controls ---
    "admission_v4_identity_static_control": {
        "id": "admission_v4_identity_static_control",
        "split": "fresh-admission-v4",
        "family": "identity",
        "expected": "identity",
        "kind": "static_overlay",
        "width": 1024,
        "height": 640,
        "frame_count": 6,
        "description": "Fully stationary jittered shingle scene; no change at all",
        "motif": "jittered_shingle_tiles",
        "effect": "static",
    },
    "admission_v4_identity_exposure_control": {
        "id": "admission_v4_identity_exposure_control",
        "split": "fresh-admission-v4",
        "family": "identity",
        "expected": "identity",
        "kind": "static_overlay",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Stationary mottled grain scene with global exposure drift",
        "motif": "mottled_grain",
        "effect": "exposure",
    },
}


def admission_v4_catalog() -> list[dict[str, Any]]:
    """Returns the ordered public specification for all 12 admission v4 cases."""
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
        for cid, conf in ADMISSION_V4_CATALOG.items()
    ]


def admission_v4_case_ids() -> list[str]:
    """Returns the catalog case ids in declared (canonical) order."""
    return list(ADMISSION_V4_CATALOG)
