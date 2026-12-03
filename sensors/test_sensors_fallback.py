"""Focused invariant tests for degraded sensor outbox capture."""

import asyncio
import json
import logging
import sqlite3
from types import MappingProxyType
from unittest.mock import MagicMock

import pytest

from sensors.test_sensors import api, daemon, temp_env
import sensors.sensor_daemon_support as support
from sensors.sensor_buzz_status import capture_binding


@pytest.mark.parametrize(("error", "status"), [
    (daemon.SensorConfigTransientError("busy"), daemon.TRANSIENT_CONFIG_EXIT_STATUS),
    (daemon.SensorConfigAuthorityError("invalid"), daemon.PERMANENT_CONFIG_EXIT_STATUS),
])
def test_server_config_startup_errors_use_distinct_exit_statuses(monkeypatch, error, status):
    monkeypatch.setattr(daemon, "CONFIG_SOURCE", "server")
    monkeypatch.setattr(daemon, "init_db", lambda: None)
    monkeypatch.setattr(daemon, "load_runtime_config", MagicMock(side_effect=error))
    with pytest.raises(SystemExit) as stopped:
        daemon.main()
    assert stopped.value.code == status


@pytest.mark.parametrize(("error", "status"), [
    (api.SensorConfigTransientError("busy"), 75),
    (api.SensorConfigAuthorityError("invalid"), 78),
])
def test_api_server_lifespan_refuses_unavailable_authority(monkeypatch, error, status):
    monkeypatch.setattr(api, "CONFIG_SOURCE", "server")
    monkeypatch.setattr(api, "load_effective_config", MagicMock(side_effect=error))

    async def enter():
        async with api.lifespan(api.app):
            raise AssertionError("server API must not start")

    with pytest.raises(SystemExit) as stopped:
        asyncio.run(enter())
    assert stopped.value.code == status


def test_api_lifespan_validates_server_then_serves_and_pi_skips_validation(monkeypatch):
    load = MagicMock(return_value=MagicMock())
    monkeypatch.setattr(api, "load_effective_config", load)

    async def enter(source):
        monkeypatch.setattr(api, "CONFIG_SOURCE", source)
        async with api.lifespan(api.app):
            return "served"

    assert asyncio.run(enter("server")) == "served"
    load.assert_called_once_with(api.DB_PATH)
    load.reset_mock()
    assert asyncio.run(enter("pi")) == "served"
    load.assert_not_called()


@pytest.mark.parametrize(("error", "status"), [
    (api.SensorConfigTransientError("busy"), 75),
    (api.SensorConfigAuthorityError("invalid"), 78),
])
def test_api_executable_preflight_uses_exact_status(monkeypatch, error, status):
    monkeypatch.setattr(api, "CONFIG_SOURCE", "server")
    monkeypatch.setattr(api, "load_effective_config", MagicMock(side_effect=error))
    run = MagicMock()
    with pytest.raises(SystemExit) as stopped:
        api.main(run)
    assert stopped.value.code == status
    run.assert_not_called()


def test_api_executable_pi_mode_skips_preflight_and_runs_server(monkeypatch):
    monkeypatch.setattr(api, "CONFIG_SOURCE", "pi")
    load = MagicMock(); run = MagicMock()
    monkeypatch.setattr(api, "load_effective_config", load)
    api.main(run)
    load.assert_not_called()
    run.assert_called_once_with("sensor_api:app", host="0.0.0.0", port=8080)


def test_server_map_accessor_returns_snapshot_without_local_file_read(monkeypatch):
    effective = MagicMock()
    effective.map.return_value = [{"channel": 0, "terrarium": "terra", "label": "Probe"}]
    monkeypatch.setattr(daemon, "CONFIG_SOURCE", "server")
    monkeypatch.setattr(daemon, "_SERVER_CONFIG", effective)
    monkeypatch.setattr(daemon, "_read_json", MagicMock(side_effect=AssertionError("local map read")))
    monkeypatch.setattr(support, "_read_json", MagicMock(side_effect=AssertionError("local map read")))
    assert daemon.load_sensor_map() == [{"channel": 0, "terrarium": "terra", "label": "Probe"}]
    monkeypatch.setattr(daemon, "_SERVER_CONFIG", None)
    assert daemon.load_sensor_map() == []


def test_server_cycle_applies_authoritative_calibration_and_snapshot(temp_env, monkeypatch):
    assignment = {
        "terrarium_id": "primary", "label": "Probe", "producer_id": "producer",
        "generation_id": "generation", "fence": 2, "config_revision_id": "config",
        "config_revision_sha256": "a" * 64, "calibration_revision_id": "calibration",
        "calibration_revision_sha256": "b" * 64, "slot": "active", "config_hex": b"config".hex(),
        "calibration_hex": b"calibration".hex(),
    }
    effective = MagicMock()
    effective.map.return_value = [{"channel": 0, "terrarium": "primary", "label": "Probe"}]
    effective.calibration_for.return_value = (1.5, -2.0)
    effective.assignments = (MappingProxyType(assignment),)
    probe = MagicMock(temperature=20.0, relative_humidity=50.0)
    i2c = MagicMock(); i2c.scan.return_value = []
    persisted = MagicMock(side_effect=lambda *_args: setattr(daemon, "running", False))
    monkeypatch.setattr(daemon, "CONFIG_SOURCE", "server")
    monkeypatch.setattr(daemon, "load_effective_config", MagicMock(return_value=effective))
    monkeypatch.setattr(daemon, "load_sensor_map", lambda: effective.map())
    monkeypatch.setattr(daemon, "load_calibration", MagicMock(side_effect=AssertionError("local calibration read")))
    monkeypatch.setattr(daemon, "seed_sensor_map_if_missing", MagicMock(side_effect=AssertionError("local map seed")))
    monkeypatch.setattr(support, "seed_sensor_map_if_missing", MagicMock(side_effect=AssertionError("local map seed")))
    monkeypatch.setattr(daemon.busio, "I2C", MagicMock(return_value=i2c))
    monkeypatch.setattr(daemon, "detect_all_probes", MagicMock(return_value={0: probe}))
    monkeypatch.setattr(support, "detect_all_probes", MagicMock(return_value={0: probe}))
    monkeypatch.setattr(daemon, "persist_terrarium_readings", persisted)
    monkeypatch.setattr(support, "persist_terrarium_readings", persisted)
    monkeypatch.setattr(daemon, "interruptible_sleep", lambda _seconds: None)
    daemon.running = True
    daemon.main()
    readings = persisted.call_args.args[2]
    assert readings["Probe"]["raw_temp_c"] == 20.0
    assert readings["Probe"]["temp_c"] == 21.5
    assert readings["Probe"]["raw_humidity_pct"] == 50.0
    assert readings["Probe"]["humidity_pct"] == 48.0
    snapshot = persisted.call_args.args[4]
    assert persisted.call_args.args[5] == {"Probe": capture_binding((0, "primary", "Probe"), assignment, "server", None)}
    assert isinstance(snapshot[("primary", "Probe")][0], dict)
    assert set(snapshot[("primary", "Probe")][0]) == {
        "terrarium_id", "label", "producer_id", "generation_id", "fence",
        "config_revision_id", "config_revision_sha256", "calibration_revision_id",
        "calibration_revision_sha256",
    }
    assert daemon.SensorOutboxStore._assignment(snapshot[("primary", "Probe")][0])["generation_id"] == "generation"
    assert snapshot[("primary", "Probe")][1:] == (b"config", b"calibration")


def test_cycle_snapshot_exactly_matches_mapping_runtime_shape(temp_env):
    stored = {
        "terrarium_id": "terra", "label": "Probe", "slot": "active",
        "producer_id": "producer", "generation_id": "generation", "fence": 2,
        "config_revision_id": "config", "config_revision_sha256": "a" * 64,
        "calibration_revision_id": "calibration", "calibration_revision_sha256": "b" * 64,
        "config_hex": b"config".hex(), "calibration_hex": b"calibration".hex(),
    }
    connection = sqlite3.connect(temp_env["db_path"])
    connection.execute("""CREATE TABLE sensor_capture_assignments(
        terrarium_id TEXT,label TEXT,slot TEXT,producer_id TEXT,generation_id TEXT,fence INTEGER,
        config_revision_id TEXT,config_revision_sha256 TEXT,calibration_revision_id TEXT,
        calibration_revision_sha256 TEXT,config_hex TEXT,calibration_hex TEXT)""")
    connection.execute(
        "INSERT INTO sensor_capture_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", tuple(stored.values())
    )
    connection.commit()
    expected = daemon.mapped_active_assignment(connection, "terra", "Probe")
    connection.close()
    effective = MagicMock(assignments=(MappingProxyType(stored),))
    assert daemon.cycle_snapshot(effective)[("terra", "Probe")] == expected


def test_server_heater_marker_is_pi_local_without_false_capture_fault(temp_env, monkeypatch):
    daemon.init_db()
    monkeypatch.setattr(daemon, "CONFIG_SOURCE", "server")
    provider = MagicMock(side_effect=AssertionError("heater pseudo-assignment lookup"))
    monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", provider)
    daemon.record_heater_markers("2026-08-07T12:30:00", ["primary"])
    provider.assert_not_called()
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute(
        "SELECT label,heater_active FROM sensor_samples ORDER BY id DESC LIMIT 1"
    ).fetchone() == ("", 1)
    assert connection.execute("SELECT COUNT(*) FROM sensor_capture_faults").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    connection.close()
    latest = json.load(open(temp_env["latest_template"].format("primary")))
    assert latest["heater_active"] is True and latest["probes"] == {}


def _lineage(terrarium="primary", label="Upper Perch"):
    return daemon.OUTBOX_ASSIGNMENT_PROVIDER(terrarium, label)[0]


def test_local_sample_can_commit_without_a_capture_fault(temp_env):
    daemon.init_db()
    daemon._local_sample("2026-06-26T12:00:00Z", "primary", "Top", 22.0, 50.0, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute(
        "SELECT terrarium,label,temp_c FROM sensor_samples").fetchone() == ("primary", "Top", 22.0)
    assert connection.execute("SELECT COUNT(*) FROM sensor_capture_faults").fetchone() == (0,)
    connection.close()


def test_heater_hard_cap_records_local_fault_without_unmapped_gap(temp_env, monkeypatch):
    daemon.init_db()
    monkeypatch.setattr(daemon._outbox_store(), "prepare_mapped",
                        MagicMock(side_effect=daemon.SensorOutboxHardCapError("full")))
    daemon.record_heater_markers("2026-06-26T12:30:00Z", ["primary"])
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT heater_active FROM sensor_samples").fetchone() == (1,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    assert connection.execute("SELECT reason FROM sensor_capture_faults").fetchone() == ("unrepresented_local_history",)
    connection.close()


def test_heater_revision_mismatch_keeps_marker_and_records_fault(temp_env, monkeypatch):
    daemon.init_db()
    monkeypatch.setattr(daemon._outbox_store(), "prepare_mapped",
                        MagicMock(side_effect=daemon.SensorOutboxError("Assignment is not provisioned.")))
    daemon.record_heater_markers("2026-06-26T12:30:00Z", ["primary"])
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT heater_active FROM sensor_samples").fetchone() == (1,)
    assert connection.execute(
        "SELECT terrarium,label,reason FROM sensor_capture_faults").fetchone() == (
            "primary", "", "revision_mismatch")
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    connection.close()


@pytest.mark.parametrize("failure", [
    daemon.SensorOutboxHardCapError("full"),
    daemon.SensorOutboxError("Assignment is not provisioned."),
    RuntimeError("finalization failed"),
])
def test_heater_logs_critical_when_fallback_local_storage_fails(
        temp_env, monkeypatch, caplog, failure):
    daemon.init_db()
    monkeypatch.setattr(daemon._outbox_store(), "prepare_mapped", MagicMock(side_effect=failure))
    monkeypatch.setattr(daemon, "_local_sample", MagicMock(side_effect=sqlite3.Error("disk full")))
    monkeypatch.setattr(support, "_local_sample", MagicMock(side_effect=sqlite3.Error("disk full")))
    with caplog.at_level(logging.CRITICAL):
        daemon.record_heater_markers("2026-06-26T12:30:00Z", ["primary"])
    assert "Unable to retain heater local history: disk full" in caplog.text


def test_final_event_failure_replays_local_sample_without_orphan_events_or_maps(temp_env):
    daemon.init_db()
    connection = sqlite3.connect(temp_env["db_path"])
    connection.execute("""CREATE TRIGGER reject_final_event BEFORE INSERT ON sensor_outbox
        WHEN NEW.event_type='reading' BEGIN SELECT RAISE(ABORT, 'final event rejected'); END""")
    connection.commit()
    connection.close()
    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"raw_temp_c": 20.0, "temp_c": 21.0,
                        "raw_humidity_pct": 50.0, "humidity_pct": 51.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (1,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE delivery_state='reserved'").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_sample_event_map").fetchone() == (0,)
    assert connection.execute("SELECT reason FROM sensor_capture_faults").fetchone() == ("local_storage",)
    connection.close()


def test_revision_mismatch_records_fault_and_keeps_local_sample(temp_env, monkeypatch):
    daemon.init_db()
    monkeypatch.setattr(daemon._outbox_store(), "provisioning_gate", lambda *_: False)
    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT label FROM sensor_samples").fetchone() == ("Upper Perch",)
    assert connection.execute("SELECT reason FROM sensor_capture_faults").fetchone() == ("revision_mismatch",)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    connection.close()


@pytest.mark.parametrize("marker", [True, False])
def test_hard_cap_latches_when_gap_write_fails(temp_env, monkeypatch, marker):
    daemon.init_db()
    failure = daemon.SensorOutboxHardCapError("full")
    monkeypatch.setattr(daemon, "_record_local_gap", MagicMock(side_effect=sqlite3.Error("disk full")))
    monkeypatch.setattr(support, "_record_local_gap", MagicMock(side_effect=sqlite3.Error("disk full")))
    if marker:
        monkeypatch.setattr(daemon._outbox_store(), "prepare_mapped", MagicMock(side_effect=failure))
        daemon.record_heater_markers("2026-06-26T12:30:00Z", ["primary"])
    else:
        monkeypatch.setattr(daemon._outbox_store(), "prepare_mapped", MagicMock(side_effect=failure))
        daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
            "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (1,)
    assert connection.execute(
        "SELECT reason FROM sensor_capture_faults").fetchone() == ("unrepresented_local_history",)
    connection.close()


@pytest.mark.parametrize("failure", [
    daemon.SensorOutboxHardCapError("full"),
    daemon.SensorOutboxError("Assignment is not provisioned."),
    RuntimeError("finalization failed"),
])
def test_probe_logs_critical_when_fallback_local_storage_fails(
        temp_env, monkeypatch, caplog, failure):
    daemon.init_db()
    monkeypatch.setattr(daemon._outbox_store(), "prepare_mapped", MagicMock(side_effect=failure))
    monkeypatch.setattr(daemon, "_local_sample", MagicMock(side_effect=sqlite3.Error("disk full")))
    monkeypatch.setattr(support, "_local_sample", MagicMock(side_effect=sqlite3.Error("disk full")))
    with caplog.at_level(logging.CRITICAL):
        daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
            "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    assert "Unable to retain local history for primary probe 'Upper Perch': disk full" in caplog.text


def test_repeated_hard_cap_never_creates_unmapped_canonical_gap(temp_env, monkeypatch):
    daemon.init_db()
    store = daemon._outbox_store()
    monkeypatch.setattr(store, "prepare_mapped",
                        MagicMock(side_effect=daemon.SensorOutboxHardCapError("full")))
    readings = {"Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}
    for minute in range(3):
        daemon.persist_terrarium_readings(
            f"2026-06-26T12:0{minute}:00Z", "primary", readings, 0)

    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (3,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_capture_faults WHERE resolved=0").fetchone()[0] >= 1
    connection.close()


def test_mapped_boundary_refuses_direct_local_gap_allocation(temp_env):
    daemon.init_db()
    assignment = _lineage()
    fields = {"observed_at_utc": "2026-06-26T12:00:00.000Z",
              "original_timestamp": "2026-06-26T12:00:00Z", "source_timezone": "UTC"}
    with pytest.raises(daemon.SensorOutboxError, match="Mapped-era omissions"):
        daemon._record_local_gap(assignment, fields, 2)


def test_partial_probe_gap_failure_records_only_failed_omission(temp_env, monkeypatch):
    daemon.init_db()
    store = daemon._outbox_store()
    monkeypatch.setattr(store, "prepare_mapped",
                        MagicMock(side_effect=daemon.SensorOutboxHardCapError("full")))
    real_gap = daemon._record_local_gap
    calls = 0

    def fail_first(assignment, fields, count=1):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise sqlite3.Error("first gap failed")
        return real_gap(assignment, fields, count)

    monkeypatch.setattr(daemon, "_record_local_gap", fail_first)
    monkeypatch.setattr(support, "_record_local_gap", fail_first)
    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute(
        "SELECT omitted_event_count FROM sensor_capture_faults").fetchone() == (2,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    connection.close()


def test_mapped_boundary_keeps_unrepresented_history_latched(temp_env):
    daemon.init_db()
    assignment = _lineage()
    fields = {"observed_at_utc": "2026-06-26T11:58:00.000Z",
              "original_timestamp": "2026-06-26T11:58:00Z", "source_timezone": "UTC"}
    daemon._local_sample("2026-06-26T11:59:00Z", "primary", "Upper Perch", 23.0, 49.0, 0,
                         fault=("unrepresented_local_history", "gap failed", assignment, 2))
    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    assert connection.execute("SELECT resolved FROM sensor_capture_faults WHERE id=1").fetchone() == (0,)
    connection.close()


def test_fallback_gap_enforces_quota_and_latches(temp_env, monkeypatch):
    daemon.init_db()
    store = daemon._outbox_store()
    monkeypatch.setattr(store, "prepare_mapped",
                        MagicMock(side_effect=daemon.SensorOutboxHardCapError("full")))
    monkeypatch.setattr(store, "quota_bytes", 1)
    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)

    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    assert connection.execute(
        "SELECT reason FROM sensor_capture_faults").fetchone() == ("unrepresented_local_history",)
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (1,)
    connection.close()


def test_unrepresented_history_latch_blocks_events_but_not_local_history(temp_env):
    daemon.init_db()
    daemon._local_sample("2026-06-26T11:59:00Z", "primary", "Upper Perch", 23.0, 49.0, 0,
                         fault=("unrepresented_local_history", "gap failed", _lineage(), 1))

    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    daemon.record_heater_markers("2026-06-26T12:30:00Z", ["primary"])

    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (3,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_samples WHERE heater_active=1").fetchone() == (1,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_capture_faults WHERE reason='unrepresented_local_history' "
        "AND resolved=0").fetchone()[0] >= 1
    connection.close()


def test_latch_stays_when_reconciliation_gap_is_still_rejected(temp_env, monkeypatch):
    daemon.init_db()
    daemon._local_sample("2026-06-26T11:59:00Z", "primary", "Upper Perch", 23.0, 49.0, 0,
                         fault=("unrepresented_local_history", "gap failed", _lineage(), 1))
    monkeypatch.setattr(daemon, "_record_local_gap", MagicMock(side_effect=sqlite3.Error("still full")))
    monkeypatch.setattr(support, "_record_local_gap", MagicMock(side_effect=sqlite3.Error("still full")))
    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
        "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute(
        "SELECT resolved FROM sensor_capture_faults WHERE reason='unrepresented_local_history'").fetchone() == (0,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE event_type='reading'").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (2,)
    connection.close()


def test_fault_reason_classifies_unprovisioned_revision_and_storage():
    assert daemon._capture_fault_reason(None, daemon.SensorOutboxError("missing")) == "unprovisioned"
    assert daemon._capture_fault_reason(
        ("assignment", b"config", b"calibration"),
        daemon.SensorOutboxError("Assignment is not provisioned."),
    ) == "revision_mismatch"
    assert daemon._capture_fault_reason(
        ("assignment", b"config", b"calibration"), RuntimeError("disk")) == "local_storage"


def test_capture_fault_schema_migration_adds_unresolved_latch_column(temp_env):
    connection = sqlite3.connect(temp_env["db_path"])
    connection.execute("""CREATE TABLE sensor_samples(
        id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
        terrarium TEXT NOT NULL, label TEXT NOT NULL, temp_c REAL,
        humidity_pct REAL, heater_active INTEGER DEFAULT 0)""")
    connection.execute("""CREATE TABLE sensor_capture_faults(
        id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
        terrarium TEXT NOT NULL, label TEXT NOT NULL, reason TEXT NOT NULL,
        detail TEXT NOT NULL)""")
    connection.commit()
    connection.close()
    daemon.init_db()
    connection = sqlite3.connect(temp_env["db_path"])
    columns = {row[1] for row in connection.execute("PRAGMA table_info(sensor_capture_faults)")}
    assert {"resolved", "producer_id", "generation_id", "config_revision_id",
            "calibration_revision_id"} <= columns
    connection.close()


def test_rotated_lineage_stays_latched_and_writes_no_new_generation_gap(
        temp_env, monkeypatch, caplog):
    daemon.init_db()
    original = _lineage()
    daemon._local_sample("2026-06-26T11:59:00Z", "primary", "Upper Perch", 23.0, 49.0, 0,
                         fault=("unrepresented_local_history", "gap failed", original, 1))
    rotated = dict(original, generation_id="rotated-generation")
    monkeypatch.setattr(
        daemon, "OUTBOX_ASSIGNMENT_PROVIDER", lambda *_: (rotated, b"config", b"calibration"))
    with caplog.at_level(logging.ERROR):
        daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
            "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (2,)
    assert connection.execute("SELECT resolved FROM sensor_capture_faults WHERE id=1").fetchone() == (0,)
    assert connection.execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE generation_id='rotated-generation'").fetchone() == (0,)
    assert "lineage is no longer active and remains latched" in caplog.text
    connection.close()


def test_legacy_fault_without_lineage_fails_closed_and_keeps_local_history(temp_env, caplog):
    daemon.init_db()
    daemon._local_sample("2026-06-26T11:59:00Z", "primary", "Upper Perch", 23.0, 49.0, 0,
                         fault=("unrepresented_local_history", "legacy fault"))
    with caplog.at_level(logging.ERROR):
        daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
            "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (2,)
    assert connection.execute("SELECT resolved FROM sensor_capture_faults WHERE id=1").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    assert "has no recorded lineage and remains latched" in caplog.text
    connection.close()


def test_legacy_fault_without_count_fails_closed(temp_env, caplog):
    daemon.init_db()
    lineage = _lineage()
    daemon._local_sample("2026-06-26T11:59:00Z", "primary", "Upper Perch", 23.0, 49.0, 0,
                         fault=("unrepresented_local_history", "legacy count", lineage))
    connection = sqlite3.connect(temp_env["db_path"])
    connection.execute("UPDATE sensor_capture_faults SET omitted_event_count=NULL")
    connection.commit()
    connection.close()
    with caplog.at_level(logging.ERROR):
        daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", {
            "Upper Perch": {"temp_c": 24.0, "humidity_pct": 50.0}}, 0)
    connection = sqlite3.connect(temp_env["db_path"])
    assert connection.execute("SELECT resolved FROM sensor_capture_faults").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)
    assert connection.execute("SELECT COUNT(*) FROM sensor_samples").fetchone() == (2,)
    assert "has no recorded lineage and remains latched" in caplog.text
    connection.close()
