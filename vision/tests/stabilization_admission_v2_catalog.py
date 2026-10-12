"""Catalog definitions and specification for stabilization admission v2 qualification.

Provides the 10 fresh release qualification cases: 5 positive camera-align,
3 bypass controls with stationary background rims and moving rich foregrounds,
and 2 identity controls. Independent from candidate geometry helpers.
"""

from __future__ import annotations

from typing import Any

ADMISSION_V2_FREEZE_VERSION = "fresh-admission-v2"

ADMISSION_V2_CATALOG: dict[str, dict[str, Any]] = {
    # --- 5 Positive Camera-Align Controls ---
    # Center displacement <= 0.006 * axis, rotation <= 0.5 deg, scale in [0.996, 1.004]
    "admission_v2_align_truss_odd_913x617": {
        "id": "admission_v2_align_truss_odd_913x617",
        "split": "fresh-admission-v2",
        "family": "positive",
        "expected": "align",
        "width": 913,
        "height": 617,
        "frame_count": 7,
        "description": "Odd dimension 913x617 geometric truss lattice with wobble drift",
        "motif": "dense_geometric_truss",
        "trajectory": "wobble",
        "trans_px": [4.0, -2.8],
        "rot_deg": -0.35,
        "scale": 1.0025,
    },
    "admission_v2_align_mosaic_4k_3840x2160": {
        "id": "admission_v2_align_mosaic_4k_3840x2160",
        "split": "fresh-admission-v2",
        "family": "positive",
        "expected": "align",
        "width": 3840,
        "height": 2160,
        "frame_count": 6,
        "description": "UHD 4K 3840x2160 seeded asymmetric mosaic with smooth translation drift",
        "motif": "seeded_asymmetric_mosaic",
        "trajectory": "smooth_drift",
        "trans_px": [18.0, 10.0],
        "rot_deg": 0.22,
        "scale": 1.0020,
    },
    "admission_v2_align_darkness_perimeter_1280x720": {
        "id": "admission_v2_align_darkness_perimeter_1280x720",
        "split": "fresh-admission-v2",
        "family": "positive",
        "expected": "align",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Landscape 720p asymmetric circuit with mixed dark perimeter contrast and smooth drift",
        "motif": "heterogeneous_perimeter_contrast",
        "trajectory": "smooth_drift",
        "trans_px": [5.5, -3.2],
        "rot_deg": 0.30,
        "scale": 1.0018,
    },
    "admission_v2_align_glyph_portrait_720x1280": {
        "id": "admission_v2_align_glyph_portrait_720x1280",
        "split": "fresh-admission-v2",
        "family": "positive",
        "expected": "align",
        "width": 720,
        "height": 1280,
        "frame_count": 6,
        "description": "Portrait 720x1280 asymmetric glyph grid with linear drift",
        "motif": "asymmetric_glyph_grid",
        "trajectory": "linear",
        "trans_px": [-3.6, 5.2],
        "rot_deg": -0.28,
        "scale": 1.0030,
    },
    "admission_v2_align_granite_composite_960x720": {
        "id": "admission_v2_align_granite_composite_960x720",
        "split": "fresh-admission-v2",
        "family": "positive",
        "expected": "align",
        "width": 960,
        "height": 720,
        "frame_count": 8,
        "description": "960x720 crystalline granite with spiral composite camera drift",
        "motif": "flecked_crystalline_granite",
        "trajectory": "spiral_drift",
        "trans_px": [4.8, 3.4],
        "rot_deg": 0.35,
        "scale": 1.0028,
    },
    # --- 3 Bypass Controls (Stationary Weak Rim With Moving Rich Foreground) ---
    "admission_v2_bypass_rim03_horiz": {
        "id": "admission_v2_bypass_rim03_horiz",
        "split": "fresh-admission-v2",
        "family": "bypass",
        "expected": "bypass",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Stationary 3% weak slate rim with moving high-density glyph foreground",
        "background_motif": "fine_stipple_slate_rim",
        "foreground_motif": "asymmetric_glyph_grid",
        "rim_width": 0.03,
        "coverage": 0.8831,
        "motion_px": [8.0, 0.0],
    },
    "admission_v2_bypass_rim07_vert": {
        "id": "admission_v2_bypass_rim07_vert",
        "split": "fresh-admission-v2",
        "family": "bypass",
        "expected": "bypass",
        "width": 960,
        "height": 720,
        "frame_count": 7,
        "description": "Stationary 7% brushed metal rim with moving asymmetric mosaic foreground",
        "background_motif": "brushed_metal_rim",
        "foreground_motif": "seeded_asymmetric_mosaic",
        "rim_width": 0.07,
        "coverage": 0.7409,
        "motion_px": [0.0, 7.0],
    },
    "admission_v2_bypass_rim10_diag": {
        "id": "admission_v2_bypass_rim10_diag",
        "split": "fresh-admission-v2",
        "family": "bypass",
        "expected": "bypass",
        "width": 913,
        "height": 617,
        "frame_count": 6,
        "description": "Stationary 10% slate rim with moving crystalline granite foreground",
        "background_motif": "fine_stipple_slate_rim",
        "foreground_motif": "flecked_crystalline_granite",
        "rim_width": 0.10,
        "coverage": 0.6397,
        "motion_px": [-6.0, 6.0],
    },
    # --- 2 Identity Controls (Lighting / Shadows Without Geometry Shift) ---
    "admission_v2_identity_illumination": {
        "id": "admission_v2_identity_illumination",
        "split": "fresh-admission-v2",
        "family": "identity",
        "expected": "identity",
        "width": 1280,
        "height": 720,
        "frame_count": 6,
        "description": "Stationary geometric truss scene with sinusoidal illumination drift",
        "motif": "dense_geometric_truss",
        "effect": "illumination",
    },
    "admission_v2_identity_moving_shadow": {
        "id": "admission_v2_identity_moving_shadow",
        "split": "fresh-admission-v2",
        "family": "identity",
        "expected": "identity",
        "width": 913,
        "height": 617,
        "frame_count": 6,
        "description": "Stationary mosaic scene with translucent shadow drifting across",
        "motif": "seeded_asymmetric_mosaic",
        "effect": "shadow",
    },
}


def admission_v2_catalog() -> list[dict[str, Any]]:
    """Returns the ordered list of specification dictionaries for all 10 admission v2 cases."""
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
        for cid, conf in ADMISSION_V2_CATALOG.items()
    ]
