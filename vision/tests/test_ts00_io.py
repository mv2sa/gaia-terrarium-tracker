"""Tests for ts00_io: security boundaries, atomic persistence, and filesystem safety."""

from __future__ import annotations

import json
import os
import stat
from unittest.mock import Mock, patch

import pytest

from scripts.ts00_io import (
    DIR_MODE,
    FILE_MODE,
    cleanup_dir,
    compute_bytes_sha256,
    compute_file_sha256,
    compute_tree_size,
    safe_write_bytes,
    safe_write_json,
    validate_safe_output_dir,
    validate_safe_snapshot_file,
)


def test_validate_safe_output_dir_paths_and_ancestry(tmp_path):
    with pytest.raises(ValueError, match="absolute path"):
        validate_safe_output_dir("")
    with pytest.raises(ValueError, match="absolute path"):
        validate_safe_output_dir("relative/path")

    with pytest.raises(ValueError, match="root"):
        validate_safe_output_dir("/")

    # Ancestry symlink rejection
    real_parent = tmp_path / "real_dir"
    real_parent.mkdir(mode=DIR_MODE)
    symlink_dir = tmp_path / "link_dir"
    symlink_dir.symlink_to(real_parent)
    child_symlink = symlink_dir / "target"
    with pytest.raises(ValueError, match="ancestry"):
        validate_safe_output_dir(str(child_symlink))


def test_validate_safe_output_dir_parent_permissions_and_types(tmp_path):
    # Parent must be a directory
    file_as_parent = tmp_path / "parent_file.txt"
    file_as_parent.write_text("hello")
    child_of_file = file_as_parent / "child"
    with pytest.raises(ValueError, match="Output parent must be an existing caller-owned private directory"):
        validate_safe_output_dir(str(child_of_file))

    # Parent ownership mismatch
    mock_stat = Mock(st_mode=stat.S_IFDIR | 0o700, st_uid=os.getuid() + 9999)
    with patch("os.stat", return_value=mock_stat):
        with pytest.raises(ValueError, match="caller-owned private directory"):
            validate_safe_output_dir(str(tmp_path / "new_dir"))

    # Parent permissions not private (group/other permissions)
    public_parent = tmp_path / "public_parent"
    public_parent.mkdir(mode=DIR_MODE)
    os.chmod(str(public_parent), 0o755)
    with pytest.raises(ValueError, match="caller-owned private directory"):
        validate_safe_output_dir(str(public_parent / "out_target"))


def test_validate_safe_output_dir_existing_targets(tmp_path):
    # Existing path is a regular file
    reg_file = tmp_path / "existing_file.txt"
    safe_write_bytes(str(reg_file), b"abc")
    with pytest.raises(ValueError, match="exists and is not a directory"):
        validate_safe_output_dir(str(reg_file))

    # Existing directory is not empty
    nonempty_dir = tmp_path / "nonempty"
    nonempty_dir.mkdir(mode=DIR_MODE)
    safe_write_bytes(str(nonempty_dir / "f.txt"), b"x")
    with pytest.raises(ValueError, match="not empty"):
        validate_safe_output_dir(str(nonempty_dir))

    # Existing empty directory has wrong ownership (parent stat valid, target stat tampered)
    empty_dir = tmp_path / "empty_dir"
    empty_dir.mkdir(mode=DIR_MODE)
    real_stat = os.stat
    target_real = real_stat(str(empty_dir))
    mock_uid_stat = Mock(st_mode=target_real.st_mode, st_uid=os.getuid() + 999)
    with patch("os.stat", side_effect=lambda p: mock_uid_stat if str(p) == str(empty_dir) else real_stat(p)):
        with pytest.raises(ValueError, match="caller-owned and private"):
            validate_safe_output_dir(str(empty_dir))

    # Existing empty directory has public permissions
    public_empty = tmp_path / "public_empty"
    public_empty.mkdir(mode=DIR_MODE)
    os.chmod(str(public_empty), 0o755)
    with pytest.raises(ValueError, match="caller-owned and private"):
        validate_safe_output_dir(str(public_empty))

    # Valid existing empty directory
    valid_empty = tmp_path / "valid_empty"
    valid_empty.mkdir(mode=DIR_MODE)
    os.chmod(str(valid_empty), DIR_MODE)
    assert validate_safe_output_dir(str(valid_empty)) == str(valid_empty)

    # Valid new directory created, and the parent directory mode is left untouched
    new_dir = tmp_path / "created_dir"
    parent_mode_before = tmp_path.stat().st_mode
    assert validate_safe_output_dir(str(new_dir)) == str(new_dir)
    assert new_dir.is_dir()
    assert (new_dir.stat().st_mode & 0o777) == DIR_MODE
    assert tmp_path.stat().st_mode == parent_mode_before


def test_validate_safe_snapshot_file(tmp_path):
    snap_dir = tmp_path / "snaps"
    snap_dir.mkdir(mode=DIR_MODE)

    with pytest.raises(ValueError, match="must be absolute"):
        validate_safe_snapshot_file("", str(snap_dir))
    with pytest.raises(ValueError, match="must be absolute"):
        validate_safe_snapshot_file("relative/f.png", str(snap_dir))

    valid_file = snap_dir / "f0.png"
    safe_write_bytes(str(valid_file), b"content")
    validate_safe_snapshot_file(str(valid_file), str(snap_dir))

    # Symlink snapshot
    symlink_file = snap_dir / "sym.png"
    symlink_file.symlink_to(valid_file)
    with pytest.raises(ValueError, match="Symlink snapshot"):
        validate_safe_snapshot_file(str(symlink_file), str(snap_dir))

    # Non-regular file (directory as snapshot)
    sub_dir = snap_dir / "sub_dir"
    sub_dir.mkdir(mode=DIR_MODE)
    with pytest.raises(ValueError, match="regular file"):
        validate_safe_snapshot_file(str(sub_dir), str(snap_dir))

    # Public permissions on snapshot file
    public_file = snap_dir / "public.png"
    safe_write_bytes(str(public_file), b"content")
    os.chmod(str(public_file), 0o644)
    with pytest.raises(ValueError, match="private regular file"):
        validate_safe_snapshot_file(str(public_file), str(snap_dir))

    # Ownership mismatch
    mock_uid_stat = Mock(st_mode=stat.S_IFREG | 0o600, st_uid=os.getuid() + 999, st_nlink=1)
    with patch("os.stat", return_value=mock_uid_stat):
        with pytest.raises(ValueError, match="caller-owned private regular file"):
            validate_safe_snapshot_file(str(valid_file), str(snap_dir))

    # Hardlink detected
    hardlink_file = snap_dir / "hardlink.png"
    os.link(str(valid_file), str(hardlink_file))
    with pytest.raises(ValueError, match="Hardlinked snapshot"):
        validate_safe_snapshot_file(str(hardlink_file), str(snap_dir))

    # Path escapes directory
    outside_file = tmp_path / "outside.png"
    safe_write_bytes(str(outside_file), b"outside")
    with pytest.raises(ValueError, match="escapes expected directory"):
        validate_safe_snapshot_file(str(outside_file), str(snap_dir))


def test_safe_write_bytes_and_json(tmp_path):
    with pytest.raises(ValueError, match="must be absolute"):
        safe_write_bytes("relative.bin", b"data")

    fpath = tmp_path / "data.bin"
    safe_write_bytes(str(fpath), b"test_payload_1234")
    assert fpath.read_bytes() == b"test_payload_1234"
    assert (fpath.stat().st_mode & 0o777) == FILE_MODE

    # Exclusive write fails if exists
    with pytest.raises(FileExistsError):
        safe_write_bytes(str(fpath), b"new_data")

    # Hardlink detected during write
    mock_stat = Mock(st_nlink=2, st_uid=os.getuid())
    with patch("os.fstat", return_value=mock_stat):
        hl_path = tmp_path / "hardlink_check.bin"
        with pytest.raises(ValueError, match="Hardlink detected"):
            safe_write_bytes(str(hl_path), b"data")

    # Ownership mismatch
    mock_stat_uid = Mock(st_nlink=1, st_uid=os.getuid() + 9999)
    with patch("os.fstat", return_value=mock_stat_uid):
        uid_path = tmp_path / "uid_check.bin"
        with pytest.raises(ValueError, match="ownership mismatch"):
            safe_write_bytes(str(uid_path), b"data")

    # Short write loops, zero write raises
    write_calls: list[int] = []

    def mock_short_write(fd, data_slice):
        write_calls.append(len(data_slice))
        if len(write_calls) == 1:
            return 2  # Partial write of 2 bytes
        return len(data_slice)

    short_path = tmp_path / "short.bin"
    with patch("os.write", side_effect=mock_short_write):
        safe_write_bytes(str(short_path), b"abcdef")
    assert len(write_calls) == 2

    zero_path = tmp_path / "zero.bin"
    with patch("os.write", return_value=0):
        with pytest.raises(OSError, match="Incomplete qualification artifact write"):
            safe_write_bytes(str(zero_path), b"data")

    # safe_write_json
    json_path = tmp_path / "test.json"
    safe_write_json(str(json_path), {"key": "value"})
    assert json.loads(json_path.read_text()) == {"key": "value"}


def test_sha256_computations(tmp_path):
    fpath = tmp_path / "large.bin"
    # Write > 64 KiB to trigger chunked loop
    large_data = b"x" * (65536 + 100)
    safe_write_bytes(str(fpath), large_data)

    h_file = compute_file_sha256(str(fpath))
    h_bytes = compute_bytes_sha256(large_data)
    assert h_file == h_bytes
    assert len(h_file) == 64


def test_compute_tree_size(tmp_path):
    d = tmp_path / "tree_test"
    d.mkdir(mode=DIR_MODE)
    safe_write_bytes(str(d / "a.bin"), b"12345")
    safe_write_bytes(str(d / "b.bin"), b"67890")
    assert compute_tree_size(str(d)) == 10

    # Fail closed on OSError during getsize
    with patch("os.path.getsize", side_effect=OSError("Disk error")):
        with pytest.raises(OSError, match="Cannot account for qualification scratch bytes"):
            compute_tree_size(str(d))


def test_cleanup_dir(tmp_path):
    # Nonexistent path returns cleanly
    cleanup_dir(str(tmp_path / "nonexistent"))

    # Valid directory deletion
    test_d = tmp_path / "to_delete"
    test_d.mkdir(mode=DIR_MODE)
    safe_write_bytes(str(test_d / "f.txt"), b"x")
    cleanup_dir(str(test_d))
    assert not test_d.exists()

    # Retry loop succeeds on second attempt
    retry_d = tmp_path / "retry_dir"
    retry_d.mkdir(mode=DIR_MODE)
    calls = []
    real_rmtree = __import__("shutil").rmtree

    def mock_retry_rmtree(path):
        calls.append(path)
        if len(calls) == 1:
            raise OSError("Busy")
        real_rmtree(path)

    with patch("shutil.rmtree", side_effect=mock_retry_rmtree):
        cleanup_dir(str(retry_d))
    assert len(calls) == 2
    assert not retry_d.exists()

    # Retry loop fails and raises
    err_d = tmp_path / "err_dir"
    err_d.mkdir(mode=DIR_MODE)
    with patch("shutil.rmtree", side_effect=OSError("Locked")):
        with pytest.raises(OSError, match="Locked"):
            cleanup_dir(str(err_d))
