import builtins
import hashlib
import json
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path

import pytest

from sensors import sensor_api, sensor_buzz_status
from sensors.test_sensor_operational_status import _client


CHECK = "a" * 32
PATH = f"/api/sensors/operational-status?buzz=true&check={CHECK}"


@contextmanager
def _database(path):
    with closing(sqlite3.connect(path)) as connection, connection:
        yield connection


def _mapped_schema(db):
    db.execute(
        "CREATE TABLE sensor_sample_event_map(sample_id INTEGER, projection_name TEXT, producer_id TEXT,"
        "generation_id TEXT, sequence INTEGER, payload_hash TEXT, event_type TEXT)"
    )


def _sample(db, stamp, producer="producer-SENTINEL", generation="generation-SENTINEL", heater=False, binding=None,
            source="pi", channel=2):
    sample_id = db.execute(
        "INSERT INTO sensor_samples(timestamp,terrarium,label,temp_c,humidity_pct,heater_active) "
        "VALUES (?,'actual','Actual',?,?,?)", (stamp, None if heater else 20, None if heater else 60, int(heater))
    ).lastrowid
    if producer:
        db.execute(
            "INSERT INTO sensor_sample_event_map VALUES (?,?,?,?,?,?,?)",
            (sample_id, "heater-marker" if heater else "temperature", producer, generation, sample_id,
             "private-digest", "heater_marker" if heater else "reading")
        )
        assignment = {"producer_id": producer, "generation_id": generation, "fence": 3}
        capture = sensor_buzz_status.capture_binding((channel, "actual", "Actual"), assignment, source, binding)
        sensor_buzz_status.record_capture(db, sample_id, capture)
    return sample_id


def test_buzz_checks_require_bounded_fresh_identifiers(monkeypatch, tmp_path):
    client, _, _ = _client(monkeypatch, tmp_path)
    for check in ("", "a", "x" * 32, "a" * 33):
        assert client.get("/api/sensors/operational-status", params={"buzz": True, "check": check}).status_code == 400
    result = client.get(PATH).json()
    assert result["buzz_check"] == CHECK
    assert len(result["active_scopes"][0]["assignment_identity"]) == 64
    assert result["active_scopes"][0]["latest_sample_timestamp"] is None
    assert "buzz_check" not in client.get("/api/sensors/operational-status").json()


def test_only_current_mapped_acquisition_contributes_sample_time(monkeypatch, tmp_path):
    client, file, _ = _client(monkeypatch, tmp_path, SENSOR_NODE_ID="node", SENSOR_CONFIG_SOURCE="server")
    with _database(file) as db:
        _mapped_schema(db)
        _sample(db, "2026-12-01T02:00:00+01:00", generation="retired", source="server")
    def scope():
        result = client.get(PATH)
        assert result.status_code == 200
        assert "SENTINEL" not in result.text and "private-digest" not in result.text
        return result.json()["active_scopes"][0]
    first = scope()
    identity = hashlib.sha256(json.dumps(["producer-SENTINEL", "generation-SENTINEL", 3],
                                          separators=(",", ":")).encode()).hexdigest()
    assert first["assignment_identity"] == identity
    assert first["authority_identity"] == identity
    assert first["latest_sample_timestamp"] is None
    with _database(file) as db:
        _sample(db, "2026-12-01T02:01:00+01:00", source="server")
        _sample(db, "2026-12-01T02:03:00+01:00", heater=True, source="server")
    assert scope()["latest_sample_timestamp"] == "2026-12-01T01:01:00.000Z"
    with _database(file) as db:
        _sample(db, "2026-12-01T02:04:00+01:00", producer=None, source="server")
    assert scope()["assignment_identity"] == identity
    assert scope()["latest_sample_timestamp"] is None
    with _database(file) as db:
        _sample(db, "2026-12-01T02:06:00+01:00", source="server")
    assert scope()["assignment_identity"] == identity
    assert scope()["latest_sample_timestamp"] == "2026-12-01T01:06:00.000Z"
    with _database(file) as db:
        db.execute("UPDATE sensor_capture_assignments SET generation_id='new-generation',fence=4")
    assert scope()["assignment_identity"] != identity
    assert scope()["latest_sample_timestamp"] is None


def test_malformed_mapped_timestamp_is_unusable(monkeypatch, tmp_path):
    client, file, _ = _client(monkeypatch, tmp_path, SENSOR_CONFIG_SOURCE="server")
    with _database(file) as db:
        _mapped_schema(db)
        _sample(db, "2026-12-01T00:00:00", source="server")
    probe, = client.get(PATH).json()["active_scopes"]
    assert probe["latest_sample_timestamp"] is None and probe["assignment_identity"]
    assert probe["latest_sample_sequence"] == 1


def test_server_projection_follows_physical_capture_across_authority_switch(monkeypatch, tmp_path):
    client, file, map_file = _client(monkeypatch, tmp_path, SENSOR_CONFIG_SOURCE="server")
    def current():
        request = client.get(PATH)
        assert request.status_code == 200
        return request.json()["active_scopes"][0]
    with _database(file) as db:
        _mapped_schema(db)
        _sample(db, "2026-12-01T10:00:00Z", source="server")
    original = current()
    assert original["latest_sample_sequence"] == 1
    monkeypatch.setenv("SENSOR_CONFIG_SOURCE", "pi")
    monkeypatch.setattr(sensor_api, "CONFIG_SOURCE", "pi")
    moved = {"channel": 3, "terrarium": "actual", "label": "Actual"}
    assert client.put("/api/sensors/map", json={"probes": [moved]}).status_code == 200
    waiting = current()
    assert waiting["channel"] == 3 and waiting["assignment_identity"] != original["assignment_identity"]
    assert waiting["authority_identity"] == original["authority_identity"]
    assert waiting["latest_sample_sequence"] is None and waiting["latest_sample_timestamp"] is None
    token = sensor_buzz_status.read_pi_map(map_file)[0]["pi_map_binding"]
    with _database(file) as db:
        _sample(db, "2026-12-01T10:37:00Z", channel=3, binding=token)
        _sample(db, "2026-12-01T10:38:00Z", channel=3, source="server")
    assert current() == {**waiting, "latest_sample_timestamp": "2026-12-01T10:37:00.000Z", "latest_sample_sequence": 2}
    monkeypatch.setenv("SENSOR_CONFIG_SOURCE", "server")
    monkeypatch.setattr(sensor_api, "CONFIG_SOURCE", "server")
    assert current() == original
    with _database(file) as db:
        _sample(db, "2026-12-01T10:42:00Z", source="server")
    assert current() == {**original, "latest_sample_timestamp": "2026-12-01T10:42:00.000Z", "latest_sample_sequence": 4}


def test_existing_unreadable_map_preserves_binding_and_history_until_retry(monkeypatch, tmp_path):
    client, file, map_file = _client(monkeypatch, tmp_path)
    probe = {"channel": 2, "terrarium": "actual", "label": "Actual"}
    payload = {"probes": [probe], "purge": [probe]}
    map_file.write_text(json.dumps([probe]))
    before = map_file.read_bytes()
    with _database(file) as db:
        _mapped_schema(db)
        _sample(db, "2026-12-01T10:00:00Z", binding=sensor_buzz_status.read_pi_map(map_file)[0]["pi_map_binding"])
    original, = client.get(PATH).json()["active_scopes"]
    real_open = builtins.open
    def locked(path, *args, **kwargs):
        if isinstance(path, (str, Path)) and Path(path) == map_file:
            raise PermissionError("map currently unavailable")
        return real_open(path, *args, **kwargs)
    with monkeypatch.context() as restricted:
        restricted.setattr(builtins, "open", locked)
        assert client.get(PATH).status_code == 503
        result = client.put("/api/sensors/map", json=payload)
        assert result.status_code == 503 and result.json()["detail"]["code"] == "SENSOR_MAP_UNAVAILABLE"
    assert map_file.read_bytes() == before
    assert client.get(PATH).json()["active_scopes"] == [original]
    assert client.put("/api/sensors/map", json={"probes": [probe]}).status_code == 200
    assert client.get(PATH).json()["active_scopes"] == [original]


def test_map_creation_distinguishes_missing_file_from_unreadable_bindings(monkeypatch, tmp_path):
    client, _, path = _client(monkeypatch, tmp_path)
    payload = {"probes": [{"channel": 2, "terrarium": "actual", "label": "Actual"}]}
    path.write_text(json.dumps({**payload, "buzz_bindings": {}}))
    before = path.read_bytes()
    assert client.put("/api/sensors/map", json=payload).status_code == 503
    assert path.read_bytes() == before
    assert sensor_buzz_status.read_pi_map(path, strict=False) == payload["probes"]
    path.unlink()
    path.symlink_to(tmp_path / "absent-map")
    assert client.put("/api/sensors/map", json=payload).status_code == 503
    assert path.is_symlink()
    path.unlink()
    assert client.put("/api/sensors/map", json=payload).status_code == 200
    assert client.get(PATH).json()["active_scopes"][0]["assignment_identity"]


def test_pi_managed_removal_reassignment_and_unrelated_edits_follow_the_effective_map(monkeypatch, tmp_path):
    client, file, map_file = _client(monkeypatch, tmp_path, SENSOR_NODE_ID="node")
    probe = {"channel": 2, "terrarium": "actual", "label": "Actual"}
    sibling = {"channel": 7, "terrarium": "new-habitat", "label": "Top"}
    # A pre-Buzz map is read without any write. Its existing bindings survive an unrelated API edit.
    map_file.write_text(json.dumps({"probes": [probe]}))
    base = "2026-12-01T02:01:00Z"
    old_binding = sensor_buzz_status.read_pi_map(map_file)[0]["pi_map_binding"]
    raw = map_file.read_bytes()
    with _database(file) as db:
        _mapped_schema(db)
        _sample(db, base, binding=old_binding)
    def current():
        response = client.get(PATH)
        assert response.status_code == 200
        return response.json()["active_scopes"]
    def save(probes):
        result = client.put("/api/sensors/map", json={"probes": probes})
        assert result.status_code == 200
        assert result.json()["probes"] == probes
    original, = current()
    assert original["latest_sample_timestamp"] == sensor_buzz_status.sample_timestamp(base)
    assert map_file.read_bytes() == raw
    map_file.chmod(map_file.stat().st_mode ^ 0o040)
    assert current() == [original]  # The identity matched by an existing mute is stable.
    save([probe, sibling])
    same, unmeasured = current()
    assert same == original and unmeasured["latest_sample_timestamp"] is None
    save([])
    assert current() == []
    # The SQLite capture assignment and its old sample still exist. Reuse of the display scope must
    # acquire a new binding even when a keeper removed and re-added it between server evaluations.
    save([probe])
    replacement, = current()
    assert replacement["assignment_identity"] != original["assignment_identity"]
    assert replacement["latest_sample_timestamp"] is None
    with _database(file) as db:
        _sample(db, "2090-01-01T00:00:00Z", binding=old_binding)
    assert current()[0]["latest_sample_timestamp"] is None
    with _database(file) as db:
        binding = sensor_buzz_status.read_pi_map(map_file)[0]["pi_map_binding"]
        _sample(db, "2026-12-01T02:00:00Z", binding=binding)
    assert current()[0]["latest_sample_timestamp"] == "2026-12-01T02:00:00.000Z"
    save([{**probe, "channel": 3}])
    assert current()[0]["channel"] == 3 and current()[0]["latest_sample_timestamp"] is None
    assert client.get("/api/sensors/operational-status").json()["active_scopes"][0]["channel"] == 2


@pytest.mark.parametrize("contents", [None, "invalid", '{"probes":{}}', '{"probes":[{}]}'])
def test_missing_or_invalid_pi_map_keeps_coverage_unknown(monkeypatch, tmp_path, contents):
    client, _, map_file = _client(monkeypatch, tmp_path)
    if contents is None:
        map_file.unlink()
    else:
        map_file.write_text(contents)
    response = client.get(PATH)
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "OPERATIONAL_STATUS_MAP_UNAVAILABLE"
    assert client.post("/api/sensors/map/normalize", json={"probes": []}).json() == {"probes": []}
    if contents is not None:
        assert client.put("/api/sensors/map", json={"probes": []}).status_code == 503
        assert map_file.read_text() == contents


@pytest.mark.parametrize("unreadable", [True, False])
def test_map_edits_survive_unavailable_storage_and_readmit_proven_samples_without_another_save(monkeypatch, tmp_path, unreadable):
    client, file, map_file = _client(monkeypatch, tmp_path)
    probe = {"channel": 2, "terrarium": "actual", "label": "Actual"}
    assert client.put("/api/sensors/map", json={"probes": [probe]}).status_code == 200
    old_binding = sensor_buzz_status.read_pi_map(map_file)[0]["pi_map_binding"]
    with _database(file) as db:
        _mapped_schema(db)
        _sample(db, "2090-01-01T00:00:00Z", binding=old_binding)
    backup = tmp_path / "valid.db"
    file.rename(backup)
    if unreadable:
        file.write_bytes(b"unreadable database")
    assert client.put("/api/sensors/map", json={"probes": []}).status_code == 200
    assert client.put("/api/sensors/map", json={"probes": [probe]}).status_code == 200
    backup.replace(file)
    assert client.get(PATH).json()["active_scopes"][0]["latest_sample_timestamp"] is None
    with _database(file) as db:
        fresh = sensor_buzz_status.read_pi_map(map_file)[0]["pi_map_binding"]
        _sample(db, "2026-12-01T00:02:00Z", binding=fresh)
    assert client.get(PATH).json()["active_scopes"][0]["latest_sample_timestamp"] == "2026-12-01T00:02:00.000Z"


def test_failed_map_replacement_keeps_the_previous_inventory_and_binding(monkeypatch, tmp_path):
    client, _, map_file = _client(monkeypatch, tmp_path)
    before = map_file.read_bytes()
    def fail_replace(source, destination):
        raise OSError("write failed")
    monkeypatch.setattr(sensor_buzz_status.os, "replace", fail_replace)
    assert client.put("/api/sensors/map", json={"probes": []}).status_code == 500
    assert map_file.read_bytes() == before
    assert list(tmp_path.glob("*.tmp")) == []


def test_legacy_and_unattributed_rows_wait_for_positive_capture_and_keep_the_care_history(monkeypatch, tmp_path):
    client, file, map_file = _client(monkeypatch, tmp_path)
    probe = {"channel": 2, "terrarium": "actual", "label": "Actual"}
    assert client.put("/api/sensors/map", json={"probes": [probe]}).status_code == 200
    binding = sensor_buzz_status.read_pi_map(map_file)[0]["pi_map_binding"]
    def stamp():
        return client.get(PATH).json()["active_scopes"][0]["latest_sample_timestamp"]
    with _database(file) as db:
        _mapped_schema(db)
        _sample(db, "2026-12-01T01:00:00Z")
    assert stamp() is None
    with _database(file) as db:
        _sample(db, "2026-12-01T01:01:00Z", binding=binding)
        db.execute("CREATE TRIGGER reject_binding BEFORE INSERT ON sensor_sample_buzz_bindings "
                   "BEGIN SELECT RAISE(ABORT,'binding unavailable'); END")
    assert stamp() == "2026-12-01T01:01:00.000Z"
    with _database(file) as db:
        _sample(db, "2026-12-01T01:02:00Z", binding=binding)
        assert db.execute("SELECT count(*) FROM sensor_sample_event_map").fetchone() == (3,)
        db.execute("DROP TRIGGER reject_binding")
    assert stamp() is None
    with _database(file) as db:
        _sample(db, "2026-12-01T01:03:00Z", binding=binding)
    assert stamp() == "2026-12-01T01:03:00.000Z"
    result = client.put("/api/sensors/map", json={"probes": [probe], "purge": [probe]})
    assert result.json()["purged"][0]["deleted"] == 4
    with _database(file) as db:
        assert db.execute("SELECT count(*) FROM sensor_sample_buzz_bindings").fetchone() == (0,)


def test_explicit_sqlite_transaction_rollback_reaches_the_daemon_fallback(monkeypatch, tmp_path):
    _, file, _ = _client(monkeypatch, tmp_path)
    with _database(file) as db:
        _mapped_schema(db)
        _sample(db, "2026-12-01T01:00:00Z", binding="abc")
        db.execute("CREATE TRIGGER reject_capture BEFORE INSERT ON sensor_sample_buzz_bindings "
                   "BEGIN SELECT RAISE(ROLLBACK,'capture rolled back'); END")
    with _database(file) as db, pytest.raises(sqlite3.IntegrityError, match="capture rolled back"):
        _sample(db, "2026-12-01T01:01:00Z", binding="abc")
    with _database(file) as db:
        assert db.execute("SELECT count(*) FROM sensor_samples").fetchone() == (1,)


def test_partial_local_maps_preserve_ordinary_capture_without_asserting_a_binding(tmp_path):
    path = tmp_path / "sensor_map.json"
    valid = {"channel": 2, "terrarium": "actual", "label": "Actual"}
    path.write_text(json.dumps([valid, {}]))
    assert sensor_buzz_status.read_pi_map(path, strict=False) == [valid]
    with pytest.raises(sensor_buzz_status.PiMapUnavailable):
        sensor_buzz_status.read_pi_map(path)
