"""Evidence tests for the TS00 holdout-v2 iteration fixtures.

Verifies the 17-case catalog contract, deterministic generation, independent
pixel-centre/landmark coordinate fidelity, reuse of the original independent
verifier for numeric acceptance, and freeze-manifest drift detection. Does not
import or run any candidate geometry/algorithm.
"""

from __future__ import annotations

import copy
import gc
import json
import math

import numpy as np
import pytest
from PIL import Image

from vision.tests.stabilization_evidence_helpers import make_ideal_bypass_result
from vision.tests.stabilization_iteration_catalog import (
    ITERATION_CATALOG,
    ITERATION_FREEZE_VERSION,
    iteration_case_catalog,
)
from vision.tests.stabilization_iteration_fixtures import (
    _compare_freeze_manifest,
    _frame_sha,
    build_iteration_freeze_manifest,
    generate_iteration_case,
    verify_iteration_freeze_manifest,
)
from vision.tests.stabilization_iteration_motifs import (
    _pixel_center_affine,
    build_iteration_world,
    overscan_margin,
    trajectory_factors,
    truth_matrix,
)
from vision.tests.stabilization_verifier import verify_case


def _ideal_aligned_result(case: dict, crop_pct: float = 0.025, full_frame: bool = False) -> dict:
    """Local ideal aligned result using the corrected pixel-centre PIL convention.

    The original v1 helper feeds index-space affines to Pillow unchanged (a small
    half-pixel offset); this local helper applies `_pixel_center_affine` so the
    golden render matches the pixel-centre truth exactly.
    """
    w = int(case["width"])
    h = int(case["height"])
    n = len(case["frames"])
    matrices = [np.linalg.inv(g) for g in case["truth"]]

    if full_frame:
        x_vp = y_vp = 0
        w_vp, h_vp = w, h
    else:
        x_vp = int(crop_pct * w)
        y_vp = int(crop_pct * h)
        w_vp, h_vp = w - 2 * x_vp, h - 2 * y_vp
    retained_area = (w_vp * h_vp) / float(w * h)

    rendered: list[np.ndarray] = []
    for i in range(n):
        src = Image.fromarray(case["frames"][i])
        inv_t = np.linalg.inv(matrices[i])
        if full_frame:
            m = inv_t
        else:
            ref_shift = np.array([[1.0, 0.0, float(x_vp)], [0.0, 1.0, float(y_vp)], [0.0, 0.0, 1.0]], dtype=np.float64)
            m = inv_t @ ref_shift
        r = src.transform((w_vp, h_vp), Image.Transform.AFFINE, data=_pixel_center_affine(m), resample=Image.Resampling.BILINEAR)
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


def _bilinear(arr: np.ndarray, x: float, y: float) -> np.ndarray:
    """Independent bilinear sample at continuous pixel-centre coordinate (x, y)."""
    h, w = arr.shape[:2]
    x0 = max(0, min(w - 1, int(math.floor(x))))
    y0 = max(0, min(h - 1, int(math.floor(y))))
    x1 = min(w - 1, x0 + 1)
    y1 = min(h - 1, y0 + 1)
    fx = x - math.floor(x)
    fy = y - math.floor(y)
    c00 = arr[y0, x0].astype(np.float64)
    c10 = arr[y0, x1].astype(np.float64)
    c01 = arr[y1, x0].astype(np.float64)
    c11 = arr[y1, x1].astype(np.float64)
    return (1.0 - fx) * (1.0 - fy) * c00 + fx * (1.0 - fy) * c10 + (1.0 - fx) * fy * c01 + fx * fy * c11


def test_iteration_catalog_contract() -> None:
    """Validates holdout-v2 catalog counts, splits, sizes, motifs, trajectories."""
    catalog = iteration_case_catalog()
    assert len(catalog) == 17

    by_expected: dict[str, int] = {}
    for entry in catalog:
        by_expected[entry["expected"]] = by_expected.get(entry["expected"], 0) + 1
        assert entry["split"] == "heldout-v2"
        assert {"id", "family", "expected", "width", "height", "frame_count", "description"} <= set(entry)

    assert by_expected == {"align": 8, "identity": 3, "align_or_bypass": 1, "bypass": 5}

    sizes = {(e["width"], e["height"]) for e in catalog}
    assert (1280, 720) in sizes
    assert (1920, 1080) in sizes
    assert (720, 1280) in sizes
    assert (900, 900) in sizes
    assert (721, 541) in sizes
    assert (3840, 2160) in sizes

    positives = [e for e in catalog if e["expected"] == "align"]
    assert all(6 <= e["frame_count"] <= 24 for e in positives)
    assert any(e["frame_count"] == 6 and e["width"] == 3840 for e in positives)
    assert any(e["frame_count"] == 24 and e["width"] == 1280 for e in positives)

    motifs = {ITERATION_CATALOG[e["id"]]["motif"] for e in catalog}
    assert {"shale_strata", "fern_fronds", "moss_grain", "copper_ore", "bamboo_screen", "cork_ribbon", "lichen_crust"} <= motifs
    trajectories = {ITERATION_CATALOG[e["id"]].get("trajectory") for e in positives}
    assert {"triangle", "chirp", "damped", "ease", "zigzag", "spiral"} <= trajectories


def test_iteration_invalid_id_raises() -> None:
    """Unknown case id raises KeyError."""
    with pytest.raises(KeyError):
        generate_iteration_case("iter_does_not_exist")


def test_iteration_generate_determinism() -> None:
    """Two generations of a small case are byte-identical."""
    a = generate_iteration_case("iter_align_trans_zigzag")
    b = generate_iteration_case("iter_align_trans_zigzag")
    assert [f.tobytes() for f in a["frames"]] == [f.tobytes() for f in b["frames"]]
    assert [_frame_sha(f) for f in a["frames"]] == [_frame_sha(f) for f in b["frames"]]
    assert all(np.array_equal(x, y) for x, y in zip(a["truth"], b["truth"]))


def test_iteration_case_contract_and_coordinate_fidelity() -> None:
    """Every case conforms; frame 0 is the exact world crop and landmarks round-trip."""
    align_ids = {e["id"] for e in iteration_case_catalog() if e["expected"] == "align"}
    for meta in iteration_case_catalog():
        case = generate_iteration_case(meta["id"])
        n = meta["frame_count"]
        w, h = meta["width"], meta["height"]
        assert case["width"] == w and case["height"] == h
        assert len(case["frames"]) == n and len(case["truth"]) == n
        assert len(case["timestamps"]) == n and len(case["source_ids"]) == n
        assert len(case["landmarks"]) == 9 and len(case["referencepoints"]) == 9
        assert case["timestamps"] == [round(float(i), 3) for i in range(n)]
        assert case["source_ids"] == [f"{meta['id']}_f{i:03d}" for i in range(n)]
        assert np.allclose(case["truth"][0], np.eye(3))
        for f in case["frames"]:
            assert f.dtype == np.uint8 and f.ndim == 3 and f.shape == (h, w, 3)

        # Frame 0 is an exact crop of the overscanned world: pixel-centre convention guard.
        # (The dominant-moving-layer negative paints its overlay from frame 0.)
        if meta["id"] != "iter_neg_dominant":
            mx, my = case["overscan"]
            world = np.array(build_iteration_world(case["motif"], w + 2 * mx, h + 2 * my), dtype=np.uint8)
            assert np.array_equal(case["frames"][0], world[my:my + h, mx:mx + w])

        # Independent landmark round-trip sanity check (double bilinear at sharp
        # motif edges; NOT the coordinate proof — see test_iteration_float_world_ramp_probe).
        if meta["id"] in align_ids:
            for i in range(n):
                g = case["truth"][i]
                for (lx, ly), (rx, ry) in zip(case["landmarks"], case["referencepoints"]):
                    src = g @ np.array([lx, ly, 1.0])
                    expected = _bilinear(world, rx, ry)
                    actual = _bilinear(case["frames"][i], src[0], src[1])
                    assert float(np.max(np.abs(actual - expected))) <= 24.0, (meta["id"], i, lx, ly)
        del case
        gc.collect()


def test_iteration_ideal_alignment_numeric() -> None:
    """Ideal inverse passes the original independent verifier for all required cases."""
    for meta in iteration_case_catalog():
        case = generate_iteration_case(meta["id"])
        if meta["expected"] == "bypass":
            del case
            gc.collect()
            continue
        full = meta["expected"] == "identity"
        result = _ideal_aligned_result(case, full_frame=full)
        res = verify_case(case, result)
        assert res["passed"] is True, (meta["id"], res["failures"])
        metrics = res["metrics"]
        assert metrics["residual_p95"] <= 0.75
        assert metrics["max"] <= 1.50
        assert metrics["jitter_after"] <= 0.75
        if metrics["jitter_before"] >= 2.0:
            assert metrics["jitter_reduction"] >= 0.70
        assert metrics["retained_area"] >= 0.90
        assert metrics["invalid_pixels"] == 0
        del case, result
        gc.collect()


def test_iteration_negatives_valid_byte_bypass() -> None:
    """All bypass negatives accept a valid unchanged-baseline bypass result."""
    for meta in iteration_case_catalog():
        if meta["expected"] != "bypass":
            continue
        case = generate_iteration_case(meta["id"])
        res = verify_case(case, make_ideal_bypass_result(case, reason="geometry_mismatch"))
        assert res["passed"] is True, (meta["id"], res["failures"])


def test_iteration_manifest_build_verify_and_drift() -> None:
    """Manifest builds, round-trips through JSON, verifies, and rejects every drift path."""
    fresh = build_iteration_freeze_manifest()
    assert fresh["version"] == ITERATION_FREEZE_VERSION
    assert len(fresh["catalog"]) == 17
    assert set(fresh["modules"]) == {
        "stabilization_iteration_fixtures.py",
        "stabilization_iteration_catalog.py",
        "stabilization_iteration_motifs.py",
        "test_stabilization_iteration_fixtures.py",
        "test_stabilization_iteration_binding.py",
    }
    assert all(len(c["frame_sha256"]) == c["frame_count"] for c in fresh["cases"])

    reloaded = json.loads(json.dumps(fresh))
    verify_iteration_freeze_manifest(reloaded)

    def tampered(fn):
        bad = copy.deepcopy(fresh)
        fn(bad)
        return bad

    with pytest.raises(ValueError):
        _compare_freeze_manifest(["not", "a", "mapping"], fresh)

    with pytest.raises(ValueError):
        _compare_freeze_manifest(tampered(lambda m: m.update(version="bogus")), fresh)

    with pytest.raises(ValueError):
        _compare_freeze_manifest(tampered(lambda m: m["catalog"][0].update(expected="bypass")), fresh)

    with pytest.raises(ValueError):
        _compare_freeze_manifest(tampered(lambda m: m["modules"].update({"stabilization_iteration_motifs.py": "0" * 64})), fresh)

    with pytest.raises(ValueError):
        _compare_freeze_manifest(tampered(lambda m: m["cases"].pop()), fresh)

    with pytest.raises(ValueError):
        _compare_freeze_manifest(tampered(lambda m: m["cases"][0]["frame_sha256"].__setitem__(0, "0" * 64)), fresh)

    with pytest.raises(ValueError):
        _compare_freeze_manifest(tampered(lambda m: m["cases"][0].update(frame_aggregate_sha256="0" * 64)), fresh)

    with pytest.raises(ValueError):
        _compare_freeze_manifest(tampered(lambda m: m["cases"][0].update(truth_sha256="0" * 64)), fresh)

    _compare_freeze_manifest(fresh, fresh)


def test_iteration_motif_and_trajectory_branches() -> None:
    """All seven motifs plus periodic, the fallback, and every trajectory are defined."""
    for motif in [
        "shale_strata",
        "fern_fronds",
        "moss_grain",
        "copper_ore",
        "bamboo_screen",
        "cork_ribbon",
        "lichen_crust",
        "periodic_lowdetail",
        "unknown_motif",
    ]:
        img = build_iteration_world(motif, 64, 64)
        assert img.size == (64, 64)

    for name in ["triangle", "chirp", "damped", "ease", "zigzag", "spiral", "none", "bogus"]:
        fx, fy, fr, fs = trajectory_factors(name, 0.5)
        assert all(isinstance(v, float) for v in (fx, fy, fr, fs))

    for name in ["triangle", "chirp", "damped", "ease", "zigzag", "spiral", "none"]:
        assert trajectory_factors(name, 0.0) == (0.0, 0.0, 0.0, 0.0)

    assert overscan_margin(10) == 8
    assert overscan_margin(4000) >= 8


def test_iteration_effect_and_noise_fallbacks() -> None:
    """Unknown effects and zero/no-op noise paths pass frames through unchanged."""
    from vision.tests.stabilization_iteration_fixtures import _apply_effect, _apply_noise

    arr = np.full((8, 8, 3), 100, dtype=np.uint8)
    assert np.array_equal(_apply_effect(arr, None, 1, 2, 8, 8), arr)
    assert np.array_equal(_apply_effect(arr, "bogus_effect", 1, 2, 8, 8), arr)
    assert np.array_equal(_apply_noise(arr, 0.0, 1, 1), arr)
    assert np.array_equal(_apply_noise(arr, 10.0, 0, 1), arr)
    assert not np.array_equal(_apply_noise(arr, 10.0, 1, 1), arr)


def test_iteration_truth_center_invariant() -> None:
    """Rotation/scale are centred on the declared pixel centre before translation."""
    g = truth_matrix(721, 541, 3.0, -2.0, 0.5, 1.002)
    out = g @ np.array([(721 - 1) / 2.0, (541 - 1) / 2.0, 1.0])
    assert abs(out[0] - (360.0 + 3.0)) < 1e-9
    assert abs(out[1] - (270.0 - 2.0)) < 1e-9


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


def test_iteration_pixel_center_affine_conjugation() -> None:
    """`_pixel_center_affine` is exactly H(+0.5) @ m @ H(-0.5); identity/translation fixed."""
    half = np.array([[1.0, 0.0, 0.5], [0.0, 1.0, 0.5], [0.0, 0.0, 1.0]], dtype=np.float64)
    inv_half = np.array([[1.0, 0.0, -0.5], [0.0, 1.0, -0.5], [0.0, 0.0, 1.0]], dtype=np.float64)
    m = np.array([[1.002, -0.02, 3.0], [0.02, 1.002, -2.0], [0.0, 0.0, 1.0]], dtype=np.float64)
    got = np.array(_pixel_center_affine(m)).reshape(2, 3)
    expected = (half @ m @ inv_half)[:2, :]
    assert np.allclose(got, expected, atol=1e-12)
    # Identity and pure translation are unchanged by the conjugation (frame 0 exact).
    assert np.allclose(np.array(_pixel_center_affine(np.eye(3))).reshape(2, 3), np.eye(3)[:2, :])
    trans = np.array([[1.0, 0.0, 5.0], [0.0, 1.0, -3.0], [0.0, 0.0, 1.0]])
    assert np.allclose(np.array(_pixel_center_affine(trans)).reshape(2, 3), trans[:2, :])


def test_iteration_float_world_ramp_probe() -> None:
    """Float-coordinate ramp probe fails if the PIL half-shift conversion is missing.

    Renders an analytic float ramp through an index-centre rotation+scale affine
    and compares to an independent index-space bilinear prediction. The corrected
    conversion matches tightly; feeding the raw affine (missing half-shift)
    produces a coordinate error that this probe detects.
    """
    w, h = 96, 72
    gx, gy = np.meshgrid(np.arange(w), np.arange(h))
    world = (gx * 1.0 + gy * 0.5).astype(np.float32)
    img = Image.fromarray(world, mode="F")

    ang = math.radians(3.0)
    scale = 1.005
    m = np.array(
        [[scale * math.cos(ang), -scale * math.sin(ang), 3.0], [scale * math.sin(ang), scale * math.cos(ang), -2.0], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )

    corrected = np.asarray(
        img.transform((w, h), Image.Transform.AFFINE, data=_pixel_center_affine(m), resample=Image.Resampling.BILINEAR),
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
            pred = _index_bilinear_f(world, p[0], p[1])
            corr_err = max(corr_err, abs(corrected[yy, xx] - pred))
            bad_err = max(bad_err, abs(missing[yy, xx] - pred))

    assert corr_err < 1e-3, corr_err
    assert bad_err > 5e-3, bad_err


def test_iteration_render_matches_corrected_affine() -> None:
    """Fixture AFFINE frames are byte-identical to a corrected index-centre render."""
    case = generate_iteration_case("iter_align_rot_chirp")
    w, h = case["width"], case["height"]
    mx, my = case["overscan"]
    world = build_iteration_world(case["motif"], w + 2 * mx, h + 2 * my)
    offset = np.array([[1.0, 0.0, float(mx)], [0.0, 1.0, float(my)], [0.0, 0.0, 1.0]], dtype=np.float64)
    for i, frame in enumerate(case["frames"]):
        m = offset @ np.linalg.inv(case["truth"][i])
        render = np.array(
            world.transform((w, h), Image.Transform.AFFINE, data=_pixel_center_affine(m), resample=Image.Resampling.BILINEAR),
            dtype=np.uint8,
        )
        assert np.array_equal(render, frame), i


def test_iteration_positive_support_within_world() -> None:
    """Every positive frame samples inside the world: zero invented/padded pixels."""
    worst_margin = None
    for meta in iteration_case_catalog():
        if meta["family"] == "negative":
            continue
        case = generate_iteration_case(meta["id"])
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
                margin = min(wx, wy, (ww - 1) - wx, (wh - 1) - wy)
                worst_margin = margin if worst_margin is None else min(worst_margin, margin)
    assert worst_margin is not None and worst_margin >= 0.0


def test_iteration_dominant_negative_construction() -> None:
    """Dominant negative: rich textured layer >75% over a stationary textured rim."""
    case = generate_iteration_case("iter_neg_dominant")
    w, h = case["width"], case["height"]
    base = np.array(build_iteration_world("copper_ore", w, h), dtype=np.uint8)
    f0 = case["frames"][0]
    f_last = case["frames"][-1]

    assert not np.array_equal(f0, base)  # overlay is present from frame 0
    assert not np.array_equal(f0, f_last)  # the layer genuinely moves
    coverage = float(np.mean(np.any(f0 != base, axis=-1)))
    assert coverage > 0.75, coverage

    # A stationary textured rim of the background remains visible on all sides.
    b = max(1, int(0.02 * min(w, h)))
    assert np.array_equal(f0[:b, :], base[:b, :])
    assert np.array_equal(f0[-b:, :], base[-b:, :])
    assert np.array_equal(f0[:, :b], base[:, :b])
    assert np.array_equal(f0[:, -b:], base[:, -b:])

    # Ground truth is the stationary background (identity); expected bypass.
    assert all(np.allclose(g, np.eye(3)) for g in case["truth"])
    assert ITERATION_CATALOG["iter_neg_dominant"]["expected"] == "bypass"
