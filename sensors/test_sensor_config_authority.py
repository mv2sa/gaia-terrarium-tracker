import hashlib
import json
import math
import sqlite3
from pathlib import Path
from types import MappingProxyType

import pytest
from fastapi.testclient import TestClient

import sensors.sensor_api as api
import sensors.sensor_config_authority as authority


COLUMNS = (
    "terrarium_id", "label", "slot", "producer_id", "generation_id", "fence",
    "config_revision_id", "config_revision_sha256", "calibration_revision_id",
    "calibration_revision_sha256", "config_hex", "calibration_hex",
)


def encoded(value):
    raw = json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()
    return raw.hex(), hashlib.sha256(raw).hexdigest()


def assignment(channel=0, terrarium="terra", label="Probe", suffix="0", calibration=None):
    config_hex, config_hash = encoded({"channel": channel, "terrarium": terrarium, "label": label})
    calibration_hex, calibration_hash = encoded(calibration or {
        "temp_offset_c": 0.0, "humidity_offset_pct": 0.0,
    })
    return {
        "terrarium_id": terrarium, "label": label, "slot": "active",
        "producer_id": f"producer-{suffix}", "generation_id": f"generation-{suffix}",
        "fence": 1, "config_revision_id": f"config-{suffix}",
        "config_revision_sha256": config_hash,
        "calibration_revision_id": f"calibration-{suffix}",
        "calibration_revision_sha256": calibration_hash,
        "config_hex": config_hex, "calibration_hex": calibration_hex,
    }


def database(path, rows, columns=COLUMNS):
    connection = sqlite3.connect(path)
    connection.execute("CREATE TABLE sensor_capture_assignments (" + ",".join(
        f"{name} {'INTEGER' if name == 'fence' else 'TEXT'}" for name in columns
    ) + ")")
    if rows:
        connection.executemany(
            "INSERT INTO sensor_capture_assignments VALUES (" + ",".join("?" for _ in columns) + ")",
            [[row.get(name) for name in columns] for row in rows],
        )
    connection.commit()
    connection.close()


def rebuild(row, kind, value):
    result = dict(row)
    payload_hex, payload_hash = encoded(value)
    result[f"{kind}_hex"] = payload_hex
    result[f"{kind}_revision_sha256"] = payload_hash
    return result


def test_selector_defaults_accepts_exact_values_and_rejects_everything_else(monkeypatch):
    monkeypatch.delenv("SENSOR_CONFIG_SOURCE", raising=False)
    assert authority.resolve_config_source() == "pi"
    monkeypatch.setenv("SENSOR_CONFIG_SOURCE", "server")
    assert authority.resolve_config_source() == "server"
    assert authority.resolve_config_source("pi") == "pi"
    for value in ("SERVER", " server", "", None):
        if value is None:
            monkeypatch.setenv("SENSOR_CONFIG_SOURCE", "bad")
        with pytest.raises(authority.SensorConfigAuthorityError):
            authority.resolve_config_source(value)


def test_loads_one_to_eight_rows_read_only_in_deterministic_immutable_shape(tmp_path):
    path = tmp_path / "authority with spaces.db"
    rows = [assignment(i, f"terra-{i}", f"Probe {i}", str(i), {
        "temp_offset_c": i / 10, "humidity_offset_pct": -i / 10,
    }) for i in reversed(range(8))]
    database(path, rows)
    before = path.read_bytes()
    effective = authority.load_effective_config(path)
    assert [probe["channel"] for probe in effective.probes] == list(range(8))
    assert effective.map()[3] == {"channel": 3, "terrarium": "terra-3", "label": "Probe 3"}
    assert effective.calibration_for("terra-3", "Probe 3") == (0.3, -0.3)
    assert effective.calibration_for("missing", "Missing") == (0.0, 0.0)
    assert isinstance(effective.probes[0], MappingProxyType)
    with pytest.raises(TypeError):
        effective.probes[0]["channel"] = 7
    copied = effective.map(); copied[0]["channel"] = 7
    assert effective.probes[0]["channel"] == 0
    assert path.read_bytes() == before


@pytest.mark.parametrize("mutate", [
    lambda rows: rows * 9,
    lambda rows: [{**rows[0], "terrarium_id": "../bad"}],
    lambda rows: [{**rows[0], "label": ""}],
    lambda rows: [{**rows[0], "producer_id": "bad id"}],
    lambda rows: [{**rows[0], "generation_id": "bad id"}],
    lambda rows: [{**rows[0], "config_revision_id": "bad id"}],
    lambda rows: [{**rows[0], "calibration_revision_id": "bad id"}],
    lambda rows: [{**rows[0], "config_revision_sha256": "0"}],
    lambda rows: [{**rows[0], "calibration_revision_sha256": "0"}],
    lambda rows: [{**rows[0], "fence": 0}],
    lambda rows: [{**rows[0], "config_hex": "0"}],
    lambda rows: [{**rows[0], "calibration_hex": "GG"}],
    lambda rows: [{**rows[0], "config_hex": "00"}],
])
def test_rejects_invalid_assignment_identity_encoding_and_hashes(tmp_path, mutate):
    path = tmp_path / "bad.db"
    database(path, mutate([assignment()]))
    with pytest.raises(authority.SensorConfigAuthorityError):
        authority.load_effective_config(path)


@pytest.mark.parametrize(("kind", "payload"), [
    ("config", []),
    ("config", {"channel": 0, "terrarium": "terra", "label": "Probe", "extra": 1}),
    ("config", {"channel": True, "terrarium": "terra", "label": "Probe"}),
    ("config", {"channel": 8, "terrarium": "terra", "label": "Probe"}),
    ("config", {"channel": 0, "terrarium": "UPPER", "label": "Probe"}),
    ("config", {"channel": 0, "terrarium": "terra", "label": ""}),
    ("config", {"channel": 0, "terrarium": "other", "label": "Probe"}),
    ("calibration", {}),
    ("calibration", {"temp_offset_c": True, "humidity_offset_pct": 0}),
    ("calibration", {"temp_offset_c": "0", "humidity_offset_pct": 0}),
    ("calibration", {"temp_offset_c": math.inf, "humidity_offset_pct": 0}),
    ("calibration", {"temp_offset_c": 10 ** 400, "humidity_offset_pct": 0}),
])
def test_rejects_unsupported_payload_schemas_and_values(tmp_path, kind, payload):
    path = tmp_path / "payload.db"
    database(path, [rebuild(assignment(), kind, payload)])
    with pytest.raises(authority.SensorConfigAuthorityError):
        authority.load_effective_config(path)


def test_rejects_duplicate_json_keys_and_invalid_utf8(tmp_path):
    for index, raw in enumerate((
        b'{"channel":0,"channel":1,"terrarium":"terra","label":"Probe"}', b"\xff",
    )):
        row = assignment(); row["config_hex"] = raw.hex()
        row["config_revision_sha256"] = hashlib.sha256(raw).hexdigest()
        path = tmp_path / f"raw-{index}.db"; database(path, [row])
        with pytest.raises(authority.SensorConfigAuthorityError):
            authority.load_effective_config(path)


def test_loads_empty_active_map(tmp_path):
    path = tmp_path / "empty.db"
    database(path, [])
    effective = authority.load_effective_config(path)
    assert effective.probes == ()
    assert effective.assignments == ()
    assert effective.map() == []


def test_loads_empty_active_map_while_additions_are_staged(tmp_path):
    path = tmp_path / "staged-only.db"
    database(path, [{**assignment(), "slot": "staged"}])
    effective = authority.load_effective_config(path)
    assert effective.probes == ()
    assert effective.assignments == ()


def test_database_open_error_is_translated(tmp_path, monkeypatch):
    def fail(*_args, **_kwargs):
        raise sqlite3.OperationalError("boom")
    monkeypatch.setattr(authority.sqlite3, "connect", fail)
    with pytest.raises(authority.SensorConfigAuthorityError):
        authority.load_effective_config(tmp_path / "missing.db")


def test_internal_decoders_reject_non_hex_and_non_active_rows():
    with pytest.raises(authority.SensorConfigAuthorityError):
        authority._decode(None, {"value"}, "config")
    row = assignment()
    row["slot"] = "staged"
    with pytest.raises(authority.SensorConfigAuthorityError):
        authority._parse(tuple(row[name] for name in COLUMNS))


def test_database_errors_are_classified_without_leaking_details():
    busy = sqlite3.OperationalError("private busy detail")
    busy.sqlite_errorcode = sqlite3.SQLITE_BUSY
    assert isinstance(authority._database_error(busy), authority.SensorConfigTransientError)
    corrupt = sqlite3.DatabaseError("private corrupt detail")
    corrupt.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
    classified = authority._database_error(corrupt)
    assert type(classified) is authority.SensorConfigAuthorityError
    assert "private" not in str(classified)
    extended = sqlite3.OperationalError("private extended io detail")
    extended.sqlite_errorcode = sqlite3.SQLITE_IOERR | (99 << 8)
    assert type(authority._database_error(extended)) is authority.SensorConfigAuthorityError


@pytest.mark.parametrize("field", ["channel", "scope", "lineage"])
def test_rejects_duplicate_active_assignments(tmp_path, field):
    first = assignment(0, "terra", "One", "1")
    second = assignment(1, "terra", "Two", "2")
    if field == "channel":
        second = rebuild(second, "config", {"channel": 0, "terrarium": "terra", "label": "Two"})
    elif field == "scope":
        second = assignment(1, "terra", "One", "2")
    else:
        second["producer_id"], second["generation_id"] = first["producer_id"], first["generation_id"]
    path = tmp_path / f"duplicate-{field}.db"; database(path, [first, second])
    with pytest.raises(authority.SensorConfigAuthorityError):
        authority.load_effective_config(path)


def test_rejects_missing_or_drifted_schema_and_does_not_create_missing_db(tmp_path):
    missing = tmp_path / "missing.db"
    with pytest.raises(authority.SensorConfigTransientError):
        authority.load_effective_config(missing)
    assert not missing.exists()
    drifted = tmp_path / "drifted.db"; database(drifted, [], COLUMNS[:-1])
    with pytest.raises(authority.SensorConfigAuthorityError):
        authority.load_effective_config(drifted)


def test_old_caller_connection_mode_is_removed():
    connection = sqlite3.connect(":memory:")
    database_factory = "CREATE TABLE sensor_capture_assignments (" + ",".join(
        f"{name} {'INTEGER' if name == 'fence' else 'TEXT'}" for name in COLUMNS
    ) + ")"
    connection.execute(database_factory)
    row = assignment()
    connection.execute("INSERT INTO sensor_capture_assignments VALUES (" + ",".join("?" for _ in COLUMNS) + ")", [row[name] for name in COLUMNS])
    connection.commit(); prior = connection.row_factory
    with pytest.raises(TypeError):
        authority.load_effective_config(connection)
    connection.close()


def test_api_server_mode_rejects_before_normalization_or_mutation(tmp_path, monkeypatch):
    map_path = tmp_path / "sensor_map.json"; map_path.write_text('{"probes":[]}')
    monkeypatch.setattr(api, "CONFIG_SOURCE", "server")
    monkeypatch.setattr(api, "SENSOR_MAP_PATH", str(map_path))
    monkeypatch.setattr(api, "normalize_sensor_map", lambda _body: (_ for _ in ()).throw(AssertionError("normalized")))
    monkeypatch.setattr(api, "_purge_requested_history", lambda *_args: (_ for _ in ()).throw(AssertionError("purged")))
    response = TestClient(api.app).put("/api/sensors/map", json={"probes": [], "purge": [{}]})
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "SENSOR_CONFIG_SERVER_AUTHORITATIVE"
    assert map_path.read_text() == '{"probes":[]}'
