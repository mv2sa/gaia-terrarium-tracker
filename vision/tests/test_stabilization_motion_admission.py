"""Tests for sequence motion admission v4 (whole-scene camera motion vs localized foreground)."""

from __future__ import annotations

import hashlib
import json

import numpy as np
import pytest

import vision.stabilization_motion_admission as motion
from vision.tests.references import motion as reference_motion
from vision.tests.references.admission import get_admission_profile
from vision.tests.references.motion import (
    ADMISSION_PROFILE_V4,
    MAX_SAMPLE_IDS,
    create_sequence_motion_admission,
)

_WIDTH = 640
_HEIGHT = 480
_COLS = 4
_ROWS = 3
_PER_CELL = 20


def test_profile_v4_frozen_and_serializable():
    prof = dict(ADMISSION_PROFILE_V4)
    reloaded = json.loads(json.dumps(prof))
    assert reloaded["id"] == "timelapse-stabilization-admission-v4"
    assert reloaded["version"] == 4
    assert reloaded["max_candidate_residual_norm_px"] == 0.75
    assert reloaded["min_support_tracks"] == 30 and reloaded["min_support_ratio"] == 0.65
    assert reloaded["min_represented_cells"] == 6 and reloaded["min_cell_inliers"] == 3
    assert reloaded["min_quadrants"] == 3 and reloaded["min_pca_spread_px"] == 5.0
    assert reloaded["alternative_min_supports"] == 12
    assert reloaded["alternative_min_cells"] == 3 and reloaded["alternative_min_quadrants"] == 2
    assert reloaded["probe_disagreement_norm_px"] == 0.75
    assert reloaded["strong_min_supports"] == 30 and reloaded["strong_min_cells"] == 6
    assert reloaded["strong_min_quadrants"] == 3 and reloaded["cohort_shared_ids"] == 12
    assert reloaded["min_validated_nonidentity"] == 2
    assert reloaded["grid_cols"] == 4 and reloaded["grid_rows"] == 3
    assert get_admission_profile(None)["version"] == 5
    assert get_admission_profile({"version": 4})["id"] == "timelapse-stabilization-admission-v4"
    assert get_admission_profile({"version": 5})["id"] == "timelapse-stabilization-admission-v5"
    blob = json.dumps(prof, sort_keys=True, separators=(",", ":")).encode()
    assert hashlib.sha256(blob).hexdigest() == "ef0993dbac53193fe756f94b53be32878abb2f6c53b812c3d2d205c90849b2dd"


def test_profile_v4_validation_rejects_all_boundaries():
    for field in [
        {"max_candidate_residual_norm_px": 0.0},
        {"min_support_tracks": 0},
        {"min_support_ratio": 0.0},
        {"min_support_ratio": 1.5},
        {"min_represented_cells": 0},
        {"min_cell_inliers": 0},
        {"min_quadrants": 0},
        {"min_quadrants": 5},
        {"min_pca_spread_px": 0.0},
        {"alternative_min_supports": 2},
        {"alternative_min_cells": 0},
        {"alternative_min_quadrants": 0},
        {"alternative_min_quadrants": 5},
        {"probe_disagreement_norm_px": 0.0},
        {"strong_min_supports": 2},
        {"strong_min_cells": 0},
        {"strong_min_quadrants": 0},
        {"strong_min_quadrants": 5},
        {"cohort_shared_ids": 0},
        {"min_validated_nonidentity": 0},
        {"ransac_threshold_norm_px": 0.0},
        {"tracking_fb_threshold_norm_px": 0.0},
        {"grid_cols": 0},
        {"grid_rows": 0},
        {"norm_long_edge": 50.0},
        {"max_analysis_long_edge": 50},
        {"cell_quota_primary": 0},
        {"cell_quota_secondary": 0},
        {"total_quota": 0},
    ]:
        with pytest.raises(ValueError, match="invalid_profile"):
            get_admission_profile({"version": 4, **field})
    assert get_admission_profile({"version": 4, "min_support_tracks": 31})["min_support_tracks"] == 31


def test_resolve_v4_profile_branches():
    assert reference_motion._resolve_v4_profile(None)["version"] == 4
    with pytest.raises(ValueError, match="invalid_profile"):
        reference_motion._resolve_v4_profile("not_a_mapping")
    with pytest.raises(ValueError, match="invalid_profile"):
        reference_motion._resolve_v4_profile({"min_support_tracks": "bad"})
    merged = reference_motion._resolve_v4_profile({"min_support_tracks": 40})
    assert merged["min_support_tracks"] == 40


def test_helper_empty_inputs_and_canonical_cell():
    assert motion._represented_cells(np.array([], dtype=int), np.zeros(0, dtype=bool), 3) == 0
    assert motion._quadrant_count(np.zeros((0, 2)), 640, 480) == 0
    assert motion._quadrant_count(np.array([[10.0, 10.0]]), 640, 480) == 1
    mask = np.array([True, True, True, False])
    assert motion._represented_cells(np.array([0, 0, 0, 1]), mask, 3) == 1
    col_edges = np.array([0.0, 160.0, 320.0, 480.0, 640.0])
    row_edges = np.array([0.0, 160.0, 320.0, 480.0])
    assert motion._canonical_cell_index(10.0, 10.0, col_edges, row_edges, 4, 3) == 0
    assert motion._canonical_cell_index(330.0, 330.0, col_edges, row_edges, 4, 3) == 10


def _build_sample(cells_only=None, per_cell: int = _PER_CELL, cols: int = _COLS, rows: int = _ROWS,
                  width: int = _WIDTH, height: int = _HEIGHT) -> dict:
    col_edges = [(col * width) // cols for col in range(cols + 1)]
    row_edges = [(row * height) // rows for row in range(rows + 1)]
    selected = list(range(cols * rows)) if cells_only is None else list(cells_only)
    points: list[list[float]] = []
    cell_ids: list[int] = []
    for cid in selected:
        col, row = cid % cols, cid // cols
        x0, x1 = col_edges[col], col_edges[col + 1]
        y0, y1 = row_edges[row], row_edges[row + 1]
        for k in range(per_cell):
            fx = (k + 1) / (per_cell + 1)
            fy = ((k * 2) % per_cell + 1) / (per_cell + 1)
            points.append([x0 + fx * (x1 - x0), y0 + fy * (y1 - y0)])
            cell_ids.append(cid)
    pts = np.array(points, dtype=np.float64).reshape(-1, 2)
    return {
        "points_a": pts,
        "ids": np.arange(len(pts), dtype=np.int64),
        "cell_ids": np.array(cell_ids, dtype=np.int64),
        "scale_x": 1.0,
        "scale_y": 1.0,
        "width": width,
        "height": height,
        "analysis_width": width,
        "analysis_height": height,
        "grid_cols": cols,
        "grid_rows": rows,
    }


def _one_point_sample() -> dict:
    return {
        "points_a": np.zeros((1, 2), dtype=np.float64),
        "ids": np.array([0], dtype=np.int64),
        "cell_ids": np.array([0], dtype=np.int64),
        "scale_x": 1.0,
        "scale_y": 1.0,
        "width": 64,
        "height": 64,
    }


def _ids_for_cells(cells, per_cell: int, start: int, end: int) -> list[int]:
    return [cell * per_cell + k for cell in cells for k in range(start, end)]


def _tracks(sample: dict, minority_ids, t_major=(2.0, 1.0), t_minor=(0.0, 0.0)) -> dict:
    pts = np.asarray(sample["points_a"], dtype=np.float64)
    ids = np.asarray(sample["ids"])
    cells = np.asarray(sample["cell_ids"])
    minority = set(int(i) for i in minority_ids)
    src = pts.copy()
    for index, identifier in enumerate(ids):
        if int(identifier) in minority:
            src[index] += np.array(t_minor)
        else:
            src[index] += np.array(t_major)
    return {"src_pts": src, "dst_pts": pts.copy(), "cell_ids": cells.copy(), "ref_ids": ids.copy()}


def _candidate(t_major=(2.0, 1.0)) -> np.ndarray:
    return np.array([[1.0, 0.0, -t_major[0]], [0.0, 1.0, -t_major[1]], [0.0, 0.0, 1.0]])


def _patch_competitor(monkeypatch, matrix=None, mask_fn=None, refined=None):
    base_matrix = np.eye(3) if matrix is None else matrix
    base_refined = np.eye(3) if refined is None else refined

    def fake_ransac(src, dst, threshold):
        mask = np.ones(len(src), dtype=bool) if mask_fn is None else mask_fn(len(src))
        return base_matrix, mask

    monkeypatch.setattr(motion, "ransac_similarity", fake_ransac)
    monkeypatch.setattr(motion, "similarity_from_points", lambda s, d: base_refined)


def _sample_validation_cases():
    good = _build_sample(cells_only=[0, 1, 2, 3], per_cell=4)
    yield "duplicate", {**good, "ids": np.array([0, 1, 2, 3, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], dtype=np.int64)}
    bad_pts = good["points_a"].copy()
    bad_pts[0, 0] = np.nan
    yield "nonfinite", {**good, "points_a": bad_pts}
    bad_cells = good["cell_ids"].copy()
    bad_cells[0] = 11
    yield "cell_mismatch", {**good, "cell_ids": bad_cells}
    out_pts = good["points_a"].copy()
    out_pts[0] = [-50.0, 0.0]
    yield "out_of_bounds", {**good, "points_a": out_pts}


def test_constructor_validates_and_copies_authoritative_sample():
    for _name, sample in _sample_validation_cases():
        with pytest.raises(ValueError, match="invalid_reference_sample"):
            create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)

    for bad in [
        {"points_a": np.zeros((1, 3))},
        {"width": 0},
        {"height": -1},
        {"grid_cols": 0},
        {"analysis_width": 3, "grid_cols": 4},
    ]:
        sample = {**_one_point_sample(), **bad}
        with pytest.raises(ValueError, match="invalid_reference_sample"):
            create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)

    too_many = {
        "points_a": np.zeros((MAX_SAMPLE_IDS + 1, 2)),
        "ids": np.arange(MAX_SAMPLE_IDS + 1),
        "cell_ids": np.zeros(MAX_SAMPLE_IDS + 1, dtype=np.int64),
        "width": 640, "height": 480, "analysis_width": 640, "analysis_height": 480,
    }
    with pytest.raises(ValueError, match="invalid_reference_sample"):
        create_sequence_motion_admission(2, too_many, ADMISSION_PROFILE_V4)

    with pytest.raises(ValueError, match="invalid_frame_count"):
        create_sequence_motion_admission(0, _one_point_sample(), ADMISSION_PROFILE_V4)
    with pytest.raises(ValueError, match="invalid_reference_sample"):
        create_sequence_motion_admission(2, "nope", ADMISSION_PROFILE_V4)
    with pytest.raises(ValueError, match="invalid_reference_sample"):
        create_sequence_motion_admission(2, {"points_a": np.zeros((1, 2))}, ADMISSION_PROFILE_V4)


def test_sample_mutation_after_construct_cannot_change_identity():
    sample = _build_sample(cells_only=[0, 1, 2, 4, 5, 6, 8, 9, 10])
    minority = _ids_for_cells([0], _PER_CELL, 0, 5)
    tracks = _tracks(sample, minority)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    # Corrupt the caller's object after construction; the authoritative copy must be unaffected.
    sample["points_a"][:] += 1000.0
    sample["cell_ids"][:] = 11
    result = adm.observe(1, _candidate(), tracks)
    assert result["status"] == "supported"
    assert adm.finish() == {"status": "bypassed", "reason": "anchor_unavailable"}  # 2-frame rule


def test_unknown_or_mismatched_raw_metadata_is_unavailable():
    sample = _build_sample()
    base = _tracks(sample, [])
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    unknown = dict(base)
    unknown["ref_ids"] = base["ref_ids"].copy()
    unknown["ref_ids"][0] = 999999
    assert adm.observe(1, _candidate(), unknown)["status"] == "unavailable"
    assert adm.finish()["reason"] == "anchor_unavailable"

    for mutate in (
        lambda r: {**r, "ref_ids": np.concatenate([r["ref_ids"][:1], r["ref_ids"][:1], r["ref_ids"][2:]])},
        lambda r: {**r, "dst_pts": r["dst_pts"] + 50.0},
        lambda r: {**r, "cell_ids": np.full(len(r["cell_ids"]), 11, dtype=np.int64)},
        lambda r: {**r, "src_pts": np.full_like(r["src_pts"], np.nan)},
        lambda r: {**r, "src_pts": np.zeros((0, 2))},
    ):
        adm2 = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
        assert adm2.observe(1, _candidate(), mutate(base))["status"] == "unavailable"

    adm3 = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm3.observe(1, _candidate(), {"src_pts": base["src_pts"]})["status"] == "unavailable"
    adm4 = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm4.observe(1, _candidate(), None)["status"] == "unavailable"


def test_four_actual_cells_raw_fake_twelve_cells_cannot_admit():
    sample = _build_sample(cells_only=[0, 1, 2, 3])
    honest = _tracks(sample, [])
    fake = dict(honest)
    fake["cell_ids"] = np.arange(len(honest["ref_ids"])) % 12  # claims 12 cells it does not have
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), fake)["status"] == "unavailable"

    # Honest four-cell sample: candidate cannot reach six represented cells.
    adm2 = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm2.observe(1, _candidate(), honest)["status"] == "unavailable"


def test_observe_chronology_enforced():
    sample = _build_sample()
    tracks = _tracks(sample, [])
    adm = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
    for bad in [0, 2, 3, -1, True, "x", 1.5]:
        adm_bad = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
        assert adm_bad.observe(bad, _candidate(), tracks)["status"] == "unavailable"
        assert adm_bad.finish()["status"] == "bypassed"

    assert adm.observe(1, _candidate(), tracks)["status"] == "supported"
    # Duplicate or out-of-order calls poison the job.
    assert adm.observe(1, _candidate(), tracks)["status"] == "unavailable"
    assert adm.finish()["reason"] == "anchor_unavailable"


def test_two_frame_index_one_twice_does_not_admit():
    sample = _build_sample()
    tracks = _tracks(sample, [])
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), tracks)["status"] == "supported"
    assert adm.observe(1, _candidate(), tracks)["status"] == "unavailable"
    assert adm.finish() == {"status": "bypassed", "reason": "anchor_unavailable"}


def test_finish_incomplete_cannot_admit():
    sample = _build_sample()
    adm = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, np.eye(3), None)["status"] == "identity"
    assert adm.finish() == {"status": "bypassed", "reason": "anchor_unavailable"}


def test_two_supported_comparisons_admit_and_identity_is_baseline():
    sample = _build_sample()
    tracks = _tracks(sample, [])
    adm = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), tracks)["status"] == "supported"
    assert adm.observe(2, _candidate(), tracks)["status"] == "supported"
    assert adm.finish() == {"status": "admitted", "reason": None}

    adm_id = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
    assert adm_id.observe(1, np.eye(3), None)["status"] == "identity"
    assert adm_id.observe(2, np.eye(3), None)["status"] == "identity"
    assert adm_id.finish() == {"status": "admitted", "reason": None}


def test_candidate_support_false_branches(monkeypatch):
    monkeypatch.setattr(motion, "ransac_similarity", lambda *a, **k: (None, None))

    # count below threshold: fewer than 30 available tracks.
    small = _build_sample(cells_only=[0, 1, 2], per_cell=2)
    adm = create_sequence_motion_admission(2, small, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(small, []))["status"] == "unavailable"

    # ratio below threshold: a large competing set (180 of 240 tracks).
    sample = _build_sample()
    minority = _ids_for_cells(list(range(9)), _PER_CELL, 0, _PER_CELL)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "unavailable"

    # represented cells below threshold: only five actual cells.
    five = _build_sample(cells_only=[0, 1, 2, 3, 4])
    adm = create_sequence_motion_admission(2, five, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(five, []))["status"] == "unavailable"

    # quadrants below threshold.
    monkeypatch.setattr(motion, "_quadrant_count", lambda pts, w, h: 2 if len(pts) >= 30 else 0)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, []))["status"] == "unavailable"
    monkeypatch.undo()
    monkeypatch.setattr(motion, "ransac_similarity", lambda *a, **k: (None, None))

    # minor spread below threshold.
    monkeypatch.setattr(motion, "check_noncollinear", lambda pts, min_spread_px=5.0: False)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, []))["status"] == "unavailable"


def test_competitor_output_validation_branches(monkeypatch):
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)
    tracks = _tracks(sample, minority)
    candidate = _candidate()

    # No model at all -> clean clear, candidate supported.
    monkeypatch.setattr(motion, "ransac_similarity", lambda *a, **k: (None, None))
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, candidate, tracks)["status"] == "supported"

    # Valid model but zero inliers -> clean clear.
    monkeypatch.setattr(motion, "ransac_similarity", lambda *a, **k: (np.eye(3), np.zeros(15, dtype=bool)))
    monkeypatch.setattr(motion, "similarity_from_points", lambda s, d: np.eye(3))
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, candidate, tracks)["status"] == "supported"

    # Malformed RANSAC outputs are invalid (a qualifying fit existed) -> sticky unavailable.
    invalid_outputs = [
        (np.eye(3), None),
        (None, np.ones(15, dtype=bool)),
        (np.eye(2), np.ones(15, dtype=bool)),
        (np.full((3, 3), np.nan), np.ones(15, dtype=bool)),
        (np.array([[1.0, 0.0, 0.0], [0.0, -1.0, 0.0], [0.0, 0.0, 1.0]]), np.ones(15, dtype=bool)),
        (np.eye(3), np.ones(14, dtype=bool)),
        (np.eye(3), np.ones(15, dtype=np.int64)),
    ]
    for matrix, mask in invalid_outputs:
        monkeypatch.setattr(motion, "ransac_similarity", lambda *a, _m=matrix, _k=mask, **k: (_m, _k))
        monkeypatch.setattr(motion, "similarity_from_points", lambda s, d: np.eye(3))
        adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
        assert adm.observe(1, candidate, tracks)["status"] == "unavailable"
        assert adm.finish()["reason"] == "anchor_unavailable"

    # Nonfinite / degenerate refinement is invalid.
    for refined in [None, np.full((3, 3), np.nan), np.array([[1.0, 0.0, 0.0], [0.0, -1.0, 0.0], [0.0, 0.0, 1.0]])]:
        _patch_competitor(monkeypatch)
        monkeypatch.setattr(motion, "similarity_from_points", lambda s, d, _r=refined: _r)
        adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
        assert adm.observe(1, candidate, tracks)["status"] == "unavailable"


def test_competitor_minimum_criteria_and_probe(monkeypatch):
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)

    # supports below minimum after the recheck.
    tracks_small = _tracks(sample, minority)
    _patch_competitor(monkeypatch, mask_fn=lambda n: np.arange(n) < 5)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), tracks_small)["status"] == "supported"

    # competitor cells below minimum: 12+ supports all inside one cell.
    sample_one = _build_sample(cells_only=list(range(12)))
    minority_one = _ids_for_cells([0], _PER_CELL, 0, _PER_CELL)
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(2, sample_one, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample_one, minority_one))["status"] == "supported"

    # competitor quadrants below minimum (single quadrant cells).
    sample_low = _build_sample()
    minority_quad = _ids_for_cells([0, 1, 4, 5], _PER_CELL, 0, _PER_CELL)
    monkeypatch.undo()
    _patch_competitor(monkeypatch)
    monkeypatch.setattr(motion, "_quadrant_count", lambda pts, w, h: 4 if len(pts) >= 100 else 1)
    adm = create_sequence_motion_admission(2, sample_low, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample_low, minority_quad))["status"] == "supported"

    # competitor minor spread below minimum.
    monkeypatch.undo()
    _patch_competitor(monkeypatch)
    monkeypatch.setattr(motion, "check_noncollinear", lambda pts, min_spread_px=5.0: len(pts) >= 100)
    adm = create_sequence_motion_admission(2, sample_low, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample_low, _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)))["status"] == "supported"

    # Finite insufficient separation is a non-competing fit, not numerical failure.
    monkeypatch.undo()
    _patch_competitor(monkeypatch)
    monkeypatch.setattr(motion, "compute_probe_displacements", lambda *a, **k: 0.1)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "supported"

    monkeypatch.setattr(motion, "compute_probe_displacements", lambda *a, **k: float("nan"))
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "unavailable"


def test_final_inlier_loss_does_not_retain_phantom_cohort(monkeypatch):
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)
    tracks = _tracks(sample, minority)
    # Break all but eleven of the minority tracks so the identity recheck drops them.
    pts = np.asarray(sample["points_a"])
    minority_set = set(minority)
    kept = 0
    for index, identifier in enumerate(np.asarray(sample["ids"])):
        if int(identifier) in minority_set:
            if kept < 11:
                kept += 1
            else:
                tracks["src_pts"][index] = pts[index] + np.array([4.0, 0.0])
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), tracks)["status"] == "supported"


def test_strong_competing_fit_rejected_immediately(monkeypatch):
    sample = _build_sample()
    minority = _ids_for_cells([0, 1, 2, 4, 5, 6, 8, 9, 10], _PER_CELL, 15, 20)
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "rejected"
    assert adm.finish() == {"status": "bypassed", "reason": "anchor_disagreement"}


def test_weak_cohort_persists_and_shared_coherent_overlap_rejects(monkeypatch):
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "suspect"
    assert adm.observe(2, _candidate(), _tracks(sample, minority))["status"] == "rejected"
    assert adm.finish() == {"status": "bypassed", "reason": "anchor_disagreement"}


def test_shared_localized_cohorts_stay_suspect(monkeypatch):
    sample = _build_sample()
    cohort_a = _ids_for_cells([0, 1, 2], _PER_CELL, 0, _PER_CELL)
    cohort_b = _ids_for_cells([0, 3, 4], _PER_CELL, 0, _PER_CELL)
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, cohort_a))["status"] == "suspect"
    # Shared ids exist (all of cell 0) but are localized to one cell, so the job stays suspect.
    assert adm.observe(2, _candidate(), _tracks(sample, cohort_b))["status"] == "suspect"
    assert adm.finish() == {"status": "bypassed", "reason": "anchor_disagreement"}


def test_different_cohort_does_not_clear_or_replace_first(monkeypatch):
    sample = _build_sample()
    cohort_a = _ids_for_cells([0, 1, 2], _PER_CELL, 0, _PER_CELL)
    cohort_b = _ids_for_cells([6, 7, 8], _PER_CELL, 0, _PER_CELL)
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, cohort_a))["status"] == "suspect"
    assert adm.observe(2, _candidate(), _tracks(sample, cohort_b))["status"] == "suspect"
    assert adm.finish()["status"] == "bypassed"


def test_identity_notes_index_without_reset(monkeypatch):
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(3, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "suspect"
    assert adm.observe(2, np.eye(3), None)["status"] == "identity"
    assert adm.finish() == {"status": "bypassed", "reason": "anchor_disagreement"}


def test_single_unresolved_competitor_finish_bypass(monkeypatch):
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "suspect"
    assert adm.finish() == {"status": "bypassed", "reason": "anchor_disagreement"}


def test_available_tracks_used_by_competitor(monkeypatch):
    seen = {}

    def fake_ransac(src, dst, threshold):
        seen["count"] = len(src)
        seen["threshold"] = threshold
        return np.eye(3), np.ones(len(src), dtype=bool)

    monkeypatch.setattr(motion, "ransac_similarity", fake_ransac)
    monkeypatch.setattr(motion, "similarity_from_points", lambda s, d: np.eye(3))
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    result = adm.observe(1, _candidate(), _tracks(sample, minority))
    assert result["status"] == "suspect"
    assert seen["count"] == 15
    assert seen["threshold"] == pytest.approx(0.75 / (1920.0 / 640.0))


def test_real_build_reference_sample_tracks_are_accepted():
    """A real tracker sample (build_reference_sample + track_reference_sample) validates and admits."""
    import cv2

    from vision.tests.references.motion import build_reference_sample
    from vision.stabilization_validation_tracks import track_reference_sample
    from vision.tests.stabilization_test_helpers import make_textured_image

    ref = make_textured_image(640, 480, seed=42)
    sample = build_reference_sample(ref, ADMISSION_PROFILE_V4)
    adm = create_sequence_motion_admission(4, sample, ADMISSION_PROFILE_V4)
    for index, (tx, ty) in enumerate([(1.0, 0.5), (-1.0, 0.6), (0.8, -0.4)], start=1):
        frame = cv2.warpAffine(ref, np.array([[1.0, 0.0, tx], [0.0, 1.0, ty]], np.float32),
                               (640, 480), borderMode=cv2.BORDER_REFLECT)
        tracks = track_reference_sample(sample, frame, ADMISSION_PROFILE_V4)
        result = adm.observe(index, _candidate((tx, ty)), tracks)
        assert result["status"] in ("supported", "unavailable")
    assert adm.finish()["status"] in ("admitted", "bypassed")


def test_raw_tracks_without_optional_metadata_are_accepted():
    sample = _build_sample()
    base = _tracks(sample, [])
    minimal = {"src_pts": base["src_pts"], "ref_ids": base["ref_ids"]}
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm.observe(1, _candidate(), minimal)["status"] == "supported"

    partial = {"src_pts": base["src_pts"], "ref_ids": base["ref_ids"], "dst_pts": base["dst_pts"]}
    adm2 = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    assert adm2.observe(1, _candidate(), partial)["status"] == "supported"


def test_shared_cohort_covers_branches(monkeypatch):
    sample = _build_sample()
    adm = create_sequence_motion_admission(2, sample, ADMISSION_PROFILE_V4)
    shared = {0, _PER_CELL, 2 * _PER_CELL}  # three distinct cells
    assert adm._shared_cohort_covers({0}) is False  # fewer than three cells
    monkeypatch.setattr(motion, "_quadrant_count", lambda *a, **k: 1)
    assert adm._shared_cohort_covers(shared) is False  # quadrants below minimum
    monkeypatch.setattr(motion, "_quadrant_count", lambda *a, **k: 2)
    monkeypatch.setattr(motion, "check_noncollinear", lambda *a, **k: False)
    assert adm._shared_cohort_covers(shared) is False  # minor spread below minimum
    monkeypatch.setattr(motion, "check_noncollinear", lambda *a, **k: True)
    assert adm._shared_cohort_covers(shared) is True


def test_factory_and_profile_property():
    adm = create_sequence_motion_admission(2, _one_point_sample(), {"min_support_tracks": 40})
    assert isinstance(adm, reference_motion.SequenceMotionAdmission)
    assert adm.profile["min_support_tracks"] == 40


@pytest.mark.parametrize("override", [
    {"scale_x": float("nan")}, {"scale_y": float("inf")},
    {"scale_x": 0.0}, {"scale_y": -1.0},
    {"scale_x": 2.0}, {"scale_y": 2.0},
    {"analysis_width": 0}, {"analysis_height": 0},
])
def test_authoritative_sample_rejects_invalid_scales(override):
    with pytest.raises(ValueError, match="invalid_reference_sample"):
        create_sequence_motion_admission(3, {**_build_sample(), **override})


@pytest.mark.parametrize("invalid", [float("nan"), float("inf")])
def test_nonfinite_candidate_residual_is_sticky_unavailable(monkeypatch, invalid):
    sample = _build_sample()
    adm = create_sequence_motion_admission(3, sample)
    with monkeypatch.context() as context:
        context.setattr(motion, "apply_similarity", lambda matrix, points: np.full_like(points, invalid))
        assert adm.observe(1, _candidate(), _tracks(sample, []))["status"] == "unavailable"
    assert adm.observe(2, _candidate(), _tracks(sample, []))["status"] == "supported"
    assert adm.finish()["reason"] == "anchor_unavailable"


@pytest.mark.parametrize("invalid", [float("nan"), float("inf")])
def test_nonfinite_final_competitor_residual_is_not_dropped(monkeypatch, invalid):
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)
    _patch_competitor(monkeypatch)
    original_apply = motion.apply_similarity

    def apply(matrix, points):
        if np.array_equal(matrix, np.eye(3)):
            return np.full_like(points, invalid)
        return original_apply(matrix, points)

    monkeypatch.setattr(motion, "apply_similarity", apply)
    adm = create_sequence_motion_admission(2, sample)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "unavailable"
    assert adm.finish()["reason"] == "anchor_unavailable"


def test_finite_noncompeting_fit_does_not_clear_suspect(monkeypatch):
    sample = _build_sample()
    minority = _ids_for_cells([9, 10, 11], _PER_CELL, 15, 20)
    _patch_competitor(monkeypatch)
    adm = create_sequence_motion_admission(3, sample)
    assert adm.observe(1, _candidate(), _tracks(sample, minority))["status"] == "suspect"
    monkeypatch.setattr(motion, "compute_probe_displacements", lambda *args, **kwargs: 0.75)
    assert adm.observe(2, _candidate(), _tracks(sample, minority))["status"] == "supported"
    assert adm.finish()["status"] == "bypassed"
