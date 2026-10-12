"""Protected credential management for BW-07 Raspberry Pi recovery.

Stores candidate pairing keys and credentials in mode-0600 files within
a mode-0700 protected directory. Never emits secret bytes, pairing keys,
or credential material to argv, stdout, or logs.

Publication is exclusively owned and never replaces an existing target:
a mode-0600 temporary file is written with ``O_EXCL``/``O_NOFOLLOW``,
verified by ``fstat`` (regular file, current uid, 0600, single link), fsynced,
then atomically published with a no-replace ``os.link``. A pre-existing target
is accepted only when it holds the exact same 32 key bytes; a divergent key is
rejected. Symlinked components, foreign owners, non-single-link targets, and
inode mismatches are rejected.
"""

from __future__ import annotations

import os
from pathlib import Path
import stat
from typing import Union

from sensors.sensor_recovery_protocol import RecoveryProtocolError, validate_machine_id


def _assert_no_symlink_components(path: Path) -> None:
    """Reject any symlink in the path chain of ``path`` (lstat each component)."""
    for component in (path, *path.parents):
        try:
            st = os.lstat(component)
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(st.st_mode):
            raise PermissionError(f"symlink path component rejected: {component}")


def _assert_owned(st: os.stat_result, kind: str) -> None:
    if st.st_uid != os.getuid():
        raise PermissionError(f"credential {kind} has a foreign owner")


def _assert_private(st: os.stat_result, kind: str) -> None:
    if (st.st_mode & 0o077) != 0:
        raise PermissionError(f"credential {kind} has insecure permissions: {oct(st.st_mode)}")


def _assert_safe_directory(dir_path: Path) -> None:
    """Require an owned, non-symlink directory with no group/other access."""
    st = os.lstat(dir_path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise PermissionError("credential path is not a real directory")
    _assert_owned(st, "directory")
    _assert_private(st, "protected directory")


def _assert_safe_file(file_path: Path) -> None:
    """Require an owned, non-symlink, single-link file with no group/other access."""
    st = os.lstat(file_path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise PermissionError("credential path is not a real regular file")
    _assert_owned(st, "file")
    if st.st_nlink != 1:
        raise PermissionError("credential file must be a single-link regular file")
    _assert_private(st, "file")


def _normalize_key(raw: bytes) -> bytes:
    """Accept exactly 32 raw bytes, or their 64-character lowercase/uppercase hex form."""
    clean = raw.strip()
    if len(clean) == 64:
        try:
            raw = bytes.fromhex(clean.decode("ascii"))
        except (ValueError, UnicodeDecodeError):
            pass

    if len(raw) != 32:
        raise RecoveryProtocolError("candidate key file must contain exactly 32 bytes")

    return raw


def _fsync_directory(dir_path: Path) -> None:
    dir_fd = os.open(dir_path, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)


def save_candidate_credential(
    directory: Union[str, Path],
    credential_id: str,
    key_bytes: bytes,
) -> Path:
    """Exclusively publish a candidate pairing key to a mode-0600 file.

    Writes a verified mode-0600 temporary file and publishes it with an atomic,
    no-replace link into a mode-0700 protected directory. Never replaces an
    existing divergent key. Idempotent only for the exact same 32 key bytes.
    """
    validate_machine_id(credential_id, "credential_id")
    if not isinstance(key_bytes, bytes) or len(key_bytes) != 32:
        raise RecoveryProtocolError("candidate key must be exactly 32 raw bytes")

    dir_path = Path(directory)
    _assert_no_symlink_components(dir_path)
    if dir_path.exists():
        _assert_safe_directory(dir_path)
    else:
        dir_path.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(dir_path, 0o700)
        _assert_safe_directory(dir_path)

    target_path = dir_path / f"{credential_id}.key"
    temp_path = dir_path / f".{credential_id}.{os.urandom(8).hex()}.tmp"

    fd = os.open(temp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, key_bytes)
        st = os.fstat(fd)
        if (
            not stat.S_ISREG(st.st_mode)
            or st.st_uid != os.getuid()
            or st.st_nlink != 1
            or (st.st_mode & 0o077) != 0
        ):
            raise PermissionError("temporary credential file failed ownership/link verification")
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
        if target_path.read_bytes() != key_bytes:
            os.unlink(temp_path)
            raise RecoveryProtocolError(
                "candidate credential target already exists with a different key"
            )
        os.unlink(temp_path)
        _fsync_directory(dir_path)
        return target_path

    target_st = os.lstat(target_path)
    temp_st = os.lstat(temp_path)
    if (target_st.st_dev, target_st.st_ino) != (temp_st.st_dev, temp_st.st_ino):
        os.unlink(temp_path)
        raise PermissionError("published credential inode does not match the written file")
    os.unlink(temp_path)
    _fsync_directory(dir_path)
    _assert_safe_file(target_path)

    return target_path


def load_candidate_credential(
    directory: Union[str, Path],
    credential_id: str,
) -> bytes:
    """Load candidate pairing key from a mode-0600 file in a protected directory.

    Enforces that no path component is a symlink and that the directory and file
    are owned by the current uid, mode-0600/or-less, and single-link.
    """
    validate_machine_id(credential_id, "credential_id")
    dir_path = Path(directory)
    _assert_no_symlink_components(dir_path)
    _assert_safe_directory(dir_path)

    target_path = dir_path / f"{credential_id}.key"
    if not target_path.exists():
        raise FileNotFoundError(f"candidate credential file not found: {target_path}")

    _assert_safe_file(target_path)
    return _normalize_key(target_path.read_bytes())
