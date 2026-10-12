import builtins
import json
import os
import sqlite3
import subprocess
import sys
from datetime import datetime
from unittest.mock import MagicMock, patch
import pytest
from sensors.sensor_event_payload import hash_sensor_payload
from sensors.sensor_outbox import SensorOutboxError, SensorOutboxHardCapError, SensorOutboxStore

@pytest.fixture
def outbox_setup(tmp_path):
    db_path = tmp_path / "sensor_log.db"
    assignment = {"producer_id": "producer", "generation_id": "generation", "terrarium_id": "terra", "label": "Temperature", "config_revision_id": "config", "calibration_revision_id": "calibration"}
    store = SensorOutboxStore(str(db_path), lambda *_: True, clock=lambda: datetime.fromisoformat("2026-08-01T12:00:00+00:00"))
    store.initialize(); store.initialize()
    return store, db_path, assignment

def test_outbox_schema_is_idempotent_and_preserves_sensor_samples(outbox_setup):
    store, db_path, _assignment = outbox_setup
    connection = sqlite3.connect(db_path)
    connection.execute(
        "INSERT INTO sensor_outbox(producer_id,generation_id,sequence,payload_hash,event_type,event_json) "
        "VALUES ('producer','generation',1,'hash','reading','{}')"
    )
    connection.commit()
    connection.execute("CREATE TABLE sensor_samples(id INTEGER PRIMARY KEY)")
    store.initialize(connection); connection.commit()
    tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"sensor_samples", "sensor_outbox", "sensor_outbox_sequences"}.issubset(tables)
    assert connection.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    connection.close()


def test_outbox_migrates_existing_schema_with_delivery_state(tmp_path):
    db_path = tmp_path / "legacy.db"
    connection = sqlite3.connect(db_path)
    connection.execute("CREATE TABLE sensor_outbox(producer_id TEXT,generation_id TEXT,sequence INTEGER,payload_hash TEXT,event_type TEXT,event_json TEXT,acknowledged INTEGER)")
    connection.execute("INSERT INTO sensor_outbox VALUES ('p','g',1,'hash','reading','{}',1)")
    connection.commit(); connection.close()
    SensorOutboxStore(str(db_path), lambda *_: True).initialize()
    columns = {row[1] for row in sqlite3.connect(db_path).execute("PRAGMA table_info(sensor_outbox)")}
    assert "delivery_state" in columns
    assert sqlite3.connect(db_path).execute("SELECT delivery_state FROM sensor_outbox").fetchone() == ("acknowledged",)


def test_outbox_repairs_interrupted_delivery_state_backfill(tmp_path):
    db_path = tmp_path / "interrupted.db"
    store = SensorOutboxStore(str(db_path), lambda *_: True); store.initialize()
    connection = sqlite3.connect(db_path)
    connection.execute(
        "INSERT INTO sensor_outbox(producer_id,generation_id,sequence,payload_hash,event_type,event_json,acknowledged,delivery_state) "
        "VALUES ('p','g',1,'hash','reading','{}',1,'unsent')"
    )
    connection.commit(); connection.close()
    store.initialize()
    assert sqlite3.connect(db_path).execute("SELECT delivery_state FROM sensor_outbox").fetchone() == ("acknowledged",)


def test_outbox_captures_reading_and_heater_with_durable_sequences(outbox_setup):
    _store, db_path, assignment = outbox_setup
    store = SensorOutboxStore(str(db_path), lambda *_: True)
    reading = store.capture_reading(assignment, b"config", b"calibration", original_timestamp="local-1", source_timezone="UTC", raw_value=20.5, raw_unit="C", calibrated_value=21.0, calibrated_unit="C")
    heater = store.capture_heater_marker(assignment, b"config", b"calibration", observed_at_utc="2026-08-01T12:00:01.000Z", original_timestamp="local-2", source_timezone="America/New_York", heater_state="on", heater_reason="thermostat")
    reopened = SensorOutboxStore(str(db_path), lambda *_: True)
    next_reading = reopened.capture_reading(assignment, b"config", b"calibration", observed_at_utc="2026-08-01T12:00:02.000Z", original_timestamp="local-3", source_timezone="UTC", raw_value=22, raw_unit="C", calibrated_value=22, calibrated_unit="C")
    assert [reading["sequence"], heater["sequence"], next_reading["sequence"]] == [1, 2, 3]
    assert reading["payload_hash"] == hash_sensor_payload(reading)
    assert heater["payload_hash"] == hash_sensor_payload(heater)
    rows = sqlite3.connect(db_path).execute("SELECT event_type,acknowledged FROM sensor_outbox ORDER BY sequence").fetchall()
    assert rows == [("reading", 0), ("heater_marker", 0), ("reading", 0)]
    assert not any(key.startswith("raw_") for key in heater)


def test_outbox_provisioning_refusal_allocates_nothing(tmp_path):
    db_path = tmp_path / "sensor_log.db"; gate = MagicMock(return_value=False)
    store = SensorOutboxStore(str(db_path), gate); store.initialize()
    assignment = {"producer_id": "p", "generation_id": "g", "terrarium_id": "t", "label": "l", "config_revision_id": "c", "calibration_revision_id": "a"}
    with pytest.raises(SensorOutboxError, match="not provisioned"):
        store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone="UTC", heater_state="off", heater_reason="manual")
    connection = sqlite3.connect(db_path)
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone()[0] == 0
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox_sequences").fetchone()[0] == 0


def test_outbox_can_join_caller_transaction_and_roll_back(outbox_setup):
    store, db_path, assignment = outbox_setup
    connection = sqlite3.connect(db_path)
    connection.execute("BEGIN")
    event = store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone="UTC", heater_state="off", heater_reason="manual", connection=connection)
    assert event["sequence"] == 1
    connection.rollback(); connection.close()
    retained = sqlite3.connect(db_path).execute(
        "SELECT event_type,json_extract(event_json,'$.gap_reason') FROM sensor_outbox"
    ).fetchone()
    assert retained == ("gap_marker", "local_storage")
    # "Once assigned, sequences are never reused": the rolled-back capture must burn its number
    # rather than hand it to the next event, because (producer, generation, sequence) is the
    # durable event identity. A gap is what gap markers exist to describe; a collision is not.
    survivor = store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone="UTC", heater_state="off", heater_reason="manual")
    assert survivor["sequence"] == 2


@pytest.mark.parametrize("zone", ["localtime", "Factory", "posixrules", "Not/AZone", ""])
def test_outbox_rejects_zones_the_server_would_refuse(outbox_setup, zone):
    # ZoneInfo loads tzdata specials such as "localtime" and "Factory", but Node's
    # Intl.DateTimeFormat rejects them, so capturing one would buffer an event the server refuses
    # whole-batch and stall delivery. Fail closed here instead.
    store, _db_path, assignment = outbox_setup
    with pytest.raises(SensorOutboxError):
        store.capture_reading(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone=zone, raw_value=1.0, raw_unit="C", calibrated_value=1.0, calibrated_unit="C")


@pytest.mark.parametrize("zone", ["UTC", "Etc/UTC", "America/New_York"])
def test_outbox_accepts_real_iana_zones_and_caches_the_zone_set(outbox_setup, zone):
    store, _db_path, assignment = outbox_setup
    event = store.capture_reading(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone=zone, raw_value=1.0, raw_unit="C", calibrated_value=1.0, calibrated_unit="C")
    assert event["source_timezone"] == zone


@pytest.mark.parametrize("assignment", [None, {}, {"producer_id": "bad id", "generation_id": "g", "terrarium_id": "t", "label": "l", "config_revision_id": "c", "calibration_revision_id": "a"}])
def test_outbox_rejects_invalid_assignments(tmp_path, assignment):
    store = SensorOutboxStore(str(tmp_path / "db"), lambda *_: True); store.initialize()
    with pytest.raises(SensorOutboxError, match="Assignment"):
        store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone="UTC", heater_state="off", heater_reason="manual")


def test_outbox_rejects_invalid_event_fields(outbox_setup):
    store, _db_path, assignment = outbox_setup
    reading = dict(original_timestamp="local", source_timezone="UTC", raw_value=1, raw_unit="C", calibrated_value=1, calibrated_unit="C")
    for changed in ({"observed_at_utc": "bad"}, {"observed_at_utc": "2026-08-01T12:00:00Z"}, {"source_timezone": "Not/AZone"}, {"source_timezone": ""}, {"raw_value": True}, {"raw_value": float("inf")}, {"raw_unit": ""}, {"original_timestamp": 4}):
        with pytest.raises(SensorOutboxError):
            store.capture_reading(assignment, b"c", b"a", **{**reading, **changed})
    with pytest.raises(SensorOutboxError, match="Clock"):
        SensorOutboxStore(store.db_path, lambda *_: True, clock=lambda: "bad").capture_reading(assignment, b"c", b"a", **reading)


def test_outbox_failed_insert_leaves_reserved_sequence(outbox_setup):
    # A capture that fails after allocation must NOT return its number to the pool. The contract
    # says once assigned, sequences are never reused: the durable allocation is what guarantees a
    # later event cannot collide on (producer, generation, sequence).
    store, db_path, assignment = outbox_setup
    calls = 0
    def fail_event_hash(event):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("hash failed")
        return hash_sensor_payload(event)
    with patch("sensors.sensor_outbox.hash_sensor_payload", side_effect=fail_event_hash):
        with pytest.raises(RuntimeError, match="hash failed"):
            store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone="UTC", heater_state="off", heater_reason="manual")
    assert sqlite3.connect(db_path).execute("SELECT event_type,delivery_state FROM sensor_outbox").fetchone() == ("gap_marker", "reserved")
    store.abort_reserved("producer", "generation", 1)
    survivor = store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone="UTC", heater_state="off", heater_reason="manual")
    assert survivor["sequence"] == 2


def test_outbox_external_transaction_propagates_without_owning_rollback(outbox_setup):
    store, _db_path, assignment = outbox_setup
    connection = MagicMock()
    with patch("sensors.sensor_outbox.hash_sensor_payload", side_effect=RuntimeError("hash failed")):
        with pytest.raises(RuntimeError, match="hash failed"):
            store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local", source_timezone="UTC", heater_state="off", heater_reason="manual", connection=connection)
    connection.rollback.assert_not_called()
    connection.close.assert_not_called()


def test_outbox_rejects_calendar_invalid_iso_instant(outbox_setup):
    store, _db_path, assignment = outbox_setup
    with pytest.raises(SensorOutboxError, match="timestamp"):
        store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-99-01T12:00:00.000Z", original_timestamp="local", source_timezone="UTC", heater_state="off", heater_reason="manual")


def test_outbox_supports_flat_pi_import_and_package_fallback():
    sensors_dir = os.path.dirname(__file__)
    environment = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
    result = subprocess.run([sys.executable, "-c", "import sensor_outbox"], cwd=sensors_dir, env=environment, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr
    namespace = {"__name__": "sensor_outbox_fallback", "__file__": os.path.join(sensors_dir, "sensor_outbox.py")}
    with open(namespace["__file__"], encoding="utf-8") as source:
        original_import = builtins.__import__
        def reject_flat_import(name, *args, **kwargs):
            if name == "sensor_event_payload":
                raise ImportError("force package fallback")
            return original_import(name, *args, **kwargs)
        builtins.__import__ = reject_flat_import
        try:
            exec(compile(source.read(), namespace["__file__"], "exec"), namespace)
        finally:
            builtins.__import__ = original_import
    assert namespace["SensorOutboxStore"]


def test_quota_coalesces_readings_but_preserves_heater(outbox_setup):
    _store, db_path, assignment = outbox_setup
    store = SensorOutboxStore(str(db_path), lambda *_: True,
                              clock=lambda: datetime.fromisoformat("2026-08-01T12:00:00+00:00"))
    for sequence in range(3):
        store.capture_reading(assignment, b"c", b"a", observed_at_utc=f"2026-08-01T12:00:0{sequence}.000Z",
                              original_timestamp=f"local-{sequence}", source_timezone="UTC", raw_value=sequence,
                              raw_unit="C", calibrated_value=sequence, calibrated_unit="C")
    heater = store.capture_heater_marker(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:03.000Z",
                                         original_timestamp="heater", source_timezone="UTC", heater_state="on",
                                         heater_reason="thermostat")
    connection = sqlite3.connect(db_path)
    assert store._coalesce_one_run(connection, "producer", "generation")
    connection.commit(); connection.close()
    rows = sqlite3.connect(db_path).execute("SELECT sequence,event_type,event_json FROM sensor_outbox ORDER BY sequence").fetchall()
    assert rows[-1][0:2] == (heater["sequence"], "heater_marker")
    marker = json.loads(rows[0][2])
    assert marker["event_type"] == "gap_marker"
    assert marker["sequence"] == 1 and marker["gap_range_end"] == 3
    assert marker["gap_reason"] == "outbox_quota"
    node_script = "const fs=require('fs');const {hashSensorPayload}=require('./lib/sensor-authority-canonical');process.stdout.write(hashSensorPayload(JSON.parse(fs.readFileSync(0,'utf8'))));"
    node_hash = subprocess.run(["node", "-e", node_script], input=json.dumps(marker), text=True,
                               capture_output=True, cwd=os.path.dirname(os.path.dirname(__file__)), check=True)
    assert marker["payload_hash"] == node_hash.stdout
    metadata = sqlite3.connect(db_path).execute("SELECT observation_count FROM sensor_outbox_gap_metadata").fetchone()
    assert metadata == (3,)


def test_quota_hard_cap_is_visible_when_marker_cannot_fit(outbox_setup):
    _store, db_path, assignment = outbox_setup
    reserve = SensorOutboxStore.minimum_reserve_bytes()
    store = SensorOutboxStore(str(db_path), lambda *_: True, quota_bytes=reserve + 1000,
                              reserve_bytes=reserve)
    with pytest.raises(SensorOutboxHardCapError, match="hard cap"):
        store.capture_reading(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z",
                              original_timestamp="local", source_timezone="UTC", raw_value=1, raw_unit="C",
                              calibrated_value=1, calibrated_unit="C")


def test_quota_configuration_and_no_progress_paths(outbox_setup):
    store, db_path, _assignment = outbox_setup
    for invalid in (True, "1", 0):
        with pytest.raises(ValueError, match="quota_bytes"):
            SensorOutboxStore(str(db_path), lambda *_: True, quota_bytes=invalid)
        with pytest.raises(ValueError, match="reserve_bytes"):
            SensorOutboxStore(str(db_path), lambda *_: True, reserve_bytes=invalid)
    with pytest.raises(ValueError, match="worst-case"):
        SensorOutboxStore(str(db_path), lambda *_: True,
                          reserve_bytes=SensorOutboxStore.minimum_reserve_bytes() - 1)
    with pytest.raises(ValueError):
        SensorOutboxStore(str(db_path), lambda *_: True, quota_bytes=1, reserve_bytes=1)
    reserve = SensorOutboxStore.minimum_reserve_bytes()
    with pytest.raises(ValueError, match="smaller"):
        SensorOutboxStore(str(db_path), lambda *_: True, quota_bytes=reserve,
                          reserve_bytes=reserve)
    assert store._logical_bytes("é") == 2
    assert store._buffered_bytes(sqlite3.connect(db_path), "missing", "generation") == 0


def test_coalescing_skips_heaters_and_stops_before_the_next_one(outbox_setup):
    store, db_path, assignment = outbox_setup
    common = dict(observed_at_utc="2026-08-01T12:00:00.000Z", source_timezone="UTC")
    first_heater = store.capture_heater_marker(
        assignment, b"c", b"a", **common, original_timestamp="heater-1",
        heater_state="on", heater_reason="thermostat",
    )
    for number in (1, 2):
        store.capture_reading(
            assignment, b"c", b"a", **common, original_timestamp=f"reading-{number}",
            raw_value=number, raw_unit="C", calibrated_value=number, calibrated_unit="C",
        )
    second_heater = store.capture_heater_marker(
        assignment, b"c", b"a", **common, original_timestamp="heater-2",
        heater_state="off", heater_reason="thermostat",
    )
    trailing = store.capture_reading(
        assignment, b"c", b"a", **common, original_timestamp="reading-3",
        raw_value=3, raw_unit="C", calibrated_value=3, calibrated_unit="C",
    )

    connection = sqlite3.connect(db_path)
    assert store._coalesce_one_run(connection, "producer", "generation") is True
    connection.commit()
    rows = [(sequence, event_type, json.loads(event_json)) for sequence, event_type, event_json in
            connection.execute("SELECT sequence,event_type,event_json FROM sensor_outbox ORDER BY sequence")]
    connection.close()
    assert [(row[0], row[1]) for row in rows] == [
        (first_heater["sequence"], "heater_marker"),
        (2, "gap_marker"),
        (second_heater["sequence"], "heater_marker"),
        (trailing["sequence"], "reading"),
    ]
    assert rows[1][2]["gap_range_end"] == 3


def test_quota_is_outbox_wide_and_excludes_acknowledged_rows(outbox_setup):
    store, db_path, assignment = outbox_setup
    other = {**assignment, "producer_id": "other", "generation_id": "other"}
    common = dict(observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local",
                  source_timezone="UTC", raw_value=1, raw_unit="C", calibrated_value=1,
                  calibrated_unit="C")
    for _ in range(3):
        store.capture_reading(assignment, b"c", b"a", **common)
    store.capture_reading(other, b"c", b"a", **common)
    connection = sqlite3.connect(db_path)
    total = store._buffered_bytes(connection, "producer", "generation")
    assert total == store._buffered_bytes(connection, "other", "other")
    connection.execute("UPDATE sensor_outbox SET acknowledged=1,delivery_state='acknowledged' WHERE producer_id='producer'")
    connection.commit()
    assert 0 < store._buffered_bytes(connection) < total
    connection.close()


def test_ensure_capacity_retries_after_a_successful_coalesce(outbox_setup):
    _store, db_path, assignment = outbox_setup
    store = SensorOutboxStore(str(db_path), lambda *_: True,
                              quota_bytes=SensorOutboxStore.minimum_reserve_bytes() + 100,
                              reserve_bytes=SensorOutboxStore.minimum_reserve_bytes())
    connection = sqlite3.connect(db_path)
    connection.execute(
        "INSERT INTO sensor_outbox(producer_id,generation_id,sequence,payload_hash,event_type,event_json) "
        "VALUES ('producer','generation',1,'hash','reading','{}')"
    )
    connection.commit()
    with patch.object(store, "_buffered_bytes", side_effect=[100, 100, 100]):
        with patch.object(store, "_coalesce_one_run", side_effect=[True, False]) as coalesce:
            with pytest.raises(SensorOutboxHardCapError):
                store.ensure_capacity(1000000)
                assert coalesce.call_count == 1
    connection.close()


def test_ensure_capacity_commits_a_real_coalesce_before_rechecking(outbox_setup):
    _store, db_path, assignment = outbox_setup
    store = SensorOutboxStore(str(db_path), lambda *_: True,
                              quota_bytes=SensorOutboxStore.minimum_reserve_bytes() + 100,
                              reserve_bytes=SensorOutboxStore.minimum_reserve_bytes())
    connection = sqlite3.connect(db_path)
    reading = {**assignment, "event_type": "reading", "observed_at_utc": "2026-08-01T12:00:00.000Z", "original_timestamp": "local", "source_timezone": "UTC", "raw_value": 1, "raw_unit": "C", "calibrated_value": 1, "calibrated_unit": "C", "sequence": 1}
    reading["payload_hash"] = hash_sensor_payload(reading)
    connection.execute("INSERT INTO sensor_outbox(producer_id,generation_id,sequence,payload_hash,event_type,event_json) VALUES (?,?,?,?,?,?)", ("producer", "generation", 1, reading["payload_hash"], "reading", json.dumps(reading, separators=(",", ":"))))
    connection.commit(); connection.close()
    connection = sqlite3.connect(db_path)
    store._insert_gap(connection, store._gap_event(assignment, 2, 2, {
        "observed_at_utc": "2026-08-01T12:00:00.000Z", "original_timestamp": "local", "source_timezone": "UTC"
    }, "local_storage"), "2026-08-01T12:00:00.000Z", 1)
    connection.rollback(); connection.close()
    with patch.object(store, "_buffered_bytes", side_effect=[100000, 100000, 0, 0]):
        store.ensure_capacity(1)
    assert sqlite3.connect(db_path).execute(
        "SELECT event_type FROM sensor_outbox WHERE delivery_state='unsent'"
    ).fetchone() == ("gap_marker",)


def test_ensure_capacity_coalesces_only_one_assignment_per_transaction(outbox_setup):
    store, db_path, assignment = outbox_setup
    other = {**assignment, "producer_id": "other", "generation_id": "other"}
    common = dict(observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local",
                  source_timezone="UTC", raw_value=1, raw_unit="C", calibrated_value=1,
                  calibrated_unit="C")
    for _ in range(3):
        store.capture_reading(assignment, b"c", b"a", **common)
    store.capture_reading(other, b"c", b"a", **common)
    reserve = SensorOutboxStore.minimum_reserve_bytes()
    limited = SensorOutboxStore(str(db_path), lambda *_: True, quota_bytes=reserve + 1,
                                reserve_bytes=reserve)
    real_coalesce = limited._coalesce_one_run
    with patch.object(limited, "_buffered_bytes", side_effect=[100, 100, 0, 0]):
        with patch.object(limited, "_coalesce_one_run", wraps=real_coalesce) as coalesce:
            limited.ensure_capacity(1)
    assert coalesce.call_count == 1
    rows = sqlite3.connect(db_path).execute(
        "SELECT producer_id,event_type FROM sensor_outbox ORDER BY producer_id"
    ).fetchall()
    assert sorted(event_type for _producer, event_type in rows) == ["gap_marker", "reading", "reading", "reading"]


def test_ensure_capacity_tries_next_scope_when_first_cannot_shrink(outbox_setup):
    store, db_path, assignment = outbox_setup
    other = {**assignment, "producer_id": "other", "generation_id": "other"}
    common = dict(observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local",
                  source_timezone="UTC", raw_value=1, raw_unit="C", calibrated_value=1,
                  calibrated_unit="C")
    for _ in range(3):
        store.capture_reading(assignment, b"c", b"a", **common)
    store.capture_reading(other, b"c", b"a", **common)
    limited = SensorOutboxStore(str(db_path), lambda *_: True,
                                quota_bytes=SensorOutboxStore.minimum_reserve_bytes() + 4000,
                                reserve_bytes=SensorOutboxStore.minimum_reserve_bytes())
    original = limited._coalesce_one_run
    attempts = []
    def first_fails_then_real(database, producer_id, generation_id):
        attempts.append(producer_id)
        if producer_id == "other":
            return False
        return original(database, producer_id, generation_id)
    with patch.object(limited, "_coalesce_one_run", side_effect=first_fails_then_real):
        limited.ensure_capacity(1)
    assert attempts == ["other", "producer"]
    assert sqlite3.connect(db_path).execute(
        "SELECT COUNT(*) FROM sensor_outbox WHERE event_type='gap_marker'"
    ).fetchone() == (1,)


def test_ensure_capacity_refreshes_once_for_a_new_scope(outbox_setup):
    store, db_path, assignment = outbox_setup
    other = {**assignment, "producer_id": "zother", "generation_id": "zother"}
    common = dict(observed_at_utc="2026-08-01T12:00:00.000Z", original_timestamp="local",
                  source_timezone="UTC", raw_value=1, raw_unit="C", calibrated_value=1,
                  calibrated_unit="C")
    store.capture_reading(assignment, b"c", b"a", **common)
    reserve = SensorOutboxStore.minimum_reserve_bytes()
    limited = SensorOutboxStore(str(db_path), lambda *_: True, quota_bytes=reserve + 100,
                                reserve_bytes=reserve)
    real_connection = limited._connection
    connection_count = 0
    def connection_with_concurrent_scope():
        nonlocal connection_count
        connection_count += 1
        if connection_count == 2:
            for _ in range(3):
                store.capture_reading(other, b"c", b"a", **common)
        return real_connection()
    attempts = []
    real_coalesce = limited._coalesce_one_run
    def tracked_coalesce(database, producer_id, generation_id):
        attempts.append(producer_id)
        return real_coalesce(database, producer_id, generation_id)
    accounting = [100, 100, 101, 100, 101, 100, 50, 0]
    with patch.object(limited, "_connection", side_effect=connection_with_concurrent_scope):
        with patch.object(limited, "_coalesce_one_run", side_effect=tracked_coalesce):
            with patch.object(limited, "_buffered_bytes", side_effect=accounting):
                limited.ensure_capacity(1)
    assert attempts == ["producer", "producer", "zother"]
    assert sqlite3.connect(db_path).execute(
        "SELECT event_type FROM sensor_outbox WHERE producer_id='zother'"
    ).fetchone() == ("gap_marker",)


def test_capture_reserves_worst_case_final_row_bytes(outbox_setup):
    store, _db_path, assignment = outbox_setup
    with patch.object(store, "ensure_capacity", side_effect=RuntimeError("stop")) as ensure:
        with pytest.raises(RuntimeError, match="stop"):
            store.capture_reading(
                assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z",
                original_timestamp="local", source_timezone="UTC", raw_value=1,
                raw_unit="C", calibrated_value=1, calibrated_unit="C",
            )
    required = ensure.call_args.args[0]
    worst = {**assignment, "sequence": 9007199254740991, "event_type": "reading",
             "observed_at_utc": "2026-08-01T12:00:00.000Z", "original_timestamp": "local",
             "source_timezone": "UTC", "raw_value": 1, "raw_unit": "C",
             "calibrated_value": 1, "calibrated_unit": "C", "payload_hash": "0" * 64}
    encoded = json.dumps(worst, ensure_ascii=False, separators=(",", ":"))
    assert required == store._row_bytes(encoded, "producer", "generation", "reading")
    assert '9007199254740991' in encoded and '"payload_hash":"' in encoded


def test_coalescing_bounds_each_transaction_run(outbox_setup):
    store, db_path, assignment = outbox_setup
    common = dict(observed_at_utc="2026-08-01T12:00:00.000Z", source_timezone="UTC",
                  raw_unit="C", calibrated_unit="C")
    for number in range(33):
        store.capture_reading(assignment, b"c", b"a", original_timestamp=str(number),
                              raw_value=number, calibrated_value=number, **common)
    connection = sqlite3.connect(db_path)
    assert store._coalesce_one_run(connection, "producer", "generation")
    connection.commit()
    events = [json.loads(row[0]) for row in connection.execute("SELECT event_json FROM sensor_outbox ORDER BY sequence")]
    assert events[0]["event_type"] == "gap_marker"
    assert (events[0]["sequence"], events[0]["gap_range_end"]) == (1, 32)
    assert events[1]["sequence"] == 33 and events[1]["event_type"] == "reading"
    connection.close()


def test_caller_transaction_hard_cap_is_derived(outbox_setup):
    _store, db_path, assignment = outbox_setup
    reserve = SensorOutboxStore.minimum_reserve_bytes()
    store = SensorOutboxStore(str(db_path), lambda *_: True, quota_bytes=reserve + 1,
                              reserve_bytes=reserve)
    connection = sqlite3.connect(db_path)
    connection.execute("BEGIN")
    with pytest.raises(SensorOutboxHardCapError, match="hard cap"):
        store.capture_heater_marker(
            assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z",
            original_timestamp="local", source_timezone="UTC", heater_state="on",
            heater_reason="thermostat", connection=connection,
        )
    connection.rollback(); connection.close()
    assert sqlite3.connect(db_path).execute("SELECT COUNT(*) FROM sensor_outbox").fetchone() == (0,)


def test_sent_rows_are_never_coalesced(outbox_setup):
    store, db_path, assignment = outbox_setup
    for number in (1, 2):
        store.capture_reading(
            assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z",
            original_timestamp=str(number), source_timezone="UTC", raw_value=number,
            raw_unit="C", calibrated_value=number, calibrated_unit="C",
        )
    store.mark_in_flight("producer", "generation", [1, 2])
    connection = sqlite3.connect(db_path)
    assert store._coalesce_one_run(connection, "producer", "generation") is False
    assert connection.execute("SELECT COUNT(*) FROM sensor_outbox WHERE delivery_state='in_flight'").fetchone() == (2,)
    connection.close()


def test_verified_ack_transition_supports_owned_and_caller_transactions(outbox_setup):
    store, db_path, assignment = outbox_setup
    for number in (1, 2, 3):
        store.capture_reading(
            assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z",
            original_timestamp=str(number), source_timezone="UTC", raw_value=number,
            raw_unit="C", calibrated_value=number, calibrated_unit="C")
    store.mark_in_flight("producer", "generation", [1, 2, 3])
    store.mark_acknowledged("producer", "generation", 1)
    connection = sqlite3.connect(db_path)
    store.mark_acknowledged("producer", "generation", 2, connection=connection)
    connection.commit()
    assert connection.execute(
        "SELECT sequence,acknowledged,delivery_state FROM sensor_outbox ORDER BY sequence"
    ).fetchall() == [(1, 1, "acknowledged"), (2, 1, "acknowledged"), (3, 0, "in_flight")]
    connection.close()


def test_capture_readings_delegates_all_metrics_as_one_capture(outbox_setup):
    store, _db_path, assignment = outbox_setup
    readings = [
        {"observed_at_utc": "2026-08-01T12:00:00.000Z", "original_timestamp": "one",
         "source_timezone": "UTC", "raw_value": 20, "raw_unit": "C",
         "calibrated_value": 21, "calibrated_unit": "C"},
        {"observed_at_utc": "2026-08-01T12:00:01.000Z", "original_timestamp": "two",
         "source_timezone": "UTC", "raw_value": 50, "raw_unit": "%",
         "calibrated_value": 51, "calibrated_unit": "%"},
    ]
    events = store.capture_readings(assignment, b"c", b"a", readings)
    assert [event["sequence"] for event in events] == [1, 2]
    assert [event["raw_value"] for event in events] == [20, 50]


def test_ensure_capacity_without_quota_does_nothing(outbox_setup):
    store, db_path, assignment = outbox_setup
    connection = sqlite3.connect(db_path)
    store.ensure_capacity(1)
    connection.close()


def test_ensure_capacity_with_capacity_exits_without_coalescing(outbox_setup):
    _store, db_path, assignment = outbox_setup
    store = SensorOutboxStore(str(db_path), lambda *_: True,
                              quota_bytes=SensorOutboxStore.minimum_reserve_bytes() + 10000,
                              reserve_bytes=SensorOutboxStore.minimum_reserve_bytes())
    connection = sqlite3.connect(db_path)
    store.ensure_capacity(1)
    connection.close()


def test_adjacent_gap_markers_remain_distinct(outbox_setup):
    store, db_path, assignment = outbox_setup
    common = dict(observed_at_utc="2026-08-01T12:00:00.000Z", source_timezone="UTC",
                  raw_unit="C", calibrated_unit="C")
    for number in range(4):
        store.capture_reading(assignment, b"c", b"a", original_timestamp=str(number),
                              raw_value=number, calibrated_value=number, **common)
    connection = sqlite3.connect(db_path)
    connection.execute("UPDATE sensor_outbox SET delivery_state='in_flight' WHERE sequence>2")
    assert store._coalesce_one_run(connection, "producer", "generation")
    connection.execute("UPDATE sensor_outbox SET delivery_state='unsent' WHERE sequence>2")
    assert store._coalesce_one_run(connection, "producer", "generation")
    connection.commit()
    markers = [json.loads(row[0]) for row in connection.execute("SELECT event_json FROM sensor_outbox ORDER BY sequence")]
    assert [(event["sequence"], event["gap_range_end"]) for event in markers] == [(1, 2), (3, 4)]
    connection.close()


def test_marker_insert_rollback_preserves_readings(outbox_setup):
    store, db_path, assignment = outbox_setup
    for number in (1, 2):
        store.capture_reading(assignment, b"c", b"a", observed_at_utc="2026-08-01T12:00:00.000Z",
                              original_timestamp=str(number), source_timezone="UTC", raw_value=number,
                              raw_unit="C", calibrated_value=number, calibrated_unit="C")
    connection = sqlite3.connect(db_path)
    connection.execute("BEGIN")
    with patch.object(store, "_insert_gap", side_effect=sqlite3.OperationalError("disk full")):
        with pytest.raises(sqlite3.OperationalError, match="disk full"):
            store._coalesce_one_run(connection, "producer", "generation")
    connection.rollback()
    assert connection.execute("SELECT event_type FROM sensor_outbox ORDER BY sequence").fetchall() == [("reading",), ("reading",)]
    connection.close()


def test_owned_transaction_rolls_back_failed_mutation(outbox_setup):
    store, db_path, _assignment = outbox_setup
    with pytest.raises(RuntimeError, match="abort"):
        with store._transaction(None) as connection:
            connection.execute("CREATE TABLE temporary(value TEXT)")
            raise RuntimeError("abort")
    assert "temporary" not in {row[0] for row in sqlite3.connect(db_path).execute("SELECT name FROM sqlite_master")}


def test_external_transaction_failure_is_left_to_caller(outbox_setup):
    store, _db_path, _assignment = outbox_setup
    connection = MagicMock()
    with pytest.raises(RuntimeError, match="caller abort"):
        with store._transaction(connection):
            raise RuntimeError("caller abort")
    connection.rollback.assert_not_called()
    connection.close.assert_not_called()
