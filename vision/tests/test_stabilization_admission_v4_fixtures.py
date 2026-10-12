"""Evidence and qualification tests for stabilization admission v4 fixtures.

Verifies the 12-case catalog contract, determinism, independent pixel-centre
coordinate fidelity, ideal whole-scene alignment via the UNCHANGED independent
verifier, independent ground-truth direction on rendered background pixels,
localized-motion negatives, camera-plus-localized-foreground masking and
retained foreground motion, and freeze-manifest drift detection. Does not import,
read, or evaluate any candidate motion admission, validation, registration, or
wrapper code.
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

from vision.tests.stabilization_admission_v4_catalog import (
    ADMISSION_V4_CATALOG,
    ADMISSION_V4_FREEZE_VERSION,
    admission_v4_case_ids,
    admission_v4_catalog,
)
from vision.tests.stabilization_admission_v4_fixtures import (
    _GENERATORS,
    _apply_noise,
    _compare_freeze_manifest,
    _frame_sha,
    _patch,
    _pixel_center_affine,
    admission_v4_overscan_margin,
    admission_v4_trajectory_factors,
    admission_v4_truth_matrix,
    build_admission_v4_freeze_manifest,
    build_admission_v4_world,
    generate_admission_v4_case,
    verify_admission_v4_freeze_manifest,
)
from vision.tests.stabilization_admission_v4_motifs import ADMISSION_V4_MOTIFS
from vision.tests.stabilization_admission_v4_test_helpers import (
    cases_with_expected,
    changed_fraction,
    ideal_aligned_result,
    index_bilinear_f,
    negative_motion_boxes,
)
from vision.tests.stabilization_evidence_helpers import make_ideal_bypass_result
from vision.tests.stabilization_verifier import verify_case


def _background_only_frames(case: dict[str, Any]) -> list[np.ndarray]:
    """Renders the same camera motion over the background layer only (no foreground)."""
    conf = ADMISSION_V4_CATALOG[case["id"]]
    w, h = case["width"], case["height"]
    mx, my = case["overscan"]
    world = build_admission_v4_world(
        conf["background_motif"], w + 2 * mx, h + 2 * my, (mx, my, w, h)
    )
    offset = np.array(
        [[1.0, 0.0, float(mx)], [0.0, 1.0, float(my)], [0.0, 0.0, 1.0]], dtype=np.float64
    )
    out: list[np.ndarray] = []
    for g in case["truth"]:
        m = offset @ np.linalg.inv(g)
        img = world.transform(
            (w, h), Image.Transform.AFFINE, data=_pixel_center_affine(m),
            resample=Image.Resampling.BILINEAR,
        )
        out.append(np.array(img, dtype=np.uint8))
    return out


def _clipped_footprint_fraction(fp: list[float], w: int, h: int) -> float:
    x0 = max(0.0, fp[0])
    y0 = max(0.0, fp[1])
    x1 = min(float(w), fp[2])
    y1 = min(float(h), fp[3])
    return ((x1 - x0) * (y1 - y0)) / float(w * h)


# --- Catalog contract ---


def test_admission_v4_catalog_contract() -> None:
    """Validates 12 admission v4 release cases counts, splits, dimensions, and categories."""
    catalog = admission_v4_catalog()
    assert len(catalog) == 12

    by_expected: dict[str, int] = {}
    by_family: dict[str, int] = {}
    for entry in catalog:
        by_expected[entry["expected"]] = by_expected.get(entry["expected"], 0) + 1
        by_family[entry["family"]] = by_family.get(entry["family"], 0) + 1
        assert entry["split"] == "fresh-admission-v4"
        assert {
            "id", "family", "expected", "width", "height", "frame_count", "description",
        } <= set(entry)
        assert 6 <= entry["frame_count"] <= 8

    # One scene-scale competing negative (dominant foreground over a visible weak
    # rim) is bypass; the localized two-layer case is identity (stationary camera),
    # not a scene-scale ambiguity.
    assert by_expected == {"align": 6, "identity": 5, "bypass": 1}
    assert by_family == {"positive": 6, "negative": 4, "identity": 2}

    sizes = {(e["width"], e["height"]) for e in catalog}
    assert (720, 1280) in sizes
    assert (901, 677) in sizes
    assert (1280, 720) in sizes
    assert (900, 900) in sizes
    assert (3840, 2160) in sizes


def test_admission_v4_catalog_order_and_ids() -> None:
    """Catalog ids are unique and admission_v4_case_ids preserves declared order."""
    ids = admission_v4_case_ids()
    assert ids == list(ADMISSION_V4_CATALOG)
    assert len(ids) == len(set(ids)) == 12


def test_admission_v4_invalid_id_raises() -> None:
    """Unknown case id raises KeyError."""
    with pytest.raises(KeyError):
        generate_admission_v4_case("admission_v4_does_not_exist")


# --- Determinism and contract ---


def test_admission_v4_generate_determinism() -> None:
    """Two generations of the same admission v4 case are byte-identical."""
    a = generate_admission_v4_case("admission_v4_align_odd_901x677")
    b = generate_admission_v4_case("admission_v4_align_odd_901x677")
    assert [f.tobytes() for f in a["frames"]] == [f.tobytes() for f in b["frames"]]
    assert [_frame_sha(f) for f in a["frames"]] == [_frame_sha(f) for f in b["frames"]]
    assert all(np.array_equal(x, y) for x, y in zip(a["truth"], b["truth"]))


def test_admission_v4_case_contract_and_coordinate_fidelity() -> None:
    """Every admission v4 case conforms to contract and positive frame 0 is exact world crop."""
    for meta in admission_v4_catalog():
        case = generate_admission_v4_case(meta["id"])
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
            conf = ADMISSION_V4_CATALOG[meta["id"]]
            if conf["kind"] == "camera_local":
                ww, wh = w + 2 * mx, h + 2 * my
                composite = build_admission_v4_world(
                    conf["background_motif"], ww, wh, (mx, my, w, h)
                ).copy()
                x0f, y0f, x1f, y1f = conf["foreground_rect"]
                wx0, wy0 = int(round(x0f * ww)), int(round(y0f * wh))
                wx1, wy1 = int(round(x1f * ww)), int(round(y1f * wh))
                composite.paste(_patch(conf["foreground_motif"], wx1 - wx0, wy1 - wy0), (wx0, wy0))
                world = np.array(composite, dtype=np.uint8)
            else:
                world = np.array(
                    build_admission_v4_world(
                        conf["motif"], w + 2 * mx, h + 2 * my, (mx, my, w, h)
                    ),
                    dtype=np.uint8,
                )
            assert np.array_equal(case["frames"][0], world[my : my + h, mx : mx + w])

        del case
        gc.collect()


# --- Whole-scene positive behaviour ---


def test_admission_v4_positive_envelope() -> None:
    """All positive cases stay strictly within the camera envelope."""
    for meta in cases_with_expected("align"):
        case = generate_admission_v4_case(meta["id"])
        w, h = case["width"], case["height"]
        cx = (w - 1) / 2.0
        cy = (h - 1) / 2.0
        center_pt = np.array([cx, cy, 1.0])
        for idx, g in enumerate(case["truth"]):
            mapped = g @ center_pt
            assert abs(mapped[0] - cx) <= 0.006 * w + 1e-6, (meta["id"], idx)
            assert abs(mapped[1] - cy) <= 0.006 * h + 1e-6, (meta["id"], idx)
            rot = abs(math.degrees(math.atan2(g[1, 0], g[0, 0])))
            assert rot <= 0.50 + 1e-6, (meta["id"], idx, rot)
            scale = math.hypot(g[0, 0], g[1, 0])
            assert 0.996 - 1e-6 <= scale <= 1.004 + 1e-6, (meta["id"], idx, scale)
        del case
        gc.collect()


def test_admission_v4_positive_nonidentity_frames() -> None:
    """Every positive has at least three non-identity camera frames."""
    for meta in cases_with_expected("align"):
        case = generate_admission_v4_case(meta["id"])
        nonidentity = sum(1 for g in case["truth"] if not np.allclose(g, np.eye(3), atol=1e-9))
        assert nonidentity >= 3, (meta["id"], nonidentity)
        del case
        gc.collect()


def test_admission_v4_positive_support_within_world() -> None:
    """All 4 corners of positive frames sample inside the overscanned world (no black pad)."""
    for meta in cases_with_expected("align"):
        case = generate_admission_v4_case(meta["id"])
        w, h = case["width"], case["height"]
        mx, my = case["overscan"]
        ww, wh = w + 2 * mx, h + 2 * my
        for i in range(len(case["frames"])):
            inv = np.linalg.inv(case["truth"][i])
            for px, py in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]:
                p = inv @ np.array([float(px), float(py), 1.0])
                wx = p[0] + mx
                wy = p[1] + my
                assert -1e-6 <= wx <= ww - 1 + 1e-6, (meta["id"], i, "x", wx)
                assert -1e-6 <= wy <= wh - 1 + 1e-6, (meta["id"], i, "y", wy)
        del case
        gc.collect()


def test_admission_v4_ideal_alignment_numeric() -> None:
    """Ideal alignment passes the independent verifier for all align and identity controls."""
    for meta in admission_v4_catalog():
        if meta["expected"] == "bypass":
            continue
        case = generate_admission_v4_case(meta["id"])
        full = meta["expected"] == "identity"
        result = ideal_aligned_result(case, full_frame=full)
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


def test_admission_v4_independent_pixel_truth_direction() -> None:
    """Independent ground-truth direction on rendered background pixels.

    Backward-samples each positive frame with G_i and its inverse over a
    background-only band and requires the true direction to reconstruct the
    reference frame more faithfully.
    """
    for meta in cases_with_expected("align"):
        case = generate_admission_v4_case(meta["id"])
        w, h = case["width"], case["height"]
        f0 = case["frames"][0]
        xm = max(24, int(0.05 * w))
        ym0 = max(24, int(0.05 * h))
        ym1 = max(ym0 + 8, int(0.22 * h))
        ref = f0[ym0:ym1, xm : w - xm].astype(np.float64)
        cx = (w - 1) / 2.0
        cy = (h - 1) / 2.0
        center_pt = np.array([cx, cy, 1.0])

        tested = 0
        for i in range(1, len(case["frames"])):
            g = case["truth"][i]
            if float(np.linalg.norm((g @ center_pt)[:2] - np.array([cx, cy]))) < 2.0:
                continue
            src = Image.fromarray(case["frames"][i])
            true_img = np.asarray(
                src.transform(
                    (w, h), Image.Transform.AFFINE, data=_pixel_center_affine(g),
                    resample=Image.Resampling.BILINEAR,
                ),
                dtype=np.float64,
            )
            err_true = float(np.mean(np.abs(true_img[ym0:ym1, xm : w - xm] - ref)))
            inv_img = np.asarray(
                src.transform(
                    (w, h), Image.Transform.AFFINE, data=_pixel_center_affine(np.linalg.inv(g)),
                    resample=Image.Resampling.BILINEAR,
                ),
                dtype=np.float64,
            )
            err_inv = float(np.mean(np.abs(inv_img[ym0:ym1, xm : w - xm] - ref)))
            assert err_true < err_inv, (meta["id"], i, err_true, err_inv)
            assert err_inv >= err_true * 1.5, (meta["id"], i, err_true, err_inv)
            tested += 1
        assert tested > 0, meta["id"]
        del case
        gc.collect()


# --- Negatives ---


def test_admission_v4_bypass_negatives_valid_byte_bypass() -> None:
    """The scene-scale competing negative accepts a valid unchanged-baseline bypass."""
    bypass = cases_with_expected("bypass")
    assert len(bypass) == 1
    for meta in bypass:
        case = generate_admission_v4_case(meta["id"])
        res = verify_case(
            case, make_ideal_bypass_result(case, reason="competing_motion_unresolved")
        )
        assert res["passed"] is True, (meta["id"], res["failures"])
        del case
        gc.collect()


def test_admission_v4_negative_zero_false_align() -> None:
    """Falsely aligned results fail every non-align negative (no false accepts)."""
    for meta in cases_with_expected("bypass"):
        case = generate_admission_v4_case(meta["id"])
        res = verify_case(case, ideal_aligned_result(case, full_frame=True))
        assert res["passed"] is False, (meta["id"], "unexpected bypass pass")
        del case
        gc.collect()

    for meta in cases_with_expected("identity"):
        case = generate_admission_v4_case(meta["id"])
        w, h = case["width"], case["height"]
        n = len(case["frames"])
        spurious = np.array([[1.0, 0.0, 2.0], [0.0, 1.0, -1.5], [0.0, 0.0, 1.0]])
        result = {
            "status": "aligned",
            "aligned": True,
            "reason": None,
            "matrices": [spurious.copy() for _ in range(n)],
            "viewport": [0, 0, w, h],
            "retained_area": 1.0,
            "frames": [f.copy() for f in case["frames"]],
            "timestamps": list(case["timestamps"]),
            "source_ids": list(case["source_ids"]),
        }
        res = verify_case(case, result)
        assert res["passed"] is False, (meta["id"], "unexpected identity-correction pass")
        del case, result
        gc.collect()


def test_admission_v4_stationary_geometry_negatives_unchanged() -> None:
    """Stationary-geometry negatives keep an identity transform and unchanged landmarks."""
    for meta in admission_v4_catalog():
        conf = ADMISSION_V4_CATALOG[meta["id"]]
        if conf["kind"] not in ("localized_negative", "two_layer_negative", "static_overlay"):
            continue
        case = generate_admission_v4_case(meta["id"])
        for g in case["truth"]:
            assert np.allclose(g, np.eye(3), atol=1e-12), meta["id"]
        result = ideal_aligned_result(case, full_frame=True)
        res = verify_case(case, result)
        assert res["passed"] is True, (meta["id"], res["failures"])
        for i in range(len(case["frames"])):
            out = result["frames"][i]
            for lx, ly in case["landmarks"]:
                assert np.array_equal(
                    out[int(round(ly)), int(round(lx))],
                    case["frames"][i][int(round(ly)), int(round(lx))],
                ), (meta["id"], i, lx, ly)
        del case, result
        gc.collect()


def test_admission_v4_two_layer_competing_motion_is_localized_identity() -> None:
    """The two-layer case is ordinary localized motion (each patch and total < 10% area).

    Whole-frame truth is identity, so it is an identity control, not a scene-scale
    ambiguity; the true stationary background is unchanged.
    """
    cid = "admission_v4_negative_two_layer_competing_motion"
    conf = ADMISSION_V4_CATALOG[cid]
    w, h = conf["width"], conf["height"]

    def rect_area(rect: list[float]) -> float:
        return (rect[2] - rect[0]) * (rect[3] - rect[1])

    area_a = rect_area(conf["rect_a"])
    area_b = rect_area(conf["rect_b"])
    assert area_a < 0.10, area_a
    assert area_b < 0.10, area_b
    assert area_a + area_b < 0.10, area_a + area_b

    assert conf["expected"] == "identity"
    case = generate_admission_v4_case(cid)
    assert all(np.allclose(g, np.eye(3), atol=1e-12) for g in case["truth"])

    f0 = case["frames"][0]
    fl = case["frames"][-1]
    # True stationary background probes (between and around both localized patches).
    probes = [
        (int(0.44 * w), int(0.06 * h)),
        (int(0.50 * w), int(0.15 * h)),
        (int(0.97 * w), int(0.97 * h)),
        (int(0.02 * w), int(0.50 * h)),
        (int(0.50 * w), int(0.95 * h)),
    ]
    for px, py in probes:
        assert np.array_equal(f0[py, px], fl[py, px]), (px, py)


def test_admission_v4_negative_foreground_motion_and_stationary_rim() -> None:
    """Each negative moves meaningfully in its feature interior while its rim stays unchanged."""
    for meta in admission_v4_catalog():
        conf = ADMISSION_V4_CATALOG[meta["id"]]
        if meta["family"] != "negative":
            continue
        assert conf["kind"] in (
            "localized_negative", "dominant_negative", "two_layer_negative", "static_overlay",
        )
        case = generate_admission_v4_case(meta["id"])
        boxes, rim = negative_motion_boxes(meta)
        f0 = case["frames"][0]
        fl = case["frames"][-1]
        assert not np.array_equal(f0, fl), meta["id"]
        for box in boxes:
            changed = changed_fraction(f0, fl, box)
            assert changed >= 0.20, (meta["id"], box, changed)
        rim_changed = changed_fraction(f0, fl, rim)
        assert rim_changed <= 0.02, (meta["id"], rim_changed)
        del case
        gc.collect()


def test_admission_v4_dominant_negative_rim_coverage_rounded() -> None:
    """The dominant negative foreground covers 80-90% with rounded rim geometry, rim visible."""
    case = generate_admission_v4_case("admission_v4_negative_dominant_foreground_weak_rim")
    conf = ADMISSION_V4_CATALOG["admission_v4_negative_dominant_foreground_weak_rim"]
    w, h = case["width"], case["height"]
    rx, ry = conf["rim_fractions"]
    bx, by = int(round(rx * w)), int(round(ry * h))
    coverage = round(((w - 2 * bx) * (h - 2 * by)) / float(w * h), 4)
    assert 0.80 <= coverage <= 0.90
    assert abs(bx / float(w) - rx) < 0.01
    assert abs(by / float(h) - ry) < 0.01
    f0 = case["frames"][0]
    rim_top = f0[: max(2, by - 8), :]
    assert float(rim_top.mean()) < 160.0
    assert float(rim_top.std()) > 1.0


# --- Camera + localized foreground ---


def test_admission_v4_camera_local_mask_and_retained_motion() -> None:
    """Camera+localized case: truthful clipped coverage, background-landmark pixels, motion kept."""
    cid = "admission_v4_align_camera_local_foreground"
    case = generate_admission_v4_case(cid)
    w, h = case["width"], case["height"]
    assert len(case["foreground_footprints"]) == len(case["frames"])

    # Declared reference-frame coverage matches the actual footprints, clipped.
    coverage = float(case["foreground_reference_coverage"])
    recomputed = _clipped_footprint_fraction(case["foreground_footprints"][0], w, h)
    assert abs(coverage - recomputed) < 1e-6, (coverage, recomputed)
    assert 0.10 <= coverage <= 0.20, coverage
    for fp in case["foreground_footprints"]:
        assert 0.10 <= _clipped_footprint_fraction(fp, w, h) <= 0.20

    for fx0, fy0, fx1, fy1 in case["foreground_footprints"]:
        for lx, ly in case["landmarks"]:
            assert not (fx0 <= lx <= fx1 and fy0 <= ly <= fy1), (cid, lx, ly)

    # Actual pixels at every landmark match a background-only render (not logical-only).
    bg = _background_only_frames(case)
    result = ideal_aligned_result(case)
    for i in range(len(case["frames"])):
        for lx, ly in case["landmarks"]:
            px, py = int(round(lx)), int(round(ly))
            assert np.array_equal(case["frames"][i][py, px], bg[i][py, px]), (cid, i, lx, ly)
    res = verify_case(case, result)
    assert res["passed"] is True, res["failures"]

    # Current raster really contains the foreground inside the declared footprint.
    fp0 = case["foreground_footprints"][0]
    box = (
        max(0, int(math.floor(fp0[0]))),
        max(0, int(math.floor(fp0[1]))),
        min(w, int(math.ceil(fp0[2]))),
        min(h, int(math.ceil(fp0[3]))),
    )
    assert changed_fraction(case["frames"][0], bg[0], box) >= 0.50

    y_vp = result["viewport"][1]
    a0 = result["frames"][0].astype(np.int32)
    aL = result["frames"][-1].astype(np.int32)
    bgr = (slice(y_vp + 8, y_vp + int(0.22 * h)), slice(24, w - 24))
    bg_diff = float(np.mean(np.abs(aL[bgr] - a0[bgr])))
    fgr = (slice(y_vp + int(0.57 * h), y_vp + int(0.65 * h)), slice(24, w - 24))
    fg_diff = float(np.mean(np.abs(aL[fgr] - a0[fgr])))
    fg_changed = float(np.mean(np.any(np.abs(aL[fgr] - a0[fgr]) > 8, axis=-1)))
    assert fg_changed >= 0.15, fg_changed
    assert fg_diff > 3.0 * bg_diff, (bg_diff, fg_diff)
    del case, result, bg
    gc.collect()


# --- Manifest ---


def test_admission_v4_manifest_build_verify_and_drift() -> None:
    """Freeze manifest builds, verifies, round-trips JSON, and rejects every drift branch."""
    fresh = build_admission_v4_freeze_manifest()
    assert fresh["version"] == ADMISSION_V4_FREEZE_VERSION
    assert len(fresh["catalog"]) == 12
    assert set(fresh["modules"]) == {
        "stabilization_admission_v4_catalog.py",
        "stabilization_admission_v4_motifs.py",
        "stabilization_admission_v4_fixtures.py",
        "stabilization_admission_v4_test_helpers.py",
        "test_stabilization_admission_v4_fixtures.py",
    }
    assert all(len(c["frame_sha256"]) == c["frame_count"] for c in fresh["cases"])
    assert all(c["dtype"] == "uint8" for c in fresh["cases"])
    assert all(len(c["landmarks"]) == 9 for c in fresh["cases"])
    assert all(len(c["truth_matrices"]) == c["frame_count"] for c in fresh["cases"])

    reloaded = json.loads(json.dumps(fresh))
    verify_admission_v4_freeze_manifest(reloaded)

    def tampered(fn: Any) -> dict[str, Any]:
        bad = copy.deepcopy(fresh)
        fn(bad)
        return bad

    with pytest.raises(ValueError, match="mapping"):
        _compare_freeze_manifest(["not", "a", "mapping"], fresh)  # type: ignore[arg-type]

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
            tampered(lambda m: m["modules"].update({"stabilization_admission_v4_motifs.py": "0" * 64})),
            fresh,
        )

    with pytest.raises(ValueError, match="module drift"):
        _compare_freeze_manifest(
            tampered(
                lambda m: m["modules"].update({"stabilization_admission_v4_test_helpers.py": "0" * 64})
            ),
            fresh,
        )

    with pytest.raises(ValueError, match="malformed case"):
        _compare_freeze_manifest(
            tampered(lambda m: m.update(cases=[{"missing_id": 1}])), fresh
        )

    with pytest.raises(ValueError, match="malformed case"):
        _compare_freeze_manifest(
            tampered(lambda m: m.update(cases=["not-a-mapping"])), fresh
        )

    with pytest.raises(ValueError, match="duplicate id"):
        _compare_freeze_manifest(
            tampered(lambda m: m["cases"].append(copy.deepcopy(m["cases"][0]))), fresh
        )

    with pytest.raises(ValueError, match="case-set drift"):
        _compare_freeze_manifest(tampered(lambda m: m["cases"].pop()), fresh)

    with pytest.raises(ValueError, match="case-set drift"):
        def _add_extra_case(m: dict[str, Any]) -> None:
            extra = copy.deepcopy(m["cases"][0])
            extra["id"] = "admission_v4_extra_case"
            m["cases"].append(extra)
        _compare_freeze_manifest(tampered(_add_extra_case), fresh)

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
        _compare_freeze_manifest(
            tampered(lambda m: m["cases"][0].update(extra="unexpected")), fresh
        )

    with pytest.raises(ValueError, match="canonical metadata drift"):
        _compare_freeze_manifest(
            tampered(lambda m: m["cases"][0].update(landmarks=[])), fresh
        )


# --- Motifs and low-level helpers ---


def test_admission_v4_motif_families_and_fallbacks() -> None:
    """Every motif and the unknown fallback generate valid images, with and without a frame rect."""
    for motif in ADMISSION_V4_MOTIFS:
        img = build_admission_v4_world(motif, 90, 90)
        assert img.size == (90, 90)
        rect_img = build_admission_v4_world(motif, 120, 100, (10, 8, 100, 84))
        assert rect_img.size == (120, 100)
    fallback = build_admission_v4_world("unknown_motif", 80, 80)
    assert fallback.size == (80, 80)


def test_admission_v4_trajectory_and_truth_helpers() -> None:
    """Trajectory branches, overscan bounds, truth centre, and noise branches are covered."""
    names = ["linear", "smooth_drift", "wobble", "spiral_drift", "none", "unknown"]
    for name in names:
        fx, fy, fr, fs = admission_v4_trajectory_factors(name, 0.5)
        assert all(isinstance(v, float) for v in (fx, fy, fr, fs))
    for name in ["linear", "smooth_drift", "wobble", "spiral_drift", "none"]:
        assert admission_v4_trajectory_factors(name, 0.0) == (0.0, 0.0, 0.0, 0.0)

    assert admission_v4_overscan_margin(10) == 16
    assert admission_v4_overscan_margin(4000) > 16

    g = admission_v4_truth_matrix(901, 677, 3.0, -2.0, 0.35, 1.002)
    out = g @ np.array([(901 - 1) / 2.0, (677 - 1) / 2.0, 1.0])
    assert abs(out[0] - ((901 - 1) / 2.0 + 3.0)) < 1e-9
    assert abs(out[1] - ((677 - 1) / 2.0 - 2.0)) < 1e-9

    arr = np.full((8, 8, 3), 120, dtype=np.uint8)
    assert np.array_equal(_apply_noise(arr, 0.0, 1, 10), arr)
    assert np.array_equal(_apply_noise(arr, 5.0, 0, 10), arr)
    assert not np.array_equal(_apply_noise(arr, 5.0, 1, 10), arr)


def test_admission_v4_pixel_center_affine_conjugation() -> None:
    """_pixel_center_affine is exactly H(+0.5) @ m @ H(-0.5) with invariant translation."""
    half = np.array([[1.0, 0.0, 0.5], [0.0, 1.0, 0.5], [0.0, 0.0, 1.0]], dtype=np.float64)
    inv_half = np.array(
        [[1.0, 0.0, -0.5], [0.0, 1.0, -0.5], [0.0, 0.0, 1.0]], dtype=np.float64
    )
    m = np.array([[1.002, -0.02, 3.0], [0.02, 1.002, -2.0], [0.0, 0.0, 1.0]], dtype=np.float64)
    got = np.array(_pixel_center_affine(m)).reshape(2, 3)
    assert np.allclose(got, (half @ m @ inv_half)[:2, :], atol=1e-12)
    assert np.allclose(
        np.array(_pixel_center_affine(np.eye(3))).reshape(2, 3), np.eye(3)[:2, :]
    )
    trans = np.array([[1.0, 0.0, 5.0], [0.0, 1.0, -3.0], [0.0, 0.0, 1.0]])
    assert np.allclose(np.array(_pixel_center_affine(trans)).reshape(2, 3), trans[:2, :])


def test_admission_v4_float_world_ramp_probe() -> None:
    """Analytic float ramp proves coordinate fidelity of the pixel-centre PIL conversion."""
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
            (w, h), Image.Transform.AFFINE, data=_pixel_center_affine(m),
            resample=Image.Resampling.BILINEAR,
        ),
        dtype=np.float64,
    )
    raw = (m[0, 0], m[0, 1], m[0, 2], m[1, 0], m[1, 1], m[1, 2])
    missing = np.asarray(
        img.transform((w, h), Image.Transform.AFFINE, data=raw, resample=Image.Resampling.BILINEAR),
        dtype=np.float64,
    )

    corr_err = 0.0
    bad_err = 0.0
    for yy in range(3, h - 3):
        for xx in range(3, w - 3):
            p = m @ np.array([float(xx), float(yy), 1.0])
            pred = index_bilinear_f(world, p[0], p[1])
            corr_err = max(corr_err, abs(corrected[yy, xx] - pred))
            bad_err = max(bad_err, abs(missing[yy, xx] - pred))

    assert corr_err < 1e-3, corr_err
    assert bad_err > 5e-3, bad_err


def test_admission_v4_single_frame_generators() -> None:
    """Boundary condition n=1 for every v4 generator (positive, camera-local, negatives, overlay)."""
    for cid, conf in ADMISSION_V4_CATALOG.items():
        frames, truth, _, _, _ = _GENERATORS[conf["kind"]](conf, 96, 96, 1)
        assert len(frames) == 1 and len(truth) == 1, cid
        assert truth[0].shape == (3, 3)
