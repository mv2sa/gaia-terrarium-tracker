"""Evidence and qualification tests for stabilization admission v3 fixtures.

Verifies the 10-case catalog contract, determinism, independent pixel-centre
coordinate fidelity, UNCHANGED independent verifier qualification across all
positive, bypass, and identity controls, independent ground-truth direction on
rendered pixels, and freeze-manifest drift detection. Does not import or run
candidate registration algorithms or tracking helpers.
"""

from __future__ import annotations

import copy
import gc
import json
import math
from typing import Any

import numpy as np
import pytest
from PIL import Image

from vision.tests.stabilization_admission_v3_catalog import ADMISSION_V3_CATALOG
from vision.tests.stabilization_admission_v3_fixtures import (
    ADMISSION_V3_FREEZE_VERSION,
    _apply_noise,
    _compare_freeze_manifest,
    _frame_sha,
    _pixel_center_affine,
    admission_v3_catalog,
    admission_v3_overscan_margin,
    admission_v3_trajectory_factors,
    admission_v3_truth_matrix,
    build_admission_v3_freeze_manifest,
    build_admission_v3_world,
    generate_admission_v3_case,
    verify_admission_v3_freeze_manifest,
)
from vision.tests.stabilization_evidence_helpers import make_ideal_bypass_result
from vision.tests.stabilization_verifier import verify_case


def _ideal_aligned_result(
    case: dict[str, Any], crop_pct: float = 0.025, full_frame: bool = False
) -> dict[str, Any]:
    """Builds ideal candidate result using corrected pixel-centre PIL transform."""
    w = int(case["width"])
    h = int(case["height"])
    n = len(case["frames"])
    matrices = [np.linalg.inv(g) for g in case["truth"]]

    if full_frame:
        x_vp = 0
        y_vp = 0
        w_vp = w
        h_vp = h
    else:
        x_vp = int(crop_pct * w)
        y_vp = int(crop_pct * h)
        w_vp = w - 2 * x_vp
        h_vp = h - 2 * y_vp
    retained_area = (w_vp * h_vp) / float(w * h)

    rendered: list[np.ndarray] = []
    for i in range(n):
        src = Image.fromarray(case["frames"][i])
        inv_t = np.linalg.inv(matrices[i])
        if full_frame:
            m = inv_t
        else:
            ref_shift = np.array(
                [[1.0, 0.0, float(x_vp)], [0.0, 1.0, float(y_vp)], [0.0, 0.0, 1.0]],
                dtype=np.float64,
            )
            m = inv_t @ ref_shift
        r = src.transform(
            (w_vp, h_vp),
            Image.Transform.AFFINE,
            data=_pixel_center_affine(m),
            resample=Image.Resampling.BILINEAR,
        )
        rendered.append(np.array(r, dtype=np.uint8))

    return {
        "status": "aligned",
        "aligned": True,
        "reason": None,
        "matrices": matrices,
        "viewport": [x_vp, y_vp, w_vp, h_vp],
        "retained_area": retained_area,
        "frames": rendered,
        "timestamps": list(case["timestamps"]),
        "source_ids": list(case["source_ids"]),
    }


def _index_bilinear_f(world: np.ndarray, x: float, y: float) -> float:
    """Bilinear sample of a 2-D float array treating integer coords as pixel centres."""
    h, w = world.shape
    x = min(max(x, 0.0), w - 1.0)
    y = min(max(y, 0.0), h - 1.0)
    x0 = int(math.floor(x))
    y0 = int(math.floor(y))
    x1 = min(w - 1, x0 + 1)
    y1 = min(h - 1, y0 + 1)
    fx = x - x0
    fy = y - y0
    return float(
        (1.0 - fx) * (1.0 - fy) * world[y0, x0]
        + fx * (1.0 - fy) * world[y0, x1]
        + (1.0 - fx) * fy * world[y1, x0]
        + fx * fy * world[y1, x1]
    )


def test_admission_v3_catalog_contract() -> None:
    """Validates 10 admission v3 release cases counts, splits, dimensions, and categories."""
    catalog = admission_v3_catalog()
    assert len(catalog) == 10

    by_expected: dict[str, int] = {}
    by_family: dict[str, int] = {}
    for entry in catalog:
        by_expected[entry["expected"]] = by_expected.get(entry["expected"], 0) + 1
        by_family[entry["family"]] = by_family.get(entry["family"], 0) + 1
        assert entry["split"] == "fresh-admission-v3"
        assert {
            "id",
            "family",
            "expected",
            "width",
            "height",
            "frame_count",
            "description",
        } <= set(entry)
        assert 6 <= entry["frame_count"] <= 8

    assert by_expected == {"align": 5, "bypass": 3, "identity": 2}
    assert by_family == {"positive": 5, "bypass": 3, "identity": 2}

    sizes = {(e["width"], e["height"]) for e in catalog}
    assert (797, 653) in sizes
    assert (3840, 2160) in sizes
    assert (1280, 720) in sizes
    assert (720, 1280) in sizes
    assert (1024, 768) in sizes


def test_admission_v3_invalid_id_raises() -> None:
    """Unknown case id raises KeyError."""
    with pytest.raises(KeyError):
        generate_admission_v3_case("admission_v3_does_not_exist")


def test_admission_v3_generate_determinism() -> None:
    """Two generations of the same admission v3 case are byte-identical."""
    a = generate_admission_v3_case("admission_v3_align_odd_797x653")
    b = generate_admission_v3_case("admission_v3_align_odd_797x653")
    assert [f.tobytes() for f in a["frames"]] == [f.tobytes() for f in b["frames"]]
    assert [_frame_sha(f) for f in a["frames"]] == [_frame_sha(f) for f in b["frames"]]
    assert all(np.array_equal(x, y) for x, y in zip(a["truth"], b["truth"]))


def test_admission_v3_case_contract_and_coordinate_fidelity() -> None:
    """Every admission v3 case conforms to contract and frame 0 is exact world crop."""
    for meta in admission_v3_catalog():
        case = generate_admission_v3_case(meta["id"])
        n = meta["frame_count"]
        w, h = meta["width"], meta["height"]
        assert case["width"] == w and case["height"] == h
        assert case["dtype"] == "uint8"
        assert len(case["frames"]) == n and len(case["truth"]) == n
        assert len(case["timestamps"]) == n and len(case["source_ids"]) == n
        assert len(case["landmarks"]) == 9 and len(case["referencepoints"]) == 9
        assert case["timestamps"] == [round(float(i), 3) for i in range(n)]
        assert case["source_ids"] == [f"{meta['id']}_f{i:03d}" for i in range(n)]
        assert np.allclose(case["truth"][0], np.eye(3))
        for f in case["frames"]:
            assert f.dtype == np.uint8 and f.ndim == 3 and f.shape == (h, w, 3)

        if meta["family"] == "positive":
            mx, my = case["overscan"]
            world = np.array(
                build_admission_v3_world(
                    ADMISSION_V3_CATALOG[meta["id"]]["motif"], w + 2 * mx, h + 2 * my,
                    (mx, my, w, h),
                ),
                dtype=np.uint8,
            )
            assert np.array_equal(case["frames"][0], world[my : my + h, mx : mx + w])

        del case
        gc.collect()


def test_admission_v3_ideal_alignment_numeric() -> None:
    """Ideal alignment passes independent verify_case for all positive and identity controls."""
    for meta in admission_v3_catalog():
        if meta["expected"] == "bypass":
            continue
        case = generate_admission_v3_case(meta["id"])
        full = meta["expected"] == "identity"
        result = _ideal_aligned_result(case, full_frame=full)
        res = verify_case(case, result)
        assert res["passed"] is True, (meta["id"], res["failures"])
        metrics = res["metrics"]
        assert metrics["residual_p95"] <= 0.75
        assert metrics["max"] <= 1.50
        assert metrics["jitter_after"] <= 0.75
        assert metrics["retained_area"] >= 0.90
        assert metrics["invalid_pixels"] == 0
        del case, result
        gc.collect()


def test_admission_v3_bypass_valid_byte_bypass() -> None:
    """All 3 bypass controls accept a valid unchanged-baseline bypass result."""
    for meta in admission_v3_catalog():
        if meta["expected"] != "bypass":
            continue
        case = generate_admission_v3_case(meta["id"])
        res = verify_case(
            case,
            make_ideal_bypass_result(case, reason="narrow_stationary_rim_moving_foreground"),
        )
        assert res["passed"] is True, (meta["id"], res["failures"])
        del case
        gc.collect()


def test_admission_v3_bypass_rim_visibility_and_fg_movement() -> None:
    """Bypass controls: observable dark stationary rim while rich foreground genuinely moves."""
    bypass_ids = [e["id"] for e in admission_v3_catalog() if e["expected"] == "bypass"]
    assert len(bypass_ids) == 3

    for cid in bypass_ids:
        conf = ADMISSION_V3_CATALOG[cid]
        case = generate_admission_v3_case(cid)
        w, h = case["width"], case["height"]
        rw = float(conf["rim_width"])

        # Rim within the required 2.5%-4% band
        assert 0.025 - 1e-9 <= rw <= 0.04 + 1e-9

        f0 = case["frames"][0]
        flast = case["frames"][-1]

        # The foreground genuinely moves
        assert not np.array_equal(f0, flast)

        cx, cy = w // 2, h // 2
        assert not np.array_equal(
            f0[cy - 20 : cy + 20, cx - 20 : cx + 20],
            flast[cy - 20 : cy + 20, cx - 20 : cx + 20],
        )

        # Guaranteed-untouched stationary outer strip on all 4 borders
        bx = int(round(rw * w))
        by = int(round(rw * h))
        motion = conf.get("motion_px", [0.0, 0.0])
        max_shift_x = abs(int(round(motion[0])))
        max_shift_y = abs(int(round(motion[1])))
        safe_bx = max(2, bx - max_shift_x)
        safe_by = max(2, by - max_shift_y)
        assert np.array_equal(f0[:safe_by, :], flast[:safe_by, :])
        assert np.array_equal(f0[-safe_by:, :], flast[-safe_by:, :])
        assert np.array_equal(f0[:, :safe_bx], flast[:, :safe_bx])
        assert np.array_equal(f0[:, -safe_bx:], flast[:, -safe_bx:])

        # The rim is dark and low-contrast, yet genuinely textured (observable, not featureless)
        rim_region = f0[:by, :] if by >= 4 else f0[:4, :]
        assert float(rim_region.mean()) < 120.0
        assert float(rim_region.std()) > 1.0
        outer = f0[:safe_by, :]
        assert float(np.percentile(outer, 97)) - float(np.percentile(outer, 3)) < 60.0

        # Ground truth is identity (camera stationary)
        assert all(np.allclose(g, np.eye(3)) for g in case["truth"])

        # Rim fraction within 1% of nominal, and coverage from actual rounded geometry
        assert abs(bx / float(w) - rw) < 0.01
        assert abs(by / float(h) - rw) < 0.01
        expected_cov = round(((w - 2 * bx) * (h - 2 * by)) / float(w * h), 4)
        assert abs(float(conf["coverage"]) - expected_cov) < 1e-4

        expected = {
            "admission_v3_bypass_rim25_horiz": (0.9022, [8.0, 0.0]),
            "admission_v3_bypass_rim35_vert": (0.8641, [0.0, 6.0]),
            "admission_v3_bypass_rim40_diag": (0.8465, [-5.0, 5.0]),
        }
        assert conf["coverage"] == expected[cid][0]
        assert conf["motion_px"] == expected[cid][1]

        del case
        gc.collect()


def test_admission_v3_positive_envelope_pure_math() -> None:
    """All positive cases strictly within envelope: center displacement <= 0.006 * dimension
    both axes, rotation <= 0.5 degrees, and scale in [0.996, 1.004].
    """
    for meta in admission_v3_catalog():
        if meta["expected"] != "align":
            continue
        case = generate_admission_v3_case(meta["id"])
        w, h = case["width"], case["height"]
        cx = (w - 1) / 2.0
        cy = (h - 1) / 2.0
        center_pt = np.array([cx, cy, 1.0])

        for idx, g in enumerate(case["truth"]):
            mapped_center = g @ center_pt
            dx = abs(mapped_center[0] - cx)
            dy = abs(mapped_center[1] - cy)
            assert dx <= 0.006 * w + 1e-6, f"{meta['id']} frame {idx} dx={dx} > 0.006*{w}"
            assert dy <= 0.006 * h + 1e-6, f"{meta['id']} frame {idx} dy={dy} > 0.006*{h}"

            rot_deg = abs(math.degrees(math.atan2(g[1, 0], g[0, 0])))
            assert rot_deg <= 0.50 + 1e-6, f"{meta['id']} frame {idx} rot={rot_deg} > 0.5 deg"

            scale = math.hypot(g[0, 0], g[1, 0])
            assert 0.996 - 1e-6 <= scale <= 1.004 + 1e-6, f"{meta['id']} frame {idx} scale={scale}"

        del case
        gc.collect()


def test_admission_v3_bypass_coherent_foreground_shift() -> None:
    """Verifies the foreground is a real coherent rigid moving patch with stationary rim."""
    for meta in admission_v3_catalog():
        if meta["expected"] != "bypass":
            continue
        conf = ADMISSION_V3_CATALOG[meta["id"]]
        case = generate_admission_v3_case(meta["id"])
        w, h = case["width"], case["height"]
        motion = conf.get("motion_px", [0.0, 0.0])
        shift_x = int(round(motion[0]))
        shift_y = int(round(motion[1]))

        f0 = case["frames"][0]
        flast = case["frames"][-1]

        rw = float(conf["rim_width"])
        bx = int(round(rw * w))
        by = int(round(rw * h))
        safe_bx = max(2, bx - abs(shift_x))
        safe_by = max(2, by - abs(shift_y))
        assert np.array_equal(f0[:safe_by, :], flast[:safe_by, :])
        assert np.array_equal(f0[-safe_by:, :], flast[-safe_by:, :])
        assert np.array_equal(f0[:, :safe_bx], flast[:, :safe_bx])
        assert np.array_equal(f0[:, -safe_bx:], flast[:, -safe_bx:])

        # ONE fixed crop pasted at x0+dx, y0+dy: interior content is a rigid translation
        cx, cy = w // 2, h // 2
        block_w, block_h = min(40, cx // 2), min(40, cy // 2)
        patch_f0 = f0[cy : cy + block_h, cx : cx + block_w]
        patch_flast_shifted = flast[
            cy + shift_y : cy + shift_y + block_h, cx + shift_x : cx + shift_x + block_w
        ]
        assert np.array_equal(patch_f0, patch_flast_shifted)

        patch_flast_unshifted = flast[cy : cy + block_h, cx : cx + block_w]
        assert not np.array_equal(patch_f0, patch_flast_unshifted)

        # Rigid motion proof: f_i(y, x) == f0(y - dy, x - dx)
        assert np.array_equal(flast[cy + shift_y, cx + shift_x], f0[cy, cx])

        del case
        gc.collect()


def test_admission_v3_hetero_perimeter_contrast_visible() -> None:
    """The heterogeneous-contrast positive actually shows known dark/bright contrasts
    inside the VISIBLE reference frame's outer 2% border, asymmetrically across sectors.
    """
    case = generate_admission_v3_case("admission_v3_align_hetero_landscape_1280x720")
    f0 = case["frames"][0]
    w, h = case["width"], case["height"]
    bx = max(2, int(0.02 * w))
    by = max(2, int(0.02 * h))

    border = np.concatenate([
        f0[:by, :].reshape(-1, 3),
        f0[-by:, :].reshape(-1, 3),
        f0[:, :bx].reshape(-1, 3),
        f0[:, -bx:].reshape(-1, 3),
    ])
    lum = border.mean(axis=1)

    # Known contrast extremes are genuinely visible in the reference frame border
    assert float(lum.min()) < 40.0
    assert float(lum.max()) > 200.0
    assert int((lum < 40).sum()) > 100
    assert int((lum > 200).sum()) > 100

    # Asymmetric heterogeneous sectors (different sides carry different brightness)
    top = float(f0[:by, :].mean())
    bot = float(f0[-by:, :].mean())
    left = float(f0[:, :bx].mean())
    right = float(f0[:, -bx:].mean())
    assert max(top, bot, left, right) - min(top, bot, left, right) > 20.0


def test_admission_v3_bypass_foreground_meaningful_motion() -> None:
    """Each rich 2D foreground patch rigidly translates: a meaningful changed-pixel
    fraction in the common patch interior (>= 0.20), far above the stationary rim, and
    shifted-coordinate reconstruction is exact while unshifted content differs.
    """
    for meta in admission_v3_catalog():
        if meta["expected"] != "bypass":
            continue
        conf = ADMISSION_V3_CATALOG[meta["id"]]
        case = generate_admission_v3_case(meta["id"])
        w, h = case["width"], case["height"]
        rw = float(conf["rim_width"])
        bx = int(round(rw * w))
        by = int(round(rw * h))
        pw = w - 2 * bx
        ph = h - 2 * by
        x0, y0 = bx, by
        dx = int(round(conf["motion_px"][0]))
        dy = int(round(conf["motion_px"][1]) if len(conf["motion_px"]) > 1 else 0)

        f0 = case["frames"][0]
        fl = case["frames"][-1]

        # Common interior region visible in both frame 0 and the final frame
        ix0 = x0 + max(0, dx)
        ix1 = x0 + pw + min(0, dx)
        iy0 = y0 + max(0, dy)
        iy1 = y0 + ph + min(0, dy)
        p0 = f0[iy0:iy1, ix0:ix1].astype(np.int32)
        p1 = fl[iy0:iy1, ix0:ix1].astype(np.int32)

        changed = float(np.mean(np.any(np.abs(p1 - p0) > 8, axis=-1)))
        assert changed >= 0.20, (meta["id"], changed)

        # Stationary rim changes far less than the patch interior
        sby = max(2, by - abs(dy))
        rim0 = f0[:sby, :].astype(np.int32)
        rim1 = fl[:sby, :].astype(np.int32)
        rim_changed = float(np.mean(np.any(np.abs(rim1 - rim0) > 8, axis=-1)))
        assert changed > rim_changed + 0.10, (meta["id"], changed, rim_changed)

        # Directional rigid reconstruction: aligned by (dx, dy) is exact, unaligned differs
        aligned = fl[y0 + dy : y0 + dy + ph, x0 + dx : x0 + dx + pw]
        assert np.array_equal(aligned, f0[y0 : y0 + ph, x0 : x0 + pw])
        unaligned_err = float(
            np.mean(np.abs(fl[y0 : y0 + ph, x0 : x0 + pw].astype(np.int32)
                           - f0[y0 : y0 + ph, x0 : x0 + pw].astype(np.int32)))
        )
        assert unaligned_err > 10.0, (meta["id"], unaligned_err)

        del case
        gc.collect()


def test_admission_v3_independent_pixel_truth_direction() -> None:
    """Independently verifies ground-truth transform direction on rendered pixels.

    Backward-samples each positive frame with G_i (reference -> source mapping) and
    with its inverse, comparing both against the frame-0 reference interior. The
    correct direction reconstructs the reference frame with distinctly lower
    interior pixel error than the inverted map. Frame 0 is the identity reference;
    near-zero displacement frames (< 0.3 px) such as symmetric endpoints are skipped.
    """
    for meta in admission_v3_catalog():
        if meta["family"] != "positive":
            continue
        case = generate_admission_v3_case(meta["id"])
        w, h = case["width"], case["height"]
        f0 = case["frames"][0]
        margin_x = max(24, int(0.05 * w))
        margin_y = max(24, int(0.05 * h))
        ref_interior = f0[margin_y : h - margin_y, margin_x : w - margin_x].astype(np.float64)
        cx = (w - 1) / 2.0
        cy = (h - 1) / 2.0
        center_pt = np.array([cx, cy, 1.0])

        tested = 0
        for i in range(1, len(case["frames"])):
            g = case["truth"][i]
            disp = float(np.linalg.norm((g @ center_pt)[:2] - np.array([cx, cy])))
            if disp < 0.3:
                continue
            src = Image.fromarray(case["frames"][i])
            warped_true = np.asarray(
                src.transform(
                    (w, h),
                    Image.Transform.AFFINE,
                    data=_pixel_center_affine(g),
                    resample=Image.Resampling.BILINEAR,
                ),
                dtype=np.float64,
            )
            err_true = float(
                np.mean(np.abs(warped_true[margin_y : h - margin_y, margin_x : w - margin_x] - ref_interior))
            )
            g_inv = np.linalg.inv(g)
            warped_inv = np.asarray(
                src.transform(
                    (w, h),
                    Image.Transform.AFFINE,
                    data=_pixel_center_affine(g_inv),
                    resample=Image.Resampling.BILINEAR,
                ),
                dtype=np.float64,
            )
            err_inv = float(
                np.mean(np.abs(warped_inv[margin_y : h - margin_y, margin_x : w - margin_x] - ref_interior))
            )
            assert err_true < err_inv, (meta["id"], i, err_true, err_inv)
            assert err_inv >= err_true * 1.5, (meta["id"], i, err_true, err_inv)
            tested += 1
        assert tested > 0, f"No frames tested for {meta['id']}"
        del case
        gc.collect()


def test_admission_v3_manifest_build_verify_and_drift() -> None:
    """Freeze manifest builds, verifies, round-trips JSON, and detects every drift branch."""
    fresh = build_admission_v3_freeze_manifest()
    assert fresh["version"] == ADMISSION_V3_FREEZE_VERSION
    assert len(fresh["catalog"]) == 10
    assert set(fresh["modules"]) == {
        "stabilization_admission_v3_catalog.py",
        "stabilization_admission_v3_fixtures.py",
        "test_stabilization_admission_v3_fixtures.py",
    }
    assert all(len(c["frame_sha256"]) == c["frame_count"] for c in fresh["cases"])
    assert all(c["dtype"] == "uint8" for c in fresh["cases"])

    reloaded = json.loads(json.dumps(fresh))
    verify_admission_v3_freeze_manifest(reloaded)

    def tampered(fn: Any) -> dict[str, Any]:
        bad = copy.deepcopy(fresh)
        fn(bad)
        return bad

    with pytest.raises(ValueError, match="mapping"):
        _compare_freeze_manifest(["not", "a", "mapping"], fresh)  # type: ignore

    with pytest.raises(ValueError, match="version drift"):
        _compare_freeze_manifest(tampered(lambda m: m.update(version="v-drift")), fresh)

    with pytest.raises(ValueError, match="catalog drift"):
        _compare_freeze_manifest(
            tampered(lambda m: m["catalog"][0].update(expected="bypass")), fresh
        )

    with pytest.raises(ValueError, match="catalog drift"):
        _compare_freeze_manifest(tampered(lambda m: m["catalog"].reverse()), fresh)

    with pytest.raises(ValueError, match="module drift"):
        _compare_freeze_manifest(
            tampered(
                lambda m: m["modules"].update({"stabilization_admission_v3_catalog.py": "0" * 64})
            ),
            fresh,
        )

    with pytest.raises(ValueError, match="module drift"):
        _compare_freeze_manifest(
            tampered(
                lambda m: m["modules"].update({"stabilization_admission_v3_fixtures.py": "0" * 64})
            ),
            fresh,
        )

    with pytest.raises(ValueError, match="module drift"):
        _compare_freeze_manifest(
            tampered(
                lambda m: m["modules"].update({"test_stabilization_admission_v3_fixtures.py": "0" * 64})
            ),
            fresh,
        )

    with pytest.raises(ValueError, match="case-set drift"):
        _compare_freeze_manifest(tampered(lambda m: m["cases"].pop()), fresh)

    with pytest.raises(ValueError, match="case-set drift"):
        def _add_extra_case(m: dict[str, Any]) -> None:
            extra = copy.deepcopy(m["cases"][0])
            extra["id"] = "admission_v3_extra_case"
            m["cases"].append(extra)
        _compare_freeze_manifest(tampered(_add_extra_case), fresh)

    with pytest.raises(ValueError, match="canonical metadata drift"):
        _compare_freeze_manifest(
            tampered(lambda m: m["cases"].append(copy.deepcopy(m["cases"][0]))), fresh
        )

    with pytest.raises(ValueError, match="frame drift"):
        _compare_freeze_manifest(
            tampered(lambda m: m["cases"][0]["frame_sha256"].__setitem__(0, "0" * 64)), fresh
        )

    with pytest.raises(ValueError, match="frame aggregate drift"):
        _compare_freeze_manifest(
            tampered(lambda m: m["cases"][0].update(frame_aggregate_sha256="0" * 64)), fresh
        )

    with pytest.raises(ValueError, match="truth drift"):
        _compare_freeze_manifest(
            tampered(lambda m: m["cases"][0].update(truth_sha256="0" * 64)), fresh
        )

    with pytest.raises(ValueError, match="canonical metadata drift"):
        _compare_freeze_manifest(tampered(lambda m: m.update(extra="unexpected")), fresh)

    with pytest.raises(ValueError, match="canonical metadata drift"):
        _compare_freeze_manifest(tampered(lambda m: m["cases"][0].update(extra="unexpected")), fresh)


def test_admission_v3_motif_families_and_fallbacks() -> None:
    """All 6 motifs and the fallback generate valid images."""
    motifs = [
        "granular_stripes",
        "irregular_tiles",
        "woven_knots_glyphs",
        "hetero_perimeter_contrast",
        "dim_hetero_regions",
        "dark_textured_rim",
        "unknown_motif",
    ]
    for m in motifs:
        img = build_admission_v3_world(m, 80, 80)
        assert img.size == (80, 80)


def test_admission_v3_trajectory_factors() -> None:
    """Trajectory functions evaluate correctly at t=0 and t=0.5 including fallbacks."""
    names = ["linear", "smooth_drift", "wobble", "spiral_drift", "none", "unknown"]
    for name in names:
        fx, fy, fr, fs = admission_v3_trajectory_factors(name, 0.5)
        assert all(isinstance(v, float) for v in (fx, fy, fr, fs))

    for name in ["linear", "smooth_drift", "wobble", "spiral_drift", "none"]:
        assert admission_v3_trajectory_factors(name, 0.0) == (0.0, 0.0, 0.0, 0.0)


def test_admission_v3_truth_center_invariant() -> None:
    """Rotation/scale are centred on the declared pixel centre before translation."""
    g = admission_v3_truth_matrix(797, 653, 3.0, -2.0, 0.35, 1.002)
    out = g @ np.array([(797 - 1) / 2.0, (653 - 1) / 2.0, 1.0])
    assert abs(out[0] - ((797 - 1) / 2.0 + 3.0)) < 1e-9
    assert abs(out[1] - ((653 - 1) / 2.0 - 2.0)) < 1e-9


def test_admission_v3_pixel_center_affine_conjugation() -> None:
    """_pixel_center_affine is exactly H(+0.5) @ m @ H(-0.5) with invariant translation."""
    half = np.array([[1.0, 0.0, 0.5], [0.0, 1.0, 0.5], [0.0, 0.0, 1.0]], dtype=np.float64)
    inv_half = np.array(
        [[1.0, 0.0, -0.5], [0.0, 1.0, -0.5], [0.0, 0.0, 1.0]], dtype=np.float64
    )
    m = np.array([[1.002, -0.02, 3.0], [0.02, 1.002, -2.0], [0.0, 0.0, 1.0]], dtype=np.float64)
    got = np.array(_pixel_center_affine(m)).reshape(2, 3)
    expected = (half @ m @ inv_half)[:2, :]
    assert np.allclose(got, expected, atol=1e-12)

    assert np.allclose(
        np.array(_pixel_center_affine(np.eye(3))).reshape(2, 3), np.eye(3)[:2, :]
    )
    trans = np.array([[1.0, 0.0, 5.0], [0.0, 1.0, -3.0], [0.0, 0.0, 1.0]])
    assert np.allclose(np.array(_pixel_center_affine(trans)).reshape(2, 3), trans[:2, :])


def test_admission_v3_float_world_ramp_probe() -> None:
    """Analytic float ramp proves coordinate fidelity of pixel-centre PIL conversion."""
    w, h = 96, 72
    gx, gy = np.meshgrid(np.arange(w), np.arange(h))
    world = (gx * 1.0 + gy * 0.5).astype(np.float32)
    img = Image.fromarray(world, mode="F")

    ang = math.radians(2.5)
    scale = 1.003
    m = np.array(
        [
            [scale * math.cos(ang), -scale * math.sin(ang), 3.0],
            [scale * math.sin(ang), scale * math.cos(ang), -2.0],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )

    corrected = np.asarray(
        img.transform(
            (w, h),
            Image.Transform.AFFINE,
            data=_pixel_center_affine(m),
            resample=Image.Resampling.BILINEAR,
        ),
        dtype=np.float64,
    )
    raw = (m[0, 0], m[0, 1], m[0, 2], m[1, 0], m[1, 1], m[1, 2])
    missing = np.asarray(
        img.transform(
            (w, h), Image.Transform.AFFINE, data=raw, resample=Image.Resampling.BILINEAR
        ),
        dtype=np.float64,
    )

    corr_err = 0.0
    bad_err = 0.0
    for yy in range(3, h - 3):
        for xx in range(3, w - 3):
            p = m @ np.array([float(xx), float(yy), 1.0])
            pred = _index_bilinear_f(world, p[0], p[1])
            corr_err = max(corr_err, abs(corrected[yy, xx] - pred))
            bad_err = max(bad_err, abs(missing[yy, xx] - pred))

    assert corr_err < 1e-3, corr_err
    assert bad_err > 5e-3, bad_err


def test_admission_v3_positive_support_within_world() -> None:
    """All 4 corners of positive frames sample inside overscanned world (no black pad)."""
    for meta in admission_v3_catalog():
        if meta["family"] != "positive":
            continue
        case = generate_admission_v3_case(meta["id"])
        w, h = case["width"], case["height"]
        mx, my = case["overscan"]
        ww, wh = w + 2 * mx, h + 2 * my
        for i in range(len(case["frames"])):
            inv = np.linalg.inv(case["truth"][i])
            for cx, cy in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]:
                p = inv @ np.array([float(cx), float(cy), 1.0])
                wx = p[0] + mx
                wy = p[1] + my
                assert -1e-6 <= wx <= ww - 1 + 1e-6, (meta["id"], i, "x", wx)
                assert -1e-6 <= wy <= wh - 1 + 1e-6, (meta["id"], i, "y", wy)
        del case
        gc.collect()


def test_admission_v3_overscan_margin_branches() -> None:
    """overscan_margin respects minimum bound of 16."""
    assert admission_v3_overscan_margin(10) == 16
    assert admission_v3_overscan_margin(4000) > 16


def test_admission_v3_apply_noise_branches() -> None:
    """Noise branches handle zero sigma, frame 0, and non-zero noise correctly."""
    arr = np.full((8, 8, 3), 120, dtype=np.uint8)
    assert np.array_equal(_apply_noise(arr, 0.0, 1, 10), arr)
    assert np.array_equal(_apply_noise(arr, 5.0, 0, 10), arr)
    assert not np.array_equal(_apply_noise(arr, 5.0, 1, 10), arr)


def test_admission_v3_single_frame_generators() -> None:
    """Test boundary condition n=1 for positive, bypass, and identity generators."""
    from vision.tests.stabilization_admission_v3_fixtures import (
        _generate_bypass_frames,
        _generate_identity_frames,
        _generate_positive_frames,
    )

    conf_pos = ADMISSION_V3_CATALOG["admission_v3_align_odd_797x653"]
    frames_p, truth_p, _, _ = _generate_positive_frames(conf_pos, 64, 64, 1)
    assert len(frames_p) == 1 and len(truth_p) == 1

    conf_byp = ADMISSION_V3_CATALOG["admission_v3_bypass_rim25_horiz"]
    frames_b, truth_b, _, _ = _generate_bypass_frames(conf_byp, 64, 64, 1)
    assert len(frames_b) == 1 and len(truth_b) == 1

    conf_ide = ADMISSION_V3_CATALOG["admission_v3_identity_exposure_tiles"]
    frames_i, truth_i, _, _ = _generate_identity_frames(conf_ide, 64, 64, 1)
    assert len(frames_i) == 1 and len(truth_i) == 1
