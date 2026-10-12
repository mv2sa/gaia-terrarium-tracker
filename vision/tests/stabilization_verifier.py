"""TS00 independent verifier for timelapse stabilization qualification.

Evaluates candidate stabilization results against ground truth. Calculates
normalized residuals, jitter reduction, retained area, and independently
validates rendered pixel support across all output pixels without importing
candidate geometry helpers.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np

_IDENTITY = np.eye(3, dtype=np.float64)

# Holder-list indices for the bounded, independently inspectable bilinear intermediates.
_H_VSX, _H_VSY = 0, 1
_H_X0F, _H_Y0F = 2, 3
_H_FRACX, _H_FRACY = 4, 5
_H_X0, _H_Y0 = 6, 7
_H_X1, _H_Y1 = 8, 9
_H_X0C, _H_Y0C = 10, 11
_H_C00, _H_C10, _H_C01, _H_C11 = 12, 13, 14, 15
_H_ACTUAL, _H_EXPECTED = 16, 17


def _invalid_result(retained_area: float | None = None) -> dict[str, Any]:
    """Returns a failing result without invented alignment measurements."""
    if retained_area is not None and not math.isfinite(retained_area):
        retained_area = None
    return {
        "passed": False,
        "failures": ["invalid"],
        "metrics_applicable": False,
        "metrics_reason": "invalid_result",
        "metrics": {
            "residual_p95": None,
            "max": None,
            "jitter_before": None,
            "jitter_after": None,
            "jitter_reduction": None,
            "retained_area": retained_area,
            "invalid_pixels": None,
        },
    }


def _verify_resampled_frame(
    mat: np.ndarray,
    src_frame: np.ndarray,
    r_frame: np.ndarray,
    x_vp: int,
    y_vp: int,
    w_vp: int,
    h_vp: int,
    w: int,
    h: int,
    chunk_size: int,
) -> tuple[int, int, float]:
    """Independently verifies one resampled frame over bounded row chunks.

    Returns (invalid_pixels, pixel_mismatches, max_pixel_diff).
    """
    inv_t = np.linalg.inv(mat)
    invalid_pixels = 0
    pixel_mismatches = 0
    max_pixel_diff = 0.0

    for row_start in range(0, h_vp, chunk_size):
        row_end = min(h_vp, row_start + chunk_size)
        chunk_h = row_end - row_start

        grid_y, grid_x = np.indices((chunk_h, w_vp))
        ref_x = float(x_vp) + grid_x.astype(np.float64)
        ref_y = float(y_vp + row_start) + grid_y.astype(np.float64)
        pts = np.stack([ref_x, ref_y, np.ones_like(ref_x)], axis=-1)

        src_pts = pts @ inv_t.T
        w_coord = src_pts[..., 2]
        sx_2d = src_pts[..., 0] / w_coord
        sy_2d = src_pts[..., 1] / w_coord

        # Conservative bilinear halo: [1, W-2] x [1, H-2]
        invalid_mask = (sx_2d < 1.0) | (sx_2d > (w - 2.0)) | (sy_2d < 1.0) | (sy_2d > (h - 2.0))
        invalid_pixels += int(np.sum(invalid_mask))

        valid_mask = ~invalid_mask
        if not np.any(valid_mask):
            continue

        # Bilinear sample coordinates. Intermediate arrays are retained in a
        # holder list so each intermediate remains explicit and independently
        # inspectable throughout the bounded chunk calculation.
        h_arrays = [
            np.array(sx_2d[valid_mask], dtype=np.float64),
            np.array(sy_2d[valid_mask], dtype=np.float64),
        ]
        h_arrays.append(np.floor(h_arrays[_H_VSX]))
        h_arrays.append(np.floor(h_arrays[_H_VSY]))
        h_arrays.append(np.subtract(h_arrays[_H_VSX], h_arrays[_H_X0F]))
        h_arrays.append(np.subtract(h_arrays[_H_VSY], h_arrays[_H_Y0F]))
        h_arrays.append(h_arrays[_H_X0F].astype(np.int64))
        h_arrays.append(h_arrays[_H_Y0F].astype(np.int64))
        h_arrays.append(np.clip(h_arrays[_H_X0] + 1, 0, w - 1))
        h_arrays.append(np.clip(h_arrays[_H_Y0] + 1, 0, h - 1))
        h_arrays.append(np.clip(h_arrays[_H_X0], 0, w - 1))
        h_arrays.append(np.clip(h_arrays[_H_Y0], 0, h - 1))

        frac_x = h_arrays[_H_FRACX][..., None]
        frac_y = h_arrays[_H_FRACY][..., None]
        x0c = h_arrays[_H_X0C]
        y0c = h_arrays[_H_Y0C]
        x1 = h_arrays[_H_X1]
        y1 = h_arrays[_H_Y1]

        h_arrays.append(src_frame[y0c, x0c].astype(np.float64))
        h_arrays.append(src_frame[y0c, x1].astype(np.float64))
        h_arrays.append(src_frame[y1, x0c].astype(np.float64))
        h_arrays.append(src_frame[y1, x1].astype(np.float64))

        h_arrays.append(r_frame[row_start:row_end, :][valid_mask].astype(np.float64))
        h_arrays.append(
            (1.0 - frac_x) * (1.0 - frac_y) * h_arrays[_H_C00]
            + frac_x * (1.0 - frac_y) * h_arrays[_H_C10]
            + (1.0 - frac_x) * frac_y * h_arrays[_H_C01]
            + frac_x * frac_y * h_arrays[_H_C11]
        )

        chunk_diff = np.max(np.abs(h_arrays[_H_ACTUAL] - h_arrays[_H_EXPECTED]), axis=-1)
        chunk_max = float(np.max(chunk_diff))
        if chunk_max > max_pixel_diff:
            max_pixel_diff = chunk_max
        pixel_mismatches += int(np.sum(chunk_diff > 6.0))

    return invalid_pixels, pixel_mismatches, max_pixel_diff


def verify_case(case: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    """Verifies a candidate stabilization result against ground-truth case data.

    Args:
        case: Test case generated by stabilization_fixtures.generate_case.
        result: Stabilization candidate result dictionary.

    Returns:
        JSON-serializable dict with passed: bool, failures: list[str], metrics: dict.
    """
    failures: list[str] = []
    case_id = str(case.get("id", "unknown"))
    expected = str(case.get("expected", "align"))
    split = str(case.get("split", "tuning"))

    w = int(case.get("width") or case["frames"][0].shape[1])
    h = int(case.get("height") or case["frames"][0].shape[0])
    n_frames = len(case["frames"])
    norm = 1920.0 / float(max(w, h))

    # --- 1. Provenance and Metadata Validation ---
    res_timestamps = result.get("timestamps")
    if not isinstance(res_timestamps, list) or len(res_timestamps) != n_frames or res_timestamps != case.get("timestamps"):
        failures.append("Result timestamps missing or do not match case timestamps exactly")

    res_source_ids = result.get("source_ids")
    if not isinstance(res_source_ids, list) or len(res_source_ids) != n_frames or res_source_ids != case.get("source_ids"):
        failures.append("Result source_ids missing or do not match case source_ids exactly")

    # --- 2. Authoritative Status and Legacy Aligned Validation ---
    status = result.get("status")
    if not isinstance(status, str) or status not in ("aligned", "bypassed"):
        failures.append(f"Invalid or missing status: expected 'aligned' or 'bypassed', got '{status}'")
        out = _invalid_result(float(result.get("retained_area", 0.0)))
        out["failures"] = failures
        return out

    if "aligned" in result:
        legacy_aligned = result["aligned"]
        if not isinstance(legacy_aligned, bool):
            failures.append("Legacy aligned field must be boolean")
        elif (status == "aligned" and not legacy_aligned) or (status == "bypassed" and legacy_aligned):
            failures.append(f"Contradictory result: status '{status}' contradicts legacy aligned={legacy_aligned}")

    # --- 3. Rendered Frames Array Integrity ---
    rendered_frames = result.get("frames")
    if not isinstance(rendered_frames, list) or len(rendered_frames) != n_frames:
        failures.append(
            f"Rendered frames count mismatch: expected {n_frames}, got {len(rendered_frames) if isinstance(rendered_frames, list) else type(rendered_frames)}"
        )
        out = _invalid_result(float(result.get("retained_area", 0.0)))
        out["failures"] = failures
        return out

    for idx, rf in enumerate(rendered_frames):
        if not isinstance(rf, np.ndarray) or rf.dtype != np.uint8 or rf.ndim != 3 or rf.shape[2] != 3:
            failures.append(f"Frame {idx}: invalid rendered frame array")
            out = _invalid_result(float(result.get("retained_area", 0.0)))
            out["failures"] = failures
            return out

    # --- 4. Viewport and Retained Area Validation ---
    viewport = result.get("viewport")
    if not isinstance(viewport, (list, tuple)) or len(viewport) != 4:
        failures.append(f"Invalid viewport format: expected [x, y, w, h], got {viewport}")
        out = _invalid_result(float(result.get("retained_area", 0.0)))
        out["failures"] = failures
        return out

    is_int = all(isinstance(v, (int, np.integer)) or (isinstance(v, float) and v.is_integer()) for v in viewport)
    if not is_int:
        failures.append(f"Viewport coordinates must be finite integers, got {viewport}")
        out = _invalid_result(float(result.get("retained_area", 0.0)))
        out["failures"] = failures
        return out

    retained_area = float(result.get("retained_area", 0.0))
    if not math.isfinite(retained_area):
        out = _invalid_result()
        out["failures"] = failures + ["Retained area must be finite"]
        return out

    x_vp = int(viewport[0])
    y_vp = int(viewport[1])
    w_vp = int(viewport[2])
    h_vp = int(viewport[3])
    if x_vp < 0 or y_vp < 0 or w_vp <= 0 or h_vp <= 0 or (x_vp + w_vp) > w or (y_vp + h_vp) > h:
        failures.append(f"Viewport [{x_vp}, {y_vp}, {w_vp}, {h_vp}] out of bounds for frame dimensions {w}x{h}")
        out = _invalid_result(retained_area)
        out["failures"] = failures
        return out

    calc_area = (w_vp * h_vp) / float(w * h)
    if abs(retained_area - calc_area) > 1e-6:
        failures.append(f"Declared retained area {retained_area:.6f} does not match viewport {calc_area:.6f}")

    # No fullframe accepted for cropped manifest: rendered frame dimensions must match viewport
    for idx, rf in enumerate(rendered_frames):
        if rf.shape[0] != h_vp or rf.shape[1] != w_vp:
            failures.append(
                f"Frame {idx}: rendered dimensions {rf.shape[1]}x{rf.shape[0]} must match declared viewport {w_vp}x{h_vp}"
            )
            out = _invalid_result(retained_area)
            out["failures"] = failures
            return out

    # --- 5. Candidate Matrices Validation ---
    raw_matrices = result.get("matrices")
    if not isinstance(raw_matrices, list) or len(raw_matrices) != n_frames:
        failures.append(f"Invalid matrices list: expected {n_frames} matrices, got {len(raw_matrices) if isinstance(raw_matrices, list) else type(raw_matrices)}")
        out = _invalid_result(retained_area)
        out["failures"] = failures
        return out

    matrices: list[np.ndarray] = []
    has_matrix_defect = False
    for idx, mat in enumerate(raw_matrices):
        arr = np.asarray(mat, dtype=np.float64)
        if arr.shape != (3, 3):
            failures.append(f"Matrix {idx} invalid shape: expected (3, 3), got {arr.shape}")
            has_matrix_defect = True
            break
        if not np.all(np.isfinite(arr)):
            failures.append(f"Matrix {idx} contains non-finite values")
            has_matrix_defect = True
        else:
            # Perspective check
            if abs(arr[2, 0]) > 1e-6 or abs(arr[2, 1]) > 1e-6 or abs(arr[2, 2] - 1.0) > 1e-6:
                failures.append(f"Matrix {idx} contains projective perspective distortion")
                has_matrix_defect = True
            det = float(np.linalg.det(arr))
            if det <= 1e-6:
                failures.append(f"Matrix {idx} singular or reflection (det={det:.6f})")
                has_matrix_defect = True
            # Similarity affine check: a == d and b == -c (no shear)
            a, b = arr[0, 0], arr[0, 1]
            c, d = arr[1, 0], arr[1, 1]
            if abs(a - d) > 1e-4 or abs(b + c) > 1e-4:
                failures.append(f"Matrix {idx} violates similarity affine constraint (contains shear)")
                has_matrix_defect = True
        matrices.append(arr)

    # --- 6. Handling Bypassed Status ---
    if status == "bypassed":
        reason = result.get("reason")
        if not reason or not isinstance(reason, str) or len(reason.strip()) == 0:
            failures.append(f"Bypassed case '{case_id}' missing diagnostic reason")

        if expected == "align":
            failures.append(
                f"Blanket bypass failure: case '{case_id}' ({split}) expected to align, but was bypassed (reason: {reason})"
            )

        # Baseline preservation: full canvas, retained_area=1.0, identity matrices, unchanged arrays
        if x_vp != 0 or y_vp != 0 or w_vp != w or h_vp != h:
            failures.append(f"Bypassed output must preserve full viewport [0, 0, {w}, {h}], got [{x_vp}, {y_vp}, {w_vp}, {h_vp}]")
        if abs(retained_area - 1.0) > 1e-6:
            failures.append(f"Bypassed output must declare retained_area=1.0, got {retained_area}")

        if not has_matrix_defect:
            for idx, mat in enumerate(matrices):
                if not np.allclose(mat, _IDENTITY, atol=1e-4):
                    failures.append(f"Frame {idx}: bypassed job must supply identity candidate matrices")
                    break

        for idx in range(n_frames):
            if not np.array_equal(rendered_frames[idx], case["frames"][idx]):
                failures.append(f"Frame {idx}: bypassed output must preserve exact unchanged source frame")
                break

        return {
            "passed": len(failures) == 0,
            "failures": failures,
            "metrics_applicable": False,
            "metrics_reason": reason,
            "metrics": {
                "residual_p95": None,
                "max": None,
                "jitter_before": None,
                "jitter_after": None,
                "jitter_reduction": None,
                "retained_area": retained_area,
                "invalid_pixels": None,
            },
        }

    # --- 7. Handling Aligned Status ---
    if expected == "bypass":
        failures.append(f"Zero false aligns: negative case '{case_id}' was falsely aligned")

    # Frame 0 must be identity: profile stage uses first frame truth identity
    if not has_matrix_defect and len(matrices) > 0 and np.max(np.abs(matrices[0] - _IDENTITY)) > 1e-4:
        failures.append("Reference frame 0 candidate matrix must be identity")

    # Identity cases must preserve identity transform and full canvas
    if expected == "identity":
        if not has_matrix_defect:
            for idx, mat in enumerate(matrices):
                if not np.allclose(mat, _IDENTITY, atol=1e-4):
                    failures.append(f"Frame {idx}: identity case must preserve identity transform (no geometry)")
                    break
        if x_vp != 0 or y_vp != 0 or w_vp != w or h_vp != h:
            failures.append(f"Identity case must preserve full canvas [0, 0, {w}, {h}], got [{x_vp}, {y_vp}, {w_vp}, {h_vp}]")

    # Retained area budget ceiling
    if retained_area < 0.90:
        failures.append(f"Retained area {retained_area:.4f} violates >= 0.90 crop budget ceiling")

    if has_matrix_defect:
        out = _invalid_result(retained_area)
        out["failures"] = failures
        return out

    # Residuals & Jitter Calculation over Landmarks
    landmarks = [np.array([float(pt[0]), float(pt[1]), 1.0]) for pt in case.get("landmarks", [])]
    if len(landmarks) == 0:
        landmarks = [
            np.array([px, py, 1.0])
            for py in [0.25 * h, 0.50 * h, 0.75 * h]
            for px in [0.25 * w, 0.50 * w, 0.75 * w]
        ]

    truth_mats = [np.asarray(t, dtype=np.float64) for t in case["truth"]]
    all_residuals: list[float] = []

    for i in range(n_frames):
        g_i = truth_mats[i]
        t_i = matrices[i]
        comp_i = t_i @ g_i
        for pt in landmarks:
            mapped = comp_i @ pt
            mx_pt = mapped[0] / mapped[2]
            my_pt = mapped[1] / mapped[2]
            dx = mx_pt - pt[0]
            dy = my_pt - pt[1]
            err = math.hypot(dx, dy) * norm
            all_residuals.append(err)

    residual_p95 = float(np.percentile(all_residuals, 95))
    residual_max = float(np.max(all_residuals))

    if residual_p95 > 0.75:
        failures.append(f"Residual p95 {residual_p95:.3f} exceeds threshold 0.75 norm pixels")
    if residual_max > 1.50:
        failures.append(f"Residual max {residual_max:.3f} exceeds threshold 1.50 norm pixels")

    deltas_before_sq: list[float] = []
    deltas_after_sq: list[float] = []

    for i in range(1, n_frames):
        g_curr = truth_mats[i]
        g_prev = truth_mats[i - 1]
        t_curr = matrices[i]
        t_prev = matrices[i - 1]

        comp_curr = t_curr @ g_curr
        comp_prev = t_prev @ g_prev

        for pt in landmarks:
            # Before stabilization (identity candidate T=I)
            src_curr = g_curr @ pt
            src_prev = g_prev @ pt
            d_before_x = (src_curr[0] / src_curr[2] - src_prev[0] / src_prev[2]) * norm
            d_before_y = (src_curr[1] / src_curr[2] - src_prev[1] / src_prev[2]) * norm
            deltas_before_sq.append(d_before_x**2 + d_before_y**2)

            # After stabilization
            c_curr = comp_curr @ pt
            c_prev = comp_prev @ pt
            d_after_x = (c_curr[0] / c_curr[2] - c_prev[0] / c_prev[2]) * norm
            d_after_y = (c_curr[1] / c_curr[2] - c_prev[1] / c_prev[2]) * norm
            deltas_after_sq.append(d_after_x**2 + d_after_y**2)

    jitter_before = float(math.sqrt(np.mean(deltas_before_sq))) if deltas_before_sq else 0.0
    jitter_after = float(math.sqrt(np.mean(deltas_after_sq))) if deltas_after_sq else 0.0

    if jitter_before > 1e-6:
        jitter_reduction = float((jitter_before - jitter_after) / jitter_before)
    else:
        jitter_reduction = 0.0

    if jitter_after > 0.75:
        failures.append(f"Jitter after {jitter_after:.3f} exceeds threshold 0.75 norm pixels")
    if jitter_before >= 2.0 and jitter_reduction < 0.70:
        failures.append(
            f"Jitter reduction {jitter_reduction * 100.0:.1f}% below 70.0% requirement (before={jitter_before:.3f})"
        )

    # --- 8. Vectorized Pixel-Support and Bilinear Verification over ALL Output Pixels ---
    invalid_pixels = 0
    pixel_mismatches = 0
    max_pixel_diff = 0.0
    chunk_size = 64

    for idx in range(n_frames):
        mat = matrices[idx]
        src_frame = case["frames"][idx]
        r_frame = rendered_frames[idx]
        is_exact_identity = (w_vp == w and h_vp == h and np.allclose(mat, _IDENTITY, atol=1e-4))

        if is_exact_identity:
            # Exact identity fullbaseline exempt from halo: direct pixel comparison
            diff_arr = np.max(np.abs(r_frame.astype(np.float64) - src_frame.astype(np.float64)), axis=-1)
            frame_max = float(np.max(diff_arr))
            if frame_max > max_pixel_diff:
                max_pixel_diff = frame_max
            pixel_mismatches += int(np.sum(diff_arr > 0.0))
        else:
            invalid_count, mismatch_count, frame_max = _verify_resampled_frame(
                mat, src_frame, r_frame, x_vp, y_vp, w_vp, h_vp, w, h, chunk_size
            )
            invalid_pixels += invalid_count
            pixel_mismatches += mismatch_count
            if frame_max > max_pixel_diff:
                max_pixel_diff = frame_max

    if invalid_pixels > 0:
        failures.append(f"Invalid pixels: {invalid_pixels} pixels mapped outside conservative bilinear halo [1, {w-2}]x[1, {h-2}]")

    if pixel_mismatches > 0:
        failures.append(
            f"Rendered frame pixel mismatch: {pixel_mismatches} pixels exceeded tolerance 6.0 (max diff {max_pixel_diff:.1f})"
        )

    passed = (len(failures) == 0)
    return {
        "passed": passed,
        "failures": failures,
        "metrics_applicable": True,
        "metrics_reason": None,
        "metrics": {
            "residual_p95": residual_p95,
            "max": residual_max,
            "jitter_before": jitter_before,
            "jitter_after": jitter_after,
            "jitter_reduction": jitter_reduction,
            "retained_area": retained_area,
            "invalid_pixels": invalid_pixels,
        },
    }
