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
        monkeypatch.setattr(daemon, "LAST_READ_TIMESTAMPS", {})
        monkeypatch.setattr(daemon, "LAST_READINGS", {})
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


def test_server_runtime_config_retains_only_on_transient_refresh(monkeypatch):
    valid = MagicMock()
    monkeypatch.setattr(daemon, "_SERVER_CONFIG", None)
    monkeypatch.setattr(daemon, "load_effective_config", MagicMock(side_effect=[valid, daemon.SensorConfigTransientError("busy")]))
    assert daemon.load_runtime_config() is valid
    assert daemon.load_runtime_config() is valid


def test_server_runtime_config_clears_cache_on_integrity_failure(monkeypatch):
    monkeypatch.setattr(daemon, "_SERVER_CONFIG", MagicMock())
    monkeypatch.setattr(daemon, "load_effective_config", MagicMock(side_effect=daemon.SensorConfigAuthorityError("invalid")))
    with pytest.raises(daemon.SensorConfigAuthorityError):
        daemon.load_runtime_config()
    assert daemon._SERVER_CONFIG is None


def test_server_runtime_config_initial_transient_failure_is_not_hidden(monkeypatch):
    monkeypatch.setattr(daemon, "_SERVER_CONFIG", None)
    monkeypatch.setattr(daemon, "load_effective_config", MagicMock(side_effect=daemon.SensorConfigTransientError("busy")))
    with pytest.raises(daemon.SensorConfigTransientError):
        daemon.load_runtime_config()


# ─── Config / map normalization ──────────────────────────────────────

def test_normalize_sensor_map_filters_and_dedupes():
    raw = {"probes": [
        {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
        {"channel": 1, "terrarium": "primary"},                 # missing label -> defaulted
        {"channel": 99, "terrarium": "primary", "label": "x"},  # out of range -> dropped
        {"channel": 2, "terrarium": "", "label": "y"},       # missing terrarium -> dropped
        {"channel": 0, "terrarium": "secondary", "label": "Warm"},  # duplicate channel -> last wins
        "not-a-dict",
    ]}
    result = normalize_sensor_map(raw)
    by_channel = {p["channel"]: p for p in result}
    assert set(by_channel) == {0, 1}
    assert by_channel[0]["terrarium"] == "secondary"      # last assignment wins
    assert by_channel[1]["label"] == "Probe 1"        # default label applied


def test_normalize_sensor_map_rejects_non_maps_and_invalid_ids():
    assert normalize_sensor_map(None) == []
    assert normalize_sensor_map("bad") == []
    assert normalize_sensor_map({"probes": "bad"}) == []
    assert normalize_sensor_map([
        {"channel": "bad", "terrarium": "primary", "label": "Bad Channel"},
        {"channel": 0, "terrarium": "primary", "label": "From List"}
    ]) == [{"channel": 0, "terrarium": "primary", "label": "From List"}]
    assert daemon.is_valid_terrarium_id("") is False
    assert daemon.is_valid_terrarium_id("Upper") is False
    assert daemon.is_valid_terrarium_id("bad/id") is False
    assert daemon.is_valid_terrarium_id("a" * 65) is False
    assert daemon.is_valid_terrarium_id("valid-id") is True


# ─── Daemon ──────────────────────────────────────────────────────────

def test_init_db_creates_narrow_table(temp_env):
    daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    cursor = conn.cursor()
    cursor.execute("SELECT name FROM sqlite_master WHERE type='table';")
    tables = [r[0] for r in cursor.fetchall()]
    assert "sensor_samples" in tables
    assert "sensor_capture_faults" in tables
    cursor.execute("PRAGMA table_info(sensor_samples);")
    cols = {r[1] for r in cursor.fetchall()}
    assert {"timestamp", "terrarium", "label", "temp_c", "humidity_pct", "heater_active"} <= cols
    conn.close()


def test_init_db_refuses_malformed_present_sensor_map(temp_env, caplog):
    with open(temp_env["map_path"], "w") as handle:
        json.dump({"probes": "invalid"}, handle)
    with caplog.at_level(logging.CRITICAL):
        daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    assert conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_local_schema_migrations'").fetchone() is None
    conn.close()
    assert "Mapping boundary not activated: malformed sensor map" in caplog.text


def test_load_calibration_auto_creation(temp_env):
    assert not os.path.exists(temp_env["cal_path"])
    cal = daemon.load_calibration()
    assert os.path.exists(temp_env["cal_path"])
    assert cal == {}
    with open(temp_env["cal_path"], "w") as f:
        json.dump({"primary": {"probes": {"Upper Perch": {"temp_offset_c": 1.5}}}}, f)
    cal2 = daemon.load_calibration()
    assert cal2["primary"]["probes"]["Upper Perch"]["temp_offset_c"] == 1.5


def test_load_calibration_reports_creation_failure(temp_env, monkeypatch, caplog):
    monkeypatch.setattr(daemon.os, "makedirs", MagicMock(side_effect=OSError("read only")))
    with caplog.at_level(logging.ERROR):
        assert daemon.load_calibration() == {}
    assert "Failed to create default calibration file: read only" in caplog.text


def test_json_helpers_and_probe_offsets_handle_bad_inputs(temp_env, monkeypatch):
    missing_default = {"fallback": True}
    assert daemon._read_json(os.path.join(temp_env["tmpdir"], "missing.json"), missing_default) == missing_default
    bad_json = os.path.join(temp_env["tmpdir"], "bad.json")
    with open(bad_json, "w") as f:
        f.write("{not json")
    assert daemon._read_json(bad_json, missing_default) == missing_default

    daemon._write_json_atomic(os.path.join(temp_env["tmpdir"], "nested", "out.json"), {"ok": True})
    with open(os.path.join(temp_env["tmpdir"], "nested", "out.json")) as f:
        assert json.load(f) == {"ok": True}
    monkeypatch.setattr(daemon.os, "replace", MagicMock(side_effect=OSError("rename failed")))
    daemon._write_json_atomic(os.path.join(temp_env["tmpdir"], "nested", "failed.json"), {"ok": False})
    assert not os.path.exists(os.path.join(temp_env["tmpdir"], "nested", "failed.json"))

    assert daemon.get_probe_offsets({"primary": {"probes": {"Top": {"temp_offset_c": "1.5", "humidity_offset_pct": "-2"}}}}, "primary", "Top") == (1.5, -2.0)
    assert daemon.get_probe_offsets({"primary": {"probes": {"Top": "bad"}}}, "primary", "Top") == (0.0, 0.0)
    assert daemon.get_probe_offsets(None, "primary", "Top") == (0.0, 0.0)


def test_seed_sensor_map_if_missing(temp_env, monkeypatch):
    monkeypatch.setattr(daemon, "DEFAULT_SEED_TERRARIUM", "primary")
    # Only channels in DEFAULT_SEED_LABELS that are detected get seeded (to primary).
    daemon.seed_sensor_map_if_missing([0, 1, 2, 5])
    seeded = normalize_sensor_map(json.load(open(temp_env["map_path"])))
    assert {p["channel"] for p in seeded} == {0, 1, 2}
    assert all(p["terrarium"] == "primary" for p in seeded)
    # Idempotent: existing map is not overwritten.
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [{"channel": 7, "terrarium": "newt", "label": "Probe"}]}, f)
    daemon.seed_sensor_map_if_missing([0, 1, 2])
    after = normalize_sensor_map(json.load(open(temp_env["map_path"])))
    assert {p["channel"] for p in after} == {7}


def test_seed_sensor_map_without_default_writes_empty_map(temp_env, monkeypatch):
    monkeypatch.setattr(daemon, "DEFAULT_SEED_TERRARIUM", "")
    daemon.seed_sensor_map_if_missing([0, 1])
    assert json.load(open(temp_env["map_path"])) == {"probes": []}


def test_write_latest_atomic(temp_env):
    daemon.write_latest_atomic("primary", {"temp": 22.5})
    with open(temp_env["latest_template"].format("primary")) as f:
        assert json.load(f) == {"temp": 22.5}


def test_compute_metrics():
    readings = {
        "Top": {"temp_c": 26.0, "humidity_pct": 60.0},
        "Bottom": {"temp_c": 22.0, "humidity_pct": 75.0},
    }
    metrics = daemon.compute_metrics(readings)
    assert metrics["vertical_temp_gradient_c"] == 4.0
    assert metrics["humidity_spread_pct"] == 15.0
    # Single probe -> no spread.
    assert daemon.compute_metrics({"Only": {"temp_c": 22.0, "humidity_pct": 50.0}}) == {
        "vertical_temp_gradient_c": None, "humidity_spread_pct": None}


def test_detect_probes_only_returns_present_channels(temp_env):
    mock_sht31d.SHT31D.side_effect = lambda ch: _sensor()
    try:
        tca = _make_tca([0, 2, 3])
        probes = daemon.detect_probes(tca)
        assert set(probes.keys()) == {0, 2, 3}
    finally:
        mock_sht31d.SHT31D.side_effect = None


def test_detect_all_probes_direct_sensor_success_and_failure(temp_env):
    mock_sht31d.SHT31D.side_effect = lambda i2c: _sensor(21.0, 50.0)
    try:
        assert set(daemon.detect_all_probes(MagicMock(), None).keys()) == {0}
    finally:
        mock_sht31d.SHT31D.side_effect = None

    mock_sht31d.SHT31D.side_effect = OSError("no direct sensor")
    try:
        assert daemon.detect_all_probes(MagicMock(), None) == {}
    finally:
        mock_sht31d.SHT31D.side_effect = None


def test_signal_handler_and_interruptible_sleep(monkeypatch):
    monkeypatch.setattr(daemon.time, "time", MagicMock(side_effect=[0, 0.5, 2]))
    sleep = MagicMock()
    monkeypatch.setattr(daemon.time, "sleep", sleep)
    daemon.running = True
    daemon.interruptible_sleep(1)
    sleep.assert_called_once_with(1)

    daemon.running = True
    daemon.signal_handler(15, None)
    assert daemon.running is False
    daemon.running = True


def test_persist_terrarium_readings(temp_env):
    daemon.init_db()
    readings = {"Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0},
                "Forest Floor": {"temp_c": 22.0, "humidity_pct": 58.0}}
    daemon.persist_terrarium_readings("2026-06-26T12:00:00", "primary", readings, 0)
    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT terrarium, label, temp_c FROM sensor_samples ORDER BY label").fetchall()
    conn.close()
    assert rows == [("primary", "Forest Floor", 22.0), ("primary", "Upper Perch", 24.0)]
    assert sqlite3.connect(temp_env["db_path"]).execute("SELECT projection_name,COUNT(*) FROM sensor_sample_event_map GROUP BY projection_name ORDER BY projection_name").fetchall() == [("humidity", 2), ("temperature", 2)]
    cached = json.load(open(temp_env["latest_template"].format("primary")))
    assert cached["probes"]["Upper Perch"]["temp_c"] == 24.0
    assert cached["computed"]["vertical_temp_gradient_c"] == 2.0


def test_record_heater_markers(temp_env):
    daemon.init_db()
    daemon.record_heater_markers("2026-06-26T12:30:00", ["primary", "secondary"])
    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute(
        "SELECT terrarium, label, temp_c, heater_active FROM sensor_samples WHERE timestamp=?",
        ("2026-06-26T12:30:00",)).fetchall()
    conn.close()
    assert sorted(rows) == [("primary", "", None, 1), ("secondary", "", None, 1)]
    assert sqlite3.connect(temp_env["db_path"]).execute("SELECT projection_name,COUNT(*) FROM sensor_sample_event_map GROUP BY projection_name").fetchall() == [("heater-marker", 2)]
    cached = json.load(open(temp_env["latest_template"].format("primary")))
    assert cached["heater_active"] is True and cached["probes"] == {}


def test_heater_marker_failure_isolated_per_terrarium(temp_env, monkeypatch):
    daemon.init_db()
    real_provider = daemon.OUTBOX_ASSIGNMENT_PROVIDER
    def provider(terrarium, label):
        if terrarium == "middle":
            return None
        return real_provider(terrarium, label)
    monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", provider)
    daemon.record_heater_markers("2026-06-26T12:30:00Z", ["primary", "middle", "secondary"])
    connection = sqlite3.connect(temp_env["db_path"])
    rows = connection.execute(
        "SELECT terrarium FROM sensor_samples WHERE heater_active=1 ORDER BY terrarium").fetchall()
    faults = connection.execute(
        "SELECT terrarium,label,reason FROM sensor_capture_faults ORDER BY terrarium").fetchall()
    connection.close()
    assert rows == [("middle",), ("primary",), ("secondary",)]
    assert faults == [("middle", "", "unprovisioned")]


@pytest.mark.parametrize("failure,level,message", [
    (daemon.SensorOutboxHardCapError("full"), logging.CRITICAL, "Instrumentation hard cap"),
    (RuntimeError("db"), logging.ERROR, "Failed to record heater marker"),
])
def test_heater_marker_failures_are_logged_per_terrarium(temp_env, monkeypatch, caplog,
                                                         failure, level, message):
    daemon.init_db()
    monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", lambda *_: ({}, b"c", b"a"))
    monkeypatch.setattr(daemon._outbox_store(), "prepare_mapped", MagicMock(side_effect=failure))
    with caplog.at_level(level):
        daemon.record_heater_markers("2026-06-26T12:30:00Z", ["primary"])
    assert message in caplog.text


def test_daemon_quota_is_configurable_and_validated(temp_env, monkeypatch):
    monkeypatch.setenv("SENSOR_OUTBOX_QUOTA_BYTES", str(daemon.OUTBOX_RESERVE_BYTES + 1000))
    assert daemon._outbox_quota_bytes() == daemon.OUTBOX_RESERVE_BYTES + 1000
    monkeypatch.setenv("SENSOR_OUTBOX_QUOTA_BYTES", "not-a-number")
    with pytest.raises(ValueError, match="positive integer"):
        daemon._outbox_quota_bytes()
    monkeypatch.setenv("SENSOR_OUTBOX_QUOTA_BYTES", str(daemon.OUTBOX_RESERVE_BYTES))
    with pytest.raises(ValueError, match="exceed"):
        daemon._outbox_quota_bytes()


def test_record_and_persist_log_database_errors(temp_env, monkeypatch):
    monkeypatch.setattr(daemon.sqlite3, "connect", MagicMock(side_effect=sqlite3.Error("db down")))
    daemon.record_heater_markers("2026-06-26T12:30:00", ["primary"])
    daemon.persist_terrarium_readings("2026-06-26T12:00:00", "primary", {"Top": {"temp_c": 1}}, 0)
    assert json.load(open(temp_env["latest_template"].format("primary")))["probes"]["Top"]["temp_c"] == 1


def test_default_assignment_provider_is_real_provisioning_path(temp_env):
    assignment = daemon.OUTBOX_ASSIGNMENT_PROVIDER("primary", "Upper Perch")
    assert assignment[0]["terrarium_id"] == "primary"
    assert assignment[1:] == (b"config", b"calibration")


def test_provisioning_client_is_cached_and_invalid_identity_fails_closed(temp_env, monkeypatch):
    client = daemon._provisioning_client()
    assert client.secret == bytes(32)
    assert client is daemon._provisioning_client()
    daemon.OUTBOX_PROVISIONING_CLIENT = None
    monkeypatch.setenv("SENSOR_CREDENTIAL_ID", "bad identity")
    assert daemon._provisioning_client() is None
    assert daemon._provisioned_assignment("primary", "Upper Perch") is None


def test_provisioning_client_accepts_server_base64url_secret(temp_env, monkeypatch):
    issued = base64.urlsafe_b64encode(bytes(range(32))).decode().rstrip("=")
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", issued)
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    assert daemon._provisioning_client().secret == bytes(range(32))


def test_provisioning_client_rejects_noncanonical_decodable_secret(temp_env, monkeypatch):
    issued = base64.urlsafe_b64encode(bytes(range(32))).decode().rstrip("=")
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    index = alphabet.index(issued[-1])
    replacement = alphabet[(index & 0b110000) | ((index + 1) & 0b001111)]
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", issued[:-1] + replacement)
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    assert daemon._provisioning_client() is None


def test_provisioning_client_fails_closed_when_constructor_rejects(temp_env, monkeypatch):
    issued = base64.urlsafe_b64encode(bytes(range(32))).decode().rstrip("=")
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", issued)
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    monkeypatch.setattr(daemon, "SensorProvisioningClient",
                        MagicMock(side_effect=daemon.ProvisioningError("invalid identity")))
    assert daemon._provisioning_client() is None


@pytest.mark.parametrize("secret", ["00" * 32, "A" * 42, "A" * 43 + "=", "*" * 43])
def test_provisioning_client_rejects_noncanonical_credentials(temp_env, monkeypatch, secret):
    monkeypatch.setenv("SENSOR_CREDENTIAL_SECRET", secret)
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    assert daemon._provisioning_client() is None


def test_assignment_provider_uses_public_exact_lookup_before_mapping_boundary(monkeypatch, tmp_path):
    client = MagicMock()
    expected = ({"terrarium_id": "newt", "label": "Canopy"}, b"cfg", b"cal")
    client.provisioned_assignment.return_value = expected
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", client)
    monkeypatch.setattr(daemon, "DB_PATH", str(tmp_path / "pre-boundary.db"))
    assert daemon._provisioned_assignment("newt", "Canopy") == expected
    client.provisioned_assignment.assert_called_once_with("newt", "Canopy")


def test_outbox_store_without_provisioning_client_fails_closed(temp_env, monkeypatch):
    monkeypatch.setattr(daemon, "OUTBOX_PROVISIONING_CLIENT", None)
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: None)
    monkeypatch.setattr(daemon, "OUTBOX_STORE", None)
    store = daemon._outbox_store()
    assert store.provisioning_gate({}, b"config", b"calibration") is False


def test_outbox_store_is_initialized_once(temp_env, monkeypatch):
    daemon.init_db()
    monkeypatch.setattr(daemon, "OUTBOX_STORE", None)
    first = daemon._outbox_store()
    assert first is not None
    assert daemon._outbox_store() is first


def test_outbox_capture_refuses_without_a_provisioned_assignment(temp_env, monkeypatch):
    daemon.init_db()
    monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", lambda terrarium, label: None)
    conn = sqlite3.connect(temp_env["db_path"])
    try:
        with pytest.raises(daemon.SensorOutboxError, match="No provisioned outbox assignment"):
            daemon._outbox_capture("primary", "Upper Perch", {
                "event_type": "reading", "observed_at_utc": "2026-06-26T12:00:00Z",
                "original_timestamp": "2026-06-26T12:00:00Z", "source_timezone": "UTC",
            }, conn)
    finally:
        conn.close()


def test_outbox_capture_reading_dispatches_successfully(temp_env):
    daemon.init_db()
    connection = sqlite3.connect(temp_env["db_path"])
    event = daemon._outbox_capture("primary", "Upper Perch", {
        "event_type": "reading", "observed_at_utc": "2026-06-26T12:00:00Z",
        "original_timestamp": "2026-06-26T12:00:00Z", "source_timezone": "UTC",
        "raw_value": 20.0, "raw_unit": "C", "calibrated_value": 21.0,
        "calibrated_unit": "C",
    }, connection)
    connection.commit()
    connection.close()
    assert event["raw_value"] == 20.0 and event["calibrated_value"] == 21.0


def test_reading_outbox_preserves_raw_calibrated_humidity_and_timezone(temp_env, monkeypatch):
    daemon.init_db()
    monkeypatch.setenv("TZ", "America/New_York")
    stamp = "2026-06-26T12:00:00-04:00"
    daemon.persist_terrarium_readings(stamp, "primary", {
        "Upper Perch": {
            "raw_temp_c": 20.0, "temp_c": 21.5,
            "raw_humidity_pct": 50.0, "humidity_pct": 47.0,
            "original_timestamp": stamp, "source_timezone": daemon._source_timezone(),
        },
    }, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    events = [json.loads(row[0]) for row in connection.execute(
        "SELECT event_json FROM sensor_outbox ORDER BY sequence")]
    connection.close()

    assert [(event["raw_value"], event["calibrated_value"], event["raw_unit"])
            for event in events] == [(20.0, 21.5, "C"), (50.0, 47.0, "%")]
    assert all(event["observed_at_utc"] == "2026-06-26T16:00:00.000Z" for event in events)
    assert all(event["original_timestamp"] == stamp for event in events)
    assert all(event["source_timezone"] == "America/New_York" for event in events)


def test_probe_row_and_both_events_rollback_together(temp_env, monkeypatch):
    daemon.init_db()
    store = daemon._outbox_store()
    original = store._reading_fields
    calls = 0

    def fail_second(**fields):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise daemon.SensorOutboxError("humidity rejected")
        return original(**fields)

    monkeypatch.setattr(store, "_reading_fields", fail_second)
    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"raw_temp_c": 20.0, "temp_c": 21.0,
                        "raw_humidity_pct": 50.0, "humidity_pct": 51.0},
    }, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (1,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox_sequences").fetchone() == (0,)
    assert connection.execute(
        "SELECT terrarium,label,reason FROM sensor_capture_faults").fetchone() == (
            "primary", "Upper Perch", "local_storage")
    connection.close()


def test_sample_insert_failure_rolls_back_both_final_events(temp_env):
    daemon.init_db()
    connection = sqlite3.connect(temp_env["db_path"])
    connection.execute("""
        CREATE TRIGGER reject_sample BEFORE INSERT ON sensor_samples
        BEGIN SELECT RAISE(ABORT, 'sample rejected'); END
    """)
    connection.commit()
    connection.close()

    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"raw_temp_c": 20.0, "temp_c": 21.0,
                        "raw_humidity_pct": 50.0, "humidity_pct": 51.0},
    }, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (0,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE event_type='reading'").fetchone() == (0,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE delivery_state='reserved'").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_sample_event_map").fetchone() == (0,)
    connection.close()


def test_source_timezone_discovers_iana_zone_and_falls_back(monkeypatch):
    monkeypatch.delenv("TZ", raising=False)
    monkeypatch.setattr(daemon.os, "readlink", lambda _path: "/usr/share/zoneinfo/Europe/London")
    assert daemon._source_timezone() == "Europe/London"
    monkeypatch.setattr(daemon.os, "readlink", MagicMock(side_effect=OSError("missing")))
    assert daemon._source_timezone() == "UTC"


@pytest.mark.parametrize("stamp", [None, 17, "26-06-2026 12:00", "not-a-timestamp"])
def test_outbox_capture_rejects_unusable_observation_timestamps(temp_env, stamp):
    """An unparseable observation time must refuse rather than be silently coerced: the timestamp
    is part of the hashed event identity the server verifies."""
    daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    try:
        with pytest.raises(daemon.SensorOutboxError, match="timestamp is invalid"):
            daemon._outbox_capture("primary", "Upper Perch", {
                "event_type": "reading", "observed_at_utc": stamp,
                "original_timestamp": "2026-06-26T12:00:00Z", "source_timezone": "UTC",
            }, conn)
    finally:
        conn.close()


def test_capture_paths_refuse_without_provisioning_and_keep_local_cache(temp_env, monkeypatch, caplog):
    daemon.init_db()
    monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", lambda terrarium, label: None)
    with caplog.at_level(logging.ERROR):
        daemon.record_heater_markers("2026-06-26T12:30:00", ["primary"])
        daemon.persist_terrarium_readings("2026-06-26T12:00:00", "primary",
                                          {"Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    assert "Outbox capture blocked; local history retained" in caplog.text
    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT COUNT(*) FROM sensor_samples").fetchone()[0]
    faults = conn.execute(
        "SELECT terrarium,label,reason FROM sensor_capture_faults ORDER BY timestamp").fetchall()
    finals = conn.execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE event_type != 'gap_marker'").fetchone()[0]
    conn.close()
    assert rows == 2
    assert set(faults) == {
        ("primary", "Upper Perch", "unprovisioned"),
        ("primary", "", "unprovisioned"),
    }
    assert finals == 0


def test_capture_paths_report_the_hard_cap_as_a_critical_fault(temp_env, monkeypatch, caplog):
    """A full outbox must be loud. Silently continuing would let history look continuous while
    readings were being discarded."""
    daemon.init_db()
    monkeypatch.setattr(daemon, "OUTBOX_QUOTA_BYTES", daemon.OUTBOX_RESERVE_BYTES + 1000)
    daemon.OUTBOX_STORE = None
    daemon.init_db()
    readings = {"Upper Perch": {"raw_temp_c": 24.0, "temp_c": 24.0,
                                 "raw_humidity_pct": 50.0, "humidity_pct": 50.0}}
    with caplog.at_level(logging.CRITICAL):
        daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", readings, 0)
    assert "Instrumentation hard cap while persisting primary" in caplog.text
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (1,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE event_type='reading'").fetchone() == (0,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE event_type='gap_marker' "
        "AND json_extract(event_json, '$.gap_reason')='local_storage'").fetchone() == (0,)
    assert connection.execute(
        "SELECT reason FROM sensor_capture_faults").fetchone() == ("unrepresented_local_history",)
    connection.close()


def test_failed_probe_does_not_suppress_later_labels(temp_env, monkeypatch, caplog):
    daemon.init_db()
    real_provider = daemon.OUTBOX_ASSIGNMENT_PROVIDER

    def provider(terrarium, label):
        if label == "Shaded Canopy":
            return None
        return real_provider(terrarium, label)

    monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", provider)
    readings = {
        "Upper Perch": {"raw_temp_c": 20.0, "temp_c": 21.0,
                        "raw_humidity_pct": 50.0, "humidity_pct": 51.0},
        "Shaded Canopy": {"raw_temp_c": 22.0, "temp_c": 23.0,
                           "raw_humidity_pct": 52.0, "humidity_pct": 53.0},
        "Forest Floor": {"raw_temp_c": 24.0, "temp_c": 25.0,
                         "raw_humidity_pct": 54.0, "humidity_pct": 55.0},
    }
    with caplog.at_level(logging.ERROR):
        daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", readings, 0)

    connection = sqlite3.connect(temp_env["db_path"])
    samples = connection.execute(
        "SELECT label FROM sensor_samples ORDER BY label").fetchall()
    events = connection.execute(
        "SELECT json_extract(event_json, '$.label'),COUNT(*) FROM sensor_outbox "
        "WHERE event_type='reading' GROUP BY json_extract(event_json, '$.label') ORDER BY 1"
    ).fetchall()
    connection.close()
    assert samples == [("Forest Floor",), ("Shaded Canopy",), ("Upper Perch",)]
    assert events == [("Forest Floor", 2), ("Upper Perch", 2)]
    assert "Outbox capture blocked; local history retained" in caplog.text
