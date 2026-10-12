"""Read-only, one-request-at-a-time JSONL timelapse quality worker."""

from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path

from vision.analysis_profile import AnalysisProfileError, decode_analysis_raster
from vision.timelapse_quality_metrics import measure_raster

MAX_REQUEST_BYTES = 16384


def _open_frame(path):
    """Open every component without following symlinks, including directories."""
    parts = Path(path).parts
    if not parts or parts[0] != "/" or ".." in parts:
        raise ValueError("invalid_path")
    descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for index, part in enumerate(parts[1:]):
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            if index < len(parts) - 2:
                flags |= os.O_DIRECTORY
            child = os.open(part, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ValueError("not_regular")
        return descriptor
    except (OSError, ValueError):
        os.close(descriptor)
        raise


def _identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def measure_frame(path, *, decode=decode_analysis_raster):
    """Decode once via a held descriptor; never emit a source path or exception."""
    result = {"status": "unavailable", "reason": "file_unavailable",
              "metrics": None, "out_of_focus": None}
    descriptor = None
    try:
        descriptor = _open_frame(path)
        before = _identity(os.fstat(descriptor))
        raster = decode(f"/proc/self/fd/{descriptor}")
        metrics, out_of_focus = measure_raster(raster.pixels)
        if before != _identity(os.fstat(descriptor)) or before != _identity(os.stat(path)):
            return {**result, "reason": "file_changed"}
        return {"status": "measured", "reason": None,
                "metrics": metrics, "out_of_focus": out_of_focus}
    except AnalysisProfileError:
        return {**result, "reason": "decode_unavailable"}
    except (OSError, ValueError):
        return result
    finally:
        if descriptor is not None:
            os.close(descriptor)


def serve(source, destination):
    """Consume bounded requests; malformed protocol fails the entire process."""
    while True:
        line = source.readline(MAX_REQUEST_BYTES + 1)
        if not line:
            return 0
        if len(line) > MAX_REQUEST_BYTES or not line.endswith(b"\n"):
            return 2
        try:
            request = json.loads(line)
            if (not isinstance(request, dict) or set(request) != {"id", "path"}
                    or not isinstance(request["id"], str) or not 1 <= len(request["id"]) <= 64
                    or not isinstance(request["path"], str) or not request["path"]):
                return 2
        except (ValueError, UnicodeError):
            return 2
        response = {"id": request["id"], **measure_frame(request["path"])}
        destination.write(json.dumps(response, allow_nan=False) + "\n")
        destination.flush()


if __name__ == "__main__":
    sys.exit(serve(sys.stdin.buffer, sys.stdout))
