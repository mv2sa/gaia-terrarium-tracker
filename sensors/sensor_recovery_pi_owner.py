"""Protected durable Owner-pinned binding B for isolated Pi recovery."""

from __future__ import annotations

import json
import os
from pathlib import Path
import stat
from typing import Union

from sensors.sensor_recovery_pi_credential import (
    _assert_no_symlink_components,
    _assert_safe_directory,
    _assert_safe_file,
    _fsync_directory,
)
from sensors.sensor_recovery_protocol import (
    B_KEYS,
    RecoveryProtocolError,
    strict_load_json,
    validate_machine_id,
)


def save_owner_binding(directory: Union[str, Path], binding: dict[str, str]) -> Path:
    """Exclusively persist the locally Owner-pinned B binding beside its candidate key."""
    if not isinstance(binding, dict) or tuple(binding) != B_KEYS:
        raise RecoveryProtocolError("Owner binding must contain the exact ordered B fields")
    if any(not isinstance(binding[key], str) for key in B_KEYS):
        raise RecoveryProtocolError("Owner binding fields must all be strings")
    validate_machine_id(binding["node_id"], "node_id")
    validate_machine_id(binding["fresh_credential_id"], "fresh_credential_id")
    encoded = json.dumps(binding, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    dir_path = Path(directory)
    _assert_no_symlink_components(dir_path)
    if dir_path.exists():
        _assert_safe_directory(dir_path)
    else:
        dir_path.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(dir_path, 0o700)
        _assert_safe_directory(dir_path)

    target_path = dir_path / f"{binding['fresh_credential_id']}.owner.json"
    temp_path = dir_path / f".{binding['fresh_credential_id']}.{os.urandom(8).hex()}.tmp"
    fd = os.open(temp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        remaining = memoryview(encoded)
        while remaining:
            written = os.write(fd, remaining)
            if written <= 0:
                raise OSError("short write while persisting Owner binding")
            remaining = remaining[written:]
        st = os.fstat(fd)
        if (
            not stat.S_ISREG(st.st_mode)
            or st.st_uid != os.getuid()
            or st.st_nlink != 1
            or (st.st_mode & 0o077) != 0
        ):
            raise PermissionError("temporary Owner binding failed ownership/link verification")
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        os.unlink(temp_path)
        raise
    os.close(fd)

    try:
        os.link(temp_path, target_path)
    except FileExistsError:
        _assert_safe_file(target_path)
        if target_path.read_bytes() != encoded:
            os.unlink(temp_path)
            raise RecoveryProtocolError("Owner binding already exists with different pinned B")
        os.unlink(temp_path)
        _fsync_directory(dir_path)
        return target_path

    target_st = os.lstat(target_path)
    temp_st = os.lstat(temp_path)
    if (target_st.st_dev, target_st.st_ino) != (temp_st.st_dev, temp_st.st_ino):
        os.unlink(temp_path)
        raise PermissionError("published Owner binding inode does not match written file")
    os.unlink(temp_path)
    _fsync_directory(dir_path)
    _assert_safe_file(target_path)
    return target_path


def load_owner_binding(directory: Union[str, Path], credential_id: str) -> dict[str, str]:
    """Load and verify the durable local Owner-pinned B record for a candidate credential."""
    validate_machine_id(credential_id, "fresh_credential_id")
    dir_path = Path(directory)
    _assert_no_symlink_components(dir_path)
    _assert_safe_directory(dir_path)
    target_path = dir_path / f"{credential_id}.owner.json"
    if not target_path.exists():
        raise FileNotFoundError(f"Owner binding file not found: {target_path}")
    _assert_safe_file(target_path)
    raw = target_path.read_bytes()
    if len(raw) > 4096:
        raise RecoveryProtocolError("Owner binding exceeds the local record quota")
    value = strict_load_json(raw, lf=False, limit=4096)
    if (
        tuple(value) != B_KEYS
        or value.get("fresh_credential_id") != credential_id
        or any(not isinstance(value[key], str) for key in B_KEYS)
        or json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8") != raw
    ):
        raise RecoveryProtocolError("Owner binding record is noncanonical or mismatched")
    validate_machine_id(value["node_id"], "node_id")
    validate_machine_id(value["fresh_credential_id"], "fresh_credential_id")
    return value
