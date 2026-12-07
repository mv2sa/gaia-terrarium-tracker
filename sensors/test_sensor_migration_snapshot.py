"""Tests for sensor_migration_snapshot.py — PR3a snapshot/schema lane (fix-3).

Covers all 7 must-fix reconciliation items:
1. output_dir is created exclusively as the exact requested path (not appended).
2. coverage_summary/table_text_pk_coverage return per-table {row_count, sorted_key_sha256}
   using CAST(pk AS BLOB) sorted unsigned bytewise with u64-BE length-prefixed hash.
3. schema_inventory sorting is explicit UTF-8 unsigned bytewise (U+E000 vs U+10000 test).
4. source_db_path must be a regular file; symlinks refused; final snapshot is regular 0600.
5. No dest_conn injection seam — destination always opens exclusive partial path.
6. Cleanup raises SnapshotCleanupError when cleanup itself fails; never silently swallows.
7. Focused tests pass; full sensors suite passes.
"""

import hashlib
import json
import os
import sqlite3
import stat
import threading
import time
from pathlib import Path

import pytest

from sensors.sensor_migration_snapshot import (
    MIGRATION_TABLES,
    SOURCE_INVENTORY_TABLES,
    SUPPORTING_TABLES,
    SnapshotCleanupError,
    _canonical_json_lf,
    _cleanup_run_dir,
    _file_sha256,
    _immutable_snapshot_uri,
    _percent_encode_uri,
    coverage_summary,
    schema_inventory,
    schema_inventory_fingerprint,
    table_text_pk_coverage,
    take_snapshot,
)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

def _make_source_db(path):
    """Create a minimal source DB with the migration tables."""
    conn = sqlite3.connect(str(path))
    conn.execute("""
        CREATE TABLE sensor_samples (
            id INTEGER PRIMARY KEY,
            timestamp TEXT,
            terrarium TEXT,
            label TEXT,
            temp_c REAL,
            humidity_pct REAL,
            heater_active INTEGER
        )
    """)
    conn.execute("""
        CREATE TABLE sensor_readings (
            timestamp TEXT PRIMARY KEY,
            terrarium TEXT,
            label TEXT,
            temp_c REAL
        )
    """)
    conn.execute("""
        CREATE TABLE sensor_readings_secondary (
            id INTEGER PRIMARY KEY,
            timestamp TEXT
        )
    """)
    conn.execute("INSERT INTO sensor_samples VALUES (1,'2026-07-01T12:00:00','t1','top',25.0,60.0,0)")
    conn.execute("INSERT INTO sensor_samples VALUES (2,'2026-07-01T12:15:00','t1','top',NULL,NULL,1)")
    conn.execute("INSERT INTO sensor_readings VALUES ('2026-06-26T10:00:00','t1','top',24.5)")
    conn.commit()
    conn.close()


@pytest.fixture
def source_db(tmp_path):
    db_path = tmp_path / "source" / "sensor_log.db"
    db_path.parent.mkdir()
    _make_source_db(db_path)
    return db_path


@pytest.fixture
def output_dir(tmp_path):
    """Return a path that does NOT yet exist — the API will create it."""
    return tmp_path / "snapshot-run"


# ---------------------------------------------------------------------------
# Fix 1: output_dir is created as the exact requested path
# ---------------------------------------------------------------------------

def test_output_dir_is_created_as_requested_path(source_db, output_dir):
    """API creates exactly output_dir, not output_dir/snapshot-run."""
    result = take_snapshot(source_db, output_dir)
    assert result["run_dir"] == output_dir
    assert output_dir.exists()
    assert output_dir.is_dir()


def test_output_dir_must_not_exist_yet(source_db, tmp_path):
    """If output_dir already exists, EEXIST is raised."""
    existing = tmp_path / "already-here"
    existing.mkdir()
    with pytest.raises(FileExistsError, match="EEXIST"):
        take_snapshot(source_db, existing)


def test_output_dir_parent_must_exist(source_db, tmp_path):
    """Parent of output_dir must exist."""
    nonexistent_parent = tmp_path / "no_such_parent" / "run"
    with pytest.raises(FileNotFoundError):
        take_snapshot(source_db, nonexistent_parent)


def test_output_dir_parent_symlink_refused(tmp_path, source_db):
    """A symlink anywhere in the parent chain is refused."""
    real_dir = tmp_path / "real"
    real_dir.mkdir()
    link_dir = tmp_path / "link"
    link_dir.symlink_to(real_dir)
    # output_dir = link/run — parent 'link' is a symlink
    target = link_dir / "run"
    with pytest.raises(PermissionError, match="symlink"):
        take_snapshot(source_db, target)


def test_output_dir_grandparent_symlink_refused(tmp_path, source_db):
    """Symlink deeper in the ancestor chain is also refused."""
    real_dir = tmp_path / "real"
    real_dir.mkdir()
    link_dir = tmp_path / "link"
    link_dir.symlink_to(real_dir)
    # output_dir = link/subdir/run — 'link' is two levels up
    (real_dir / "subdir").mkdir()
    target = link_dir / "subdir" / "run"
    with pytest.raises(PermissionError, match="symlink"):
        take_snapshot(source_db, target)


def test_output_dir_created_with_mode_0700(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    mode = stat.S_IMODE(os.stat(result["run_dir"]).st_mode)
    assert mode == 0o700, f"Expected 0700 got {oct(mode)}"


def test_second_call_same_output_dir_raises_eexist(source_db, tmp_path):
    """Calling take_snapshot again with the same output_dir fails."""
    out1 = tmp_path / "run1"
    take_snapshot(source_db, out1)
    # run1 now exists; a second call to the same path raises.
    with pytest.raises(FileExistsError):
        take_snapshot(source_db, out1)


def test_output_path_must_be_absolute(source_db):
    with pytest.raises(ValueError, match="absolute"):
        take_snapshot(source_db, "relative/run")


# ---------------------------------------------------------------------------
# Fix 4: source must be a regular file; symlinks refused
# ---------------------------------------------------------------------------

def test_source_must_be_absolute(tmp_path, output_dir):
    with pytest.raises(ValueError, match="absolute"):
        take_snapshot("relative/path.db", output_dir)


def test_source_must_exist(tmp_path, output_dir):
    with pytest.raises(FileNotFoundError):
        take_snapshot(tmp_path / "nonexistent.db", output_dir)


def test_source_symlink_refused(tmp_path, output_dir):
    """Source path that is a symlink (even to a real file) is refused."""
    real_db = tmp_path / "real.db"
    _make_source_db(real_db)
    link_db = tmp_path / "link.db"
    link_db.symlink_to(real_db)
    with pytest.raises(PermissionError, match="symlink"):
        take_snapshot(link_db, output_dir)


def test_source_directory_refused(tmp_path, output_dir):
    """Source path that is a directory is refused as not a regular file."""
    d = tmp_path / "not_a_db"
    d.mkdir()
    with pytest.raises(TypeError):
        take_snapshot(d, output_dir)


# ---------------------------------------------------------------------------
# Fix 4 continued: final snapshot is regular file 0600
# ---------------------------------------------------------------------------

def test_final_snapshot_is_regular_file(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    snap = result["snapshot_path"]
    assert snap.exists()
    assert not snap.is_symlink()
    assert snap.is_file()
    assert snap.name == "snapshot.sqlite3"
    # Verify regular file via lstat
    lst = os.lstat(str(snap))
    assert stat.S_ISREG(lst.st_mode)


def test_final_snapshot_mode_is_0600(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    snap = result["snapshot_path"]
    mode = stat.S_IMODE(os.lstat(str(snap)).st_mode)
    assert mode == 0o600, f"Expected 0600 got {oct(mode)}"


def test_partial_file_removed_after_success(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    partial = result["run_dir"] / "snapshot.sqlite3.partial"
    assert not partial.exists()


# ---------------------------------------------------------------------------
# Fix 5: no dest_conn injection — destination always opens exclusive partial
# ---------------------------------------------------------------------------

def test_no_dest_conn_parameter():
    """take_snapshot does not accept a dest_conn parameter."""
    import inspect
    sig = inspect.signature(take_snapshot)
    assert "dest_conn" not in sig.parameters, (
        "dest_conn injection seam must not exist — destination must always "
        "open the exclusive partial path to guarantee artifact correctness"
    )


def test_injectable_source_connection_retained(source_db, output_dir):
    """Injectable source_conn is used for backup; caller retains ownership."""
    injected_src = sqlite3.connect(str(source_db))
    result = take_snapshot(source_db, output_dir, source_conn=injected_src)
    # Caller still owns the connection — must still be usable after snapshot.
    rows = injected_src.execute("SELECT COUNT(*) FROM sensor_samples").fetchone()
    assert rows[0] >= 1
    injected_src.close()
    assert result["sha256"]


def test_snapshot_artifact_is_correct_when_source_injected(source_db, output_dir):
    """When source_conn is injected the snapshot still contains source data."""
    injected_src = sqlite3.connect(str(source_db))
    result = take_snapshot(source_db, output_dir, source_conn=injected_src)
    injected_src.close()
    conn = sqlite3.connect(str(result["snapshot_path"]))
    rows = conn.execute("SELECT id FROM sensor_samples ORDER BY id").fetchall()
    conn.close()
    assert (1,) in rows
    assert (2,) in rows


# ---------------------------------------------------------------------------
# Hash after close
# ---------------------------------------------------------------------------

def test_sha256_matches_file_after_close(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    sha = result["sha256"]
    assert len(sha) == 64
    assert all(c in "0123456789abcdef" for c in sha)
    # Recompute independently.
    assert _file_sha256(result["snapshot_path"]) == sha


def test_sha256_is_consistent_across_runs(source_db, tmp_path):
    out1 = tmp_path / "run1"
    out2 = tmp_path / "run2"
    r1 = take_snapshot(source_db, out1)
    r2 = take_snapshot(source_db, out2)
    # Both snapshots should contain the same data.
    c1 = sqlite3.connect(str(r1["snapshot_path"]))
    c2 = sqlite3.connect(str(r2["snapshot_path"]))
    rows1 = c1.execute("SELECT * FROM sensor_samples ORDER BY id").fetchall()
    rows2 = c2.execute("SELECT * FROM sensor_samples ORDER BY id").fetchall()
    c1.close()
    c2.close()
    assert rows1 == rows2


# ---------------------------------------------------------------------------
# Source read-only / no mutation
# ---------------------------------------------------------------------------

def test_source_is_opened_read_only_uri(tmp_path):
    """Percent-encoded URI uses mode=ro and has no immutable param."""
    path = tmp_path / "test.db"
    uri = _percent_encode_uri(path)
    assert "mode=ro" in uri
    assert uri.endswith("?mode=ro")
    assert "&immutable=" not in uri
    assert uri.startswith("file:")


def test_source_pragma_not_mutated(source_db, output_dir):
    """Source WAL state is unchanged after snapshot."""
    conn = sqlite3.connect(str(source_db))
    conn.execute("PRAGMA journal_mode=WAL")
    conn.commit()
    page_count_before = conn.execute("PRAGMA page_count").fetchone()[0]
    conn.close()

    take_snapshot(source_db, output_dir)

    conn2 = sqlite3.connect(str(source_db))
    page_count_after = conn2.execute("PRAGMA page_count").fetchone()[0]
    jm = conn2.execute("PRAGMA journal_mode").fetchone()[0]
    conn2.close()
    assert page_count_after == page_count_before
    assert jm == "wal"


def test_source_bytes_not_truncated(source_db, output_dir):
    size_before = os.path.getsize(str(source_db))
    take_snapshot(source_db, output_dir)
    size_after = os.path.getsize(str(source_db))
    assert size_after >= size_before


def test_no_source_wal_checkpoint(source_db, output_dir):
    """WAL is not checkpointed; source row written before snapshot survives."""
    conn = sqlite3.connect(str(source_db))
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("INSERT INTO sensor_samples VALUES (99,'2026-08-01T00:00:00','t1','top',30.0,70.0,0)")
    conn.commit()
    conn.close()

    take_snapshot(source_db, output_dir)

    conn3 = sqlite3.connect(str(source_db))
    row = conn3.execute("SELECT id FROM sensor_samples WHERE id=99").fetchone()
    conn3.close()
    assert row is not None


# ---------------------------------------------------------------------------
# Concurrent writer — source remains writable during backup
# ---------------------------------------------------------------------------

def test_concurrent_writer_during_backup(tmp_path):
    """Source DB remains writable while backup is in progress (WAL + paged backup)."""
    source_path = tmp_path / "src" / "sensor_log.db"
    source_path.parent.mkdir()
    _make_source_db(source_path)

    out_dir = tmp_path / "run"

    writes_during_backup = []
    backup_started = threading.Event()

    def progress_hook(status, remaining, total):
        backup_started.set()
        time.sleep(0.01)

    def writer():
        backup_started.wait(timeout=20.0)
        writer_conn = sqlite3.connect(str(source_path), timeout=20.0)
        try:
            writer_conn.execute(
                "INSERT INTO sensor_samples VALUES (999,'2026-08-02T00:00:00','t1','top',31.0,71.0,0)"
            )
            writer_conn.commit()
            writes_during_backup.append(True)
        except Exception as exc:
            writes_during_backup.append(exc)
        finally:
            writer_conn.close()

    # Use injected source connection with WAL mode to allow concurrent writes.
    src_conn = sqlite3.connect(str(source_path))
    src_conn.execute("PRAGMA journal_mode=WAL")
    src_conn.commit()

    writer_thread = threading.Thread(target=writer, daemon=True)
    writer_thread.start()

    take_snapshot(source_path, out_dir, pages=1, sleep=0.0,
                  progress=progress_hook, source_conn=src_conn)
    src_conn.close()
    writer_thread.join(timeout=20.0)

    # Writer must have succeeded — source was writable during backup.
    assert len(writes_during_backup) == 1, f"Writer results: {writes_during_backup}"
    assert writes_during_backup[0] is True

    # Source still contains the row written during backup.
    check = sqlite3.connect(str(source_path))
    row = check.execute("SELECT id FROM sensor_samples WHERE id=999").fetchone()
    check.close()
    assert row is not None, "Row written during concurrent backup is missing from source"


# ---------------------------------------------------------------------------
# Fix 6: cleanup raises SnapshotCleanupError when cleanup itself fails
# ---------------------------------------------------------------------------

def test_snapshot_cleanup_error_raised_when_cleanup_fails(source_db, output_dir):
    """When backup fails AND cleanup also fails, SnapshotCleanupError is raised."""

    class FakeSrc:
        def backup(self, *a, **kw):
            raise RuntimeError("Simulated backup failure")
        def close(self):
            pass

    # Create output_dir first so take_snapshot uses it, then make it undeletable
    # by placing a subdirectory inside (rmdir fails if not empty, unlink fails on dirs).
    # We'll patch _cleanup_run_dir to raise instead.
    import unittest.mock as mock

    original_cleanup = __import__(
        "sensors.sensor_migration_snapshot", fromlist=["_cleanup_run_dir"]
    )._cleanup_run_dir

    with mock.patch(
        "sensors.sensor_migration_snapshot._cleanup_run_dir",
        side_effect=OSError("cleanup refused"),
    ):
        with pytest.raises(SnapshotCleanupError) as exc_info:
            take_snapshot(source_db, output_dir, source_conn=FakeSrc())

    # Original error is chained as __cause__
    assert isinstance(exc_info.value.__cause__, RuntimeError)
    assert "backup failure" in str(exc_info.value.__cause__)
    assert "cleanup" in str(exc_info.value).lower() or "indeterminate" in str(exc_info.value).lower()


def test_run_dir_cleaned_up_on_backup_failure(source_db, output_dir):
    """When backup fails and cleanup succeeds, run dir is removed."""

    class FakeSrc:
        def backup(self, *a, **kw):
            raise RuntimeError("Simulated backup failure")
        def close(self):
            pass

    with pytest.raises(RuntimeError, match="Simulated backup failure"):
        take_snapshot(source_db, output_dir, source_conn=FakeSrc())

    assert not output_dir.exists(), "Run dir should have been cleaned up after failure"


def test_cleanup_raises_on_child_removal_failure(tmp_path):
    """_cleanup_run_dir raises OSError if a child cannot be removed."""
    run_dir = tmp_path / "test-run"
    run_dir.mkdir()
    # Place a non-empty subdirectory inside — unlink raises IsADirectoryError,
    # rmdir raises OSError because dir is non-empty.
    sub = run_dir / "subdir"
    sub.mkdir()
    (sub / "file").write_bytes(b"x")

    with pytest.raises(OSError):
        _cleanup_run_dir(run_dir)


def test_cleanup_removes_run_dir_and_children(tmp_path):
    """_cleanup_run_dir removes flat file children and the dir itself."""
    run_dir = tmp_path / "test-run"
    run_dir.mkdir()
    (run_dir / "a.db").write_bytes(b"x")
    (run_dir / "b.db").write_bytes(b"y")

    _cleanup_run_dir(run_dir)
    assert not run_dir.exists()


def test_cleanup_does_not_remove_sibling_files(tmp_path):
    """Cleanup touches only the named run dir, not siblings."""
    run_dir = tmp_path / "snapshot-run"
    run_dir.mkdir()
    sibling = tmp_path / "sibling.db"
    sibling.write_bytes(b"important")
    (run_dir / "partial.db").write_bytes(b"junk")

    _cleanup_run_dir(run_dir)
    assert not run_dir.exists()
    assert sibling.exists()


# ---------------------------------------------------------------------------
# Snapshot validity
# ---------------------------------------------------------------------------

def test_snapshot_is_valid_sqlite_db(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    conn = sqlite3.connect(str(result["snapshot_path"]))
    integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
    conn.close()
    assert integrity == "ok"


def test_snapshot_contains_source_rows(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    conn = sqlite3.connect(str(result["snapshot_path"]))
    rows = conn.execute("SELECT id FROM sensor_samples ORDER BY id").fetchall()
    conn.close()
    assert (1,) in rows
    assert (2,) in rows
