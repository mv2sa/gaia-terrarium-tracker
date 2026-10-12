#!/usr/bin/env python3
"""Independent Gate 6b Dormant Logical Authority (DLA) Verifier.

Verifies parity across:
  Source V10 SQLite -> archive directory (NDJSON chunks + companion) -> restored DLA SQLite.
Python standard library only. Zero Node runtime or serialization code shared or invoked.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
import struct
import sys
from typing import Any

GOLDEN_SPEC_DATA_SHA256 = "b3dbbb1ce265d21dc80d06bf40860cfeda5fe57fdbca782b428ea172a50927f4"
DLA_APPLICATION_ID, DLA_USER_VERSION, SOURCE_USER_VERSION = 0x47444C41, 1, 10
MAX_ENTRIES, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES = 5000, 50 * 1024 * 1024, 512 * 1024 * 1024
ROW_DOMAIN, TABLE_DOMAIN, ROOT_DOMAIN = (
    b"GAIA_DLA_ROW_V1",
    b"GAIA_DLA_TABLE_V1",
    b"GAIA_DLA_ROOT_V1",
)
MIN_INT64, MAX_INT64 = -9223372036854775808, 9223372036854775807

DECIMAL_REGEX, HEX16_REGEX, HEX64_REGEX = (
    re.compile(r"^-?(0|[1-9][0-9]*)$"),
    re.compile(r"^[0-9a-f]{16}$"),
    re.compile(r"^[0-9a-f]{64}$"),
)
BASE64_REGEX = re.compile(r"^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)?$")
UUID_REGEX = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
ISO_TIME_REGEX, TERRARIUM_ID_REGEX = (
    re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$"),
    re.compile(r"^[a-z0-9_-]{1,64}$"),
)
SEMVER_REGEX = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$"
)
EVENT_KEYS = "version event_type producer_id generation_id sequence terrarium_id label config_revision_id calibration_revision_id observed_at_utc original_timestamp source_timezone raw_value raw_unit calibrated_value calibrated_unit heater_state heater_reason gap_range_end gap_reason".split()


class VerificationError(Exception):
    """Raised when any verification invariant or parity check fails."""


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def update_framed(h: Any, marker: str, data: bytes) -> None:
    h.update(marker.encode("ascii") + struct.pack(">Q", len(data)) + data)


def hash_row(cells: list[list[str]], col_defs: list[dict[str, Any]]) -> str:
    h = hashlib.sha256()
    update_framed(h, "D", ROW_DOMAIN)
    for cell, col in zip(cells, col_defs):
        update_framed(h, "K", col["name"].encode("utf-8"))
        m = cell[0]
        if m == "N":
            update_framed(h, "N", b"")
        elif m == "I":
            update_framed(h, "I", cell[1].encode("utf-8"))
        elif m == "R":
            update_framed(h, "R", bytes.fromhex(cell[1]))
        elif m in ("T", "B"):
            update_framed(h, m, base64.b64decode(cell[1], validate=True))
        else:
            raise VerificationError(f"Unknown cell marker: {m}")
    return h.hexdigest()


class TableHasher:
    def __init__(self, table_name: str, expected_count: int) -> None:
        self.table_name = table_name
        self.expected_count = expected_count
        self.seen_count = 0
        self.finalized = False
        self.h = hashlib.sha256()
        update_framed(self.h, "D", TABLE_DOMAIN)
        update_framed(self.h, "M", table_name.encode("utf-8"))
        update_framed(self.h, "C", struct.pack(">Q", expected_count))

    def update(self, row_hash: str) -> None:
        if (
            self.finalized
            or not HEX64_REGEX.match(row_hash)
            or self.seen_count >= self.expected_count
        ):
            raise VerificationError(f"Invalid table hasher update on {self.table_name}")
        self.seen_count += 1
        update_framed(self.h, "H", bytes.fromhex(row_hash))

    def digest(self) -> str:
        if self.finalized or self.seen_count != self.expected_count:
            raise VerificationError(f"TableHasher {self.table_name} digest error")
        self.finalized = True
        return self.h.hexdigest()


def hash_table(table_name: str, row_hashes: list[str]) -> str:
    hasher = TableHasher(table_name, len(row_hashes))
    for r in row_hashes:
        hasher.update(r)
    return hasher.digest()


def hash_overall_root(tables: list[dict[str, Any]], spec_sha256: str) -> str:
    sorted_tables, seen = sorted(tables, key=lambda t: t["tableName"].encode("utf-8")), set()
    for t in sorted_tables:
        n = t["tableName"]
        if (
            n in seen
            or not (0 <= t["rowCount"] <= 0xFFFFFFFFFFFFFFFF)
            or not HEX64_REGEX.match(t["tableRoot"])
        ):
            raise VerificationError(f"Invalid table entry in overall root: {n}")
        seen.add(n)
    h = hashlib.sha256()
    update_framed(h, "D", ROOT_DOMAIN)
    update_framed(h, "S", bytes.fromhex(spec_sha256))
    update_framed(h, "C", struct.pack(">Q", len(sorted_tables)))
    for t in sorted_tables:
        update_framed(h, "M", t["tableName"].encode("utf-8"))
        update_framed(h, "C", struct.pack(">Q", t["rowCount"]))
        update_framed(h, "H", bytes.fromhex(t["tableRoot"]))
    return h.hexdigest()


def is_canonical_base64(s: str) -> bool:
    if not isinstance(s, str) or (s != "" and not BASE64_REGEX.match(s)):
        return False
    if s == "":
        return True
    return base64.b64encode(base64.b64decode(s, validate=True)).decode("ascii") == s


def decode_cell(cell: list[Any], expected_type: str | None = None) -> tuple[Any, bytes]:
    if not isinstance(cell, list) or len(cell) < 1:
        raise VerificationError("Cell must be a non-empty array")
    if cell[0] == "N":
        if len(cell) != 1:
            raise VerificationError("NULL cell must have length 1")
        return None, b""
    if len(cell) != 2 or not isinstance(cell[1], str):
        raise VerificationError(f"Invalid cell shape for marker {cell[0]}")
    val_str, norm_type = cell[1], (expected_type.upper() if expected_type else None)
    if cell[0] == "I":
        if (
            (norm_type and norm_type != "INTEGER")
            or not DECIMAL_REGEX.match(val_str)
            or val_str == "-0"
        ):
            raise VerificationError(f"Invalid INTEGER cell: {val_str}")
        val = int(val_str)
        if not (MIN_INT64 <= val <= MAX_INT64):
            raise VerificationError(f"Integer out of 64-bit signed bounds: {val_str}")
        return val, val_str.encode("utf-8")
    if cell[0] == "R":
        if (norm_type and norm_type != "REAL") or not HEX16_REGEX.match(val_str):
            raise VerificationError(f"Invalid REAL binary64 hex: {val_str}")
        val = struct.unpack(">d", bytes.fromhex(val_str))[0]
        if not math.isfinite(val):
            raise VerificationError(f"Decoded REAL is not finite: {val}")
        return val, bytes.fromhex(val_str)
    if cell[0] in ("T", "B"):
        exp_m = "TEXT" if cell[0] == "T" else "BLOB"
        if (norm_type and norm_type != exp_m) or not is_canonical_base64(val_str):
            raise VerificationError(f"Invalid {exp_m} base64 cell: {val_str}")
        raw = base64.b64decode(val_str, validate=True)
        if cell[0] == "T":
            try:
                return raw.decode("utf-8"), raw
            except UnicodeDecodeError as err:
                raise VerificationError(f"Invalid UTF-8 in TEXT cell: {err}") from err
        return raw, raw
    raise VerificationError(f"Unknown cell marker: {cell[0]}")


def compare_order(left: list[Any], right: list[Any]) -> int:
    for l_val, r_val in zip(left, right):
        if l_val != r_val:
            if isinstance(l_val, int) and isinstance(r_val, int):
                return -1 if l_val < r_val else 1
            lb = l_val if isinstance(l_val, bytes) else str(l_val).encode("utf-8")
            rb = r_val if isinstance(r_val, bytes) else str(r_val).encode("utf-8")
            if lb != rb:
                return -1 if lb < rb else 1
    return 0


def ecma_number_to_str(val: float | int) -> str:
    if isinstance(val, int):
        return str(val)
    if not math.isfinite(val) or (math.copysign(1.0, val) < 0 and val == 0.0):
        raise VerificationError(f"Invalid number in payload: {val}")
    if val.is_integer():
        return str(int(val))
    s = repr(val)
    neg, s_abs = s.startswith("-"), s.lstrip("-")
    if "e" in s_abs:
        mant, exp_str = s_abs.split("e")
        exp, digits = int(exp_str), mant.replace(".", "")
        first_exp = exp + (mant.find(".") - 1 if "." in mant else 0)
        n, k = first_exp + 1, len(digits)
        if -6 < n <= 0:
            res = "0." + "0" * (-n) + digits
        else:
            e_part = f"e{exp_str[0]}{abs(n - 1)}"
            res = digits + e_part if k == 1 else digits[0] + "." + digits[1:] + e_part
    else:
        res = s_abs
    return f"-{res}" if neg else res


def is_combining(cp: int) -> bool:
    return any(
        s <= cp <= e
        for s, e in (
            (0x0300, 0x036F),
            (0x1AB0, 0x1AFF),
            (0x1DC0, 0x1DFF),
            (0x20D0, 0x20FF),
            (0xFE00, 0xFE0F),
            (0xFE20, 0xFE2F),
            (0xE0100, 0xE01EF),
        )
    )


def canonical_scalar_event(val: Any) -> str:
    if val is None:
        return "null"
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, (int, float)):
        return ecma_number_to_str(val)
    if isinstance(val, str):
        for ch in val:
            cp = ord(ch)
            if 0xD800 <= cp <= 0xDFFF or is_combining(cp):
                raise VerificationError(f"Forbidden code point: {cp}")
        return json.dumps(val)
    raise VerificationError(f"Unsupported event scalar type: {type(val)}")


def hash_sensor_event_payload(
    row: dict[str, Any], gap_range_end: int | None = None, gap_reason: str | None = None
) -> str:
    parts = [
        f'"{k}":{canonical_scalar_event("sensor-event-payload-v1" if k == "version" else (gap_range_end if k == "gap_range_end" else (gap_reason if k == "gap_reason" else row.get(k))))}'
        for k in EVENT_KEYS
    ]
    return sha256_hex(("{" + ",".join(parts) + "}").encode("utf-8"))


def verify_class_b_hash(
    table_name: str,
    row: dict[str, Any],
    gap_markers: dict[tuple[str, str, int], tuple[int, str]] | None = None,
) -> bool:
    if table_name in ("sensor_config_revisions", "sensor_calibration_revisions"):
        pj, ph = row.get("payload_json"), row.get("payload_hash")
        if not isinstance(pj, str) or not isinstance(ph, str) or sha256_hex(pj.encode()) != ph:
            raise VerificationError(f"Hash mismatch on {table_name}")
        return True
    if table_name == "sensor_events":
        expected = row.get("payload_hash")
        if not isinstance(expected, str) or not HEX64_REGEX.match(expected):
            raise VerificationError("Missing or invalid payload_hash on sensor_events")
        gap = (
            gap_markers.get(
                (row.get("producer_id"), row.get("generation_id"), row.get("sequence")),
                (None, None),
            )
            if (row.get("event_type") == "gap_marker" and gap_markers)
            else (None, None)
        )
        if hash_sensor_event_payload(row, gap[0], gap[1]) != expected:
            raise VerificationError(f"Event payload_hash mismatch: expected {expected}")
        return True
    if table_name in (
        "sensor_logical_purpose_requests",
        "sensor_logical_intents",
        "sensor_logical_import_applications",
    ):
        bk, hk = {
            "sensor_logical_purpose_requests": ("request_blob", "request_sha256"),
            "sensor_logical_intents": ("intent_blob", "intent_hash"),
            "sensor_logical_import_applications": ("result_blob", "result_hash"),
        }[table_name]
        raw, exp = row.get(bk), row.get(hk)
        if not isinstance(raw, bytes) or not isinstance(exp, str) or sha256_hex(raw) != exp:
            raise VerificationError(f"Blob hash mismatch on {table_name}")
        return True
    if table_name in ("sensor_logical_purpose_events", "sensor_logical_name_events"):
        expected = row.get("entry_sha256")
        if not isinstance(expected, str) or not HEX64_REGEX.match(expected):
            raise VerificationError(f"Missing entry_sha256 on {table_name}")
        k1, k2 = (
            ("prior_purpose", "new_purpose")
            if table_name == "sensor_logical_purpose_events"
            else ("prior_name", "new_name")
        )
        p = {
            "event_id": row["event_id"],
            "operation_id": row["operation_id"],
            "series_id": row["series_id"],
            k1: row[k1],
            k2: row[k2],
            "prior_version": row["prior_version"],
            "new_version": row["new_version"],
            "request_sha256": row["request_sha256"],
            "created_at_ms": row["created_at_ms"],
        }
        if sha256_hex(json.dumps(p, separators=(",", ":")).encode()) != expected:
            raise VerificationError(f"Event entry_sha256 mismatch: expected {expected}")
        return True
    return False


def normalize_type_name(type_str: Any) -> str:
    upper = str(type_str or "").upper()
    if "INT" in upper:
        return "INTEGER"
    if any(k in upper for k in ("REAL", "FLOA", "DOUB")):
        return "REAL"
    return "BLOB" if "BLOB" in upper else "TEXT"


def load_and_validate_spec(spec_path: Path) -> tuple[dict[str, Any], str]:
    if not spec_path.is_file():
        raise VerificationError("Spec file not found")
    raw = spec_path.read_bytes()
    if any(b > 127 for b in raw):
        raise VerificationError("Non-ASCII byte in spec.json")
    spec_data = json.loads(raw.decode("ascii"))
    spec_sha = sha256_hex(
        json.dumps(spec_data, sort_keys=True, separators=(",", ":")).encode("utf-8")
    )
    if spec_sha != GOLDEN_SPEC_DATA_SHA256:
        raise VerificationError(
            f"Spec SHA-256 mismatch: expected {GOLDEN_SPEC_DATA_SHA256}, got {spec_sha}"
        )
    return spec_data, spec_sha


def make_col(name: str, ct: str, defn: dict[str, Any] | None = None) -> dict[str, Any]:
    d = defn or {}
    return {
        "name": name,
        "type": ct,
        "action": d.get("action", "codec"),
        "digest_class": d.get("digest_class", "none"),
        "notnull": d.get("notnull", True if not defn else False),
        "pk": d.get("pk", 0),
    }


def build_table_descriptors(spec: dict[str, Any]) -> dict[str, dict[str, Any]]:
    descriptors = {}
    for t_name, t_spec in spec["tables"].items():
        if t_spec.get("action") != "include":
            continue
        dla_table, rowid_col, order_by = (
            t_spec.get("dla_table") or t_name,
            t_spec.get("source_rowid_column"),
            t_spec["orderBy"],
        )
        projected, src_parts, dla_parts = [], [], []
        if rowid_col:
            src_parts += [f"typeof(rowid) AS __typeof_{rowid_col}", f"rowid AS {rowid_col}"]
            dla_parts += [f"typeof({rowid_col}) AS __typeof_{rowid_col}", rowid_col]
            projected.append(make_col(rowid_col, "INTEGER"))
        for col, defn in t_spec["columns"].items():
            if defn.get("action") != "drop":
                ct = defn.get("dla_type") or defn["source_type"]
                cast = f"CAST({col} AS BLOB) AS {col}" if ct == "TEXT" else col
                src_parts += [f"typeof({col}) AS __typeof_{col}", cast]
                dla_parts += [f"typeof({col}) AS __typeof_{col}", cast]
                projected.append(make_col(col, ct, defn))
        order_cols = [
            (rowid_col if p.strip().split()[0] == "rowid" and rowid_col else p.strip().split()[0])
            for p in order_by.split(",")
        ]
        descriptors[t_name] = {
            "tableName": t_name,
            "dlaTable": dla_table,
            "orderBy": order_by,
            "orderColumns": order_cols,
            "sourceRowidColumn": rowid_col,
            "projectedColumns": projected,
            "pkColumns": list(t_spec.get("pk", [])),
            "sourceSelectSql": f"SELECT {', '.join(src_parts)} FROM {t_name} ORDER BY {order_by}",
            "dlaSelectSql": f"SELECT {', '.join(dla_parts)} FROM {dla_table} ORDER BY {re.sub(r'\\browid\\b', rowid_col, order_by) if rowid_col else order_by}",
        }
    return descriptors


def open_ro_db(db_path: Path) -> sqlite3.Connection:
    if not db_path.is_file():
        raise VerificationError("Database file does not exist")
    conn = sqlite3.connect(f"file:{db_path.resolve().as_posix()}?mode=ro", uri=True)
    conn.execute("PRAGMA query_only = ON;")
    return conn


def validate_source_inventory(conn: sqlite3.Connection, spec: dict[str, Any]) -> None:
    cur = conn.cursor()
    if cur.execute("PRAGMA user_version;").fetchone()[0] != SOURCE_USER_VERSION:
        raise VerificationError("Source database user_version mismatch")
    actual = {
        r[0]
        for r in cur.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';"
        ).fetchall()
    }
    if actual != set(spec["tables"].keys()):
        raise VerificationError("Source database tables do not match spec")
    for t, t_spec in spec["tables"].items():
        actual_cols = {
            r[1]: normalize_type_name(r[2])
            for r in cur.execute(f"PRAGMA table_info({t});").fetchall()
        }
        spec_cols = t_spec["columns"]
        if set(actual_cols.keys()) != set(spec_cols.keys()) or any(
            actual_cols[c] != d["source_type"] for c, d in spec_cols.items()
        ):
            raise VerificationError(f"Columns mismatch on {t}")


def validate_dla_header(conn: sqlite3.Connection) -> None:
    cur = conn.cursor()
    if (
        cur.execute("PRAGMA application_id;").fetchone()[0],
        cur.execute("PRAGMA user_version;").fetchone()[0],
    ) != (DLA_APPLICATION_ID, DLA_USER_VERSION):
        raise VerificationError("DLA header mismatch")


def validate_archive_structure_and_quotas(
    archive_dir: Path, manifest: dict[str, Any]
) -> dict[str, Path]:
    ctx, tids = manifest.get("context", {}), manifest.get("context", {}).get("terrariums")
    valid = (
        manifest.get("format") == "gaia-sensor-authority-logical"
        and manifest.get("version") == 1
        and HEX64_REGEX.match(ctx.get("source_fingerprint", ""))
        and UUID_REGEX.match(ctx.get("export_operation_id", ""))
        and ISO_TIME_REGEX.match(ctx.get("snapshot_time", ""))
        and SEMVER_REGEX.match(ctx.get("app_version", ""))
        and ctx.get("unresolved") == 0
        and isinstance(tids, list)
        and all(isinstance(t, str) and TERRARIUM_ID_REGEX.match(t) for t in tids)
    )
    comp = manifest.get("companion", {})
    if (
        not valid
        or comp.get("path") != "sensor-authority/companion-v2.json"
        or not HEX64_REGEX.match(comp.get("sha256", ""))
    ):
        raise VerificationError("Invalid manifest format, context, or companion")
    mb = json.dumps(manifest).encode("utf-8")
    expected: dict[str, dict[str, Any]] = {
        "sensor-authority/companion-v2.json": comp,
        "sensor-authority/manifest.json": {"size": len(mb), "sha256": sha256_hex(mb)},
    }
    for t in manifest.get("tables", []):
        t_name, chunks = t["source"], t.get("chunks", [])
        if (t["rows"] == 0) != (len(chunks) == 0):
            raise VerificationError(
                f"Table {t_name} chunk count inconsistent with rows ({t['rows']})"
            )
        for i, c in enumerate(chunks):
            if (
                c.get("path") != f"sensor-authority/{t_name}/{i + 1:04d}.ndjson"
                or not (1 <= c.get("size", 0) <= MAX_ENTRY_BYTES)
                or not HEX64_REGEX.match(c.get("sha256", ""))
            ):
                raise VerificationError(f"Invalid chunk descriptor in {t_name}: {c}")
            expected[c["path"]] = c

    actual: dict[str, Path] = {
        p.relative_to(archive_dir).as_posix(): p for p in archive_dir.rglob("*") if p.is_file()
    }
    total_bytes = sum(p.stat().st_size for p in actual.values())
    if (
        len(actual) > MAX_ENTRIES
        or total_bytes > MAX_TOTAL_BYTES
        or any(p.stat().st_size > MAX_ENTRY_BYTES for p in actual.values())
        or set(actual.keys()) != set(expected.keys())
    ):
        raise VerificationError("Archive quota or entry mismatch")

    for rel, p in actual.items():
        desc, data = expected[rel], p.read_bytes()
        if rel == "sensor-authority/manifest.json":
            if json.loads(data.decode("utf-8")) != manifest:
                raise VerificationError("Manifest file on disk diverges from loaded manifest")
        elif ("size" in desc and len(data) != desc["size"]) or sha256_hex(data) != desc["sha256"]:
            raise VerificationError(f"File mismatch for {rel}")
    return actual


def load_archive_gap_markers(
    archive_path: Path, manifest: dict[str, Any]
) -> dict[tuple[str, str, int], tuple[int, str]]:
    markers: dict[tuple[str, str, int], tuple[int, str]] = {}
    for t in manifest.get("tables", []):
        if t["source"] == "sensor_gap_markers":
            for c_desc in t.get("chunks", []):
                cf = archive_path / c_desc["path"]
                if cf.is_file():
                    for line in cf.read_bytes().split(b"\n"):
                        if line:
                            c = json.loads(line.decode("utf-8"))
                            markers[
                                (
                                    decode_cell(c[0], "TEXT")[0],
                                    decode_cell(c[1], "TEXT")[0],
                                    decode_cell(c[2], "INTEGER")[0],
                                )
                            ] = (decode_cell(c[3], "INTEGER")[0], decode_cell(c[4], "TEXT")[0])
    return markers


def check_row_parity(
    row: tuple[Any, ...],
    desc: dict[str, Any],
    decoded: dict[str, Any],
    raw_bytes: dict[str, bytes],
    target: str,
    table: str,
) -> None:
    for i, col in enumerate(desc["projectedColumns"]):
        type_val, col_val = row[2 * i], row[2 * i + 1]
        exp, cn, ct = decoded[col["name"]], col["name"], col["type"]
        if exp is None and col_val is not None:
            raise VerificationError(f"{target} parity drift on {table}.{cn}")
        if exp is not None:
            if type_val == "null":
                raise VerificationError(f"{target} parity drift on {table}.{cn}")
            if ct == "REAL" and struct.pack(">d", col_val) != raw_bytes[cn]:
                raise VerificationError(f"REAL bit drift on {target} {table}.{cn}")
            if ct in ("TEXT", "BLOB") and col_val != raw_bytes[cn]:
                raise VerificationError(f"Bytes drift on {target} {table}.{cn}")
            if ct == "INTEGER" and col_val != exp:
                raise VerificationError(f"Integer drift on {target} {table}.{cn}")


def verify_dla(
    source_path: Path,
    archive_path: Path,
    dla_path: Path | None = None,
    spec_path: Path | None = None,
) -> dict[str, Any]:
    if spec_path is None:
        spec_path = (
            Path(__file__).resolve().parent.parent.parent
            / "lib"
            / "sensor-authority-dla"
            / "spec.json"
        )

    spec_data, spec_sha = load_and_validate_spec(spec_path)
    descriptors = build_table_descriptors(spec_data)
    manifest_path = archive_path / "sensor-authority" / "manifest.json"
    if not manifest_path.is_file():
        raise VerificationError("Manifest file not found in archive")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    actual_files, gap_markers = (
        validate_archive_structure_and_quotas(archive_path, manifest),
        load_archive_gap_markers(archive_path, manifest),
    )
    source_conn = open_ro_db(source_path)
    dla_conn = None
    try:
        if dla_path is not None:
            dla_conn = open_ro_db(dla_path)
            validate_dla_header(dla_conn)
        validate_source_inventory(source_conn, spec_data)

        manifest_tables = {t["source"]: t for t in manifest["tables"]}
        if len(manifest_tables) != len(descriptors):
            raise VerificationError(
                f"Table count mismatch: spec has {len(descriptors)}, manifest has {len(manifest_tables)}"
            )

        recomputed_tables: list[dict[str, Any]] = []
        class_a_count = class_b_count = class_c_count = 0
        per_table_reports: dict[str, Any] = {}

        for t_name, desc in descriptors.items():
            if t_name not in manifest_tables:
                raise VerificationError(f"Table {t_name} missing from manifest")
            t_man = manifest_tables[t_name]
            exp_count, exp_root, chunks = t_man["rows"], t_man["root"], t_man.get("chunks", [])
            hasher, prev_key, rows_processed = TableHasher(t_name, exp_count), None, 0
            src_cur = source_conn.cursor()
            src_cur.execute(desc["sourceSelectSql"])
            dla_cur = dla_conn.cursor() if dla_conn is not None else None
            if dla_cur is not None:
                dla_cur.execute(desc["dlaSelectSql"])

            for chunk_desc in chunks:
                raw_bytes = actual_files[chunk_desc["path"]].read_bytes()
                if not raw_bytes.endswith(b"\n") or raw_bytes.endswith(b"\n\n"):
                    raise VerificationError(
                        f"Chunk {chunk_desc['path']} invalid ending or blank lines"
                    )

                for line_bytes in raw_bytes[:-1].split(b"\n"):
                    if len(line_bytes) == 0:
                        raise VerificationError(f"Blank line in {chunk_desc['path']}")
                    try:
                        line_str = line_bytes.decode("utf-8")
                    except UnicodeDecodeError as err:
                        raise VerificationError(f"Invalid UTF-8 in chunk: {err}") from err

                    cells = json.loads(line_str)
                    if (
                        len(cells) != len(desc["projectedColumns"])
                        or json.dumps(cells, separators=(",", ":")) != line_str
                    ):
                        raise VerificationError(
                            f"Invalid row shape or non-canonical JSON in {chunk_desc['path']}"
                        )

                    decoded_row, raw_row_bytes = {}, {}
                    for cell, col in zip(cells, desc["projectedColumns"]):
                        val, raw_b = decode_cell(cell, col["type"])
                        if val is None and col["notnull"]:
                            raise VerificationError(f"Column {col['name']} cannot be null")
                        cn = col["name"]
                        decoded_row[cn], raw_row_bytes[cn] = val, raw_b
                        if col["digest_class"] == "opaque_source" and val is not None:
                            if not isinstance(val, str) or not HEX64_REGEX.match(val):
                                raise VerificationError(
                                    f"Invalid opaque_source hash in {t_name}.{cn}"
                                )
                            class_c_count += 1

                    if any(decoded_row.get(pk) in (None, "") for pk in desc["pkColumns"]):
                        raise VerificationError(f"Primary identity missing or empty on {t_name}")

                    order_key = [decoded_row[k] for k in desc["orderColumns"]]
                    if prev_key is not None and compare_order(prev_key, order_key) >= 0:
                        raise VerificationError(f"Row order inversion or duplicate in {t_name}")
                    prev_key = order_key

                    hasher.update(hash_row(cells, desc["projectedColumns"]))
                    if verify_class_b_hash(t_name, decoded_row, gap_markers):
                        class_b_count += 1

                    targets = (
                        ((src_cur, "Source"), (dla_cur, "DLA"))
                        if dla_cur
                        else (((src_cur, "Source")),)
                    )
                    for cur, target in targets:
                        db_row = cur.fetchone()
                        if db_row is None:
                            raise VerificationError(
                                f"{target} database has fewer rows than archive for {t_name}"
                            )
                        check_row_parity(db_row, desc, decoded_row, raw_row_bytes, target, t_name)

                    rows_processed += 1

            if src_cur.fetchone() is not None or (dla_cur and dla_cur.fetchone() is not None):
                raise VerificationError(f"Database has more rows than archive for table {t_name}")

            computed_table_root = hasher.digest()
            if computed_table_root != exp_root:
                raise VerificationError(f"Table root mismatch on {t_name}: expected {exp_root}")
            class_a_count += 1
            recomputed_tables.append(
                {"tableName": t_name, "rowCount": rows_processed, "tableRoot": computed_table_root}
            )
            per_table_reports[t_name] = {
                "rowCount": rows_processed,
                "tableRoot": computed_table_root,
                "manifestTableRoot": exp_root,
                "chunkCount": len(chunks),
                "parity": True,
            }

        computed_dla_root = hash_overall_root(recomputed_tables, spec_sha)
        if computed_dla_root != manifest["dla_root"]:
            raise VerificationError(f"Overall dla_root mismatch: expected {manifest['dla_root']}")
        class_a_count += 1

    finally:
        source_conn.close()
        if dla_conn is not None:
            dla_conn.close()

    return {
        "status": "PASS",
        "dla_root": computed_dla_root,
        "manifest_dla_root": manifest["dla_root"],
        "spec_data_sha256": spec_sha,
        "overall_parity": True,
        "tables": per_table_reports,
        "classes_summary": {
            "class_a_recomputable_roots": dict(
                verified_count=class_a_count,
                total_tables=len(descriptors),
                overall_root_verified=True,
                status="verified",
            ),
            "class_b_recomputable_content": dict(
                verified_count=class_b_count, failed_count=0, status="verified"
            ),
            "class_c_opaque_references": dict(
                reference_count=class_c_count,
                status="unverified opaque references",
                authenticity_claim="none",
            ),
        },
        "quotas": dict(
            total_entries=len(actual_files),
            max_entries=MAX_ENTRIES,
            total_bytes=sum(f.stat().st_size for f in actual_files.values()),
            max_total_bytes=MAX_TOTAL_BYTES,
            max_entry_bytes_observed=max(
                (f.stat().st_size for f in actual_files.values()), default=0
            ),
            max_entry_bytes_limit=MAX_ENTRY_BYTES,
            within_quotas=True,
        ),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify parity between Source V10, DLA archive, and DLA SQLite."
    )
    for n, req in (("--source", True), ("--archive", True)):
        parser.add_argument(n, required=req, type=Path)
    for n in ("--dla", "--spec"):
        parser.add_argument(n, type=Path, default=None)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    try:
        r = verify_dla(
            source_path=args.source,
            archive_path=args.archive,
            dla_path=args.dla,
            spec_path=args.spec,
        )
        if args.json:
            print(json.dumps(r, indent=2))
        else:
            q, ca, cb, cc = (
                r["quotas"],
                r["classes_summary"]["class_a_recomputable_roots"],
                r["classes_summary"]["class_b_recomputable_content"],
                r["classes_summary"]["class_c_opaque_references"],
            )
            mb = q["max_total_bytes"] // (1024 * 1024)
            print(
                f"{'=' * 60}\nGaia DLA Archive Parity Verifier (Gate 6b)\n{'=' * 60}\n"
                f"Spec SHA-256: {r['spec_data_sha256']} (verified)\nDLA Root:     {r['dla_root']} (verified)\n"
                f"Quotas:       {q['total_entries']} entries, {q['total_bytes']} bytes (<= {q['max_entries']} entries / {mb} MiB)\n"
                f"Digest Classes Summary:\n  Class A: {ca['verified_count']} projection roots verified\n  Class B: {cb['verified_count']} content hashes verified\n"
                f"  Class C: {cc['reference_count']} opaque references ({cc['status']}, authenticity_claim: {cc['authenticity_claim']})\n"
                f"Verified {len(r['tables'])} tables.\nOverall Status: PASS\n{'=' * 60}"
            )
        return 0
    except Exception as err:
        print(
            json.dumps({"status": "FAIL", "error": str(err), "overall_parity": False}, indent=2)
            if args.json
            else f"{'=' * 60}\nGaia DLA Archive Parity Verifier: FAILED\nError: {err}\n{'=' * 60}",
            file=sys.stdout if args.json else sys.stderr,
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
