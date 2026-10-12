"""Evidence tests for TS00 qualification fixtures and independent verifier.

Validates that:
1. Synthetic fixtures generate exact analytical ground-truth data deterministically.
2. Independent verifier accepts valid known transformations with tight metrics.
3. Independent verifier enforces similarity affine constraints (rejecting shear/perspective),
   integer viewports, exact cropped array dimensions, conservative bilinear halo, and
   mandatory provenance metadata (timestamps and source IDs).
4. Mutation regressions verify rejection of bypass garbage, interior pixel corruption,
   affine shear/perspective, invalid bilinear edge mapping, and provenance omissions.
"""

from __future__ import annotations

import hashlib
import math

import numpy as np
import pytest

from vision.tests.stabilization_evidence_helpers import (
    make_ideal_bypass_result as _make_ideal_bypass_result,
    make_ideal_result as _make_ideal_result,
)
from vision.tests.stabilization_fixtures import (
    _create_world_background,
    case_catalog,
    generate_case,
)
from vision.tests.stabilization_verifier import verify_case


def test_case_catalog_contract() -> None:
    """Validates catalog metadata completeness, splits, diversity, and counts."""
    catalog = case_catalog()
    assert 24 <= len(catalog) <= 36

    splits = {c["split"] for c in catalog}
    assert splits == {"tuning", "heldout"}

    expected_set = {c["expected"] for c in catalog}
    assert expected_set.issubset({"align", "bypass", "identity", "align_or_bypass"})

    families = {c["family"] for c in catalog}
    assert {"translation", "rotation", "scale", "mixed", "identity", "negative", "nuisance"}.issubset(families)

    tuning_cases = [c for c in catalog if c["split"] == "tuning"]
    heldout_cases = [c for c in catalog if c["split"] == "heldout"]
    assert len(tuning_cases) >= 12
    assert len(heldout_cases) >= 10

    has_landscape = any(c["width"] > c["height"] and c["width"] < 3000 for c in catalog)
    has_portrait = any(c["height"] > c["width"] for c in catalog)
    has_square = any(c["width"] == c["height"] for c in catalog)
    has_odd = any((c["width"] % 2 != 0) or (c["height"] % 2 != 0) for c in catalog)
    has_4k = any(c["width"] >= 3840 and c["height"] >= 2160 for c in catalog)

    assert has_landscape
    assert has_portrait
    assert has_square
    assert has_odd
    assert has_4k


def test_generate_case_determinism_and_source_hash() -> None:
    """Verifies that generated cases are deterministic and produce stable byte hashes."""
    case_a = generate_case("tuning_trans_025")
    case_b = generate_case("tuning_trans_025")

    assert case_a["id"] == case_b["id"]
    assert len(case_a["frames"]) == len(case_b["frames"]) == 12

    hash_a = hashlib.sha256(b"".join(f.tobytes() for f in case_a["frames"])).hexdigest()
    hash_b = hashlib.sha256(b"".join(f.tobytes() for f in case_b["frames"])).hexdigest()
    assert hash_a == hash_b

    assert np.allclose(case_a["truth"][0], np.eye(3))


def test_generate_case_unknown_id() -> None:
    """Verifies that unknown case ID raises KeyError."""
    with pytest.raises(KeyError):
        generate_case("non_existent_case_xyz")


def test_generate_case_special_motifs_and_trajectories() -> None:
    """Exercises all procedural motifs, trajectories, and effects."""
    case_unrelated = generate_case("negative_unrelated_histogram")
    assert case_unrelated["expected"] == "bypass"
    assert len(case_unrelated["frames"]) == 4

    case_mismatch = generate_case("negative_mismatch_middle_frame")
    assert case_mismatch["expected"] == "bypass"
    assert len(case_mismatch["frames"]) == 5

    case_dom = generate_case("negative_dominant_moving_layer")
    assert case_dom["expected"] == "bypass"
    assert len(case_dom["frames"]) == 6

    case_refl = generate_case("negative_reflection")
    assert case_refl["expected"] == "bypass"

    case_shear = generate_case("negative_shear")
    assert case_shear["expected"] == "bypass"

    case_persp = generate_case("negative_perspective")
    assert case_persp["expected"] == "bypass"

    case_crop = generate_case("negative_crop_violation_oob")
    assert case_crop["expected"] == "bypass"

    case_ramp = generate_case("negative_ramp_drift_oob")
    assert case_ramp["expected"] == "bypass"

    case_periodic = generate_case("negative_periodic_lowdetail")
    assert case_periodic["expected"] == "bypass"

    case_exp = generate_case("tuning_identity_exposure")
    assert case_exp["expected"] == "identity"

    case_sh = generate_case("tuning_identity_shadow")
    assert case_sh["expected"] == "identity"

    case_fg = generate_case("heldout_identity_foreground")
    assert case_fg["expected"] == "identity"

    case_noise = generate_case("tuning_nuisance_subtle")
    assert case_noise["expected"] == "align_or_bypass"

    case_sub = generate_case("tuning_trans_subpixel")
    assert case_sub["expected"] == "align"

    case_vines = generate_case("heldout_trans_persistent")
    assert case_vines["expected"] == "align"

    fallback_img = _create_world_background("unknown_motif", 64, 64)
    assert fallback_img.size == (64, 64)


def test_verifier_valid_known_transforms_pass() -> None:
    """Verifies that ideal alignments on every required positive case pass all gates."""
    positives = [c for c in case_catalog() if c["expected"] in ("align", "align_or_bypass", "identity")]
    assert len(positives) >= 20

    for meta in positives:
        cid = meta["id"]
        case = generate_case(cid)
        full_frame = meta["expected"] == "identity"
        ideal = _make_ideal_result(case, full_frame=full_frame)
        res = verify_case(case, ideal)

        assert res["passed"] is True, f"Failed on {cid}: {res['failures']}"
        assert len(res["failures"]) == 0
        metrics = res["metrics"]
        assert metrics["residual_p95"] <= 0.75
        assert metrics["max"] <= 1.50
        assert metrics["jitter_after"] <= 0.75
        if metrics["jitter_before"] >= 2.0:
            assert metrics["jitter_reduction"] >= 0.70
        assert metrics["retained_area"] >= 0.90
        assert metrics["invalid_pixels"] == 0


def test_verifier_valid_full_frame_identity_pass() -> None:
    """Verifies that full-frame identity baseline passes without interpolation."""
    case = generate_case("tuning_identity_static")
    ideal_full = _make_ideal_result(case, full_frame=True)
    res = verify_case(case, ideal_full)

    assert res["passed"] is True
    assert res["metrics"]["retained_area"] == 1.0


def test_verifier_identity_enforcement() -> None:
    """Verifies that identity cases enforce exact identity transform and reject motion."""
    case = generate_case("tuning_identity_static")

    # Non-identity candidate matrix on static scene
    bad_result = _make_ideal_result(case, full_frame=True)
    shift_mat = np.array([
        [1.0, 0.0, 2.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ], dtype=np.float64)
    bad_result["matrices"][3] = shift_mat
    res = verify_case(case, bad_result)

    assert res["passed"] is False
    assert any("identity case must preserve identity transform" in f for f in res["failures"])

    # Identity case cropped viewport without full canvas
    cropped_id = _make_ideal_result(case, full_frame=False)
    res_crop = verify_case(case, cropped_id)
    assert res_crop["passed"] is False
    assert any("must preserve full canvas" in f for f in res_crop["failures"])

    # Identity case explicitly bypassed with reason per fixed contract
    bypass_id = _make_ideal_bypass_result(case, reason="User configured bypass on static baseline")
    res_b = verify_case(case, bypass_id)
    assert res_b["passed"] is True

    # Identity case with a defective matrix skips the identity-transform loop
    # (has_matrix_defect) and falls through to the full-canvas check.
    defect_id = _make_ideal_result(case, full_frame=True)
    defect_id["matrices"][2] = np.zeros((3, 3), dtype=np.float64)
    res_def = verify_case(case, defect_id)
    assert res_def["passed"] is False
    assert any("singular or reflection" in f for f in res_def["failures"])

    # Identity full-frame case whose rendered frames differ from source: the
    # direct (non-halo) comparison must record the pixel mismatch and frame max.
    corrupt_id = _make_ideal_result(case, full_frame=True)
    corrupt_id["frames"][2] = corrupt_id["frames"][2].copy()
    corrupt_id["frames"][2][10, 10] = np.uint8(255)
    corrupt_id["frames"][7] = corrupt_id["frames"][7].copy()
    corrupt_id["frames"][7][20, 20] = np.uint8(0)
    res_corrupt = verify_case(case, corrupt_id)
    assert res_corrupt["passed"] is False
    assert any("Rendered frame pixel mismatch" in f for f in res_corrupt["failures"])


def test_verifier_negative_case_handling() -> None:
    """Validates negative cases: zero false aligns, requires valid bypass output."""
    case = generate_case("negative_unrelated_histogram")

    # Valid bypass with diagnostic reason and unchanged frames
    res_good = verify_case(case, _make_ideal_bypass_result(case))
    assert res_good["passed"] is True
    assert len(res_good["failures"]) == 0

    # Bypassed without reason
    bad_bypass = _make_ideal_bypass_result(case, reason="  ")
    res_empty_reason = verify_case(case, bad_bypass)
    assert res_empty_reason["passed"] is False
    assert any("missing diagnostic reason" in f for f in res_empty_reason["failures"])

    # False align on negative case
    false_align = _make_ideal_result(case)
    res_false_align = verify_case(case, false_align)
    assert res_false_align["passed"] is False
    assert any("Zero false aligns" in f for f in res_false_align["failures"])


def test_verifier_nuisance_allow_bypass() -> None:
    """Validates align_or_bypass policy for nuisance cases."""
    case = generate_case("tuning_nuisance_subtle")

    # Bypassed with valid reason -> passes
    res_b = verify_case(case, _make_ideal_bypass_result(case, reason="High sensor noise"))
    assert res_b["passed"] is True

    # Bypassed without reason -> fails
    res_b_bad = verify_case(case, _make_ideal_bypass_result(case, reason=""))
    assert res_b_bad["passed"] is False
    assert any("missing diagnostic reason" in f for f in res_b_bad["failures"])

    # Aligned with valid quality -> passes
    ideal = _make_ideal_result(case)
    res_align = verify_case(case, ideal)
    assert res_align["passed"] is True


def test_verifier_catches_identity_on_motion() -> None:
    """Verifies that returning identity matrices on a moving scene fails residual/jitter checks."""
    case = generate_case("tuning_trans_075")
    w = int(case["width"])
    h = int(case["height"])
    n_frames = len(case["frames"])

    result = {
        "status": "aligned",
        "aligned": True,
        "reason": None,
        "matrices": [np.eye(3, dtype=np.float64) for _ in range(n_frames)],
        "viewport": [0, 0, w, h],
        "retained_area": 1.0,
        "frames": [f.copy() for f in case["frames"]],
        "timestamps": list(case["timestamps"]),
        "source_ids": list(case["source_ids"]),
    }
    res = verify_case(case, result)
    assert res["passed"] is False
    assert any("Residual" in f or "Jitter" in f for f in res["failures"])


def test_verifier_catches_forward_instead_of_inverse() -> None:
    """Verifies that returning forward matrix G_i instead of inverse G_i^-1 fails."""
    case = generate_case("tuning_trans_075")
    result = _make_ideal_result(case)
    result["matrices"] = [g.copy() for g in case["truth"]]
    res = verify_case(case, result)

    assert res["passed"] is False
    assert any("Residual" in f or "Jitter" in f for f in res["failures"])


def test_verifier_catches_bias_and_jitter() -> None:
    """Verifies that systematic bias or excessive jitter is caught."""
    case = generate_case("tuning_trans_025")

    bias_result = _make_ideal_result(case)
    for i in range(1, len(bias_result["matrices"])):
        bias_result["matrices"][i][0, 2] += 2.5
    res_bias = verify_case(case, bias_result)
    assert res_bias["passed"] is False
    assert any("Residual" in f for f in res_bias["failures"])

    jitter_result = _make_ideal_result(case)
    for i in range(1, len(jitter_result["matrices"])):
        jitter_result["matrices"][i][1, 2] += (2.0 if i % 2 == 1 else -2.0)
    res_jitter = verify_case(case, jitter_result)
    assert res_jitter["passed"] is False
    assert any("Jitter" in f or "Residual" in f for f in res_jitter["failures"])


def test_verifier_catches_wrong_rotation_center_and_scale() -> None:
    """Verifies that wrong rotation center or wrong scale factor is caught."""
    case = generate_case("tuning_rot_050")

    wrong_center_result = _make_ideal_result(case)
    for i in range(1, len(wrong_center_result["matrices"])):
        rad = math.radians(0.50 if i % 2 == 1 else -0.50)
        wrong_center_result["matrices"][i] = np.array([
            [math.cos(-rad), -math.sin(-rad), 0.0],
            [math.sin(-rad), math.cos(-rad), 0.0],
            [0.0, 0.0, 1.0],
        ], dtype=np.float64)
    res_center = verify_case(case, wrong_center_result)
    assert res_center["passed"] is False
    assert any("Residual" in f for f in res_center["failures"])

    wrong_scale_result = _make_ideal_result(case)
    for i in range(1, len(wrong_scale_result["matrices"])):
        wrong_scale_result["matrices"][i][0, 0] *= 1.05
        wrong_scale_result["matrices"][i][1, 1] *= 1.05
    res_scale = verify_case(case, wrong_scale_result)
    assert res_scale["passed"] is False
    assert any("Residual" in f for f in res_scale["failures"])


def test_verifier_catches_bbox_invalid_corners() -> None:
    """Verifies that out-of-bounds viewport or corners mapping outside source frame fail."""
    case = generate_case("tuning_trans_025")
    w = int(case["width"])
    h = int(case["height"])

    res_neg = _make_ideal_result(case)
    res_neg["viewport"] = [-5, 0, w, h]
    out_neg = verify_case(case, res_neg)
    assert out_neg["passed"] is False
    assert any("out of bounds" in f for f in out_neg["failures"])

    res_exc = _make_ideal_result(case)
    res_exc["viewport"] = [10, 10, w, h]
    out_exc = verify_case(case, res_exc)
    assert out_exc["passed"] is False
    assert any("out of bounds" in f for f in out_exc["failures"])


def test_verifier_catches_crop_budget_violations() -> None:
    """Verifies that retained area < 0.90 or declared area mismatches are caught."""
    case = generate_case("tuning_trans_025")

    small_vp_result = _make_ideal_result(case, crop_pct=0.10)
    res_small = verify_case(case, small_vp_result)
    assert res_small["passed"] is False
    assert any("crop budget ceiling" in f for f in res_small["failures"])

    mismatch_result = _make_ideal_result(case)
    mismatch_result["retained_area"] = 0.999
    res_mismatch = verify_case(case, mismatch_result)
    assert res_mismatch["passed"] is False
    assert any("does not match viewport" in f for f in res_mismatch["failures"])


def test_verifier_catches_correct_manifest_wrong_rendered_frames() -> None:
    """Verifies that pixel sampling catches invalid/mismatched rendered frames."""
    case = generate_case("tuning_trans_025")
    result = _make_ideal_result(case)

    result["frames"][4] = np.zeros_like(result["frames"][4])
    res = verify_case(case, result)

    assert res["passed"] is False
    assert any("Rendered frame pixel mismatch" in f for f in res["failures"])


def test_verifier_catches_matrix_structural_anomalies() -> None:
    """Verifies rejection of non-finite, singular, wrong shape, or non-identity frame 0."""
    case = generate_case("tuning_trans_025")

    bad_count = _make_ideal_result(case)
    bad_count["matrices"] = bad_count["matrices"][:3]
    res_cnt = verify_case(case, bad_count)
    assert res_cnt["passed"] is False
    assert any("Invalid matrices list" in f for f in res_cnt["failures"])

    bad_shape = _make_ideal_result(case)
    bad_shape["matrices"][1] = np.zeros((2, 2))
    res_shape = verify_case(case, bad_shape)
    assert res_shape["passed"] is False
    assert any("invalid shape" in f for f in res_shape["failures"])

    bad_nan = _make_ideal_result(case)
    bad_nan["matrices"][2][0, 0] = np.nan
    res_nan = verify_case(case, bad_nan)
    assert res_nan["passed"] is False
    assert any("contains non-finite" in f for f in res_nan["failures"])

    bad_sing = _make_ideal_result(case)
    bad_sing["matrices"][2] = np.zeros((3, 3))
    res_sing = verify_case(case, bad_sing)
    assert res_sing["passed"] is False
    assert any("singular or reflection" in f for f in res_sing["failures"])

    bad_f0 = _make_ideal_result(case)
    bad_f0["matrices"][0] = np.array([
        [1.0, 0.0, 1.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ])
    res_f0 = verify_case(case, bad_f0)
    assert res_f0["passed"] is False
    assert any("Reference frame 0 candidate matrix must be identity" in f for f in res_f0["failures"])


def test_verifier_blanket_bypass_on_required_positive() -> None:
    """Verifies that bypassing required positive case fails."""
    case = generate_case("heldout_trans_sinusoid")
    res = verify_case(case, _make_ideal_bypass_result(case, reason="bypassed everything"))
    assert res["passed"] is False
    assert any("Blanket bypass failure" in f for f in res["failures"])


def test_verifier_rendered_frames_validation() -> None:
    """Verifies rendered frames list structure, count, and dimensions."""
    case = generate_case("tuning_trans_025")

    res_mismatch = _make_ideal_result(case)
    res_mismatch["frames"] = res_mismatch["frames"][:2]
    out_cnt = verify_case(case, res_mismatch)
    assert out_cnt["passed"] is False
    assert any("Rendered frames count mismatch" in f for f in out_cnt["failures"])

    res_obj = _make_ideal_result(case)
    res_obj["frames"][0] = "not_an_array"  # type: ignore[assignment]
    out_obj = verify_case(case, res_obj)
    assert out_obj["passed"] is False
    assert any("invalid rendered frame array" in f for f in out_obj["failures"])

    res_dim = _make_ideal_result(case)
    res_dim["frames"][0] = np.zeros((10, 10, 3), dtype=np.uint8)
    out_dim = verify_case(case, res_dim)
    assert out_dim["passed"] is False
    assert any("must match declared viewport" in f for f in out_dim["failures"])

    res_vp = _make_ideal_result(case)
    res_vp["viewport"] = "invalid_viewport"  # type: ignore[assignment]
    out_vp = verify_case(case, res_vp)
    assert out_vp["passed"] is False
    assert any("Invalid viewport format" in f for f in out_vp["failures"])

    # Non-integer viewport
    res_non_int = _make_ideal_result(case)
    res_non_int["viewport"] = [4.5, 4.0, 304, 228]
    out_non_int = verify_case(case, res_non_int)
    assert out_non_int["passed"] is False
    assert any("must be finite integers" in f for f in out_non_int["failures"])


def test_verifier_timestamps_and_source_ids() -> None:
    """Verifies mandatory timestamps and source_ids validation."""
    case = generate_case("tuning_trans_025")

    # Mismatched timestamps
    bad_ts = _make_ideal_result(case)
    bad_ts["timestamps"] = [0.0, 1.0]
    out_ts = verify_case(case, bad_ts)
    assert out_ts["passed"] is False
    assert any("timestamps missing or do not match" in f for f in out_ts["failures"])

    # Mismatched source_ids
    bad_ids = _make_ideal_result(case)
    bad_ids["source_ids"] = ["wrong_id"] * len(case["frames"])
    out_ids = verify_case(case, bad_ids)
    assert out_ids["passed"] is False
    assert any("source_ids missing or do not match" in f for f in out_ids["failures"])


def test_verifier_status_contract() -> None:
    """Verifies authoritative status validation and legacy aligned consistency."""
    case = generate_case("tuning_trans_025")

    # Invalid status
    bad_status = _make_ideal_result(case)
    bad_status["status"] = "unknown_status"
    out_st = verify_case(case, bad_status)
    assert out_st["passed"] is False
    assert any("Invalid or missing status" in f for f in out_st["failures"])

    # Contradictory status vs legacy aligned
    contra_align = _make_ideal_result(case)
    contra_align["aligned"] = False
    out_ca = verify_case(case, contra_align)
    assert out_ca["passed"] is False
    assert any("contradicts legacy aligned" in f for f in out_ca["failures"])

    contra_bypass = _make_ideal_bypass_result(case)
    contra_bypass["aligned"] = True
    out_cb = verify_case(case, contra_bypass)
    assert out_cb["passed"] is False
    assert any("contradicts legacy aligned" in f for f in out_cb["failures"])

    # Non-bool legacy aligned
    bad_legacy = _make_ideal_result(case)
    bad_legacy["aligned"] = "true"  # type: ignore[assignment]
    out_bl = verify_case(case, bad_legacy)
    assert out_bl["passed"] is False
    assert any("Legacy aligned field must be boolean" in f for f in out_bl["failures"])


def test_mutation_regression_bypass_garbage() -> None:
    """Mutation regression: rejects bypassed outputs that corrupt or modify baseline frames."""
    case = generate_case("negative_unrelated_histogram")

    # Bypassed output where frame 1 is zeroed out
    garbage_result = _make_ideal_bypass_result(case)
    garbage_result["frames"][1] = np.zeros_like(garbage_result["frames"][1])
    res_g = verify_case(case, garbage_result)
    assert res_g["passed"] is False
    assert any("preserve exact unchanged source frame" in f for f in res_g["failures"])

    # Bypassed output with non-identity matrix
    bad_mat_bypass = _make_ideal_bypass_result(case)
    bad_mat_bypass["matrices"][2] = np.array([
        [1.0, 0.0, 5.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ])
    res_mb = verify_case(case, bad_mat_bypass)
    assert res_mb["passed"] is False
    assert any("must supply identity candidate matrices" in f for f in res_mb["failures"])

    # Bypassed output with a defective matrix skips the identity-matrix loop
    defective_bypass = _make_ideal_bypass_result(case)
    defective_bypass["matrices"][1] = np.zeros((3, 3), dtype=np.float64)
    res_db = verify_case(case, defective_bypass)
    assert res_db["passed"] is False
    assert any("singular or reflection" in f for f in res_db["failures"])

    # Bypassed output with non-full viewport or wrong retained area
    bad_vp_bypass = _make_ideal_bypass_result(case)
    bad_vp_bypass["viewport"] = [4, 4, 312, 232]
    bad_vp_bypass["retained_area"] = (312 * 232) / (320 * 240)
    # also resize frames to match bad viewport to pass shape check
    bad_vp_bypass["frames"] = [f[:232, :312] for f in bad_vp_bypass["frames"]]
    res_vpb = verify_case(case, bad_vp_bypass)
    assert res_vpb["passed"] is False
    assert any("preserve full viewport" in f for f in res_vpb["failures"])

    # Bypassed output with reordered frames must be rejected
    reordered = _make_ideal_bypass_result(case)
    reordered["frames"] = [reordered["frames"][1], reordered["frames"][0]] + reordered["frames"][2:]
    res_ro = verify_case(case, reordered)
    assert res_ro["passed"] is False
    assert any("preserve exact unchanged source frame" in f for f in res_ro["failures"])

    # Bypassed output with a dropped frame must be rejected
    dropped = _make_ideal_bypass_result(case)
    dropped["frames"] = dropped["frames"][:-1]
    dropped["timestamps"] = dropped["timestamps"][:-1]
    dropped["source_ids"] = dropped["source_ids"][:-1]
    res_dr = verify_case(case, dropped)
    assert res_dr["passed"] is False
    assert any("Rendered frames count mismatch" in f for f in res_dr["failures"])

    # Bypassed output that reorders provenance metadata must be rejected
    bad_meta = _make_ideal_bypass_result(case)
    bad_meta["source_ids"] = list(reversed(bad_meta["source_ids"]))
    res_bm = verify_case(case, bad_meta)
    assert res_bm["passed"] is False
    assert any("source_ids missing or do not match" in f for f in res_bm["failures"])


def test_mutation_regression_unsampled_pixel_corruption() -> None:
    """Mutation regression: all-pixel vectorized sampling catches isolated interior corruption."""
    case = generate_case("tuning_trans_025")
    result = _make_ideal_result(case)

    # Corrupt a 5x5 block deep in the interior of frame 2
    result["frames"][2][50:55, 50:55] = 255
    res = verify_case(case, result)
    assert res["passed"] is False
    assert any("Rendered frame pixel mismatch" in f for f in res["failures"])


def test_mutation_regression_affine_shear_and_perspective() -> None:
    """Mutation regression: rejects matrices with shear or projective perspective."""
    case = generate_case("tuning_trans_025")

    # Affine shear injection
    shear_result = _make_ideal_result(case)
    shear_result["matrices"][3] = np.array([
        [1.0, 0.05, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ])
    res_shear = verify_case(case, shear_result)
    assert res_shear["passed"] is False
    assert any("violates similarity affine constraint" in f for f in res_shear["failures"])

    # Projective perspective injection
    persp_result = _make_ideal_result(case)
    persp_result["matrices"][3] = np.array([
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0005, 0.0, 1.0],
    ])
    res_persp = verify_case(case, persp_result)
    assert res_persp["passed"] is False
    assert any("projective perspective distortion" in f for f in res_persp["failures"])


def test_mutation_regression_invalid_bilinear_edge() -> None:
    """Mutation regression: rejects resampled frames that map outside conservative halo [1, W-2]x[1, H-2]."""
    case = generate_case("tuning_trans_025")
    w = int(case["width"])

    # Viewport placed right at edge (x=0, y=0) so small motion resamples outside halo
    edge_result = _make_ideal_result(case)
    # Set candidate matrix with translation that pulls points out of conservative halo
    edge_result["matrices"][2] = np.array([
        [1.0, 0.0, float(w) - 2.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ])
    res_edge = verify_case(case, edge_result)
    assert res_edge["passed"] is False
    assert any("Invalid pixels" in f for f in res_edge["failures"])


def test_mutation_regression_no_fullframe_for_cropped_manifest() -> None:
    """Mutation regression: rejects fullframe array when declared viewport is cropped."""
    case = generate_case("tuning_trans_025")
    w = int(case["width"])
    h = int(case["height"])

    result = _make_ideal_result(case)
    # Declared viewport is cropped: [8, 6, 304, 228]
    # But pass fullframe arrays (240, 320, 3)
    result["frames"] = [np.zeros((h, w, 3), dtype=np.uint8) for _ in range(len(case["frames"]))]
    res = verify_case(case, result)
    assert res["passed"] is False
    assert any("must match declared viewport" in f for f in res["failures"])


def test_verifier_edge_branches_coverage() -> None:
    """Covers edge branches: fallback landmarks, 1-frame case."""
    case = generate_case("tuning_trans_025")
    ideal = _make_ideal_result(case)

    # Empty landmarks branch
    case_no_landmarks = dict(case)
    case_no_landmarks["landmarks"] = []
    res_lm = verify_case(case_no_landmarks, ideal)
    assert res_lm["passed"] is True

    # 1-frame case (deltas_before_sq empty branch)
    case_1f = dict(case)
    case_1f["frames"] = [case["frames"][0]]
    case_1f["truth"] = [case["truth"][0]]
    case_1f["timestamps"] = [case["timestamps"][0]]
    case_1f["source_ids"] = [case["source_ids"][0]]
    del case_1f["width"]
    del case_1f["height"]
    ideal_1f = {
        "status": "aligned",
        "matrices": [np.eye(3)],
        "viewport": [0, 0, case["width"], case["height"]],
        "retained_area": 1.0,
        "frames": [case["frames"][0]],
        "timestamps": list(case_1f["timestamps"]),
        "source_ids": list(case_1f["source_ids"]),
    }
    res_1f = verify_case(case_1f, ideal_1f)
    assert res_1f["passed"] is True
    assert res_1f["metrics"]["jitter_before"] == 0.0


def test_4k_case_qualification() -> None:
    """Verifies that 4K qualification case generates valid 4K frames."""
    case = generate_case("heldout_4k_small_mixed")
    assert case["width"] == 3840
    assert case["height"] == 2160
    assert len(case["frames"]) == 6
    assert case["frames"][0].shape == (2160, 3840, 3)


def test_verifier_metrics_not_applicable_and_never_averaged() -> None:
    """Bypass/invalid results report N/A metrics; no field is a derived average."""
    na_keys = (
        "residual_p95",
        "max",
        "jitter_before",
        "jitter_after",
        "jitter_reduction",
        "invalid_pixels",
    )

    # Valid bypass across every expected class keeps metrics N/A (never averaged).
    for cid in [
        "heldout_trans_sinusoid",  # expected align
        "negative_unrelated_histogram",  # expected bypass
        "tuning_identity_static",  # expected identity
        "tuning_nuisance_subtle",  # expected align_or_bypass
    ]:
        case = generate_case(cid)
        res = verify_case(case, _make_ideal_bypass_result(case, reason="bypass reason"))
        assert res["metrics_applicable"] is False, cid
        assert res["metrics_reason"] == "bypass reason", cid
        for key in na_keys:
            assert res["metrics"][key] is None, (cid, key)
        assert res["metrics"]["retained_area"] == 1.0

    # Invalid status (including worker 'error') returns N/A metrics.
    case = generate_case("tuning_trans_025")
    for status in ("unknown_status", "error"):
        bad = _make_ideal_result(case)
        bad["status"] = status
        res = verify_case(case, bad)
        assert res["metrics_applicable"] is False
        assert res["metrics_reason"] == "invalid_result"
        for key in na_keys:
            assert res["metrics"][key] is None


def test_verifier_nonfinite_retained_area_invalid_result() -> None:
    """A non-finite declared area is dropped to None on invalid early returns."""
    case = generate_case("tuning_trans_025")
    bad = _make_ideal_result(case)
    bad["status"] = "error"
    bad["retained_area"] = float("inf")
    res = verify_case(case, bad)
    assert res["metrics_applicable"] is False
    assert res["metrics_reason"] == "invalid_result"
    assert res["metrics"]["retained_area"] is None


def test_verifier_aligned_metrics_applicable() -> None:
    """Aligned results report applicable, fully measured metrics."""
    case = generate_case("tuning_trans_025")
    res = verify_case(case, _make_ideal_result(case))
    assert res["metrics_applicable"] is True
    assert res["metrics_reason"] is None
    assert res["metrics"]["residual_p95"] is not None
    assert res["metrics"]["invalid_pixels"] is not None


def test_verifier_rejects_nonfinite_area_and_requires_exact_static_pixels() -> None:
    case = generate_case("tuning_identity_static")
    result = _make_ideal_result(case, full_frame=True)
    result["retained_area"] = float("nan")
    assert verify_case(case, result)["passed"] is False
    result["retained_area"] = 1.0
    result["frames"] = [frame.astype(np.float64) for frame in case["frames"]]
    assert verify_case(case, result)["passed"] is False
    result["frames"] = [frame.copy() for frame in case["frames"]]
    result["frames"][0][0, 0, 0] ^= 1
    assert verify_case(case, result)["passed"] is False
