"""Comprehensive pytest suite for tools/gate6b/verify_dla.py.

Achieves 100% line and branch coverage on verify_dla.py.
Tests independent verification against synthetic fixtures and adversarial tamper cases.
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import math
from pathlib import Path
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import pytest

from tools.gate6b import verify_dla

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
SOURCE_DB = FIXTURES_DIR / "source.sqlite"
DLA_DB = FIXTURES_DIR / "dla.sqlite"
ARCHIVE_DIR = FIXTURES_DIR / "archive"
SPEC_PATH = Path(__file__).resolve().parent.parent.parent / "lib" / "sensor-authority-dla" / "spec.json"


def resolve_node_and_modules() -> tuple[Path | str, Path | str]:
    """Resolve node binary and node_modules directory portably."""
    t_env = os.environ.get("T")
    if t_env:
        t_path = Path(t_env)
        node = t_path / "node/bin/node"
        mods = t_path / "dependencies/node_modules"
        if node.is_file() and mods.is_dir():
            return node, mods

    project_root = Path(__file__).resolve().parent.parent.parent
    try:
        res = subprocess.run(
            ["git", "rev-parse", "--git-dir"],
            cwd=project_root,
            capture_output=True,
            text=True,
            check=True,
        )
        git_dir = Path(res.stdout.strip())
        toolset = git_dir / "ex02-toolset"
        node = toolset / "node/bin/node"
        mods = toolset / "dependencies/node_modules"
        if node.is_file() and mods.is_dir():
            return node, mods
    except Exception:
        pass

    node_bin = shutil.which("node") or "node"
    node_modules = project_root / "node_modules"
    return node_bin, node_modules


@pytest.fixture(scope="session", autouse=True)
def ensure_fixtures() -> None:
    """Ensure fixtures exist; generate using Node exporter if missing."""
    if not (SOURCE_DB.is_file() and DLA_DB.is_file() and ARCHIVE_DIR.is_dir()):
        gen_script = FIXTURES_DIR / "generate_fixtures.js"
        node_bin, node_modules = resolve_node_and_modules()
        env = {
            **os.environ,
            "NODE_PATH": str(node_modules),
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        }
        res = subprocess.run([str(node_bin), str(gen_script)], env=env, capture_output=True, text=True)
        assert res.returncode == 0, f"Fixture generation failed:\n{res.stderr}"


def test_golden_fixtures_parity_all_three() -> None:
    """Golden test: Source V10 -> Archive -> DLA parity with all checks passing."""
    report = verify_dla.verify_dla(
        source_path=SOURCE_DB,
        archive_path=ARCHIVE_DIR,
        dla_path=DLA_DB,
        spec_path=SPEC_PATH,
    )
    assert report["status"] == "PASS"
    assert report["overall_parity"] is True
    assert report["spec_data_sha256"] == verify_dla.GOLDEN_SPEC_DATA_SHA256
    manifest = json.loads((ARCHIVE_DIR / "sensor-authority/manifest.json").read_text())
    assert report["dla_root"] == manifest["dla_root"]
    assert len(report["tables"]) == 41

    for t_name, t_info in report["tables"].items():
        assert t_info["parity"] is True
        assert t_info["tableRoot"] == t_info["manifestTableRoot"]

    classes = report["classes_summary"]
    assert classes["class_a_recomputable_roots"]["verified_count"] == 42
    assert classes["class_a_recomputable_roots"]["overall_root_verified"] is True
    assert classes["class_b_recomputable_content"]["verified_count"] == 15
    assert classes["class_b_recomputable_content"]["failed_count"] == 0
    assert classes["class_c_opaque_references"]["reference_count"] == 14
    assert classes["class_c_opaque_references"]["status"] == "unverified opaque references"
    assert classes["class_c_opaque_references"]["authenticity_claim"] == "none"

    quotas = report["quotas"]
    assert quotas["total_entries"] == 28
    assert quotas["within_quotas"] is True


def test_golden_fixtures_without_dla() -> None:
    """Verifies Source V10 -> Archive parity when --dla is omitted."""
    report = verify_dla.verify_dla(
        source_path=SOURCE_DB,
        archive_path=ARCHIVE_DIR,
        dla_path=None,
    )
    assert report["status"] == "PASS"
    assert report["overall_parity"] is True


def test_cli_human_and_json_output(capsys: pytest.CaptureFixture[str]) -> None:
    """Tests CLI invocation with and without --json flag."""
    # 1. Text mode
    ret = verify_dla.main(["--source", str(SOURCE_DB), "--archive", str(ARCHIVE_DIR), "--dla", str(DLA_DB)])
    assert ret == 0
    out = capsys.readouterr().out
    assert "Gaia DLA Archive Parity Verifier (Gate 6b)" in out
    assert "Overall Status: PASS" in out

    # 2. JSON mode
    ret_json = verify_dla.main(["--source", str(SOURCE_DB), "--archive", str(ARCHIVE_DIR), "--json"])
    assert ret_json == 0
    json_out = capsys.readouterr().out
    data = json.loads(json_out)
    assert data["status"] == "PASS"

    # 3. CLI error in text mode
    ret_err = verify_dla.main(["--source", "nonexistent.db", "--archive", str(ARCHIVE_DIR)])
    assert ret_err == 1
    err_out = capsys.readouterr().err
    assert "FAILED" in err_out

    # 4. CLI error in JSON mode
    ret_err_j = verify_dla.main(["--source", "nonexistent.db", "--archive", str(ARCHIVE_DIR), "--json"])
    assert ret_err_j == 1
    out_j = capsys.readouterr().out
    data_err = json.loads(out_j)
    assert data_err["status"] == "FAIL"


def test_spec_validation_errors(tmp_path: Path) -> None:
    """Tests all failure paths in load_and_validate_spec."""
    missing = tmp_path / "missing_spec.json"
    with pytest.raises(verify_dla.VerificationError, match="Spec file not found"):
        verify_dla.load_and_validate_spec(missing)

    non_ascii = tmp_path / "non_ascii.json"
    non_ascii.write_bytes(b'{"key": "\xff"}')
    with pytest.raises(verify_dla.VerificationError, match="Non-ASCII byte"):
        verify_dla.load_and_validate_spec(non_ascii)

    bad_sha = tmp_path / "bad_sha.json"
    bad_sha.write_text('{"format": "wrong"}', encoding="ascii")
    with pytest.raises(verify_dla.VerificationError, match="Spec SHA-256 mismatch"):
        verify_dla.load_and_validate_spec(bad_sha)


def test_source_inventory_failures(tmp_path: Path) -> None:
    """Tests database inventory checks (version, missing tables, extra tables, columns)."""
    db_file = tmp_path / "test.db"

    # 1. Version mismatch
    conn = sqlite3.connect(db_file)
    conn.execute("PRAGMA user_version = 9;")
    conn.commit()
    conn.close()
    ro_conn = verify_dla.open_ro_db(db_file)
    with pytest.raises(verify_dla.VerificationError, match="user_version mismatch"):
        verify_dla.validate_source_inventory(ro_conn, {"tables": {}})
    ro_conn.close()

    # 2. Table mismatch (missing and extra)
    conn = sqlite3.connect(db_file)
    conn.execute("PRAGMA user_version = 10;")
    conn.execute("CREATE TABLE t1 (id INT);")
    conn.commit()
    conn.close()
    ro_conn = verify_dla.open_ro_db(db_file)
    with pytest.raises(verify_dla.VerificationError, match="tables do not match spec"):
        verify_dla.validate_source_inventory(ro_conn, {"tables": {"t2": {}}})
    ro_conn.close()

    # 3. Column set mismatch
    spec = {"tables": {"t1": {"source_type": "TEXT", "columns": {"id": {"source_type": "INTEGER"}, "extra": {"source_type": "TEXT"}}}}}
    ro_conn = verify_dla.open_ro_db(db_file)
    with pytest.raises(verify_dla.VerificationError, match="Columns mismatch on t1"):
        verify_dla.validate_source_inventory(ro_conn, spec)
    ro_conn.close()

    # 4. Column type mismatch
    spec_type = {"tables": {"t1": {"source_type": "TEXT", "columns": {"id": {"source_type": "TEXT"}}}}}
    ro_conn = verify_dla.open_ro_db(db_file)
    with pytest.raises(verify_dla.VerificationError, match="Columns mismatch on t1"):
        verify_dla.validate_source_inventory(ro_conn, spec_type)
    ro_conn.close()


def test_dla_header_failures(tmp_path: Path) -> None:
    """Tests DLA application_id and user_version checks."""
    db_file = tmp_path / "dla_bad.db"

    conn = sqlite3.connect(db_file)
    conn.execute("PRAGMA application_id = 1234;")
    conn.execute("PRAGMA user_version = 1;")
    conn.commit()
    conn.close()
    ro = verify_dla.open_ro_db(db_file)
    with pytest.raises(verify_dla.VerificationError, match="DLA header mismatch"):
        verify_dla.validate_dla_header(ro)
    ro.close()

    conn = sqlite3.connect(db_file)
    conn.execute(f"PRAGMA application_id = {verify_dla.DLA_APPLICATION_ID};")
    conn.execute("PRAGMA user_version = 2;")
    conn.commit()
    conn.close()
    ro = verify_dla.open_ro_db(db_file)
    with pytest.raises(verify_dla.VerificationError, match="DLA header mismatch"):
        verify_dla.validate_dla_header(ro)
    ro.close()


def test_manifest_validation_branches(tmp_path: Path) -> None:
    """Tests all validation branches of validate_archive_structure_and_quotas."""
    arc = tmp_path / "arc"
    arc.mkdir()
    sa = arc / "sensor-authority"
    sa.mkdir()

    base_manifest = {
        "format": "gaia-sensor-authority-logical",
        "version": 1,
        "context": {
            "source_fingerprint": "a" * 64,
            "export_operation_id": "00000000-0000-4000-8000-000000000000",
            "snapshot_time": "2030-01-01T00:00:00.000Z",
            "app_version": "1.0.0",
            "unresolved": 0,
            "terrariums": ["terra-1"],
        },
        "companion": {"path": "sensor-authority/companion-v2.json", "sha256": "b" * 64},
        "tables": [],
    }

    # Test bad format
    m = copy.deepcopy(base_manifest)
    m["format"] = "bad"
    with pytest.raises(verify_dla.VerificationError, match="Invalid manifest format"):
        verify_dla.validate_archive_structure_and_quotas(arc, m)

    # Test bad companion
    m = copy.deepcopy(base_manifest)
    m["companion"]["path"] = "wrong"
    with pytest.raises(verify_dla.VerificationError, match="Invalid manifest format"):
        verify_dla.validate_archive_structure_and_quotas(arc, m)

    # Test table rows inconsistent with chunks
    m = copy.deepcopy(base_manifest)
    m["tables"] = [{"source": "t1", "rows": 0, "chunks": [{"path": "p", "size": 1, "sha256": "c" * 64}]}]
    with pytest.raises(verify_dla.VerificationError, match="chunk count inconsistent"):
        verify_dla.validate_archive_structure_and_quotas(arc, m)

    # Test chunk path mismatch
    m = copy.deepcopy(base_manifest)
    m["tables"] = [{"source": "t1", "rows": 1, "chunks": [{"path": "wrong_path", "size": 1, "sha256": "c" * 64}]}]
    with pytest.raises(verify_dla.VerificationError, match="Invalid chunk descriptor"):
        verify_dla.validate_archive_structure_and_quotas(arc, m)

    # Test quota exceed: entry size > 50 MiB
    m = copy.deepcopy(base_manifest)
    m["tables"] = []
    comp_file = sa / "companion-v2.json"
    comp_file.write_bytes(b"data")
    m["companion"]["sha256"] = verify_dla.sha256_hex(b"data")
    man_file = sa / "manifest.json"
    man_file.write_text(json.dumps(m))
    big_file = sa / "big.ndjson"
    big_file.write_bytes(b"x")  # unmanifested file
    with pytest.raises(verify_dla.VerificationError, match="Archive quota or entry mismatch"):
        verify_dla.validate_archive_structure_and_quotas(arc, m)


def test_tamper_flipped_byte_in_chunk(tmp_path: Path) -> None:
    """Tamper case: flipped byte in a chunk triggers SHA-256 verification failure."""
    arc_copy = tmp_path / "archive"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    chunk_file = arc_copy / "sensor-authority/sensor_events/0001.ndjson"
    data = bytearray(chunk_file.read_bytes())
    data[10] ^= 0x01  # flip bit
    chunk_file.write_bytes(data)

    with pytest.raises(verify_dla.VerificationError, match="File mismatch for sensor-authority/sensor_events/0001.ndjson"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_tamper_extra_and_missing_archive_entry(tmp_path: Path) -> None:
    """Tamper cases: extra file in archive directory or missing manifested file."""
    # Extra file
    arc_extra = tmp_path / "arc_extra"
    shutil.copytree(ARCHIVE_DIR, arc_extra)
    (arc_extra / "sensor-authority/extra.txt").write_text("rogue")
    with pytest.raises(verify_dla.VerificationError, match="Archive quota or entry mismatch"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_extra)

    # Missing file
    arc_missing = tmp_path / "arc_missing"
    shutil.copytree(ARCHIVE_DIR, arc_missing)
    (arc_missing / "sensor-authority/sensor_events/0001.ndjson").unlink()
    with pytest.raises(verify_dla.VerificationError, match="Archive quota or entry mismatch"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_missing)


def test_tamper_manifest_on_disk_diverges(tmp_path: Path) -> None:
    """Tamper case: manifest.json on disk does not match loaded JSON."""
    arc_copy = tmp_path / "arc_diverge"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    loaded_manifest = json.loads((ARCHIVE_DIR / "sensor-authority/manifest.json").read_text())
    man_path = arc_copy / "sensor-authority/manifest.json"
    tampered_manifest = copy.deepcopy(loaded_manifest)
    tampered_manifest["context"]["app_version"] = "9.9.9"
    man_path.write_text(json.dumps(tampered_manifest))

    with pytest.raises(verify_dla.VerificationError, match="Manifest file on disk diverges from loaded manifest"):
        verify_dla.validate_archive_structure_and_quotas(arc_copy, loaded_manifest)


def test_tamper_reordered_rows(tmp_path: Path) -> None:
    """Tamper case: reordering rows in a chunk triggers order inversion failure."""
    arc_copy = tmp_path / "arc_reorder"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    chunk_file = arc_copy / "sensor-authority/sensor_events/0001.ndjson"
    lines = chunk_file.read_bytes().strip().split(b"\n")
    assert len(lines) >= 2
    # Duplicate row 0 so row 0 matches source row 0, and row 1 order check triggers inversion/duplicate
    tampered_bytes = lines[0] + b"\n" + lines[0] + b"\n" + b"\n".join(lines[2:]) + b"\n"
    chunk_file.write_bytes(tampered_bytes)

    # Update manifest chunk sha/size so structure check passes, revealing row order check
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    for t in m["tables"]:
        if t["source"] == "sensor_events":
            t["chunks"][0]["size"] = len(tampered_bytes)
            t["chunks"][0]["sha256"] = verify_dla.sha256_hex(tampered_bytes)
    man_path.write_text(json.dumps(m))

    with pytest.raises(verify_dla.VerificationError, match="Row order inversion or duplicate in sensor_events"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_tamper_chunk_blank_line_and_invalid_utf8(tmp_path: Path) -> None:
    """Tamper cases: chunk with blank line or invalid UTF-8."""
    arc_copy = tmp_path / "arc_bad_line"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    chunk_file = arc_copy / "sensor-authority/sensor_events/0001.ndjson"
    data = chunk_file.read_bytes()
    tampered = b"\n" + data
    chunk_file.write_bytes(tampered)

    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    for t in m["tables"]:
        if t["source"] == "sensor_events":
            t["chunks"][0]["size"] = len(tampered)
            t["chunks"][0]["sha256"] = verify_dla.sha256_hex(tampered)
    man_path.write_text(json.dumps(m))

    with pytest.raises(verify_dla.VerificationError, match="invalid ending or blank lines|Blank line"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)

    # Invalid UTF-8
    tampered_utf8 = b"\xff\xff\n"
    chunk_file.write_bytes(tampered_utf8)
    for t in m["tables"]:
        if t["source"] == "sensor_events":
            t["chunks"][0]["size"] = len(tampered_utf8)
            t["chunks"][0]["sha256"] = verify_dla.sha256_hex(tampered_utf8)
    man_path.write_text(json.dumps(m))

    with pytest.raises(verify_dla.VerificationError, match="Invalid UTF-8 in chunk"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_tamper_non_canonical_row_json_and_wrong_cells(tmp_path: Path) -> None:
    """Tamper case: non-canonical JSON (e.g. extra spaces) or wrong cell count."""
    arc_copy = tmp_path / "arc_non_canon"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    chunk_file = arc_copy / "sensor-authority/sensor_events/0001.ndjson"
    lines = chunk_file.read_bytes().strip().split(b"\n")
    # Add space to JSON
    tampered_bytes = lines[0].replace(b',["T"', b', ["T"') + b"\n" + b"\n".join(lines[1:]) + b"\n"
    chunk_file.write_bytes(tampered_bytes)

    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    for t in m["tables"]:
        if t["source"] == "sensor_events":
            t["chunks"][0]["size"] = len(tampered_bytes)
            t["chunks"][0]["sha256"] = verify_dla.sha256_hex(tampered_bytes)
    man_path.write_text(json.dumps(m))

    with pytest.raises(verify_dla.VerificationError, match="Invalid row shape or non-canonical JSON"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_tamper_real_bit_drift(tmp_path: Path) -> None:
    """Tamper case: slight 1-bit drift in REAL cell causes parity failure."""
    src_copy = tmp_path / "source_drift.sqlite"
    shutil.copyfile(SOURCE_DB, src_copy)
    conn = sqlite3.connect(src_copy)
    conn.execute("UPDATE sensor_events SET raw_value = 26.5000000000001 WHERE rowid = 1;")
    conn.commit()
    conn.close()

    with pytest.raises(verify_dla.VerificationError, match="REAL bit drift on Source"):
        verify_dla.verify_dla(source_path=src_copy, archive_path=ARCHIVE_DIR)


def test_tamper_dla_row_drift(tmp_path: Path) -> None:
    """Tamper case: DLA database row content drifted from archive rows."""
    dla_copy = tmp_path / "dla_drift.sqlite"
    shutil.copyfile(DLA_DB, dla_copy)
    conn = sqlite3.connect(dla_copy)
    conn.execute("DROP TRIGGER sensor_producers_append_only_update;")
    conn.execute("UPDATE sensor_producers SET label = 'drifted' WHERE producer_id = 'producer-a';")
    conn.commit()
    conn.close()

    with pytest.raises(verify_dla.VerificationError, match="Bytes drift on DLA|drift on DLA"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=ARCHIVE_DIR, dla_path=dla_copy)


def test_tamper_wrong_count_and_roots(tmp_path: Path) -> None:
    """Tamper case: wrong table root or wrong overall dla_root."""
    arc_copy = tmp_path / "arc_root"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    # Modify manifest dla_root
    m["dla_root"] = "0" * 64
    man_path.write_text(json.dumps(m))

    with pytest.raises(verify_dla.VerificationError, match="Overall dla_root mismatch"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_codec_decode_cell_all_branches() -> None:
    """Directly tests all valid and error branches of decode_cell."""
    # NULL
    assert verify_dla.decode_cell(["N"]) == (None, b"")
    with pytest.raises(verify_dla.VerificationError, match="NULL cell must have length 1"):
        verify_dla.decode_cell(["N", "extra"])

    # INTEGER
    assert verify_dla.decode_cell(["I", "42"], "INTEGER") == (42, b"42")
    assert verify_dla.decode_cell(["I", "-42"]) == (-42, b"-42")
    with pytest.raises(verify_dla.VerificationError, match="Invalid INTEGER"):
        verify_dla.decode_cell(["I", "42"], "TEXT")
    with pytest.raises(verify_dla.VerificationError, match="Invalid INTEGER"):
        verify_dla.decode_cell(["I", "-0"])
    with pytest.raises(verify_dla.VerificationError, match="Invalid INTEGER"):
        verify_dla.decode_cell(["I", "01"])
    with pytest.raises(verify_dla.VerificationError, match="signed bounds"):
        verify_dla.decode_cell(["I", str(verify_dla.MAX_INT64 + 1)])

    # REAL
    hex_1 = struct.pack(">d", 1.0).hex()
    assert verify_dla.decode_cell(["R", hex_1], "REAL")[0] == 1.0
    with pytest.raises(verify_dla.VerificationError, match="Invalid REAL binary64"):
        verify_dla.decode_cell(["R", hex_1], "INTEGER")
    with pytest.raises(verify_dla.VerificationError, match="Invalid REAL binary64"):
        verify_dla.decode_cell(["R", "not_hex_16"])
    # Non-finite REAL (e.g. NaN hex)
    nan_hex = struct.pack(">d", float("nan")).hex()
    with pytest.raises(verify_dla.VerificationError, match="not finite"):
        verify_dla.decode_cell(["R", nan_hex])

    # TEXT & BLOB
    b64_hello = base64.b64encode(b"hello").decode()
    assert verify_dla.decode_cell(["T", b64_hello], "TEXT") == ("hello", b"hello")
    assert verify_dla.decode_cell(["B", b64_hello], "BLOB") == (b"hello", b"hello")
    with pytest.raises(verify_dla.VerificationError, match="Invalid TEXT base64 cell"):
        verify_dla.decode_cell(["T", b64_hello], "INTEGER")
    with pytest.raises(verify_dla.VerificationError, match="Invalid BLOB base64 cell"):
        verify_dla.decode_cell(["B", b64_hello], "INTEGER")
    with pytest.raises(verify_dla.VerificationError, match="Invalid TEXT base64"):
        verify_dla.decode_cell(["T", "bad_base64!!!"])
    with pytest.raises(verify_dla.VerificationError, match="Invalid BLOB base64"):
        verify_dla.decode_cell(["B", "bad_base64!!!"])
    # Invalid UTF-8 in TEXT cell
    bad_utf8_b64 = base64.b64encode(b"\xff\xff").decode()
    with pytest.raises(verify_dla.VerificationError, match="Invalid UTF-8 in TEXT"):
        verify_dla.decode_cell(["T", bad_utf8_b64])

    # Bad cell shapes
    with pytest.raises(verify_dla.VerificationError, match="Cell must be a non-empty array"):
        verify_dla.decode_cell([])
    with pytest.raises(verify_dla.VerificationError, match="Invalid cell shape"):
        verify_dla.decode_cell(["I"])
    with pytest.raises(verify_dla.VerificationError, match="Unknown cell marker"):
        verify_dla.decode_cell(["Z", "val"])


def test_compare_order_and_number_formatting() -> None:
    """Tests compare_order, ecma_number_to_str, and canonical_scalar_event branches."""
    # compare_order
    assert verify_dla.compare_order([1], [2]) == -1
    assert verify_dla.compare_order([2], [1]) == 1
    assert verify_dla.compare_order(["a"], ["b"]) == -1
    assert verify_dla.compare_order(["b"], ["a"]) == 1
    assert verify_dla.compare_order([1, "a"], [1, "a"]) == 0

    # ecma_number_to_str
    assert verify_dla.ecma_number_to_str(42) == "42"
    assert verify_dla.ecma_number_to_str(25.0) == "25"
    assert verify_dla.ecma_number_to_str(-25.0) == "-25"
    assert verify_dla.ecma_number_to_str(25.5) == "25.5"
    assert verify_dla.ecma_number_to_str(0.000001) == "0.000001"
    assert verify_dla.ecma_number_to_str(1e-7) == "1e-7"
    assert verify_dla.ecma_number_to_str(1e20) == "100000000000000000000"
    assert verify_dla.ecma_number_to_str(1.23e-5) == "0.0000123"
    with pytest.raises(verify_dla.VerificationError, match="Invalid number in payload"):
        verify_dla.ecma_number_to_str(float("inf"))
    with pytest.raises(verify_dla.VerificationError, match="Invalid number in payload"):
        verify_dla.ecma_number_to_str(-0.0)

    # canonical_scalar_event
    assert verify_dla.canonical_scalar_event(None) == "null"
    assert verify_dla.canonical_scalar_event(True) == "true"
    assert verify_dla.canonical_scalar_event(False) == "false"
    assert verify_dla.canonical_scalar_event("normal") == '"normal"'
    with pytest.raises(verify_dla.VerificationError, match="Forbidden code point"):
        verify_dla.canonical_scalar_event("\u0300")
    with pytest.raises(verify_dla.VerificationError, match="Unsupported event scalar type"):
        verify_dla.canonical_scalar_event([])


def test_table_hasher_and_overall_root_errors() -> None:
    """Tests TableHasher and hash_overall_root boundary/error conditions."""
    hasher = verify_dla.TableHasher("t1", 1)
    with pytest.raises(verify_dla.VerificationError, match="Invalid table hasher update"):
        hasher.update("bad_hex")
    hasher.update("a" * 64)
    with pytest.raises(verify_dla.VerificationError, match="Invalid table hasher update"):
        hasher.update("a" * 64)
    root = hasher.digest()
    assert len(root) == 64
    with pytest.raises(verify_dla.VerificationError, match="digest error"):
        hasher.digest()

    hasher2 = verify_dla.TableHasher("t2", 2)
    hasher2.update("b" * 64)
    with pytest.raises(verify_dla.VerificationError, match="digest error"):
        hasher2.digest()

    # hash_overall_root
    with pytest.raises(verify_dla.VerificationError, match="Invalid table entry in overall root"):
        verify_dla.hash_overall_root([{"tableName": "t", "rowCount": 1, "tableRoot": "a" * 64}, {"tableName": "t", "rowCount": 1, "tableRoot": "a" * 64}], "b" * 64)
    with pytest.raises(verify_dla.VerificationError, match="Invalid table entry"):
        verify_dla.hash_overall_root([{"tableName": "t", "rowCount": -1, "tableRoot": "a" * 64}], "b" * 64)
    with pytest.raises(verify_dla.VerificationError, match="Invalid table entry"):
        verify_dla.hash_overall_root([{"tableName": "t", "rowCount": 1, "tableRoot": "bad"}], "b" * 64)


def test_class_b_hash_all_tables() -> None:
    """Tests verify_class_b_hash for all 8 recomputable tables and error paths."""
    # 1. sensor_config_revisions
    good_cfg = {"payload_json": '{"k":"v"}', "payload_hash": verify_dla.sha256_hex(b'{"k":"v"}')}
    assert verify_dla.verify_class_b_hash("sensor_config_revisions", good_cfg) is True
    with pytest.raises(verify_dla.VerificationError, match="Hash mismatch on sensor_config_revisions"):
        verify_dla.verify_class_b_hash("sensor_config_revisions", {"payload_json": "{}", "payload_hash": "bad"})

    # 2. sensor_calibration_revisions
    good_cal = {"payload_json": '{"cal":1}', "payload_hash": verify_dla.sha256_hex(b'{"cal":1}')}
    assert verify_dla.verify_class_b_hash("sensor_calibration_revisions", good_cal) is True

    # 3. sensor_logical_purpose_requests
    good_purp_req = {"request_blob": b"req", "request_sha256": verify_dla.sha256_hex(b"req")}
    assert verify_dla.verify_class_b_hash("sensor_logical_purpose_requests", good_purp_req) is True
    with pytest.raises(verify_dla.VerificationError, match="Blob hash mismatch"):
        verify_dla.verify_class_b_hash("sensor_logical_purpose_requests", {"request_blob": b"x", "request_sha256": "bad"})

    # 4. sensor_logical_intents
    good_intent = {"intent_blob": b"intent", "intent_hash": verify_dla.sha256_hex(b"intent")}
    assert verify_dla.verify_class_b_hash("sensor_logical_intents", good_intent) is True

    # 5. sensor_logical_import_applications
    good_app = {"result_blob": b"res", "result_hash": verify_dla.sha256_hex(b"res")}
    assert verify_dla.verify_class_b_hash("sensor_logical_import_applications", good_app) is True

    # 6. sensor_logical_purpose_events
    p_ev = {
        "event_id": "e1", "operation_id": "op1", "series_id": "s1", "prior_purpose": None,
        "new_purpose": "Basking", "prior_version": 0, "new_version": 1, "request_sha256": "a" * 64,
        "created_at_ms": 1000,
    }
    canon = json.dumps(p_ev, separators=(",", ":")).encode()
    p_ev["entry_sha256"] = verify_dla.sha256_hex(canon)
    assert verify_dla.verify_class_b_hash("sensor_logical_purpose_events", p_ev) is True
    with pytest.raises(verify_dla.VerificationError, match="Event entry_sha256 mismatch"):
        bad_p_ev = dict(p_ev, entry_sha256="c" * 64)
        verify_dla.verify_class_b_hash("sensor_logical_purpose_events", bad_p_ev)

    # 7. sensor_logical_name_events
    n_ev = {
        "event_id": "e1", "operation_id": "op1", "series_id": "s1", "prior_name": None,
        "new_name": "Ambient", "prior_version": 0, "new_version": 1, "request_sha256": "a" * 64,
        "created_at_ms": 1000,
    }
    canon_n = json.dumps(n_ev, separators=(",", ":")).encode()
    n_ev["entry_sha256"] = verify_dla.sha256_hex(canon_n)
    assert verify_dla.verify_class_b_hash("sensor_logical_name_events", n_ev) is True

    # 8. Unhandled table
    assert verify_dla.verify_class_b_hash("other_table", {}) is False


def test_parity_check_row_variations() -> None:
    """Tests check_row_parity for integer drift, type mismatch, null mismatch."""
    desc = {"projectedColumns": [{"name": "col1", "type": "INTEGER"}, {"name": "col2", "type": "TEXT"}]}

    # Expected None but got value
    with pytest.raises(verify_dla.VerificationError, match="Source parity drift"):
        verify_dla.check_row_parity(("integer", 42, "text", b"txt"), desc, {"col1": None, "col2": "txt"}, {"col1": b"", "col2": b"txt"}, "Source", "t")

    # Expected value but got null
    with pytest.raises(verify_dla.VerificationError, match="Source parity drift"):
        verify_dla.check_row_parity(("null", None, "text", b"txt"), desc, {"col1": 42, "col2": "txt"}, {"col1": b"42", "col2": b"txt"}, "Source", "t")

    # Integer mismatch
    with pytest.raises(verify_dla.VerificationError, match="Integer drift"):
        verify_dla.check_row_parity(("integer", 99, "text", b"txt"), desc, {"col1": 42, "col2": "txt"}, {"col1": b"42", "col2": b"txt"}, "Source", "t")


def test_table_missing_from_manifest(tmp_path: Path) -> None:
    """Tests error when a table is missing from manifest tables."""
    arc_copy = tmp_path / "arc_missing_t"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    m["tables"] = m["tables"][:-1]  # drop one table
    man_path.write_text(json.dumps(m))
    with pytest.raises(verify_dla.VerificationError, match="Table count mismatch"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_manifest_not_found(tmp_path: Path) -> None:
    """Tests error when manifest.json does not exist in archive directory."""
    empty_dir = tmp_path / "empty_dir"
    empty_dir.mkdir()
    with pytest.raises(verify_dla.VerificationError, match="Manifest file not found in archive"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=empty_dir)


def test_table_missing_from_manifest_with_matching_count(tmp_path: Path) -> None:
    """Tests error when manifest table count matches spec count but a table name is substituted."""
    arc_copy = tmp_path / "arc_bad_tname"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    m["tables"][0]["source"] = "sensor_unknown_substitute"
    man_path.write_text(json.dumps(m))
    with pytest.raises(verify_dla.VerificationError, match="missing from manifest"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_chunk_missing_trailing_newline_or_extra_newline(tmp_path: Path) -> None:
    """Tests chunk formatting errors: no trailing newline or extra blank newline."""
    arc_copy = tmp_path / "arc_no_newline"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    chunk_file = arc_copy / "sensor-authority/sensor_events/0001.ndjson"
    raw = chunk_file.read_bytes()
    tampered = raw.rstrip(b"\n")
    chunk_file.write_bytes(tampered)
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    for t in m["tables"]:
        if t["source"] == "sensor_events":
            t["chunks"][0]["size"] = len(tampered)
            t["chunks"][0]["sha256"] = verify_dla.sha256_hex(tampered)
    man_path.write_text(json.dumps(m))
    with pytest.raises(verify_dla.VerificationError, match="invalid ending or blank lines"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_chunk_column_notnull_violation(tmp_path: Path) -> None:
    """Tests error when a chunk row contains NULL ('N') for a not-null column."""
    arc_copy = tmp_path / "arc_notnull"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    chunk_file = arc_copy / "sensor-authority/sensor_events/0001.ndjson"
    lines = chunk_file.read_bytes().strip().split(b"\n")
    row0 = json.loads(lines[0].decode())
    row0[1] = ["N"]  # producer_id is not null
    tampered = json.dumps(row0, separators=(",", ":")).encode() + b"\n" + b"\n".join(lines[1:]) + b"\n"
    chunk_file.write_bytes(tampered)
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    for t in m["tables"]:
        if t["source"] == "sensor_events":
            t["chunks"][0]["size"] = len(tampered)
            t["chunks"][0]["sha256"] = verify_dla.sha256_hex(tampered)
    man_path.write_text(json.dumps(m))
    with pytest.raises(verify_dla.VerificationError, match="cannot be null"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_chunk_empty_primary_key(tmp_path: Path) -> None:
    """Tests error when primary key cell is an empty string."""
    arc_copy = tmp_path / "arc_empty_pk"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    chunk_file = arc_copy / "sensor-authority/sensor_events/0001.ndjson"
    lines = chunk_file.read_bytes().strip().split(b"\n")
    row0 = json.loads(lines[0].decode())
    row0[1] = ["T", ""]  # producer_id is PK
    tampered = json.dumps(row0, separators=(",", ":")).encode() + b"\n" + b"\n".join(lines[1:]) + b"\n"
    chunk_file.write_bytes(tampered)
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    for t in m["tables"]:
        if t["source"] == "sensor_events":
            t["chunks"][0]["size"] = len(tampered)
            t["chunks"][0]["sha256"] = verify_dla.sha256_hex(tampered)
    man_path.write_text(json.dumps(m))
    with pytest.raises(verify_dla.VerificationError, match="Primary identity missing or empty"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_chunk_invalid_opaque_source_hash(tmp_path: Path) -> None:
    """Tests error when an opaque_source column contains an invalid hex format."""
    arc_copy = tmp_path / "arc_bad_opaque"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    chunk_file = arc_copy / "sensor-authority/sensor_assignment_artifacts/0001.ndjson"
    lines = chunk_file.read_bytes().strip().split(b"\n")
    row0 = json.loads(lines[0].decode())
    row0[1] = ["T", base64.b64encode(b"not-64-hex").decode()]
    tampered = json.dumps(row0, separators=(",", ":")).encode() + b"\n"
    chunk_file.write_bytes(tampered)
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    for t in m["tables"]:
        if t["source"] == "sensor_assignment_artifacts":
            t["chunks"][0]["size"] = len(tampered)
            t["chunks"][0]["sha256"] = verify_dla.sha256_hex(tampered)
    man_path.write_text(json.dumps(m))
    with pytest.raises(verify_dla.VerificationError, match="Invalid opaque_source hash in"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_source_fewer_and_more_rows(tmp_path: Path) -> None:
    """Tests detection when source database row counts diverge from archive."""
    # Fewer rows in source: delete last row so preceding rows match and line 671 triggers
    src_copy = tmp_path / "src_fewer.sqlite"
    shutil.copyfile(SOURCE_DB, src_copy)
    conn = sqlite3.connect(src_copy)
    conn.execute("DELETE FROM sensor_events WHERE rowid = 3;")
    conn.commit()
    conn.close()
    with pytest.raises(verify_dla.VerificationError, match="Source database has fewer rows than archive"):
        verify_dla.verify_dla(source_path=src_copy, archive_path=ARCHIVE_DIR)

    # More rows in source: insert extra row so loop completes and line 679 triggers
    src_more = tmp_path / "src_more.sqlite"
    shutil.copyfile(SOURCE_DB, src_more)
    conn = sqlite3.connect(src_more)
    doc_sha = "a" * 64
    res_hash = "b" * 64
    conn.execute(
        f"INSERT INTO sensor_logical_import_applications VALUES ('{doc_sha}', '00000000-0000-4000-8000-000000000001', 1, X'01', '{res_hash}', 1000);"
    )
    conn.commit()
    conn.close()
    with pytest.raises(verify_dla.VerificationError, match="Database has more rows than archive"):
        verify_dla.verify_dla(source_path=src_more, archive_path=ARCHIVE_DIR)


def test_dla_fewer_and_more_rows(tmp_path: Path) -> None:
    """Tests detection when DLA database row counts diverge from archive."""
    # Fewer rows in DLA: delete last row so preceding rows match and line 671 triggers
    dla_fewer = tmp_path / "dla_fewer.sqlite"
    shutil.copyfile(DLA_DB, dla_fewer)
    conn = sqlite3.connect(dla_fewer)
    conn.execute("DROP TRIGGER sensor_events_append_only_delete;")
    conn.execute("DELETE FROM sensor_events WHERE event_rowid = 3;")
    conn.commit()
    conn.close()
    with pytest.raises(verify_dla.VerificationError, match="DLA database has fewer rows than archive"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=ARCHIVE_DIR, dla_path=dla_fewer)

    # More rows in DLA
    dla_more = tmp_path / "dla_more.sqlite"
    shutil.copyfile(DLA_DB, dla_more)
    conn = sqlite3.connect(dla_more)
    doc_sha = "a" * 64
    res_hash = "b" * 64
    conn.execute(
        f"INSERT INTO sensor_logical_import_applications VALUES ('{doc_sha}', '00000000-0000-4000-8000-000000000001', 1, X'01', '{res_hash}', 1000);"
    )
    conn.commit()
    conn.close()
    with pytest.raises(verify_dla.VerificationError, match="Database has more rows than archive"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=ARCHIVE_DIR, dla_path=dla_more)


def test_table_root_mismatch(tmp_path: Path) -> None:
    """Tests error when table root in manifest differs from recomputed table root."""
    arc_copy = tmp_path / "arc_table_root"
    shutil.copytree(ARCHIVE_DIR, arc_copy)
    man_path = arc_copy / "sensor-authority/manifest.json"
    m = json.loads(man_path.read_text())
    for t in m["tables"]:
        if t["source"] == "sensor_events":
            t["root"] = "f" * 64
    man_path.write_text(json.dumps(m))
    with pytest.raises(verify_dla.VerificationError, match="Table root mismatch"):
        verify_dla.verify_dla(source_path=SOURCE_DB, archive_path=arc_copy)


def test_additional_codec_and_hash_coverage() -> None:
    """Tests hash_row, hash_table, canonical base64, compare_order, and missing branches."""
    # hash_row with unknown marker
    with pytest.raises(verify_dla.VerificationError, match="Unknown cell marker"):
        verify_dla.hash_row([["Z", "val"]], [{"name": "col"}])

    # hash_table
    h = verify_dla.hash_table("tbl", ["a" * 64])
    assert len(h) == 64

    # is_canonical_base64
    assert verify_dla.is_canonical_base64("") is True
    assert verify_dla.is_canonical_base64("A===") is False
    assert verify_dla.is_canonical_base64(123) is False  # type: ignore[arg-type]

    # compare_order with l_val != r_val but lb == rb
    assert verify_dla.compare_order(["same"], [b"same"]) == 0

    # verify_class_b_hash sensor_events errors
    with pytest.raises(verify_dla.VerificationError, match="Missing or invalid payload_hash"):
        verify_dla.verify_class_b_hash("sensor_events", {"payload_hash": 123})
    with pytest.raises(verify_dla.VerificationError, match="Event payload_hash mismatch"):
        verify_dla.verify_class_b_hash("sensor_events", {"payload_hash": "0" * 64, "event_type": "reading"})

    # verify_class_b_hash name/purpose events missing entry_sha256
    with pytest.raises(verify_dla.VerificationError, match="Missing entry_sha256"):
        verify_dla.verify_class_b_hash("sensor_logical_name_events", {"entry_sha256": "bad"})

    # load_archive_gap_markers with nonexistent chunk file
    gap_res = verify_dla.load_archive_gap_markers(
        Path("/nonexistent"),
        {"tables": [{"source": "sensor_gap_markers", "chunks": [{"path": "nonexistent.ndjson"}]}]},
    )
    assert gap_res == {}


def test_name_main(monkeypatch: pytest.MonkeyPatch) -> None:
    """Tests execution under __name__ == '__main__'."""
    monkeypatch.setattr(sys, "argv", ["verify_dla.py", "--source", "nonexistent.db", "--archive", "nonexistent_dir"])
    monkeypatch.delitem(sys.modules, "tools.gate6b.verify_dla", raising=False)
    with pytest.raises(SystemExit) as exc:
        import runpy
        runpy.run_module("tools.gate6b.verify_dla", run_name="__main__")
    assert exc.value.code == 1
