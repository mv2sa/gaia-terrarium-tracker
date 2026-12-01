"""Resolve the explicitly configured Pi data root for both services."""

import os
import sys


def configured_data_root():
    value = os.getenv("TERRARIUM_SENSORS_DIR")
    if value:
        return value
    print("Sensor startup refused: TERRARIUM_SENSORS_DIR is required.", file=sys.stderr)
    raise SystemExit(78)
