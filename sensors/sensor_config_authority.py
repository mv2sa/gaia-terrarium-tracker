"""Read-only, fail-closed consumer for Pi server-issued capture authority."""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
from urllib.parse import quote
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any

SOURCE_VALUES = ("pi", "server")
_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_HEX = re.compile(r"^[0-9a-f]+$")
_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class SensorConfigAuthorityError(RuntimeError):
    """A typed configuration-integrity failure."""


class SensorConfigTransientError(SensorConfigAuthorityError):
    """A database read failure for which a previous snapshot may be retained."""


@dataclass(frozen=True)
class EffectiveSensorConfig:
    probes: tuple[MappingProxyType, ...]
    calibration: MappingProxyType
    assignments: tuple[MappingProxyType, ...]

    def map(self) -> list[dict[str, Any]]:
        return [dict(probe) for probe in self.probes]

    def calibration_for(self, terrarium: str, label: str) -> tuple[float, float]:
        return self.calibration.get((terrarium, label), (0.0, 0.0))


def resolve_config_source(value: str | None = None) -> str:
    source = os.environ.get("SENSOR_CONFIG_SOURCE", "pi") if value is None else value
    if source not in SOURCE_VALUES:
        raise SensorConfigAuthorityError("SENSOR_CONFIG_SOURCE must be exactly 'pi' or 'server'.")
    return source


def _decode(raw: str, keys: set[str], name: str) -> dict[str, Any]:
    if not isinstance(raw, str) or len(raw) % 2 or not _HEX.fullmatch(raw):
        raise SensorConfigAuthorityError(f"{name} payload encoding is invalid.")
    try:
        def pairs(items):
            result = {}
            for key, value in items:
                if key in result:
                    raise ValueError("duplicate JSON key")
                result[key] = value
            return result
        obj = json.loads(bytes.fromhex(raw).decode("utf-8"), object_pairs_hook=pairs)
    except (UnicodeError, ValueError, json.JSONDecodeError) as error:
        raise SensorConfigAuthorityError(f"{name} payload is not valid UTF-8 JSON.") from error
    if not isinstance(obj, dict) or set(obj) != keys:
        raise SensorConfigAuthorityError(f"{name} schema is unsupported.")
    return obj


def _check_id(value: Any, name: str) -> None:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise SensorConfigAuthorityError(f"Invalid {name}.")


def _check_revision(value: Any, name: str) -> None:
    _check_id(value, name)


def _check_hash(value: Any, name: str) -> None:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise SensorConfigAuthorityError(f"Invalid {name}.")


def _database_error(error: sqlite3.Error) -> SensorConfigAuthorityError:
    code = getattr(error, "sqlite_errorcode", None)
    transient_codes = {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_CANTOPEN}
    permanent = {getattr(sqlite3, name) for name in
                 ("SQLITE_IOERR_CORRUPTFS", "SQLITE_IOERR_DATA", "SQLITE_IOERR_SHORT_READ",
                  "SQLITE_CORRUPT", "SQLITE_NOTADB") if hasattr(sqlite3, name)}
    if code in permanent:
        return SensorConfigAuthorityError("Sensor authority database integrity check failed.")
    if code == sqlite3.SQLITE_IOERR or (code is not None and (code & 0xff) in transient_codes):
        return SensorConfigTransientError("Sensor authority database is temporarily unavailable.")
    return SensorConfigAuthorityError("Sensor authority database is invalid.")


def _parse(row: sqlite3.Row | tuple[Any, ...]):
    keys = ("terrarium_id", "label", "slot", "producer_id", "generation_id", "fence",
            "config_revision_id", "config_revision_sha256", "calibration_revision_id",
            "calibration_revision_sha256", "config_hex", "calibration_hex")
    values = dict(zip(keys, row))
    if values["slot"] != "active" or not isinstance(values["terrarium_id"], str) or not _SLUG.fullmatch(values["terrarium_id"]):
        raise SensorConfigAuthorityError("Active assignment identity is invalid.")
    if not isinstance(values["label"], str) or not values["label"].strip() or len(values["label"]) > 64:
        raise SensorConfigAuthorityError("Sensor label is invalid.")
    _check_id(values["producer_id"], "producer_id")
    _check_id(values["generation_id"], "generation_id")
    _check_revision(values["config_revision_id"], "config_revision_id")
    _check_revision(values["calibration_revision_id"], "calibration_revision_id")
    _check_hash(values["config_revision_sha256"], "config_revision_sha256")
    _check_hash(values["calibration_revision_sha256"], "calibration_revision_sha256")
    if isinstance(values["fence"], bool) or not isinstance(values["fence"], int) or values["fence"] <= 0:
        raise SensorConfigAuthorityError("Assignment fence is invalid.")
    for field in ("config_hex", "calibration_hex"):
        if not isinstance(values[field], str) or len(values[field]) % 2 or not _HEX.fullmatch(values[field]):
            raise SensorConfigAuthorityError("Assignment payload encoding is invalid.")
    config_bytes, calibration_bytes = bytes.fromhex(values["config_hex"]), bytes.fromhex(values["calibration_hex"])
    if hashlib.sha256(config_bytes).hexdigest() != values["config_revision_sha256"] or hashlib.sha256(calibration_bytes).hexdigest() != values["calibration_revision_sha256"]:
        raise SensorConfigAuthorityError("Assignment payload hash mismatch.")
    config = _decode(values["config_hex"], {"channel", "terrarium", "label"}, "config")
    calibration = _decode(values["calibration_hex"], {"temp_offset_c", "humidity_offset_pct"}, "calibration")
    channel = config["channel"]
    if isinstance(channel, bool) or not isinstance(channel, int) or not 0 <= channel <= 7:
        raise SensorConfigAuthorityError("Config channel is invalid.")
    if (not isinstance(config["terrarium"], str) or not _SLUG.fullmatch(config["terrarium"])
            or not isinstance(config["label"], str) or not config["label"].strip()
            or len(config["label"] ) > 64):
        raise SensorConfigAuthorityError("Config scope is invalid.")
    if config["terrarium"] != values["terrarium_id"] or config["label"] != values["label"]:
        raise SensorConfigAuthorityError("Config does not match assignment scope.")
    offsets = []
    for field in ("temp_offset_c", "humidity_offset_pct"):
        value = calibration[field]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise SensorConfigAuthorityError("Calibration contains an invalid number.")
        try:
            converted = float(value)
        except (OverflowError, ValueError) as error:
            raise SensorConfigAuthorityError("Calibration contains an invalid number.") from error
        if not math.isfinite(converted):
            raise SensorConfigAuthorityError("Calibration contains a non-finite value.")
        offsets.append(converted)
    assignment = MappingProxyType(values)
    probe = MappingProxyType({"channel": channel, "terrarium": values["terrarium_id"], "label": values["label"]})
    offsets_map = MappingProxyType({"temp_offset_c": offsets[0], "humidity_offset_pct": offsets[1]})
    return assignment, probe, (values["terrarium_id"], values["label"], offsets_map)


def load_active_assignments(database) -> tuple[MappingProxyType, ...]:
    """Validate and return the active assignment authority from an open read transaction.

    This is the canonical assignment boundary for consumers that need a projection rather than
    calibration.  It performs the same schema, payload, identity, scope, duplicate, and count
    checks as :func:`load_effective_config`, and never creates schema or writes.
    """
    columns = [row[1] for row in database.execute("PRAGMA table_info(sensor_capture_assignments)")]
    expected_columns = ["terrarium_id", "label", "slot", "producer_id", "generation_id", "fence",
                        "config_revision_id", "config_revision_sha256", "calibration_revision_id",
                        "calibration_revision_sha256", "config_hex", "calibration_hex"]
    if columns != expected_columns:
        raise SensorConfigAuthorityError("Sensor authority schema is unsupported.")
    rows = database.execute(
        "SELECT terrarium_id,label,slot,producer_id,generation_id,fence,config_revision_id,"
        "config_revision_sha256,calibration_revision_id,calibration_revision_sha256,config_hex,calibration_hex "
        "FROM sensor_capture_assignments WHERE slot='active' ORDER BY terrarium_id,label"
    ).fetchall()
    if not 0 <= len(rows) <= 8:
        raise SensorConfigAuthorityError("Active assignment set is incomplete.")
    parsed = [_parse(row) for row in rows]
    if len({item[1]["channel"] for item in parsed}) != len(parsed):
        raise SensorConfigAuthorityError("Active assignments contain duplicate channels.")
    if len({(item[1]["terrarium"], item[1]["label"]) for item in parsed}) != len(parsed):
        raise SensorConfigAuthorityError("Active assignments contain duplicate scopes.")
    if len({(item[0]["producer_id"], item[0]["generation_id"]) for item in parsed}) != len(parsed):
        raise SensorConfigAuthorityError("Active assignments contain duplicate lineage.")
    return tuple(item[0] for item in parsed)


def load_effective_config(database: str | os.PathLike) -> EffectiveSensorConfig:
    path = quote(os.fspath(database), safe="/")
    try:
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    except sqlite3.Error as error:
        raise _database_error(error) from error
    try:
        connection.row_factory = sqlite3.Row
        connection.execute("BEGIN")
        assignments = load_active_assignments(connection)
        rows = connection.execute(
            "SELECT terrarium_id,label,slot,producer_id,generation_id,fence,config_revision_id,"
            "config_revision_sha256,calibration_revision_id,calibration_revision_sha256,config_hex,calibration_hex "
            "FROM sensor_capture_assignments WHERE slot='active' ORDER BY terrarium_id,label").fetchall()
        parsed = [_parse(row) for row in rows]
        probes = sorted((item[1] for item in parsed), key=lambda probe: probe["channel"])
        assignments = tuple(assignments)
        if len({probe["channel"] for probe in probes}) != len(probes) or len({(probe["terrarium"], probe["label"]) for probe in probes}) != len(probes):
            raise SensorConfigAuthorityError("Active assignments contain duplicates.")
        if len({(item[0]["producer_id"], item[0]["generation_id"]) for item in parsed}) != len(parsed):
            raise SensorConfigAuthorityError("Active assignments contain duplicate lineage.")
        calibration = {(item[2][0], item[2][1]): (item[2][2]["temp_offset_c"], item[2][2]["humidity_offset_pct"]) for item in parsed}
        result = EffectiveSensorConfig(tuple(probes), MappingProxyType(calibration), assignments)
        return result
    except SensorConfigAuthorityError:
        raise
    except sqlite3.Error as error:
        raise _database_error(error) from error
    finally:
        connection.close()
