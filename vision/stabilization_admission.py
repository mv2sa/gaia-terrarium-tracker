"""Current-only v5 admission profile resolution."""
from __future__ import annotations

import math
from typing import Any, Mapping

from vision.stabilization_motion_admission import ADMISSION_PROFILE_V5, _validate_v5_params


def get_admission_profile(profile_override: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Resolve only the current contract, before frame-dependent shortcuts can run."""
    if profile_override is None:
        return dict(ADMISSION_PROFILE_V5)
    if not isinstance(profile_override, Mapping):
        raise ValueError("invalid_profile")
    if profile_override.get("version", 5) != 5:
        raise ValueError("invalid_profile")
    if any(key not in ADMISSION_PROFILE_V5 for key in profile_override):
        raise ValueError("invalid_profile")
    if profile_override.get("id", ADMISSION_PROFILE_V5["id"]) != ADMISSION_PROFILE_V5["id"]:
        raise ValueError("invalid_profile")
    merged = dict(ADMISSION_PROFILE_V5)
    merged.update(profile_override)
    for key, value in merged.items():
        if key == "id":
            continue
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
            raise ValueError("invalid_profile")
    _validate_v5_params(merged)
    return merged
