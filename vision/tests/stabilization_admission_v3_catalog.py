"""Catalog definitions and specification for stabilization admission v3 qualification.

Provides the 10 fresh release qualification cases: 5 required camera-align
(odd resolution, UHD 4K, portrait, heterogeneous-contrast landscape, dim
heterogeneous regions), 3 bypass controls (rich moving foreground over a
stationary dark-but-textured narrow rim), and 2 identity controls (moving
shadow and exposure drift). Independent from candidate geometry helpers and
from the v1/v2 catalogs.
"""

from __future__ import annotations

from typing import Any

ADMISSION_V3_FREEZE_VERSION = "fresh-admission-v3"

ADMISSION_V3_CATALOG: dict[str, dict[str, Any]] = {
    # --- 5 Required Positive Camera-Align Controls ---
    # Center displacement <= 0.006 * axis, rotation <= 0.5 deg, scale in [0.996, 1.004]
    "admission_v3_align_odd_797x653": {
        "id": "admission_v3_align_odd_797x653",
        "split": "fresh-admission-v3",
        "family": "positive",
        "expected": "align",
        "width": 797,
        "height": 653,
        "frame_count": 7,
        "description": "Odd dimension 797x653 granular stripes with wobble camera drift",
        "motif": "granular_stripes",
        "trajectory": "wobble",
        "trans_px": [3.8, -2.6],
        "rot_deg": -0.32,
        "scale": 1.0024,
    },
    "admission_v3_align_uhd_4k_3840x2160": {
        "id": "admission_v3_align_uhd_4k_3840x2160",
        "split": "fresh-admission-v3",
        "family": "positive",
        "expected": "align",
        "width": 3840,
        "height": 2160,
        "frame_count": 6,
        "description": "UHD 4K 3840x2160 woven knots and glyphs with smooth translation drift",
        "motif": "woven_knots_glyphs",
        "trajectory": "smooth_drift",
        "trans_px": [18.0, 11.0],
        "rot_deg": 0.24,
        "scale": 1.0021,
    },
    "admission_v3_align_portrait_tiles_720x1280": {
        "id": "admission_v3_align_portrait_tiles_720x1280",
        "split": "fresh-admission-v3",
        "family": "positive",
        "expected": "align",
        "width": 720,
        "height": 1280,
        "frame_count": 6,
        "description": "Portrait 720x1280 irregular tiles with linear camera drift",
        "motif": "irregular_tiles",
        "trajectory": "linear",
        "trans_px": [-3.5, 5.0],
        "rot_deg": -0.26,
        "scale": 1.0031,
    },
    "admission_v3_align_hetero_landscape_1280x720": {
        "id": "admission_v3_align_hetero_landscape_1280x720",
        "split": "fresh-admission-v3",
        "family": "positive",
        "expected": "align",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Landscape 720p heterogeneous perimeter contrast with smooth drift",
        "motif": "hetero_perimeter_contrast",
        "trajectory": "smooth_drift",
        "trans_px": [5.4, -3.0],
        "rot_deg": 0.31,
        "scale": 1.0019,
    },
    "admission_v3_align_dim_regions_1024x768": {
        "id": "admission_v3_align_dim_regions_1024x768",
        "split": "fresh-admission-v3",
        "family": "positive",
        "expected": "align",
        "width": 1024,
        "height": 768,
        "frame_count": 8,
        "description": "1024x768 dim heterogeneous regions with spiral composite drift",
        "motif": "dim_hetero_regions",
        "trajectory": "spiral_drift",
        "trans_px": [4.6, 3.3],
        "rot_deg": 0.34,
        "scale": 1.0027,
    },
    # --- 3 Negative Bypass Controls (Rich Moving Foreground Over Narrow Stationary Rim) ---
    "admission_v3_bypass_rim25_horiz": {
        "id": "admission_v3_bypass_rim25_horiz",
        "split": "fresh-admission-v3",
        "family": "bypass",
        "expected": "bypass",
        "width": 1152,
        "height": 720,
        "frame_count": 6,
        "description": "Rich irregular-tile foreground over stationary 2.5% dark textured rim, 8px horiz",
        "background_motif": "dark_textured_rim",
        "foreground_motif": "irregular_tiles",
        "rim_width": 0.025,
        "coverage": 0.9022,
        "motion_px": [8.0, 0.0],
    },
    "admission_v3_bypass_rim35_vert": {
        "id": "admission_v3_bypass_rim35_vert",
        "split": "fresh-admission-v3",
        "family": "bypass",
        "expected": "bypass",
        "width": 960,
        "height": 800,
        "frame_count": 7,
        "description": "Rich irregular-tile foreground over stationary 3.5% dark textured rim, 6px vert",
        "background_motif": "dark_textured_rim",
        "foreground_motif": "irregular_tiles",
        "rim_width": 0.035,
        "coverage": 0.8641,
        "motion_px": [0.0, 6.0],
    },
    "admission_v3_bypass_rim40_diag": {
        "id": "admission_v3_bypass_rim40_diag",
        "split": "fresh-admission-v3",
        "family": "bypass",
        "expected": "bypass",
        "width": 797,
        "height": 653,
        "frame_count": 6,
        "description": "Rich woven-knot foreground over stationary 4% dark textured rim, 5,5px diagonal",
        "background_motif": "dark_textured_rim",
        "foreground_motif": "woven_knots_glyphs",
        "rim_width": 0.04,
        "coverage": 0.8465,
        "motion_px": [-5.0, 5.0],
    },
    # --- 2 Identity Controls (Lighting / Shadow Without Geometry Shift) ---
    "admission_v3_identity_shadow_knots": {
        "id": "admission_v3_identity_shadow_knots",
        "split": "fresh-admission-v3",
        "family": "identity",
        "expected": "identity",
        "width": 797,
        "height": 653,
        "frame_count": 6,
        "description": "Stationary woven-knot scene with translucent shadow drifting across",
        "motif": "woven_knots_glyphs",
        "effect": "shadow",
    },
    "admission_v3_identity_exposure_tiles": {
        "id": "admission_v3_identity_exposure_tiles",
        "split": "fresh-admission-v3",
        "family": "identity",
        "expected": "identity",
        "width": 1024,
        "height": 768,
        "frame_count": 6,
        "description": "Stationary irregular-tile scene with global exposure drift",
        "motif": "irregular_tiles",
        "effect": "exposure",
    },
}


def admission_v3_catalog() -> list[dict[str, Any]]:
    """Returns the ordered list of specification dictionaries for all 10 admission v3 cases."""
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
        for cid, conf in ADMISSION_V3_CATALOG.items()
    ]
