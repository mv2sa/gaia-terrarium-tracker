"""TS-00 qualification filesystem I/O, security boundaries, and atomic persistence."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import time
from typing import Any

DIR_MODE = 0o700
FILE_MODE = 0o600


def validate_safe_output_dir(output_dir: str) -> str:
    """Validates that output_dir is absolute, safe from symlink escapes, and exclusively owned."""
    if not output_dir or not os.path.isabs(output_dir):
        raise ValueError("Output directory must be an absolute path")

    real = os.path.realpath(output_dir)
    if real == "/":
        raise ValueError("Cannot use filesystem root as output directory")

    # Reject symlinks in directory ancestry
    curr = output_dir
    while curr and curr != os.path.dirname(curr):
        if os.path.islink(curr):
            raise ValueError(f"Output directory contains symlink in ancestry: {curr}")
        curr = os.path.dirname(curr)

    parent = os.path.dirname(real)
    parent_stat = os.stat(parent)
    if not stat.S_ISDIR(parent_stat.st_mode) or parent_stat.st_uid != os.getuid() or parent_stat.st_mode & 0o077:
        raise ValueError("Output parent must be an existing caller-owned private directory")
    if os.path.exists(real):
        if not os.path.isdir(real):
            raise ValueError(f"Output path exists and is not a directory: {real}")
        if os.listdir(real):
            raise ValueError(f"Output directory exists and is not empty: {real}")
        output_stat = os.stat(real)
        if output_stat.st_uid != os.getuid() or output_stat.st_mode & 0o077:
            raise ValueError("Existing output directory must be caller-owned and private")
    else:
        os.makedirs(real, mode=DIR_MODE, exist_ok=False)

    return real


def validate_safe_snapshot_file(path: str, expected_dir: str) -> None:
    """Ensures snapshot file is absolute, non-symlinked, single-linked, and contained."""
    if not path or not os.path.isabs(path):
        raise ValueError("Snapshot path must be absolute")
    if os.path.islink(path):
        raise ValueError(f"Symlink snapshot file is forbidden: {path}")

    file_stat = os.stat(path)
    if not stat.S_ISREG(file_stat.st_mode) or file_stat.st_uid != os.getuid() or file_stat.st_mode & 0o077:
        raise ValueError("Snapshot must be a caller-owned private regular file")
    if file_stat.st_nlink != 1:
        raise ValueError(f"Hardlinked snapshot file is forbidden: {path}")

    real_path = os.path.realpath(path)
    real_exp = os.path.realpath(expected_dir)
    if not (real_path.startswith(real_exp + os.sep)):
        raise ValueError(f"Snapshot path escapes expected directory: {path}")


def compute_file_sha256(path: str) -> str:
    """Computes SHA-256 hex digest of a file in 64 KiB chunks."""
    hasher = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(65536):
            hasher.update(chunk)
    return hasher.hexdigest()


def compute_bytes_sha256(data: bytes) -> str:
    """Computes SHA-256 hex digest of raw bytes."""
    return hashlib.sha256(data).hexdigest()


def safe_write_bytes(path: str, data: bytes, mode: int = FILE_MODE) -> None:
    """Writes bytes exclusively without symlink following, verifying single ownership and fsyncing."""
    if not os.path.isabs(path):
        raise ValueError(f"Path must be absolute: {path}")

    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, mode)
    try:
        stat = os.fstat(fd)
        if stat.st_nlink != 1:
            raise ValueError(f"Hardlink detected during write: {path}")
        if stat.st_uid != os.getuid():
            raise ValueError(f"File ownership mismatch: {path}")

        total = 0
        while total < len(data):
            n = os.write(fd, data[total:])
            if n <= 0:
                raise OSError("Incomplete qualification artifact write")
            total += n
        os.fsync(fd)
    finally:
        os.close(fd)


def safe_write_json(path: str, payload: Any, mode: int = FILE_MODE) -> None:
    """Serializes payload to formatted JSON and writes safely."""
    data = json.dumps(payload, indent=2).encode("utf-8")
    safe_write_bytes(path, data, mode=mode)


def compute_tree_size(dir_path: str) -> int:
    """Calculates total disk usage of all regular files in a directory tree."""
    total = 0
    for root, _, files in os.walk(dir_path):
        for f in files:
            p = os.path.join(root, f)
            try:
                total += os.path.getsize(p)
            except OSError as exc:
                raise OSError("Cannot account for qualification scratch bytes") from exc
    return total


def cleanup_dir(dir_path: str) -> None:
    """Removes a uniquely owned temporary directory with bounded retries."""
    if not os.path.exists(dir_path):
        return

    for _ in range(2):
        try:
            shutil.rmtree(dir_path)
            return
        except OSError:
            time.sleep(0.05)
    shutil.rmtree(dir_path)
