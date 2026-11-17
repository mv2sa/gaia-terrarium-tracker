"""Generate bounded procedural JPEG batches; never launches subprocesses."""
import datetime
import hashlib
import io
import json
import os
import random
import stat
import sys

from PIL import Image


SIZES = ((640, 360), (960, 540), (1280, 720), (1760, 990))


def open_private_day(root, date):
    if not os.path.isabs(root) or os.path.realpath(root) != root:
        raise ValueError("unsafe-root")
    opened = []
    try:
        current = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        opened.append(current)
        for component in (None, "timelapse", date.strftime("%Y"), date.strftime("%m"), date.strftime("%d")):
            if component is not None:
                try:
                    os.mkdir(component, 0o700, dir_fd=current)
                except FileExistsError:
                    pass
                current = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=current)
                opened.append(current)
            observed = os.fstat(current)
            if not stat.S_ISDIR(observed.st_mode) or observed.st_uid != os.getuid() or stat.S_IMODE(observed.st_mode) != 0o700:
                raise ValueError("unsafe-directory")
        return opened, current
    except Exception:
        for descriptor in reversed(opened):
            os.close(descriptor)
        raise


def main():
    os.umask(0o077)
    if len(sys.argv) != 9 or sys.argv[1] != "--batch":
        return 2
    _, _, root, group, date_text, days_text, frames_text, calibration_text, limits_text = sys.argv
    limits = json.loads(limits_text)
    day_count, frames = int(days_text), int(frames_text)
    date = datetime.date.fromisoformat(date_text)
    if (group not in ("initial", "append") or calibration_text not in ("0", "1") or
            day_count != 1 or not 1 <= frames <= 46 or
            not 1 <= limits["maxPayloadEntries"] <= 17000 or
            not 1 <= limits["maxFileBytes"] <= 2 * 1024 * 1024 or
            not 1 <= limits["maxTotalBytes"] <= 20 * 1024 ** 3):
        return 2
    if frames > limits["maxPayloadEntries"]:
        return 2
    descriptors, directory_fd = open_private_day(root, date)
    per_frame_seconds = 86400 // frames
    total_bytes = 0
    for frame in range(frames):
        instant = datetime.datetime.combine(date, datetime.time(), datetime.timezone.utc) + datetime.timedelta(seconds=per_frame_seconds * frame)
        prefix = "bench0" if frame % 2 == 0 else "bench1"
        stamp = instant.strftime("%Y%m%d%H%M%S")
        relative = f"timelapse/{date:%Y/%m/%d}/{prefix}_{stamp}.jpg"
        seed = int.from_bytes(hashlib.sha256(relative.encode("ascii")).digest()[:8], "big")
        bucket = seed % 10000
        if calibration_text == "1":
            size = (64, 64)
        elif bucket < 187:
            size = SIZES[0]
        elif bucket < 401:
            size = SIZES[1]
        elif bucket < 5551:
            size = SIZES[2]
        else:
            size = SIZES[3]
        rng = random.Random(seed)
        pixels = rng.randbytes(size[0] * size[1] * 3)
        image = Image.frombytes("RGB", size, pixels)
        encoded = io.BytesIO()
        image.save(encoded, "JPEG", quality=90 if size == SIZES[2] else 85)
        payload = encoded.getvalue()
        if not payload or len(payload) > limits["maxFileBytes"]:
            return 3
        with Image.open(io.BytesIO(payload)) as check:
            check.verify()
        with Image.open(io.BytesIO(payload)) as check:
            check.load()
            if check.format != "JPEG" or check.size != size:
                return 3
        total_bytes += len(payload)
        if total_bytes > limits["maxTotalBytes"]:
            return 3
        fd = os.open(f"{prefix}_{stamp}.jpg", os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW,
                     0o600, dir_fd=directory_fd)
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            millis = int(instant.timestamp() * 1000)
            os.utime(stream.fileno(), ns=(millis * 1000000, millis * 1000000))
            os.fsync(stream.fileno())
    for descriptor in reversed(descriptors):
        os.close(descriptor)
    sys.stdout.write(json.dumps({"count": frames, "bytes": total_bytes}, separators=(",", ":")) + "\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
