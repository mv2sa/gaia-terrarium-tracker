"""Independent pre-freeze checks for moving texture and complete manifest binding."""

import copy

import numpy as np
import pytest

from vision.tests.stabilization_iteration_fixtures import (
    _compare_freeze_manifest,
    generate_iteration_case,
)


def test_dominant_layer_content_moves_with_its_boundary():
    case = generate_iteration_case("iter_neg_dominant")
    first, last = case["frames"][0], case["frames"][-1]
    height, width = first.shape[:2]
    mx, my = case["overscan"]
    dx, dy = 2 * mx, 2 * my
    y0, y1, x0, x1 = height // 3, 2 * height // 3, width // 3, 2 * width // 3
    actual = last[y0:y1, x0:x1]
    expected = first[y0 - dy:y1 - dy, x0 - dx:x1 - dx]
    assert np.array_equal(actual, expected)
    assert np.any(actual != first[y0:y1, x0:x1])


def test_freeze_binds_all_case_metadata_order_and_extra_keys():
    case = {
        "id": "a", "split": "heldout-v2", "family": "translation", "expected": "align",
        "width": 1280, "height": 720, "frame_count": 2,
        "timestamps": [0, 1], "source_ids": ["a0", "a1"],
        "frame_sha256": ["x", "y"], "frame_aggregate_sha256": "xy", "truth_sha256": "truth",
    }
    second = dict(case, id="b")
    fresh = {"version": "v2", "catalog": [{"id": "a"}, {"id": "b"}],
             "modules": {"generator": "hash"}, "cases": [case, second]}
    _compare_freeze_manifest(copy.deepcopy(fresh), fresh)
    mutations = []
    for key in ("timestamps", "source_ids", "expected", "split", "family", "width", "height", "frame_count"):
        changed = copy.deepcopy(fresh)
        changed["cases"][0][key] = "tampered"
        mutations.append(changed)
    duplicate = copy.deepcopy(fresh)
    duplicate["cases"].append(copy.deepcopy(case))
    mutations.append(duplicate)
    reordered = copy.deepcopy(fresh)
    reordered["cases"].reverse()
    mutations.append(reordered)
    extra = copy.deepcopy(fresh)
    extra["unbound"] = True
    mutations.append(extra)
    for changed in mutations:
        with pytest.raises(ValueError, match="canonical metadata drift"):
            _compare_freeze_manifest(changed, fresh)
