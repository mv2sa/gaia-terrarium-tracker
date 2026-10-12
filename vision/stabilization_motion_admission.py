"""Sequence motion admission v4: whole-scene camera motion versus localized foreground (TS-00).

The global estimator proposes an orientation-preserving similarity per non-identity frame. This
module validates that proposal against the fixed reference-sample tracker (see
``stabilization_validation_tracks``):

* the constructor validates and *copies* one authoritative ID -> reference-coordinate / cell mapping
  (unique ids, finite Nx2 coordinates, canonical half-open grid cells derived from the sample
  dimensions); coverage is derived from that metadata, never from a caller's response claims;
* observations must arrive once and in order (index 1..frame_count-1) and every raw reference id
  must be a known, unique sample id with matching reference coordinates and cell label;
* a candidate is supported only when the proposed transform explains enough available sample tracks
  across enough cells and quadrants; unexplained tracks are retained and one alternative fit is
  attempted, with its RANSAC output, inlier mask and refined orientation-preserving similarity
  validated and the accepted inliers rechecked under the final matrix before any cohort is formed;
* a strong competing motion rejects immediately, a weaker coherent one is carried as a sticky
  SUSPECT cohort (a single O(1000) id set) that a second independent comparison sharing a spatially
  coherent >=12-id overlap rejects, and invalid/unvalidatable competition or missing candidate
  evidence is a sticky UNAVAILABLE.

The global transform is never refit toward a competitor and no corrected matrix is published here.
This is spatial corroboration with one tracker, not an independent sensor or a physical proof that
the background is stationary.
"""

from __future__ import annotations

import math
from types import MappingProxyType
from typing import Any, Mapping

import numpy as np

from vision.stabilization_crossfit import apply_similarity, ransac_similarity, similarity_from_points
from vision.stabilization_geometry import compute_probe_displacements, map_points_to_full_res, validate_matrix
from vision.stabilization_registration import check_noncollinear
from vision.stabilization_validation_tracks import _fine_sample_capacity

V4_VALIDATION_LABEL = "sequence_motion_corroboration_single_tracker"
MAX_SAMPLE_IDS = 1000

ADMISSION_PROFILE_V4 = MappingProxyType(
    {
        "id": "timelapse-stabilization-admission-v4",
        "version": 4,
        "max_candidate_residual_norm_px": 0.75,
        "min_support_tracks": 30,
        "min_support_ratio": 0.65,
        "min_represented_cells": 6,
        "min_cell_inliers": 3,
        "min_quadrants": 3,
        "min_pca_spread_px": 5.0,
        "alternative_min_supports": 12,
        "alternative_min_cells": 3,
        "alternative_min_quadrants": 2,
        "probe_disagreement_norm_px": 0.75,
        "strong_min_supports": 30,
        "strong_min_cells": 6,
        "strong_min_quadrants": 3,
        "cohort_shared_ids": 12,
        "min_validated_nonidentity": 2,
        "ransac_threshold_norm_px": 0.75,
        "tracking_fb_threshold_norm_px": 0.5,
        "grid_cols": 4,
        "grid_rows": 3,
        "norm_long_edge": 1920.0,
        "max_analysis_long_edge": 1920,
        "cell_quota_primary": 84,
        "cell_quota_secondary": 83,
        "total_quota": 1000,
    }
)

# v5 inherits the immutable v4 motion policy verbatim; only the reference sampling changes.
ADMISSION_PROFILE_V5 = MappingProxyType(
    {
        **dict(ADMISSION_PROFILE_V4),
        "id": "timelapse-stabilization-admission-v5",
        "version": 5,
        "sampling_cols": 32,
        "sampling_rows": 24,
    }
)


def _validate_v4_params(merged: Mapping[str, Any]) -> None:
    """Frozen v4 numeric acceptance range for sequence motion admission."""
    if not (
        (0.0 < float(merged["max_candidate_residual_norm_px"]) <= 20.0)
        and isinstance(merged["min_support_tracks"], int)
        and merged["min_support_tracks"] >= 1
        and (0.0 < float(merged["min_support_ratio"]) <= 1.0)
        and isinstance(merged["min_represented_cells"], int)
        and merged["min_represented_cells"] >= 1
        and isinstance(merged["min_cell_inliers"], int)
        and merged["min_cell_inliers"] >= 1
        and isinstance(merged["min_quadrants"], int)
        and 1 <= merged["min_quadrants"] <= 4
        and (0.0 < float(merged["min_pca_spread_px"]) <= 500.0)
        and isinstance(merged["alternative_min_supports"], int)
        and merged["alternative_min_supports"] >= 3
        and isinstance(merged["alternative_min_cells"], int)
        and merged["alternative_min_cells"] >= 1
        and isinstance(merged["alternative_min_quadrants"], int)
        and 1 <= merged["alternative_min_quadrants"] <= 4
        and (0.0 < float(merged["probe_disagreement_norm_px"]) <= 20.0)
        and isinstance(merged["strong_min_supports"], int)
        and merged["strong_min_supports"] >= 3
        and isinstance(merged["strong_min_cells"], int)
        and merged["strong_min_cells"] >= 1
        and isinstance(merged["strong_min_quadrants"], int)
        and 1 <= merged["strong_min_quadrants"] <= 4
        and isinstance(merged["cohort_shared_ids"], int)
        and merged["cohort_shared_ids"] >= 1
        and isinstance(merged["min_validated_nonidentity"], int)
        and merged["min_validated_nonidentity"] >= 1
        and (0.0 < float(merged["ransac_threshold_norm_px"]) <= 20.0)
        and (0.0 < float(merged["tracking_fb_threshold_norm_px"]) <= 20.0)
        and isinstance(merged["grid_cols"], int)
        and merged["grid_cols"] >= 1
        and isinstance(merged["grid_rows"], int)
        and merged["grid_rows"] >= 1
        and float(merged["norm_long_edge"]) >= 100.0
        and isinstance(merged["max_analysis_long_edge"], int)
        and merged["max_analysis_long_edge"] >= 100
        and isinstance(merged["cell_quota_primary"], int)
        and merged["cell_quota_primary"] >= 1
        and isinstance(merged["cell_quota_secondary"], int)
        and merged["cell_quota_secondary"] >= 1
        and isinstance(merged["total_quota"], int)
        and merged["total_quota"] >= 1
    ):
        raise ValueError("invalid_profile")


def _validate_v5_params(merged: Mapping[str, Any]) -> None:
    """v5 keeps the immutable v4 motion policy and adds a typed fine sampling grid."""
    _validate_v4_params(merged)
    sampling_cols = merged["sampling_cols"]
    sampling_rows = merged["sampling_rows"]
    if (
        not isinstance(sampling_cols, int)
        or isinstance(sampling_cols, bool)
        or sampling_cols < 1
        or not isinstance(sampling_rows, int)
        or isinstance(sampling_rows, bool)
        or sampling_rows < 1
        or sampling_cols % int(merged["grid_cols"]) != 0
        or sampling_rows % int(merged["grid_rows"]) != 0
    ):
        raise ValueError("invalid_profile")
    # Reject a fine grid whose telescoping maximum sample count cannot fit the total quota, before
    # any detection runs. The active 32x24 grid telescopes to exactly 1000.
    if _fine_sample_capacity(sampling_cols, sampling_rows) > min(int(merged["total_quota"]), MAX_SAMPLE_IDS):
        raise ValueError("invalid_profile")


def _resolve_motion_profile(profile: Mapping[str, Any] | None) -> dict[str, Any]:
    """Resolve a v4/v5 sequence motion profile over the immutable v4 policy base."""
    if profile is None:
        return dict(ADMISSION_PROFILE_V4)
    if not isinstance(profile, Mapping):
        raise ValueError("invalid_profile")
    merged = dict(ADMISSION_PROFILE_V4)
    merged.update(profile)
    for key, value in merged.items():
        if key == "id":
            continue
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
            raise ValueError("invalid_profile")
    return merged


# Historical API name retained for explicit version-4 callers and tests.
_resolve_v4_profile = _resolve_motion_profile


def _represented_cells(cell_ids: np.ndarray, mask: np.ndarray, min_cell_inliers: int) -> int:
    if int(mask.sum()) == 0:
        return 0
    _, counts = np.unique(np.asarray(cell_ids)[mask], return_counts=True)
    return int(np.count_nonzero(counts >= min_cell_inliers))


def _quadrant_count(points: np.ndarray, width: int, height: int) -> int:
    if len(points) == 0:
        return 0
    left = points[:, 0] < (width / 2.0)
    top = points[:, 1] < (height / 2.0)
    quad = (~top).astype(np.int64) * 2 + (~left).astype(np.int64)
    return int(len(np.unique(quad)))


def _canonical_cell_index(x: float, y: float, col_edges: np.ndarray, row_edges: np.ndarray, cols: int, rows: int) -> int:
    col = int(np.searchsorted(col_edges, x, side="right")) - 1
    row = int(np.searchsorted(row_edges, y, side="right")) - 1
    col = min(max(col, 0), cols - 1)
    row = min(max(row, 0), rows - 1)
    return row * cols + col


class SequenceMotionAdmission:
    """Accumulates ordered per-frame candidate support into a sticky admit/veto decision."""

    def __init__(
        self,
        frame_count: int,
        reference_sample: Mapping[str, Any],
        profile: Mapping[str, Any] | None = None,
    ) -> None:
        if isinstance(frame_count, bool) or not isinstance(frame_count, int) or frame_count <= 0:
            raise ValueError("invalid_frame_count")
        if not isinstance(reference_sample, Mapping):
            raise ValueError("invalid_reference_sample")
        for key in ("points_a", "ids", "cell_ids", "width", "height"):
            if key not in reference_sample:
                raise ValueError("invalid_reference_sample")

        self._prof = _resolve_motion_profile(profile)
        self._frame_count = frame_count
        self._width = int(reference_sample["width"])
        self._height = int(reference_sample["height"])
        scale_x = float(reference_sample.get("scale_x", 1.0))
        scale_y = float(reference_sample.get("scale_y", 1.0))
        analysis_width = int(reference_sample.get("analysis_width", self._width))
        analysis_height = int(reference_sample.get("analysis_height", self._height))
        if (not math.isfinite(scale_x) or not math.isfinite(scale_y)
                or scale_x <= 0.0 or scale_y <= 0.0 or analysis_width <= 0 or analysis_height <= 0
                or not math.isclose(scale_x, self._width / analysis_width, rel_tol=1e-12)
                or not math.isclose(scale_y, self._height / analysis_height, rel_tol=1e-12)):
            raise ValueError("invalid_reference_sample")
        cols = int(reference_sample.get("grid_cols", self._prof["grid_cols"]))
        rows = int(reference_sample.get("grid_rows", self._prof["grid_rows"]))

        points = np.asarray(reference_sample["points_a"], dtype=np.float64)
        ids = np.asarray(reference_sample["ids"])
        cell_ids = np.asarray(reference_sample["cell_ids"])
        if points.ndim != 2 or points.shape[1] != 2 or not np.all(np.isfinite(points)):
            raise ValueError("invalid_reference_sample")
        count = len(points)
        if (
            count > MAX_SAMPLE_IDS
            or len(ids) != count
            or len(cell_ids) != count
            or ids.ndim != 1
            or cell_ids.ndim != 1
            or ids.dtype.kind not in "iu"
            or cell_ids.dtype.kind not in "iu"
            or self._width < 1
            or self._height < 1
            or analysis_width < 1
            or analysis_height < 1
            or cols < 1
            or rows < 1
            or analysis_width < cols
            or analysis_height < rows
        ):
            raise ValueError("invalid_reference_sample")

        col_edges = np.array([(col * analysis_width) // cols for col in range(cols + 1)], dtype=np.float64)
        row_edges = np.array([(row * analysis_height) // rows for row in range(rows + 1)], dtype=np.float64)

        self._id_ref_full: dict[int, np.ndarray] = {}
        self._id_cell: dict[int, int] = {}
        ref_full_all = map_points_to_full_res(points, scale_x, scale_y)
        for k in range(count):
            identifier = int(ids[k])
            x, y = float(points[k, 0]), float(points[k, 1])
            if (
                identifier < 0
                or identifier in self._id_ref_full
                or x < 0.0
                or y < 0.0
                or x > float(analysis_width - 1)
                or y > float(analysis_height - 1)
            ):
                raise ValueError("invalid_reference_sample")
            canonical = _canonical_cell_index(x, y, col_edges, row_edges, cols, rows)
            if int(cell_ids[k]) != canonical:
                raise ValueError("invalid_reference_sample")
            self._id_ref_full[identifier] = np.array(ref_full_all[k], dtype=np.float64)
            self._id_cell[identifier] = canonical

        self._next_index = 1
        self._validated_nonidentity = 0
        self._nonidentity_seen = False
        self._unavailable = False
        self._rejected = False
        self._suspect = False
        self._cohort_ids: set[int] | None = None

    @property
    def profile(self) -> dict[str, Any]:
        return dict(self._prof)

    def _norm(self) -> float:
        return float(self._prof["norm_long_edge"]) / float(max(self._width, self._height))

    def _candidate_supported(self, mask: np.ndarray, dst_pts: np.ndarray, cell_ids: np.ndarray) -> bool:
        count = int(mask.sum())
        if count < int(self._prof["min_support_tracks"]):
            return False
        ratio = float(count) / float(len(mask))
        if ratio < float(self._prof["min_support_ratio"]):
            return False
        if _represented_cells(cell_ids, mask, int(self._prof["min_cell_inliers"])) < int(
            self._prof["min_represented_cells"]
        ):
            return False
        if _quadrant_count(dst_pts[mask], self._width, self._height) < int(self._prof["min_quadrants"]):
            return False
        if not check_noncollinear(dst_pts[mask], min_spread_px=float(self._prof["min_pca_spread_px"])):
            return False
        return True

    def _fit_competitor(
        self,
        src_pts: np.ndarray,
        dst_pts: np.ndarray,
        ids: list[int],
        candidate: np.ndarray,
    ) -> dict[str, Any]:
        """Attempt one alternative fit; classify as none/invalid/model without swallowing evidence."""
        if len(src_pts) < int(self._prof["alternative_min_supports"]):
            return {"kind": "none"}

        norm = self._norm()
        threshold_full = float(self._prof["ransac_threshold_norm_px"]) / norm
        matrix, inliers = ransac_similarity(src_pts, dst_pts, threshold_full)
        if matrix is None and inliers is None:
            return {"kind": "none"}

        matrix_arr = None if matrix is None else np.asarray(matrix, dtype=np.float64)
        if (
            matrix_arr is None
            or matrix_arr.shape != (3, 3)
            or not np.all(np.isfinite(matrix_arr))
            or float(np.linalg.det(matrix_arr[:2, :2])) <= 0.0
            or inliers is None
        ):
            return {"kind": "invalid"}
        inlier_mask = np.asarray(inliers)
        if inlier_mask.shape != (len(src_pts),) or inlier_mask.dtype != np.bool_:
            return {"kind": "invalid"}
        if not bool(np.any(inlier_mask)):
            return {"kind": "none"}

        refined = similarity_from_points(src_pts[inlier_mask], dst_pts[inlier_mask])
        if refined is None:
            return {"kind": "invalid"}
        refined_arr = np.asarray(refined, dtype=np.float64)
        if (
            refined_arr.shape != (3, 3)
            or not np.all(np.isfinite(refined_arr))
            or float(np.linalg.det(refined_arr[:2, :2])) <= 0.0
        ):
            return {"kind": "invalid"}

        # Recheck only the originally accepted inliers under the final refined matrix; recruit none.
        accepted = np.flatnonzero(inlier_mask)
        residual = np.linalg.norm(
            apply_similarity(refined_arr, src_pts[accepted]) - dst_pts[accepted], axis=1
        ) * norm
        if not np.all(np.isfinite(residual)):
            return {"kind": "invalid"}
        keep = residual <= float(self._prof["max_candidate_residual_norm_px"])
        final = accepted[keep]
        if len(final) < int(self._prof["alternative_min_supports"]):
            return {"kind": "none"}

        final_dst = dst_pts[final]
        final_cells = [self._id_cell[ids[i]] for i in final]
        cells = len(set(final_cells))
        if cells < int(self._prof["alternative_min_cells"]):
            return {"kind": "none"}
        quads = _quadrant_count(final_dst, self._width, self._height)
        if quads < int(self._prof["alternative_min_quadrants"]):
            return {"kind": "none"}
        if not check_noncollinear(final_dst, min_spread_px=float(self._prof["min_pca_spread_px"])):
            return {"kind": "none"}

        probe = float(
            compute_probe_displacements(
                candidate, refined_arr, self._width, self._height, float(self._prof["norm_long_edge"])
            )
        )
        if not math.isfinite(probe):
            return {"kind": "invalid"}
        if probe <= float(self._prof["probe_disagreement_norm_px"]):
            return {"kind": "none"}

        strong = (
            len(final) >= int(self._prof["strong_min_supports"])
            and cells >= int(self._prof["strong_min_cells"])
            and quads >= int(self._prof["strong_min_quadrants"])
        )
        return {
            "kind": "model",
            "ref_ids": {int(ids[i]) for i in final},
            "supports": int(len(final)),
            "cells": cells,
            "quadrants": quads,
            "probe_disagreement_norm_px": probe,
            "strong": strong,
        }

    def _shared_cohort_covers(self, shared_ids: set[int]) -> bool:
        points = np.array([self._id_ref_full[i] for i in shared_ids], dtype=np.float64)
        cells = {self._id_cell[i] for i in shared_ids}
        if len(cells) < int(self._prof["alternative_min_cells"]):
            return False
        if _quadrant_count(points, self._width, self._height) < int(self._prof["alternative_min_quadrants"]):
            return False
        if not check_noncollinear(points, min_spread_px=float(self._prof["min_pca_spread_px"])):
            return False
        return True

    def observe(
        self,
        index: int,
        matrix: Any,
        raw_tracks: Mapping[str, np.ndarray] | None,
    ) -> dict[str, Any]:
        """Observe one non-identity proposed global matrix and its raw sample tracks."""
        if (
            isinstance(index, bool)
            or not isinstance(index, int)
            or index < 0
            or index >= self._frame_count
            or index != self._next_index
        ):
            self._unavailable = True
            return {"status": "unavailable", "index": index}
        self._next_index = index + 1

        arr = validate_matrix(matrix)
        if bool(np.allclose(arr, np.eye(3), atol=1e-9)):
            return {"status": "identity", "index": index}

        self._nonidentity_seen = True
        return {"status": self._evaluate(arr, raw_tracks), "index": index}

    def _evaluate(self, candidate: np.ndarray, raw_tracks: Mapping[str, np.ndarray] | None) -> str:
        if not isinstance(raw_tracks, Mapping) or "src_pts" not in raw_tracks or "ref_ids" not in raw_tracks:
            self._unavailable = True
            return "unavailable"

        src_pts = np.asarray(raw_tracks["src_pts"], dtype=np.float64)
        ref_ids_raw = np.asarray(raw_tracks["ref_ids"])
        if (
            src_pts.ndim != 2
            or src_pts.shape[1] != 2
            or len(src_pts) == 0
            or not np.all(np.isfinite(src_pts))
            or ref_ids_raw.ndim != 1
            or ref_ids_raw.dtype.kind not in "iu"
            or len(ref_ids_raw) != len(src_pts)
        ):
            self._unavailable = True
            return "unavailable"

        ids = [int(value) for value in ref_ids_raw]
        if len(set(ids)) != len(ids) or any(identifier not in self._id_ref_full for identifier in ids):
            self._unavailable = True
            return "unavailable"

        dst_pts = np.array([self._id_ref_full[identifier] for identifier in ids], dtype=np.float64)
        cell_ids = np.array([self._id_cell[identifier] for identifier in ids], dtype=np.int64)

        if "dst_pts" in raw_tracks:
            raw_dst = np.asarray(raw_tracks["dst_pts"], dtype=np.float64)
            if (
                raw_dst.shape != src_pts.shape
                or not np.all(np.isfinite(raw_dst))
                or not np.allclose(raw_dst, dst_pts, atol=1e-3, rtol=0.0)
            ):
                self._unavailable = True
                return "unavailable"
        if "cell_ids" in raw_tracks:
            raw_cells = np.asarray(raw_tracks["cell_ids"])
            if raw_cells.shape != (len(src_pts),) or not np.array_equal(raw_cells.astype(np.int64), cell_ids):
                self._unavailable = True
                return "unavailable"

        norm = self._norm()
        predicted = apply_similarity(candidate, src_pts)
        residual = np.linalg.norm(predicted - dst_pts, axis=1) * norm
        if not np.all(np.isfinite(residual)):
            self._unavailable = True
            return "unavailable"
        candidate_inliers = residual <= float(self._prof["max_candidate_residual_norm_px"])
        candidate_supported = self._candidate_supported(candidate_inliers, dst_pts, cell_ids)

        competitor_index = np.flatnonzero(~candidate_inliers)
        competitor_ids = [ids[i] for i in competitor_index]
        result = self._fit_competitor(
            src_pts[competitor_index], dst_pts[competitor_index], competitor_ids, candidate
        )

        if result["kind"] == "invalid":
            self._unavailable = True
            return "unavailable"
        if result["kind"] == "none":
            if candidate_supported:
                self._validated_nonidentity += 1
                return "supported"
            self._unavailable = True
            return "unavailable"

        if result["strong"]:
            self._rejected = True
            return "rejected"

        competitor_set = result["ref_ids"]
        if self._cohort_ids is None:
            self._cohort_ids = competitor_set
            self._suspect = True
            return "suspect"
        shared = competitor_set & self._cohort_ids
        if len(shared) >= int(self._prof["cohort_shared_ids"]) and self._shared_cohort_covers(shared):
            self._rejected = True
            return "rejected"
        self._suspect = True
        return "suspect"

    def finish(self) -> dict[str, Any]:
        """Finalize once into an admit or whole-job bypass decision."""
        if self._next_index < self._frame_count:
            return {"status": "bypassed", "reason": "anchor_unavailable"}
        if self._rejected:
            return {"status": "bypassed", "reason": "anchor_disagreement"}
        if self._unavailable:
            return {"status": "bypassed", "reason": "anchor_unavailable"}
        if self._suspect:
            return {"status": "bypassed", "reason": "anchor_disagreement"}
        if not self._nonidentity_seen:
            return {"status": "admitted", "reason": None}
        if self._validated_nonidentity < int(self._prof["min_validated_nonidentity"]):
            return {"status": "bypassed", "reason": "anchor_unavailable"}
        return {"status": "admitted", "reason": None}


def create_sequence_motion_admission(
    frame_count: int,
    reference_sample: Mapping[str, Any],
    profile: Mapping[str, Any] | None = None,
) -> SequenceMotionAdmission:
    """Create the stateful sequence motion admission for one job."""
    return SequenceMotionAdmission(frame_count, reference_sample, profile)


__all__ = [
    "ADMISSION_PROFILE_V4",
    "ADMISSION_PROFILE_V5",
    "MAX_SAMPLE_IDS",
    "SequenceMotionAdmission",
    "V4_VALIDATION_LABEL",
    "_resolve_motion_profile",
    "_validate_v4_params",
    "_validate_v5_params",
    "create_sequence_motion_admission",
]
