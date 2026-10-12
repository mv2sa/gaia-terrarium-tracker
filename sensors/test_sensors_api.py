import os
import sys
import tempfile
import json
import logging
import sqlite3
import subprocess
import builtins
import threading
import re
import hashlib
import base64
from datetime import datetime
from unittest.mock import MagicMock, patch
import pytest
from sensors.sensor_event_payload import COMBINING_RANGES, SensorEventCanonicalError, canonicalize_sensor_payload, hash_sensor_payload, json_stringify_string
from sensors.sensor_provisioning import ProvisioningError, SensorProvisioningClient
import sensors.sensor_provisioning as provisioning
from sensors.sensor_outbox import SensorOutboxError, SensorOutboxHardCapError, SensorOutboxStore
from fastapi.testclient import TestClient

# Mock adafruit and board modules before importing the daemon (hardware not present in CI).
mock_board = MagicMock()
mock_busio = MagicMock()
mock_sht31d = MagicMock()
mock_tca9548a = MagicMock()
sys.modules['board'] = mock_board
sys.modules['busio'] = mock_busio
sys.modules['adafruit_sht31d'] = mock_sht31d
sys.modules['adafruit_tca9548a'] = mock_tca9548a

import sensors.sensor_daemon as daemon
import sensors.sensor_api as api
from sensors.sensor_config import normalize_sensor_map

REAL_START_OUTBOX_SENDER = daemon.start_outbox_sender

@pytest.fixture
def temp_env(monkeypatch):
    """Isolate every on-disk path used by the daemon and API."""
    # D4 has its own hardware mocks; bind this module's mocks only for the duration of
    # pre-D4 tests so collection order cannot change the production module's dependencies.
    monkeypatch.setattr(daemon, "board", mock_board)
    monkeypatch.setattr(daemon, "busio", mock_busio)
    monkeypatch.setattr(daemon, "adafruit_sht31d", mock_sht31d)
    monkeypatch.setattr(daemon, "adafruit_tca9548a", mock_tca9548a)
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmpdir:
        db_path = os.path.join(tmpdir, "sensor_log.db")
        cal_path = os.path.join(tmpdir, "calibration.json")
        latest_template = os.path.join(tmpdir, "latest_reading_{}.json")
        map_path = os.path.join(tmpdir, "sensor_map.json")
        detected_path = os.path.join(tmpdir, "detected_channels.json")

        for mod in (daemon, api):
            monkeypatch.setattr(mod, "DB_PATH", db_path, raising=False)
            monkeypatch.setattr(mod, "LATEST_PATH_TEMPLATE", latest_template, raising=False)
            monkeypatch.setattr(mod, "SENSOR_MAP_PATH", map_path, raising=False)
            monkeypatch.setattr(mod, "DETECTED_CHANNELS_PATH", detected_path, raising=False)
        monkeypatch.setattr(daemon, "CALIBRATION_PATH", cal_path)
        state_path = os.path.join(tmpdir, "provisioning")
        os.makedirs(state_path)
        monkeypatch.setenv("SENSOR_PROVISIONING_STATE_PATH", state_path)
        monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", base64.urlsafe_b64encode(bytes(32)).decode().rstrip("="))
        monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "credential")
        monkeypatch.setenv("SENSOR_NODE_ID", "node")
        monkeypatch.setattr(daemon, "PROVISIONING_STATE_PATH", state_path)
        monkeypatch.setattr(daemon, "OUTBOX_QUOTA_BYTES", 2 * 1024 * 1024)
        monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
        for terrarium in ("primary", "secondary"):
            for label in ("Upper Perch", "Forest Floor", "Shaded Canopy", "Mid Tier", "Top", "Warm Side", "Cool Side", "heater"):
                suffix = re.sub(r"[^A-Za-z0-9_-]+", "-", label).strip("-") or "label"
                assignment = {"producer_id": f"producer-{terrarium}-{suffix}", "generation_id": f"generation-{terrarium}-{suffix}",
                          "terrarium_id": terrarium, "label": label, "config_revision_id": "config",
                          "calibration_revision_id": "calibration", "fence": 1,
                          "config_revision_sha256": hashlib.sha256(b"config").hexdigest(),
                          "calibration_revision_sha256": hashlib.sha256(b"calibration").hexdigest()}
                with open(os.path.join(state_path, f"{assignment['producer_id']}.{assignment['generation_id']}.json"), "w") as handle:
                    json.dump({"status": "verified", "assignment": assignment, "config": b"config".hex(), "calibration": b"calibration".hex()}, handle)
        monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", daemon._provisioned_assignment)
        monkeypatch.setattr(daemon, "OUTBOX_STORE", None)
        # Main-path tests opt in explicitly when they need to inspect worker startup.
        monkeypatch.setattr(daemon, "start_outbox_sender", lambda: None)

        yield {
            "tmpdir": tmpdir, "db_path": db_path, "cal_path": cal_path,
            "latest_template": latest_template, "map_path": map_path, "detected_path": detected_path,
        }


def _make_tca(present_channels):
    """A TCA9548A mock whose channel subscripting only succeeds for present channels."""
    tca = MagicMock()

    def getitem(ch):
        if ch in present_channels:
            return MagicMock()
        raise OSError(f"no probe on channel {ch}")

    tca.__getitem__.side_effect = getitem
    return tca


def _sensor(temp=22.0, hum=55.0):
    s = MagicMock()
    s.temperature = temp
    s.relative_humidity = hum
    return s



@patch("sensors.sensor_daemon.busio.I2C")
def test_main_loop_multiplexer(mock_i2c_cls, temp_env, monkeypatch):
    monkeypatch.setattr(daemon, "DEFAULT_SEED_TERRARIUM", "primary")
    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0, 1, 2, 3])
    mock_sht31d.SHT31D.side_effect = lambda ch: _sensor(22.0, 55.0)

    def stop_after_first():
        daemon.running = False
        return {}

    fixed_now = datetime(2026, 6, 26, 10, 0, 0)
    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt, \
             patch("sensors.sensor_daemon.load_calibration", side_effect=stop_after_first):
            mock_dt.now.return_value = fixed_now
            daemon.running = True
            daemon.main()
    finally:
        mock_sht31d.SHT31D.side_effect = None

    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT DISTINCT terrarium, label FROM sensor_samples").fetchall()
    conn.close()
    # Seeded default mapped channels 0-3 to primary with the four default labels.
    assert {r[0] for r in rows} == {"primary"}
    assert len(rows) == 4
    assert os.path.exists(temp_env["latest_template"].format("primary"))


def test_default_daemon_wiring_starts_and_runs_sender(temp_env, monkeypatch):
    assignment = {"producer_id": "producer", "generation_id": "generation", "fence": 1,
                  "terrarium_id": "primary", "label": "Top", "config_revision_id": "cfg",
                  "config_revision_sha256": hashlib.sha256(b"config").hexdigest(),
                  "calibration_revision_id": "cal", "calibration_revision_sha256": hashlib.sha256(b"calibration").hexdigest()}
    client = MagicMock(base_url="https://server", credential_id="credential", node_id="node",
                       secret=b"secret", active_signer_id="active",
                       active_signer_secret=b"active-secret")
    client.provisioned_assignments.return_value = [(assignment, b"config", b"calibration")]
    client.strict_provisioned_assignments.return_value = [(assignment, b"config", b"calibration")]
    client.staged_assignments.return_value = []
    client.is_provisioned.return_value = True
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: client)
    with open(temp_env["map_path"], "w") as handle:
        json.dump({"probes": [{"channel": 0, "terrarium": "primary", "label": "Top"}]}, handle)
    daemon.init_db()
    monkeypatch.setattr(daemon, "_outbox_store", lambda: "store")
    monkeypatch.setattr(daemon, "_outbox_store", lambda: "store")
    sent = MagicMock()
    factory = MagicMock(return_value=MagicMock(send_once=sent))
    pauses = []
    daemon.running = True

    def stop_after_cycle(seconds):
        pauses.append(seconds)
        daemon.running = False

    daemon.run_outbox_sender(sleep=stop_after_cycle, sender_factory=factory)
    factory.assert_called_once_with(
        "store", "https://server", "credential", "node", b"secret", assignment,
        active_signer_id="active", active_signer_secret=b"active-secret")
    sent.assert_called_once_with()
    assert pauses == [daemon.OUTBOX_SENDER_INTERVAL_SECONDS]

    thread = MagicMock()
    thread_factory = MagicMock(return_value=thread)
    assert REAL_START_OUTBOX_SENDER(thread_factory=thread_factory) is thread
    thread_factory.assert_called_once_with(
        target=daemon.run_outbox_sender, name="sensor-outbox-sender", daemon=True)
    thread.start.assert_called_once_with()


@patch("sensors.sensor_daemon.busio.I2C")
def test_main_starts_sender_before_acquisition(mock_i2c_cls, temp_env, monkeypatch):
    mock_i2c_cls.return_value.scan.return_value = []
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: {0: _sensor(20.0, 50.0)})
    monkeypatch.setattr(daemon, "seed_sensor_map_if_missing", lambda *_: None)
    started = MagicMock()
    monkeypatch.setattr(daemon, "start_config_sync", MagicMock())
    monkeypatch.setattr(daemon, "start_outbox_sender", started)

    def stop_before_acquisition():
        daemon.running = False
        return {}

    monkeypatch.setattr(daemon, "load_calibration", stop_before_acquisition)
    daemon.running = True
    daemon.main()
    started.assert_called_once_with()


def test_sender_switch_disabled_keeps_acquisition_worker_dormant(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    monkeypatch.setattr(daemon, "OUTBOX_SENDER_ENABLED", False)
    daemon.running = True
    daemon.run_outbox_sender(sender_factory=MagicMock(), sleep=MagicMock())
    assert "sender disabled" in caplog.text


@patch("sensors.sensor_daemon.busio.I2C")
def test_main_loop_direct_sensor_fallback(mock_i2c_cls, temp_env, monkeypatch):
    monkeypatch.setattr(daemon, "DEFAULT_SEED_TERRARIUM", "primary")
    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x44]  # no multiplexer
    mock_sht31d.SHT31D.side_effect = lambda arg: _sensor(20.0, 50.0)

    def stop_after_first():
        daemon.running = False
        return {}

    fixed_now = datetime(2026, 6, 26, 10, 0, 0)
    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt, \
             patch("sensors.sensor_daemon.load_calibration", side_effect=stop_after_first):
            mock_dt.now.return_value = fixed_now
            daemon.running = True
            daemon.main()
    finally:
        mock_sht31d.SHT31D.side_effect = None

    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT terrarium, label, temp_c FROM sensor_samples").fetchall()
    conn.close()
    assert rows == [("primary", "Upper Perch", 20.0)]  # direct sensor -> channel 0 -> seeded primary


@patch("sensors.sensor_daemon.busio.I2C")
def test_main_loop_exits_when_i2c_fails(mock_i2c_cls, temp_env):
    mock_i2c_cls.side_effect = OSError("no bus")
    with pytest.raises(SystemExit) as exc:
        daemon.main()
    assert exc.value.code == 1


@patch("sensors.sensor_daemon.busio.I2C")
def test_main_loop_exits_when_no_probes_detected(mock_i2c_cls, temp_env, monkeypatch):
    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = []
    mock_sht31d.SHT31D.side_effect = OSError("no sensor")
    try:
        with pytest.raises(SystemExit) as exc:
            daemon.main()
        assert exc.value.code == 1
    finally:
        mock_sht31d.SHT31D.side_effect = None


@patch("sensors.sensor_daemon.busio.I2C")
def test_main_loop_heater_window_records_markers_and_disables_heaters(mock_i2c_cls, temp_env, monkeypatch):
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [{"channel": 0, "terrarium": "primary", "label": "Top"}]}, f)
    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    probe = _sensor(24.0, 60.0)
    mock_tca9548a.TCA9548A.return_value = _make_tca([0])
    mock_sht31d.SHT31D.side_effect = lambda ch: probe
    fixed_now = datetime(2026, 6, 26, 12, 31, 0)
    sleep_calls = []

    def fake_sleep(seconds):
        sleep_calls.append(seconds)
        if len(sleep_calls) == 2:
            daemon.running = False

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.return_value = fixed_now
            monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True
        mock_sht31d.SHT31D.side_effect = None

    assert sleep_calls == [720, 180]
    assert probe.heater is False
    cached = json.load(open(temp_env["latest_template"].format("primary")))
    assert cached["heater_active"] is True


@patch("sensors.sensor_daemon.busio.I2C")
def test_main_loop_flags_missing_assigned_probe(mock_i2c_cls, temp_env, monkeypatch):
    """A probe assigned in the map but physically absent must not crash the cycle, must be excluded
    from the per-cycle liveness file, and must surface via the API scan as assigned-but-undetected
    so the settings page can flag it 'Sensor missing or failed'."""
    # Channel 0 has a live probe; channel 1 is assigned but absent from the hardware (removed/failed).
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Warm Side"},
            {"channel": 1, "terrarium": "primary", "label": "Cool Side"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0])  # only channel 0 responds
    mock_sht31d.SHT31D.side_effect = lambda ch: _sensor(24.0, 60.0)

    def stop_after_first():
        daemon.running = False
        return {}

    fixed_now = datetime(2026, 6, 26, 10, 0, 0)
    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt, \
             patch("sensors.sensor_daemon.load_calibration", side_effect=stop_after_first):
            mock_dt.now.return_value = fixed_now
            daemon.running = True
            daemon.main()
    finally:
        mock_sht31d.SHT31D.side_effect = None

    # Liveness file reflects only the physically-present channel (the absent one dropped out).
    assert json.load(open(temp_env["detected_path"])) == [0]

    # API scan: present probe is detected; the assigned-but-absent probe is reported with its
    # assignment intact and detected=False — exactly what the settings page renders as "missing".
    client = TestClient(api.app)
    data = client.get("/api/sensors/scan").json()
    ch0 = next(c for c in data["channels"] if c["channel"] == 0)
    ch1 = next(c for c in data["channels"] if c["channel"] == 1)
    assert ch0["detected"] is True and ch0["terrarium"] == "primary"
    assert ch1["detected"] is False and ch1["terrarium"] == "primary" and ch1["label"] == "Cool Side"


# ─── API ─────────────────────────────────────────────────────────────

def test_api_latest_404_then_200(temp_env):
    client = TestClient(api.app)
    assert client.get("/api/sensors/latest?terrarium=primary").status_code == 404
    payload = {"timestamp": "2026-06-26T19:30:00", "heater_active": False,
               "probes": {"Upper Perch": {"temp_c": 24.5, "humidity_pct": 50.0}}}
    daemon.write_latest_atomic("primary", payload)
    resp = client.get("/api/sensors/latest?terrarium=primary")
    assert resp.status_code == 200 and resp.json() == payload


def test_api_latest_returns_mode_field(temp_env):
    client = TestClient(api.app)
    # Mode 'live'
    daemon.write_latest_live_atomic("primary", {"Upper Perch": {"temp_c": 25.0, "humidity_pct": 60.0}}, mode="live")
    resp = client.get("/api/sensors/latest?terrarium=primary")
    assert resp.status_code == 200
    data = resp.json()
    assert data["mode"] == "live"
    assert data["probes"]["Upper Perch"]["temp_c"] == 25.0

    # Mode 'cycling'
    daemon.write_latest_live_atomic("primary", {}, mode="cycling", heater_active=True)
    resp = client.get("/api/sensors/latest?terrarium=primary")
    assert resp.status_code == 200
    data = resp.json()
    assert data["mode"] == "cycling"
    assert data["heater_active"] is True


def test_api_latest_invalid_cache_returns_500(temp_env):
    client = TestClient(api.app)
    os.makedirs(os.path.dirname(temp_env["latest_template"].format("primary")), exist_ok=True)
    with open(temp_env["latest_template"].format("primary"), "w") as f:
        f.write("{not json")
    resp = client.get("/api/sensors/latest?terrarium=primary")
    assert resp.status_code == 500
    assert "Failed to read cache" in resp.json()["detail"]


def test_api_invalid_terrarium_rejected(temp_env):
    client = TestClient(api.app)
    assert client.get("/api/sensors/latest?terrarium=../etc").status_code == 400


def test_api_history_groups_probes_by_timestamp(temp_env):
    daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    conn.executemany(
        "INSERT INTO sensor_samples (timestamp, terrarium, label, temp_c, humidity_pct, heater_active) VALUES (?,?,?,?,?,?)",
        [
            ("2026-06-26T12:00:00", "primary", "Upper Perch", 24.0, 50.0, 0),
            ("2026-06-26T12:00:00", "primary", "Forest Floor", 22.0, 58.0, 0),
            ("2026-06-26T12:30:00", "primary", "", None, None, 1),  # heater marker
            ("2026-06-26T12:00:00", "secondary", "Warm Side", 30.0, 40.0, 0),  # other terrarium
        ],
    )
    conn.commit()
    conn.close()
    client = TestClient(api.app)
    resp = client.get("/api/sensors/history", params={
        "start": "2026-06-26T00:00:00", "end": "2026-06-27T00:00:00", "terrarium": "primary"})
    assert resp.status_code == 200
    records = resp.json()
    assert len(records) == 2
    assert records[0]["probes"]["Upper Perch"]["temp_c"] == 24.0
    assert records[0]["probes"]["Forest Floor"]["temp_c"] == 22.0
    # Heater marker row: heater flagged, no probes.
    assert records[1]["heater_active"] is True and records[1]["probes"] == {}


def test_api_history_rejects_bad_dates_and_reports_db_errors(temp_env, monkeypatch):
    client = TestClient(api.app)
    bad_date = client.get("/api/sensors/history", params={
        "start": "not-a-date", "end": "2026-06-27T00:00:00", "terrarium": "primary"})
    assert bad_date.status_code == 400

    monkeypatch.setattr(api, "get_db_connection", MagicMock(side_effect=sqlite3.Error("db down")))
    db_error = client.get("/api/sensors/history", params={
        "start": "2026-06-26T00:00:00", "end": "2026-06-27T00:00:00", "terrarium": "primary"})
    assert db_error.status_code == 500
    assert "Database query failed" in db_error.json()["detail"]


def test_api_map_get_put_roundtrip(temp_env):
    client = TestClient(api.app)
    assert client.get("/api/sensors/map").json() == {"probes": []}
    body = {"probes": [
        {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
        {"channel": 4, "terrarium": "secondary", "label": "Warm Side"},
        {"channel": 99, "terrarium": "x", "label": "bad"},  # dropped by normalization
    ]}
    put = client.put("/api/sensors/map", json=body)
    assert put.status_code == 200
    probes = put.json()["probes"]
    assert {p["channel"] for p in probes} == {0, 4}
    # Persisted and reloadable.
    assert {p["channel"] for p in client.get("/api/sensors/map").json()["probes"]} == {0, 4}


def test_api_scan_reports_detected_and_assignments(temp_env):
    with open(temp_env["detected_path"], "w") as f:
        json.dump([0, 1, 4], f)
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [{"channel": 0, "terrarium": "primary", "label": "Upper Perch"}]}, f)
    client = TestClient(api.app)
    data = client.get("/api/sensors/scan").json()
    assert data["detected_channels"] == [0, 1, 4]
    assert data["unassigned_detected"] == [1, 4]
    ch0 = next(c for c in data["channels"] if c["channel"] == 0)
    assert ch0["detected"] is True and ch0["terrarium"] == "primary"
    ch1 = next(c for c in data["channels"] if c["channel"] == 1)
    assert ch1["detected"] is True and ch1["terrarium"] is None


def test_api_history_exists_uses_normalized_labels(temp_env):
    """The check must report history against the labels the Pi will actually persist. When two
    channels request the same label, only the first keeps it (with its history); the second is
    auto-disambiguated to a fresh, empty series — so a purge can't target the still-active series."""
    daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    conn.executemany(
        "INSERT INTO sensor_samples (timestamp, terrarium, label, temp_c, humidity_pct, heater_active) VALUES (?,?,?,?,?,?)",
        [
            ("2026-06-26T12:00:00", "primary", "Warm Side", 24.0, 50.0, 0),
            ("2026-06-26T12:15:00", "primary", "Warm Side", 24.5, 51.0, 0),
        ],
    )
    conn.commit()
    conn.close()
    client = TestClient(api.app)
    resp = client.post("/api/sensors/history/exists", json={"probes": [
        {"channel": 0, "terrarium": "primary", "label": "Warm Side"},
        {"channel": 1, "terrarium": "primary", "label": "Warm Side"},  # -> "Warm Side (ch1)"
    ]})
    assert resp.status_code == 200
    by_channel = {p["channel"]: p for p in resp.json()["probes"]}
    assert by_channel[0]["label"] == "Warm Side" and by_channel[0]["count"] == 2
    assert by_channel[0]["last"] == "2026-06-26T12:15:00"
    # The disambiguated probe reports a fresh series with no history, so it won't be flagged/purged.
    assert by_channel[1]["label"] == "Warm Side (ch1)" and by_channel[1]["count"] == 0


def test_api_history_exists_reports_db_errors(temp_env, monkeypatch):
    client = TestClient(api.app)
    monkeypatch.setattr(api, "get_db_connection", MagicMock(side_effect=sqlite3.Error("db down")))
    resp = client.post("/api/sensors/history/exists", json={"probes": [{"channel": 0, "terrarium": "primary", "label": "Top"}]})
    assert resp.status_code == 500
    assert "History existence check failed" in resp.json()["detail"]


def test_api_map_put_with_purge(temp_env):
    """PUT /map can purge history for series in the SAME request. Purge is restricted to labels that
    end up in the saved (normalised) map, so an unrelated series is never deleted."""
    daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    conn.executemany(
        "INSERT INTO sensor_samples (timestamp, terrarium, label, temp_c, humidity_pct, heater_active) VALUES (?,?,?,?,?,?)",
        [
            ("2026-06-26T12:00:00", "primary", "Warm Side", 24.0, 50.0, 0),
            ("2026-06-26T12:00:00", "primary", "Cool Side", 22.0, 60.0, 0),
        ],
    )
    conn.commit()
    conn.close()
    client = TestClient(api.app)
    put = client.put("/api/sensors/map", json={
        "probes": [{"channel": 0, "terrarium": "primary", "label": "Warm Side"}],
        "purge": [
            {"terrarium": "primary", "label": "Warm Side"},  # in the saved map -> purged
            {"terrarium": "primary", "label": "Cool Side"},  # NOT in the saved map -> ignored
        ],
    })
    assert put.status_code == 200
    purged = {(p["terrarium"], p["label"]): p["deleted"] for p in put.json()["purged"]}
    assert purged == {("primary", "Warm Side"): 1}
    # Map persisted, Warm Side history gone, Cool Side history left intact (was not in the map).
    assert {p["channel"] for p in client.get("/api/sensors/map").json()["probes"]} == {0}
    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT label, COUNT(*) FROM sensor_samples GROUP BY label").fetchall()
    conn.close()
    assert rows == [("Cool Side", 1)]


def test_purge_requested_history_ignores_invalid_and_duplicate_targets(temp_env):
    daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    conn.executemany(
        "INSERT INTO sensor_samples (timestamp, terrarium, label, temp_c, humidity_pct, heater_active) VALUES (?,?,?,?,?,?)",
        [
            ("2026-06-26T12:00:00", "primary", "Top", 24.0, 50.0, 0),
            ("2026-06-26T12:00:00", "primary", "Other", 22.0, 60.0, 0),
        ],
    )
    conn.commit()
    conn.close()

    purged = api._purge_requested_history([
        "bad",
        {"terrarium": "primary", "label": "Top"},
        {"terrarium": "primary", "label": "Top"},
        {"terrarium": "primary", "label": "Other"},
    ], [{"terrarium": "primary", "label": "Top"}])
    assert purged == [{"terrarium": "primary", "label": "Top", "deleted": 1}]
    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT label FROM sensor_samples").fetchall()
    conn.close()
    assert rows == [("Other",)]


def test_api_map_put_reports_purge_errors(temp_env, monkeypatch):
    client = TestClient(api.app)
    monkeypatch.setattr(api, "_purge_requested_history", MagicMock(side_effect=RuntimeError("purge failed")))
    put = client.put("/api/sensors/map", json={
        "probes": [{"channel": 0, "terrarium": "primary", "label": "Warm Side"}],
        "purge": [{"terrarium": "primary", "label": "Warm Side"}]
    })
    assert put.status_code == 200
    assert put.json()["purge_error"] == "purge failed"


def test_api_map_put_without_purge_keeps_history(temp_env):
    daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    conn.execute(
        "INSERT INTO sensor_samples (timestamp, terrarium, label, temp_c, humidity_pct, heater_active) VALUES (?,?,?,?,?,?)",
        ("2026-06-26T12:00:00", "primary", "Warm Side", 24.0, 50.0, 0),
    )
    conn.commit()
    conn.close()
    client = TestClient(api.app)
    put = client.put("/api/sensors/map", json={"probes": [{"channel": 0, "terrarium": "primary", "label": "Warm Side"}]})
    assert put.status_code == 200 and put.json()["purged"] == []
    conn = sqlite3.connect(temp_env["db_path"])
    count = conn.execute("SELECT COUNT(*) FROM sensor_samples WHERE label = 'Warm Side'").fetchone()[0]
    conn.close()
    assert count == 1


def test_api_health(temp_env):
    daemon.write_latest_atomic("primary", {"timestamp": "2026-06-26T19:30:00", "probes": {}})
    client = TestClient(api.app)
    resp = client.get("/api/sensors/health?terrarium=primary")
    assert resp.status_code == 200
    assert resp.json()["latest_file_exists"] is True


def test_api_health_reports_offline_and_stale(temp_env, monkeypatch):
    client = TestClient(api.app)
    offline = client.get("/api/sensors/health?terrarium=primary").json()
    assert offline["status"] == "offline/uninitialized"

    daemon.write_latest_atomic("primary", {"timestamp": "old", "probes": {}})
    old_time = os.path.getmtime(temp_env["latest_template"].format("primary"))
    monkeypatch.setattr(api.time, "time", lambda: old_time + 1300)
    stale = client.get("/api/sensors/health?terrarium=primary").json()
    assert stale["status"] == "stale"


# ─── Review round 3: validation, disambiguation, legacy migration ────

def test_normalize_rejects_invalid_terrarium_ids():
    raw = {"probes": [
        {"channel": 0, "terrarium": "../etc", "label": "x"},
        {"channel": 1, "terrarium": "Bad Id!", "label": "y"},
        {"channel": 2, "terrarium": "primary", "label": "ok"},
    ]}
    result = normalize_sensor_map(raw)
    assert [p["terrarium"] for p in result] == ["primary"]


def test_normalize_disambiguates_duplicate_labels():
    raw = {"probes": [
        {"channel": 0, "terrarium": "primary", "label": "Warm Side"},
        {"channel": 1, "terrarium": "primary", "label": "Warm Side"},   # same terrarium+label -> suffixed
        {"channel": 2, "terrarium": "secondary", "label": "Warm Side"},  # different terrarium -> no clash
    ]}
    pairs = {(p["terrarium"], p["label"]) for p in normalize_sensor_map(raw)}
    assert ("primary", "Warm Side") in pairs
    assert ("primary", "Warm Side (ch1)") in pairs
    assert ("secondary", "Warm Side") in pairs


def test_api_put_map_drops_invalid_terrarium(temp_env):
    client = TestClient(api.app)
    resp = client.put("/api/sensors/map", json={"probes": [
        {"channel": 0, "terrarium": "../evil", "label": "x"},
        {"channel": 1, "terrarium": "primary", "label": "Upper Perch"},
    ]})
    assert resp.status_code == 200
    assert [p["terrarium"] for p in resp.json()["probes"]] == ["primary"]


def test_write_latest_atomic_refuses_bad_terrarium(temp_env):
    # Defense-in-depth: never embed a non-slug id in a cache path.
    daemon.write_latest_atomic("../evil", {"x": 1})
    assert not os.path.exists(os.path.join(temp_env["tmpdir"], "..", "evil"))
    assert not os.path.exists(temp_env["latest_template"].format("../evil"))
