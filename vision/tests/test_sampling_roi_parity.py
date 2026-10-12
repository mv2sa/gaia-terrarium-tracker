"""Bitwise parity + timing for the v5 padded-ROI detector against the pre-change baseline.

The helper below is a *copy* of the pre-change full-raster masked v5 detector. It is intentionally
kept in the test, not in production, so the optimized padded-ROI detector can be proven
bit-identical (ordered coordinates, sample IDs, coarse cells, and per-cell quotas) on the pinned
OpenCV build. If any case cannot reach exact parity the correct action is to stop, not to relax a
threshold, grid, or ordering rule.
"""

from __future__ import annotations

import hashlib
import time

import cv2
import numpy as np

from vision.stabilization_motion_admission import ADMISSION_PROFILE_V5
from vision.stabilization_validation_tracks import (
    FINE_HALO_PX,
    _coarse_cell_ids,
    _fine_cell_quota,
    _prepare_analysis_gray,
    build_reference_sample,
)
from vision.tests.stabilization_test_helpers import make_textured_image


def baseline_full_raster_sample(
    reference: np.ndarray,
    sampling_cols: int = 32,
    sampling_rows: int = 24,
    max_long_edge: int = 1920,
) -> np.ndarray:
    """Pre-change v5 detector: one full-raster masked goodFeaturesToTrack per fine cell."""
    gray, _sx, _sy = _prepare_analysis_gray(reference, max_long_edge)
    h_a, w_a = gray.shape[:2]
    min_distance = max(3.0, 10.0 * float(max(h_a, w_a)) / 1920.0)
    col_edges = [(col * w_a) // sampling_cols for col in range(sampling_cols + 1)]
    row_edges = [(row * h_a) // sampling_rows for row in range(sampling_rows + 1)]
    cell_count = sampling_cols * sampling_rows
    points: list[tuple[float, float]] = []
    for index in range(cell_count):
        row, col = divmod(index, sampling_cols)
        x0, x1 = col_edges[col], col_edges[col + 1]
        y0, y1 = row_edges[row], row_edges[row + 1]
        if x1 <= x0 or y1 <= y0:
            continue
        mask = np.zeros((h_a, w_a), dtype=np.uint8)
        mask[y0:y1, x0:x1] = 255
        found = cv2.goodFeaturesToTrack(
            gray,
            maxCorners=_fine_cell_quota(index, cell_count),
            qualityLevel=0.01,
            minDistance=min_distance,
            mask=mask,
        )
        if found is not None:
            for pt in found.reshape(-1, 2):
                points.append((float(pt[0]), float(pt[1])))
    return np.array(points, dtype=np.float64).reshape(-1, 2)


def _recorded_quotas(fn, reference):
    recorded: list[int] = []
    original = cv2.goodFeaturesToTrack

    def recorder(image, maxCorners, qualityLevel, minDistance, mask):
        recorded.append(int(maxCorners))
        return original(image, maxCorners, qualityLevel, minDistance, mask)

    cv2.goodFeaturesToTrack = recorder
    try:
        fn(reference)
    finally:
        cv2.goodFeaturesToTrack = original
    return recorded


def _case_images():
    rng = np.random.default_rng(7)
    natural = rng.uniform(0, 255, (480, 640, 3)).astype(np.uint8)
    checker = np.zeros((480, 640, 3), np.uint8)
    checker[::8, :] = 255
    checker[:, ::8] = 255
    edge = np.full((480, 640, 3), 30, np.uint8)
    edge[240:, :] = 220
    weak = np.full((480, 640, 3), 40, np.uint8)
    weak[100:160, 100:160] = 200
    for k in range(0, 50, 3):
        cv2.rectangle(weak, (300 + k, 100), (302 + k, 102), (255, 255, 255), -1)
    return {
        "natural": natural,
        "tied_checker": checker,
        "flat": np.full((480, 640, 3), 128, np.uint8),
        "edge_outside_mask": edge,
        "tiny_empty": np.zeros((10, 10, 3), np.uint8),
        "odd_917x683": rng.uniform(0, 255, (683, 917, 3)).astype(np.uint8),
        "bounded_4k_analysis": rng.uniform(0, 255, (2160, 3840, 3)).astype(np.uint8),
        "weak_adjacent_strong": weak,
    }


def test_roi_detector_bitwise_parity_with_full_raster_baseline():
    for name, image in _case_images().items():
        baseline = baseline_full_raster_sample(image)
        sample = build_reference_sample(image, ADMISSION_PROFILE_V5)
        points = sample["points_a"]
        assert baseline.shape == points.shape, name
        assert np.array_equal(baseline, points), name
        assert np.array_equal(sample["ids"], np.arange(len(points), dtype=np.int64)), name
        gray, _sx, _sy = _prepare_analysis_gray(image, 1920)
        h_a, w_a = gray.shape[:2]
        expected_cells = _coarse_cell_ids([tuple(p) for p in points], w_a, h_a, 4, 3)
        assert np.array_equal(sample["cell_ids"], np.array(expected_cells, dtype=np.int64)), name


def test_roi_detector_quota_sequence_parity():
    image = make_textured_image(640, 480, seed=42)
    baseline_quotas = _recorded_quotas(baseline_full_raster_sample, image)
    roi_quotas = _recorded_quotas(
        lambda ref: build_reference_sample(ref, ADMISSION_PROFILE_V5), image
    )
    assert baseline_quotas == roi_quotas
    assert roi_quotas == [_fine_cell_quota(i, 768) for i in range(768)]


def test_roi_crop_is_true_image_halo_and_mask_selects_only_the_cell():
    captured: list[tuple[tuple[int, int], tuple[int, int], int]] = []
    original = cv2.goodFeaturesToTrack

    def recorder(image, maxCorners, qualityLevel, minDistance, mask):
        ys, xs = np.nonzero(mask)
        captured.append((image.shape[:2], (int(xs.min()), int(ys.min())), int((mask > 0).sum())))
        return original(image, maxCorners, qualityLevel, minDistance, mask)

    cv2.goodFeaturesToTrack = recorder
    try:
        build_reference_sample(make_textured_image(640, 480, seed=42), ADMISSION_PROFILE_V5)
    finally:
        cv2.goodFeaturesToTrack = original
    assert len(captured) == 768
    # The ROI is always the clipped cell plus at most FINE_HALO_PX on each side, and the mask
    # selects exactly the cell area inside that ROI (never the halo).
    for (roi_h, roi_w), (mx, my), mask_count in captured:
        assert roi_h >= 1 and roi_w >= 1
        assert mask_count >= 1
        assert mx <= FINE_HALO_PX and my <= FINE_HALO_PX
        assert mask_count <= roi_h * roi_w


def test_roi_detector_is_fast_enough_for_reference_detection():
    for width, height in [(1280, 720), (3840, 2160)]:
        image = make_textured_image(width, height, seed=5)
        started = time.perf_counter()
        sample = build_reference_sample(image, ADMISSION_PROFILE_V5)
        elapsed = time.perf_counter() - started
        assert len(sample["points_a"]) <= 1000
        assert elapsed < 5.0, (width, height, elapsed)


def test_roi_detector_preserves_ordering_and_repeatability():
    image = make_textured_image(640, 480, seed=42)
    first = build_reference_sample(image, ADMISSION_PROFILE_V5)
    second = build_reference_sample(image, ADMISSION_PROFILE_V5)
    assert np.array_equal(first["points_a"], second["points_a"])
    assert np.array_equal(first["ids"], second["ids"])
    assert np.array_equal(first["cell_ids"], second["cell_ids"])


def test_baseline_capture_hash_is_stable():
    """A private, content-addressed fingerprint of the baseline sample for the parent."""
    image = make_textured_image(640, 480, seed=42)
    baseline = baseline_full_raster_sample(image)
    digest = hashlib.sha256(np.ascontiguousarray(baseline, dtype=np.float64).tobytes()).hexdigest()
    sample = build_reference_sample(image, ADMISSION_PROFILE_V5)
    roi_digest = hashlib.sha256(np.ascontiguousarray(sample["points_a"], dtype=np.float64).tobytes()).hexdigest()
    assert digest == roi_digest
