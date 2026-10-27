"""Candidate geometry must not remove otherwise observable perimeter evidence."""

import numpy as np
import pytest

import vision.tests.references.admission as admission
from vision.tests.references.stabilization import ADMISSION_PROFILE_V2


def perimeter_tracks(stationary_source_x=1267.0):
    top_x = [150, 250, 350, 450, 550, 730, 830, 930, 1030, 1130]
    left_y = [80, 130, 180, 230, 280, 400, 450, 500, 550, 600]
    reference = np.array([(x, y) for y in (20, 700) for x in top_x]
                         + [(x, y) for x in (20, 1250) for y in left_y], dtype=np.float64)
    source = reference + [10.0, 0.0]
    stationary = np.array([(1267.0, y) for y in (100, 180, 260, 460, 540, 620)])
    stationary_source = stationary.copy()
    stationary_source[:, 0] = stationary_source_x
    return np.vstack([source, stationary_source]), np.vstack([reference, stationary])


def test_candidate_cannot_exclude_observable_stationary_counterevidence(monkeypatch):
    source, reference = perimeter_tracks()
    monkeypatch.setattr(admission, '_track_precision_points', lambda *args, **kwargs: (source, reference))
    image = np.zeros((720, 1280, 3), dtype=np.uint8)
    matrix = np.eye(3)
    matrix[0, 2] = -10
    result = admission.validate_perimeter_admission(image, image, matrix, profile={"version": 2})
    assert result['status'] == 'rejected'
    assert result['reason'] == 'anchor_disagreement'
    assert result['diagnostics']['supported_anchor_count'] == 46
    assert result['diagnostics']['sector_p95_residual'] > 0.75


def test_actual_unobservable_source_patch_is_unavailable_not_counterevidence(monkeypatch):
    source, reference = perimeter_tracks(stationary_source_x=1279.0)
    monkeypatch.setattr(admission, '_track_precision_points', lambda *args, **kwargs: (source, reference))
    image = np.zeros((720, 1280, 3), dtype=np.uint8)
    matrix = np.eye(3)
    matrix[0, 2] = -10
    result = admission.validate_perimeter_admission(image, image, matrix, profile={"version": 2})
    assert result['status'] == 'admitted'
    assert result['diagnostics']['supported_anchor_count'] == 40


def test_v1_profile_cannot_claim_v2_mechanics():
    v1 = admission.get_admission_profile({'version': 1})
    assert 'patch_support_radius_px' not in v1
    assert 'sector_local_detection' not in v1
    for override in ({'patch_support_radius_px': 10}, {'sector_local_detection': True}):
        with pytest.raises(ValueError, match='invalid_profile'):
            admission.get_admission_profile({'version': 1, **override})
    assert ADMISSION_PROFILE_V2['version'] == 2
