import hashlib
import json
import sqlite3

from fastapi.testclient import TestClient

import sensors.sensor_api as api


ASSIGNMENT_COLUMNS = (
    "terrarium_id", "label", "slot", "producer_id", "generation_id", "fence",
    "config_revision_id", "config_revision_sha256", "calibration_revision_id",
    "calibration_revision_sha256", "config_hex", "calibration_hex",
)


def _encoded(value):
    raw = json.dumps(value, separators=(",", ":")).encode()
    return raw.hex(), hashlib.sha256(raw).hexdigest()


def _assignment(channel, terrarium, label, secret="SENTINEL"):
    config_hex, config_hash = _encoded({
        "channel": channel, "terrarium": terrarium, "label": label,
    })
    calibration_hex, calibration_hash = _encoded({
        "temp_offset_c": 12.5, "humidity_offset_pct": -7.5,
    })
    return (
        terrarium, label, "active", f"producer-{secret}", f"generation-{secret}", 3,
        "revision-secret", config_hash, "calibration-secret", calibration_hash,
        config_hex, calibration_hex,
    )


def _make_db(path, assignments=()):
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE sensor_capture_assignments (" + ",".join(
        f"{column} INTEGER" if column == "fence" else f"{column} TEXT"
        for column in ASSIGNMENT_COLUMNS
    ) + ")")
    conn.execute(
        "CREATE TABLE sensor_samples (id INTEGER PRIMARY KEY, timestamp TEXT, "
        "terrarium TEXT, label TEXT, temp_c REAL, humidity_pct REAL, heater_active INTEGER)"
    )
    conn.execute(
        "CREATE TABLE sensor_config_transition_operations ("
        "operation_id TEXT, node_id TEXT, state TEXT)"
    )
    conn.executemany(
        "INSERT INTO sensor_capture_assignments VALUES (" + ",".join("?" * 12) + ")",
        assignments,
    )
    conn.commit()
    conn.close()


def _client(monkeypatch, tmp_path, **env):
    db = tmp_path / "sensor_log.db"
    _make_db(db, [_assignment(2, "actual", "Actual")])
    legacy = tmp_path / "sensor_map.json"
    legacy.write_text(json.dumps({"probes": [{"channel": 0, "terrarium": "legacy", "label": "Legacy"}]}))
    monkeypatch.setattr(api, "DB_PATH", str(db))
    monkeypatch.setattr(api, "SENSOR_MAP_PATH", str(legacy))
    for key in ("SENSOR_CONFIG_SOURCE", "SENSOR_CONFIG_SYNC_ENABLED", "SENSOR_OUTBOX_SENDER_ENABLED", "SENSOR_NODE_ID"):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(api, "CONFIG_SOURCE", env.get("SENSOR_CONFIG_SOURCE", "pi"))
    return TestClient(api.app), db, legacy


def test_reads_authority_assignments_not_legacy_map_and_reports_freshness(monkeypatch, tmp_path):
    client, db, _legacy = _client(
        monkeypatch, tmp_path, SENSOR_CONFIG_SOURCE="server", SENSOR_CONFIG_SYNC_ENABLED="1",
        SENSOR_OUTBOX_SENDER_ENABLED="0", SENSOR_NODE_ID="pi-node",
    )
    conn = sqlite3.connect(db)
    conn.executemany(
        "INSERT INTO sensor_samples(timestamp, terrarium, label, temp_c, humidity_pct, heater_active) VALUES (?,?,?,?,?,?)",
        [("2026-08-09T00:00:00-01:00", "actual", "Actual", 31.0, 80.0, 0),
         ("2026-08-09T01:00:00-01:00", "actual", "Actual", 32.0, 81.0, 0)],
    )
    conn.executemany(
        "INSERT INTO sensor_config_transition_operations VALUES (?,?,?)",
        [("a", "pi-node", "fetched"), ("b", "pi-node", "staged"),
         ("c", "pi-node", "committed"), ("d", "pi-node", "blocked")],
    )
    conn.commit(); conn.close()
    response = client.get("/api/sensors/operational-status")
    assert response.status_code == 200
    body = response.json()
    assert body["config_source"] == "server"
    assert body["config_sync_enabled"] is True
    assert body["sender_enabled"] is False
    assert body["node_id"] == "pi-node"
    assert body["active_scopes"] == [{
        "terrarium_id": "actual", "label": "Actual", "channel": 2,
        "latest_sample_timestamp": "2026-08-09T02:00:00.000Z",
    }]
    assert body["transition"] == {
        "available": True,
        "state_counts": {"fetched": 1, "staged": 1, "acknowledged": 0,
                          "switched": 0, "committed": 1, "blocked": 1},
        "unresolved_count": 3,
    }
    assert "db" not in body


def test_allowlist_excludes_secrets_values_payloads_paths_urls_and_logs(monkeypatch, tmp_path):
    client, _db, _legacy = _client(monkeypatch, tmp_path, SENSOR_NODE_ID="allowed-node")
    body = client.get("/api/sensors/operational-status").json()
    text = json.dumps(body)
    assert set(body) == {"config_source", "sender_enabled", "config_sync_enabled", "node_id", "active_scopes", "transition"}
    assert body["node_id"] == "allowed-node"
    assert "producer-SENTINEL" not in text
    assert "revision-secret" not in text
    assert "calibration-secret" not in text
    assert "temp_c" not in text and "humidity_pct" not in text
    assert "http" not in text and "/tmp" not in text and "log" not in text.lower()


def test_read_only_no_creation_or_changes(monkeypatch, tmp_path):
    missing = tmp_path / "missing.db"
    monkeypatch.setattr(api, "DB_PATH", str(missing))
    response = TestClient(api.app).get("/api/sensors/operational-status")
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "OPERATIONAL_STATUS_DB_UNAVAILABLE"
    assert not missing.exists()

    db = tmp_path / "existing.db"
    _make_db(db)
    before = (hashlib.sha256(db.read_bytes()).digest(), db.stat().st_mtime_ns)
    monkeypatch.setattr(api, "DB_PATH", str(db))
    assert TestClient(api.app).get("/api/sensors/operational-status").status_code == 200
    after = (hashlib.sha256(db.read_bytes()).digest(), db.stat().st_mtime_ns)
    assert after == before


def test_corrupt_and_incompatible_databases_fail_closed(monkeypatch, tmp_path):
    corrupt = tmp_path / "corrupt.db"
    corrupt.write_bytes(b"not sqlite")
    monkeypatch.setattr(api, "DB_PATH", str(corrupt))
    response = TestClient(api.app).get("/api/sensors/operational-status")
    assert response.status_code == 500
    assert response.json()["detail"]["code"] == "OPERATIONAL_STATUS_DB_CORRUPT"

    incompatible = tmp_path / "incompatible.db"
    conn = sqlite3.connect(incompatible)
    conn.execute("CREATE TABLE sensor_capture_assignments (wrong TEXT)")
    conn.commit(); conn.close()
    monkeypatch.setattr(api, "DB_PATH", str(incompatible))
    response = TestClient(api.app).get("/api/sensors/operational-status")
    assert response.status_code == 500
    assert response.json()["detail"]["code"] == "OPERATIONAL_STATUS_DB_INCOMPATIBLE"


def test_flags_default_safely(monkeypatch, tmp_path):
    client, _db, _legacy = _client(monkeypatch, tmp_path)
    body = client.get("/api/sensors/operational-status").json()
    assert body["config_source"] == "pi"
    assert body["sender_enabled"] is True
    assert body["config_sync_enabled"] is False
    assert body["node_id"] is None


def test_invalid_sample_timestamp_and_transition_state_fail_closed(monkeypatch, tmp_path):
    client, db, _legacy = _client(monkeypatch, tmp_path, SENSOR_NODE_ID="pi-node")
    conn = sqlite3.connect(db)
    conn.execute(
        "INSERT INTO sensor_samples(timestamp, terrarium, label, temp_c, humidity_pct, heater_active) "
        "VALUES (?,?,?,?,?,?)",
        (sqlite3.Binary(b"bad"), "actual", "Actual", 1, 2, 0),
    )
    conn.commit(); conn.close()
    response = client.get("/api/sensors/operational-status")
    assert response.status_code == 500
    assert response.json()["detail"]["code"] == "OPERATIONAL_STATUS_DB_INCOMPATIBLE"

    conn = sqlite3.connect(db)
    conn.execute("DELETE FROM sensor_samples")
    conn.execute("INSERT INTO sensor_config_transition_operations VALUES (?,?,?)", ("bad", "pi-node", None))
    conn.commit(); conn.close()
    response = client.get("/api/sensors/operational-status")
    assert response.status_code == 500
    assert response.json()["detail"]["code"] == "OPERATIONAL_STATUS_DB_INCOMPATIBLE"


def test_zero_transitions_keeps_valid_environment_node(monkeypatch, tmp_path):
    client, _db, _legacy = _client(monkeypatch, tmp_path, SENSOR_NODE_ID="zero-row-node")
    body = client.get("/api/sensors/operational-status").json()
    assert body["node_id"] == "zero-row-node"
    assert body["transition"]["unresolved_count"] == 0


def test_blocked_is_unresolved(monkeypatch, tmp_path):
    client, db, _legacy = _client(monkeypatch, tmp_path)
    conn = sqlite3.connect(db)
    conn.executemany(
        "INSERT INTO sensor_config_transition_operations VALUES (?,?,?)",
        [("committed", "node", "committed"), ("blocked", "node", "blocked")],
    )
    conn.commit(); conn.close()
    body = client.get("/api/sensors/operational-status").json()
    assert body["transition"]["state_counts"]["blocked"] == 1
    assert body["transition"]["unresolved_count"] == 1
