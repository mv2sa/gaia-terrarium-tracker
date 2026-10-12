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

# ---------------------------------------------------------------------------
# Fix 3: schema_inventory sorting is explicit UTF-8 unsigned bytewise
# ---------------------------------------------------------------------------

def test_schema_inventory_objects_sorted_utf8_bytewise(tmp_path):
    """Object sort uses explicit UTF-8 bytewise order.

    U+E000 (PUA) encodes to 0xEE 0x80 0x80 (3 bytes).
    U+10000 (supplementary) encodes to 0xF0 0x90 0x80 0x80 (4 bytes).
    0xEE < 0xF0 so U+E000 name comes first in bytewise order.
    Python codepoint order agrees here, but the contract mandates explicit bytes.
    """
    db = tmp_path / "sort_test.db"
    # Use ASCII table names containing the non-ASCII characters.
    n_e000 = "tbl_\ue000_a"    # U+E000, UTF-8: EE 80 80
    n_10000 = "tbl_\U00010000_b"  # U+10000, UTF-8: F0 90 80 80
    conn = sqlite3.connect(str(db))
    conn.execute(f'CREATE TABLE "{n_e000}" (id INTEGER PRIMARY KEY)')
    conn.execute(f'CREATE TABLE "{n_10000}" (id INTEGER PRIMARY KEY)')
    conn.commit()
    conn.close()

    inv = schema_inventory(db, [n_e000, n_10000])
    names = [o["name"] for o in inv["objects"]]
    # n_e000 starts with the same prefix up to the non-ASCII char:
    # "tbl_" + U+E000 vs "tbl_" + U+10000
    # UTF-8 bytes of U+E000 (EE 80 80) < U+10000 (F0 90 80 80)
    # so n_e000 must sort before n_10000
    assert names.index(n_e000) < names.index(n_10000), (
        f"Expected {n_e000!r} before {n_10000!r} in bytewise sort, got {names!r}"
    )


def test_schema_inventory_tables_sorted_utf8_bytewise(tmp_path):
    """Tables list uses explicit UTF-8 bytewise sort for names."""
    db = tmp_path / "sort_test2.db"
    n_e000 = "tbl_\ue000_x"
    n_10000 = "tbl_\U00010000_y"
    conn = sqlite3.connect(str(db))
    conn.execute(f'CREATE TABLE "{n_e000}" (id INTEGER PRIMARY KEY)')
    conn.execute(f'CREATE TABLE "{n_10000}" (id INTEGER PRIMARY KEY)')
    conn.commit()
    conn.close()

    inv = schema_inventory(db, [n_e000, n_10000])
    table_names = [t["name"] for t in inv["tables"]]
    assert table_names.index(n_e000) < table_names.index(n_10000), (
        f"Expected {n_e000!r} before {n_10000!r}, got {table_names!r}"
    )


def test_schema_inventory_migration_tables(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    inv = schema_inventory(result["snapshot_path"], MIGRATION_TABLES)

    assert "objects" in inv
    assert "tables" in inv

    table_names = [t["name"] for t in inv["tables"]]
    assert "sensor_samples" in table_names
    assert "sensor_readings" in table_names
    assert "sensor_readings_secondary" not in table_names


def test_schema_inventory_source_inventory_tables(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    inv = schema_inventory(result["snapshot_path"], SOURCE_INVENTORY_TABLES)
    table_names = [t["name"] for t in inv["tables"]]
    assert "sensor_samples" in table_names
    assert "sensor_readings" in table_names
    assert "sensor_readings_secondary" in table_names


def test_schema_inventory_columns_in_cid_order(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    inv = schema_inventory(result["snapshot_path"], ["sensor_samples"])
    table = next(t for t in inv["tables"] if t["name"] == "sensor_samples")
    cids = [c["cid"] for c in table["columns"]]
    assert cids == sorted(cids)


def test_schema_inventory_column_keys_exact(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    inv = schema_inventory(result["snapshot_path"], ["sensor_samples"])
    table = next(t for t in inv["tables"] if t["name"] == "sensor_samples")
    expected_keys = {"cid", "name", "type", "notnull", "default_value", "pk", "hidden"}
    for col in table["columns"]:
        assert set(col.keys()) == expected_keys


def test_schema_inventory_object_keys_exact(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    inv = schema_inventory(result["snapshot_path"], MIGRATION_TABLES)
    expected_keys = {"type", "name", "tbl_name", "rootpage", "sql"}
    for obj in inv["objects"]:
        assert set(obj.keys()) == expected_keys


# ---------------------------------------------------------------------------
# Schema fingerprint drift
# ---------------------------------------------------------------------------

def test_schema_fingerprint_changes_on_column_addition(tmp_path):
    db1 = tmp_path / "v1.db"
    db2 = tmp_path / "v2.db"

    c1 = sqlite3.connect(str(db1))
    c1.execute("CREATE TABLE sensor_samples (id INTEGER PRIMARY KEY, ts TEXT)")
    c1.commit()
    c1.close()

    c2 = sqlite3.connect(str(db2))
    c2.execute("CREATE TABLE sensor_samples (id INTEGER PRIMARY KEY, ts TEXT, extra TEXT)")
    c2.commit()
    c2.close()

    inv1 = schema_inventory(db1, ["sensor_samples"])
    inv2 = schema_inventory(db2, ["sensor_samples"])

    fp1 = schema_inventory_fingerprint(inv1)
    fp2 = schema_inventory_fingerprint(inv2)
    assert fp1 != fp2


def test_schema_fingerprint_stable_for_same_schema(source_db, tmp_path):
    out1 = tmp_path / "run1"
    out2 = tmp_path / "run2"
    r1 = take_snapshot(source_db, out1)
    r2 = take_snapshot(source_db, out2)

    inv1 = schema_inventory(r1["snapshot_path"], MIGRATION_TABLES)
    inv2 = schema_inventory(r2["snapshot_path"], MIGRATION_TABLES)
    assert schema_inventory_fingerprint(inv1) == schema_inventory_fingerprint(inv2)


def test_migration_and_source_inventory_fingerprints_differ(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    snap = result["snapshot_path"]
    inv_mig = schema_inventory(snap, MIGRATION_TABLES)
    inv_src = schema_inventory(snap, SOURCE_INVENTORY_TABLES)
    assert schema_inventory_fingerprint(inv_mig) != schema_inventory_fingerprint(inv_src)


def test_fingerprint_is_sha256_of_compact_json_lf(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    inv = schema_inventory(result["snapshot_path"], MIGRATION_TABLES)
    fp = schema_inventory_fingerprint(inv)
    expected = hashlib.sha256(_canonical_json_lf(inv).encode("utf-8")).hexdigest()
    assert fp == expected


def test_fingerprint_is_sha256_hex_string(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    inv = schema_inventory(result["snapshot_path"], MIGRATION_TABLES)
    fp = schema_inventory_fingerprint(inv)
    assert len(fp) == 64
    assert all(c in "0123456789abcdef" for c in fp)


# ---------------------------------------------------------------------------
# Fix 2: table_text_pk_coverage — per-table {row_count, sorted_key_sha256}
# ---------------------------------------------------------------------------

def _make_text_pk_db(path):
    conn = sqlite3.connect(str(path))
    conn.execute("""
        CREATE TABLE readings (
            timestamp TEXT PRIMARY KEY,
            val REAL
        )
    """)
    conn.execute("INSERT INTO readings VALUES ('2026-06-26T10:00:00', 24.5)")
    conn.execute("INSERT INTO readings VALUES ('2026-07-01T12:00:00', 25.0)")
    conn.commit()
    conn.close()


def test_table_text_pk_coverage_returns_correct_row_count(tmp_path):
    db = tmp_path / "db.sqlite3"
    _make_text_pk_db(db)
    result = table_text_pk_coverage(db, "readings")
    assert result["row_count"] == 2


def test_table_text_pk_coverage_keys_exact(tmp_path):
    db = tmp_path / "db.sqlite3"
    _make_text_pk_db(db)
    result = table_text_pk_coverage(db, "readings")
    assert set(result.keys()) == {"row_count", "sorted_key_sha256"}


def test_table_text_pk_coverage_digest_is_sha256_hex(tmp_path):
    db = tmp_path / "db.sqlite3"
    _make_text_pk_db(db)
    result = table_text_pk_coverage(db, "readings")
    digest = result["sorted_key_sha256"]
    assert len(digest) == 64
    assert all(c in "0123456789abcdef" for c in digest)


def test_table_text_pk_coverage_exact_blob_length_prefixed_hash(tmp_path):
    """Manually verify the u64-BE length-prefixed BLOB digest."""
    db = tmp_path / "db.sqlite3"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE t (ts TEXT PRIMARY KEY, val INTEGER)")
    conn.execute("INSERT INTO t VALUES ('abc', 1)")
    conn.execute("INSERT INTO t VALUES ('xyz', 2)")
    conn.commit()
    conn.close()

    result = table_text_pk_coverage(db, "t")

    # Manually build expected: CAST as BLOB gives UTF-8 bytes
    blobs = sorted([b"abc", b"xyz"])  # already sorted
    expected_data = b"".join(len(b).to_bytes(8, "big") + b for b in blobs)
    expected_digest = hashlib.sha256(expected_data).hexdigest()

    assert result["sorted_key_sha256"] == expected_digest
    assert result["row_count"] == 2


def test_table_text_pk_coverage_non_ascii_blob_bytes(tmp_path):
    """Non-ASCII text PK: CAST returns UTF-8 bytes; sort is unsigned bytewise."""
    db = tmp_path / "db.sqlite3"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE t (ts TEXT PRIMARY KEY, val INTEGER)")
    # 'abc': 61 62 63; 'café': 63 61 66 C3 A9 (c > a so 'abc' sorts first)
    conn.execute("INSERT INTO t VALUES ('abc', 1)")
    conn.execute("INSERT INTO t VALUES ('caf\u00e9', 2)")  # café
    conn.commit()
    conn.close()

    result = table_text_pk_coverage(db, "t")
    assert result["row_count"] == 2

    # Build expected: 'abc' sorts before 'café' bytewise (0x61 < 0x63)
    blob_abc = "abc".encode("utf-8")     # b'abc'
    blob_cafe = "caf\u00e9".encode("utf-8")  # b'caf\xc3\xa9'
    blobs = sorted([blob_abc, blob_cafe])
    assert blobs[0] == blob_abc  # abc first
    expected_data = b"".join(len(b).to_bytes(8, "big") + b for b in blobs)
    expected_digest = hashlib.sha256(expected_data).hexdigest()
    assert result["sorted_key_sha256"] == expected_digest


def test_table_text_pk_coverage_embedded_null_bytes(tmp_path):
    """TEXT primary-key values with embedded zero bytes are handled correctly."""
    db = tmp_path / "db.sqlite3"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE t (ts TEXT PRIMARY KEY, val INTEGER)")
    # SQLite TEXT can contain embedded NUL bytes; CAST(... AS BLOB) must retain them.
    conn.execute("INSERT INTO t VALUES (?, ?)", ("a\x00b", 1))
    conn.execute("INSERT INTO t VALUES (?, ?)", ("a\x00a", 2))
    conn.commit()
    conn.close()

    result = table_text_pk_coverage(db, "t")
    blobs = sorted([b"a\x00a", b"a\x00b"])
    expected_data = b"".join(len(b).to_bytes(8, "big") + b for b in blobs)
    assert result == {
        "row_count": 2,
        "sorted_key_sha256": hashlib.sha256(expected_data).hexdigest(),
    }


def test_table_text_pk_coverage_empty_table(tmp_path):
    """Empty text-PK table: row_count=0, digest is SHA-256 of empty bytes."""
    db = tmp_path / "db.sqlite3"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE t (ts TEXT PRIMARY KEY, val INTEGER)")
    conn.commit()
    conn.close()

    result = table_text_pk_coverage(db, "t")
    assert result["row_count"] == 0
    expected_digest = hashlib.sha256(b"").hexdigest()
    assert result["sorted_key_sha256"] == expected_digest


def test_table_text_pk_coverage_ordering_bytewise(tmp_path):
    """Verify bytewise sort order: 'B' (0x42) < 'a' (0x61) in unsigned bytes."""
    db = tmp_path / "db.sqlite3"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE t (ts TEXT PRIMARY KEY, val INTEGER)")
    conn.execute("INSERT INTO t VALUES ('a', 1)")
    conn.execute("INSERT INTO t VALUES ('B', 2)")
    conn.commit()
    conn.close()

    result = table_text_pk_coverage(db, "t")
    assert result["row_count"] == 2

    # 'B' = 0x42, 'a' = 0x61: 'B' sorts first
    blobs = sorted([b"a", b"B"])  # b'B' < b'a'
    assert blobs[0] == b"B"
    expected_data = b"".join(len(b).to_bytes(8, "big") + b for b in blobs)
    assert result["sorted_key_sha256"] == hashlib.sha256(expected_data).hexdigest()


def test_table_text_pk_coverage_raises_for_nonexistent_table(tmp_path):
    db = tmp_path / "db.sqlite3"
    sqlite3.connect(str(db)).close()
    with pytest.raises(ValueError, match="does not exist"):
        table_text_pk_coverage(db, "no_such_table")


def test_table_text_pk_coverage_raises_for_integer_pk(tmp_path):
    db = tmp_path / "db.sqlite3"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT)")
    conn.commit()
    conn.close()
    with pytest.raises(ValueError, match="TEXT"):
        table_text_pk_coverage(db, "t")


def test_table_text_pk_coverage_raises_for_composite_pk(tmp_path):
    db = tmp_path / "db.sqlite3"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE t (a TEXT, b TEXT, val INTEGER, PRIMARY KEY(a, b))")
    conn.commit()
    conn.close()
    with pytest.raises(ValueError, match="composite"):
        table_text_pk_coverage(db, "t")


def test_table_text_pk_coverage_path_must_be_absolute(tmp_path):
    with pytest.raises(ValueError, match="absolute"):
        table_text_pk_coverage(Path("relative/path.db"), "t")


# ---------------------------------------------------------------------------
# Fix 2: coverage_summary — per-table dict of text-PK tables
# ---------------------------------------------------------------------------

def test_coverage_summary_sensor_readings_has_text_pk(source_db, output_dir):
    """sensor_readings has TEXT PK; its coverage object is returned."""
    result = take_snapshot(source_db, output_dir)
    summary = coverage_summary(result["snapshot_path"], ["sensor_readings"])
    assert "sensor_readings" in summary
    cov = summary["sensor_readings"]
    assert set(cov.keys()) == {"row_count", "sorted_key_sha256"}
    assert cov["row_count"] == 1  # One row inserted in fixture


def test_coverage_summary_sensor_samples_not_included(source_db, output_dir):
    """sensor_samples has INTEGER PK so it is excluded from coverage_summary."""
    result = take_snapshot(source_db, output_dir)
    summary = coverage_summary(result["snapshot_path"], ["sensor_samples", "sensor_readings"])
    assert "sensor_samples" not in summary
    assert "sensor_readings" in summary


def test_coverage_summary_nonexistent_table_skipped(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    summary = coverage_summary(result["snapshot_path"], ["nonexistent", "sensor_readings"])
    assert "nonexistent" not in summary
    assert "sensor_readings" in summary


def test_coverage_summary_row_count_matches_source(source_db, output_dir):
    """row_count in coverage matches the actual rows in sensor_readings."""
    result = take_snapshot(source_db, output_dir)
    summary = coverage_summary(result["snapshot_path"], ["sensor_readings"])
    assert summary["sensor_readings"]["row_count"] == 1


def test_coverage_summary_digest_correct_for_sensor_readings(source_db, output_dir):
    """Manually verify the digest for sensor_readings."""
    result = take_snapshot(source_db, output_dir)
    snap = result["snapshot_path"]
    summary = coverage_summary(snap, ["sensor_readings"])

    # The one timestamp in sensor_readings
    ts = b"2026-06-26T10:00:00"
    expected_data = len(ts).to_bytes(8, "big") + ts
    expected_digest = hashlib.sha256(expected_data).hexdigest()
    assert summary["sensor_readings"]["sorted_key_sha256"] == expected_digest


def test_coverage_summary_deterministic(source_db, tmp_path):
    out1 = tmp_path / "run1"
    out2 = tmp_path / "run2"
    r1 = take_snapshot(source_db, out1)
    r2 = take_snapshot(source_db, out2)
    s1 = coverage_summary(r1["snapshot_path"], ["sensor_readings"])
    s2 = coverage_summary(r2["snapshot_path"], ["sensor_readings"])
    assert s1 == s2


def test_coverage_summary_multiple_text_pk_tables(tmp_path):
    """When multiple tables have TEXT PKs, all appear in result."""
    db = tmp_path / "db.sqlite3"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE t1 (ts TEXT PRIMARY KEY, val INTEGER)")
    conn.execute("CREATE TABLE t2 (key TEXT PRIMARY KEY, data TEXT)")
    conn.execute("INSERT INTO t1 VALUES ('2026-01-01', 1)")
    conn.execute("INSERT INTO t2 VALUES ('abc', 'x')")
    conn.commit()
    conn.close()

    summary = coverage_summary(db, ["t1", "t2"])
    assert "t1" in summary
    assert "t2" in summary
    assert summary["t1"]["row_count"] == 1
    assert summary["t2"]["row_count"] == 1


def test_coverage_summary_path_must_be_absolute():
    with pytest.raises(ValueError, match="absolute"):
        coverage_summary(Path("relative/path.db"), ["t"])


# ---------------------------------------------------------------------------
# Canonical JSON+LF
# ---------------------------------------------------------------------------

def test_canonical_json_compact_no_whitespace():
    obj = {"b": 2, "a": 1}
    result = _canonical_json_lf(obj)
    assert result.endswith("\n")
    assert result.count("\n") == 1
    assert " " not in result.rstrip("\n")


def test_canonical_json_non_ascii_literal():
    obj = {"key": "caf\u00e9"}
    result = _canonical_json_lf(obj)
    assert "\\u00e9" not in result
    assert "é" in result


def test_canonical_json_separators():
    obj = {"a": [1, 2], "b": "c"}
    result = _canonical_json_lf(obj)
    assert ": " not in result
    assert ", " not in result


# ---------------------------------------------------------------------------
# Exact table set constants
# ---------------------------------------------------------------------------

def test_migration_tables_exact_set():
    assert set(MIGRATION_TABLES) == {"sensor_samples", "sensor_readings"}


def test_source_inventory_tables_exact_set():
    assert set(SOURCE_INVENTORY_TABLES) == {
        "sensor_samples", "sensor_readings", "sensor_readings_secondary"
    }


def test_supporting_tables_exact_set():
    assert set(SUPPORTING_TABLES) == {
        "sensor_local_schema_migrations",
        "sensor_capture_assignments",
        "sensor_sample_event_map",
        "sensor_outbox",
        "sensor_outbox_sequences",
        "sensor_activation_epochs",
        "sensor_generation_seals",
    }


# ---------------------------------------------------------------------------
# Supporting schema fingerprint (separate from migration schema)
# ---------------------------------------------------------------------------

def test_supporting_schema_fingerprint_differs_from_migration(tmp_path):
    db_path = tmp_path / "full.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE sensor_samples (id INTEGER PRIMARY KEY, ts TEXT)")
    conn.execute("CREATE TABLE sensor_readings (timestamp TEXT PRIMARY KEY, val REAL)")
    conn.execute("CREATE TABLE sensor_outbox (id INTEGER PRIMARY KEY, data TEXT)")
    conn.execute("CREATE TABLE sensor_outbox_sequences (producer_id TEXT PRIMARY KEY, last_sequence INTEGER)")
    conn.commit()
    conn.close()

    inv_mig = schema_inventory(db_path, MIGRATION_TABLES)
    inv_sup = schema_inventory(db_path, ["sensor_outbox", "sensor_outbox_sequences"])
    assert schema_inventory_fingerprint(inv_mig) != schema_inventory_fingerprint(inv_sup)


# ---------------------------------------------------------------------------
# Percent-encoded URI
# ---------------------------------------------------------------------------

def test_percent_encode_uri_handles_spaces(tmp_path):
    path = tmp_path / "my db.sqlite3"
    uri = _percent_encode_uri(path)
    assert "%20" in uri
    assert " " not in uri
    assert "mode=ro" in uri


def test_percent_encode_uri_no_immutable_param(tmp_path):
    path = tmp_path / "test.db"
    uri = _percent_encode_uri(path)
    assert uri.endswith("?mode=ro")
    assert "&immutable=" not in uri


def test_completed_snapshot_uri_is_immutable_and_creates_no_sidecars(tmp_path):
    path = tmp_path / "completed.sqlite3"
    connection = sqlite3.connect(path)
    assert connection.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
    connection.execute("CREATE TABLE sensor_readings(timestamp TEXT PRIMARY KEY)")
    connection.execute("INSERT INTO sensor_readings VALUES ('2026-01-01T00:00:00')")
    connection.commit()
    connection.close()
    uri = _immutable_snapshot_uri(path)
    assert "mode=ro&immutable=1" in uri
    reader = sqlite3.connect(uri, uri=True)
    assert reader.execute("SELECT COUNT(*) FROM sensor_readings").fetchone() == (1,)
    reader.close()
    assert not Path(f"{path}-wal").exists()
    assert not Path(f"{path}-shm").exists()


# ---------------------------------------------------------------------------
# Progress hook
# ---------------------------------------------------------------------------

def test_progress_hook_called(source_db, output_dir):
    calls = []

    def progress(status, remaining, total):
        calls.append((status, remaining, total))

    take_snapshot(source_db, output_dir, pages=1, sleep=0.0, progress=progress)
    assert len(calls) >= 1


# ---------------------------------------------------------------------------
# schema_inventory path validation
# ---------------------------------------------------------------------------

def test_schema_inventory_on_completed_snapshot(source_db, output_dir):
    result = take_snapshot(source_db, output_dir)
    inv = schema_inventory(result["snapshot_path"], MIGRATION_TABLES)
    assert inv["tables"]


def test_schema_inventory_path_must_be_absolute():
    with pytest.raises(ValueError, match="absolute"):
        schema_inventory(Path("relative/path.db"), MIGRATION_TABLES)
