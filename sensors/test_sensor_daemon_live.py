import json
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import MagicMock, patch
import pytest

from sensors.test_sensors import (
    mock_board,
    mock_busio,
    mock_sht31d,
    mock_tca9548a,
    temp_env,
)
import sensors.sensor_daemon as daemon
import sensors.sensor_daemon_support as support
from fastapi.testclient import TestClient
import sensors.sensor_api as api
from sensors.test_sensor_operational_status import ASSIGNMENT_COLUMNS, _assignment


def _sensor(temp=20.0, hum=50.0):
    probe = MagicMock()
    probe.temperature = temp
    probe.relative_humidity = hum
    probe.heater = False
    return probe


def _make_tca(active_channels):
    tca = MagicMock()
    tca.__getitem__.side_effect = lambda ch: MagicMock() if ch in active_channels else None
    return tca


@pytest.mark.parametrize("finish_old_last", [False, True])
@pytest.mark.parametrize(("old_channel", "new_channel"), [(3, 2), (2, 3)])
def test_pi_capture_crossing_map_publication_keeps_its_selected_probe(temp_env, monkeypatch, finish_old_last, old_channel, new_channel):
    client = TestClient(api.app)
    scope = {"channel": new_channel, "terrarium": "actual", "label": "Actual"}
    Path(temp_env["map_path"]).write_text(json.dumps({"probes": [{**scope, "channel": old_channel}]}))
    assignment = dict(zip(ASSIGNMENT_COLUMNS, _assignment(2, "actual", "Actual")))
    config = bytes.fromhex(assignment.pop("config_hex"))
    calibration = bytes.fromhex(assignment.pop("calibration_hex"))
    assignment.pop("slot")
    provisioned = MagicMock()
    provisioned.strict_provisioned_assignments.return_value = [(assignment, config, calibration)]
    provisioned.staged_assignments.return_value = []
    monkeypatch.setattr(daemon, "_provisioning_client", lambda: provisioned)
    with closing(sqlite3.connect(temp_env["db_path"])) as db, db:
        db.execute("CREATE TABLE sensor_config_transition_operations(operation_id TEXT,node_id TEXT,state TEXT)")
    path = "/api/sensors/operational-status?buzz=true&check=" + "a" * 32

    def current():
        result = client.get(path)
        assert result.status_code == 200, result.text
        probe, = result.json()["active_scopes"]
        return probe

    class OldProbe:
        relative_humidity = 50

        @property
        def temperature(self):
            assert current()["channel"] == old_channel
            assert client.put("/api/sensors/map", json={"probes": [scope]}).status_code == 200
            assert current()["latest_sample_timestamp"] is None
            return 30

    probes = {old_channel: OldProbe(), new_channel: _sensor(24, 51)}
    i2c = MagicMock()
    i2c.scan.return_value = []
    monkeypatch.setattr(daemon, "busio", MagicMock(I2C=lambda *_: i2c))
    monkeypatch.setattr(daemon, "start_config_sync", lambda: None)
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: probes)
    monkeypatch.setattr(daemon, "READ_INTERVAL_SECONDS", daemon.LIVE_READ_INTERVAL_SECONDS)
    monkeypatch.setattr(daemon, "running", True)
    # Both hardware cycles run within a minute and cross the map write regardless of clock precision.
    clock = MagicMock()
    clock.now.return_value = datetime.fromisoformat("2026-12-01T10:00:00+00:00")
    monkeypatch.setattr(daemon, "datetime", clock)
    committed = daemon.persist_terrarium_readings
    captures = []

    def persist(*args):
        captures.append(args)
        if len(captures) != 1 or not finish_old_last:
            committed(*args)

    def end_cycle(_seconds):
        if len(captures) == 1:
            assert current()["channel"] == new_channel
            assert current()["latest_sample_timestamp"] is None
            clock.now.return_value = datetime.fromisoformat("2026-12-01T10:00:01+00:00")
        else:
            assert current()["latest_sample_timestamp"] == "2026-12-01T10:00:01.000Z"
            if finish_old_last:
                committed(*captures[0])
            assert current()["latest_sample_timestamp"] == "2026-12-01T10:00:01.000Z"
            daemon.running = False

    monkeypatch.setattr(daemon, "persist_terrarium_readings", persist)
    monkeypatch.setattr(daemon, "interruptible_sleep", end_cycle)
    daemon.main()
    with closing(sqlite3.connect(temp_env["db_path"])) as db:
        rows = db.execute("SELECT temp_c,binding FROM sensor_samples s JOIN sensor_sample_buzz_bindings b "
                          "ON b.sample_id=s.id ORDER BY temp_c").fetchall()
    assert [row[0] for row in rows] == [24, 30] and rows[0][1] != rows[1][1]
    assert "pi_map_binding" not in Path(temp_env["latest_template"].format("actual")).read_text()


def test_pi_assignment_read_failure_keeps_the_actual_sample_as_local_history(temp_env, monkeypatch):
    daemon.init_db()
    monkeypatch.setattr(daemon, "OUTBOX_ASSIGNMENT_PROVIDER", MagicMock(side_effect=sqlite3.OperationalError("busy")))
    snapshot = daemon.pi_capture_snapshot({"primary": [{"label": "Top"}]})
    daemon.persist_terrarium_readings("2026-12-01T10:00:00Z", "primary", {"Top": {"temp_c": 22, "humidity_pct": 60}},
                                    0, snapshot, {"Top": "selected-binding"})
    with closing(sqlite3.connect(temp_env["db_path"])) as db:
        assert db.execute("SELECT temp_c,humidity_pct FROM sensor_samples").fetchall() == [(22, 60)]
        assert db.execute("SELECT reason FROM sensor_capture_faults").fetchone() == ("local_storage",)
        assert db.execute("SELECT count(*) FROM sensor_sample_event_map").fetchone() == (0,)


def test_write_latest_live_atomic_writes_cache_only(temp_env):
    """write_latest_live_atomic updates the cache without touching SQLite or outbox."""
    daemon.init_db()
    conn = sqlite3.connect(temp_env["db_path"])
    initial_samples = conn.execute("SELECT COUNT(*) FROM sensor_samples").fetchone()[0]
    initial_outbox = conn.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone()[0]
    conn.close()

    readings = {
        "Upper Perch": {"raw_temp_c": 24.0, "temp_c": 24.0, "raw_humidity_pct": 50.0, "humidity_pct": 50.0},
        "Forest Floor": {"raw_temp_c": 22.0, "temp_c": 22.0, "raw_humidity_pct": 70.0, "humidity_pct": 70.0},
    }
    payload = support.write_latest_live_atomic("primary", readings, timestamp="2026-06-26T12:01:00Z")

    assert payload["mode"] == "live"
    assert payload["timestamp"] == "2026-06-26T12:01:00Z"
    assert payload["heater_active"] is False
    assert payload["computed"]["vertical_temp_gradient_c"] == 2.0
    assert payload["computed"]["humidity_spread_pct"] == 20.0

    cache_file = temp_env["latest_template"].format("primary")
    with open(cache_file) as f:
        cached = json.load(f)
    assert cached == payload

    # Ensure zero SQLite rows and zero outbox rows were written
    conn = sqlite3.connect(temp_env["db_path"])
    assert conn.execute("SELECT COUNT(*) FROM sensor_samples").fetchone()[0] == initial_samples
    assert conn.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone()[0] == initial_outbox
    conn.close()


def test_write_latest_live_atomic_refuses_invalid_terrarium(temp_env):
    support.write_latest_live_atomic("../invalid_id", {"Upper": {"temp_c": 20.0}})
    cache_file = temp_env["latest_template"].format("../invalid_id")
    import os
    assert not os.path.exists(cache_file)


def test_persist_terrarium_readings_stamps_mode_live(temp_env):
    """The 900s persist path writes to history and stamps mode: 'live' in the cache."""
    daemon.init_db()
    readings = {
        "Upper Perch": {"temp_c": 24.0, "humidity_pct": 55.0},
        "Forest Floor": {"temp_c": 21.0, "humidity_pct": 75.0},
    }
    daemon.persist_terrarium_readings("2026-06-26T12:00:00Z", "primary", readings, 0)

    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT terrarium, label, temp_c FROM sensor_samples WHERE timestamp='2026-06-26T12:00:00Z'").fetchall()
    outbox_count = conn.execute("SELECT COUNT(*) FROM sensor_outbox").fetchone()[0]
    conn.close()
    assert len(rows) == 2
    assert outbox_count > 0

    cache_file = temp_env["latest_template"].format("primary")
    with open(cache_file) as f:
        cached = json.load(f)
    assert cached["mode"] == "live"
    assert cached["timestamp"] == "2026-06-26T12:00:00Z"
    assert cached["heater_active"] is False


@patch("sensors.sensor_daemon.busio.I2C")
def test_daemon_cycle_split_60s_read_vs_900s_persist(mock_i2c_cls, temp_env, monkeypatch):
    """Main loop reads every 60s (cache-only) while persisting history only on cycle 0 and cycle 15."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0])
    probe = _sensor(22.0, 50.0)
    mock_sht31d.SHT31D.side_effect = lambda ch: probe

    daemon.init_db()

    real_detect = daemon.detect_all_probes
    detect_calls = []
    def track_detect(*args, **kwargs):
        detect_calls.append(len(detect_calls))
        return real_detect(*args, **kwargs)
    monkeypatch.setattr(daemon, "detect_all_probes", track_detect)

    cycle_times = [
        datetime(2026, 6, 26, 10, 0, 0),   # cycle 0 (t=0s): persist
        datetime(2026, 6, 26, 10, 1, 0),   # cycle 1 (t=60s): live-only
        datetime(2026, 6, 26, 10, 2, 0),   # cycle 2 (t=120s): live-only
    ]
    current_cycle = [0]
    sleeps = []

    def fake_sleep(seconds):
        sleeps.append(seconds)
        current_cycle[0] += 1
        if current_cycle[0] >= len(cycle_times):
            daemon.running = False

    def fake_now(*args, **kwargs):
        idx = min(current_cycle[0], len(cycle_times) - 1)
        return cycle_times[idx]

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.side_effect = fake_now
            monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True
        mock_sht31d.SHT31D.side_effect = None

    assert sleeps == [60, 60, 60]

    # With TCA detected, startup calls detect_probes(tca). Inside the loop:
    # Cycle 0 calls detect_all_probes(i2c, tca).
    # Crucially, cycles 1 and 2 do NOT call detect_all_probes!
    assert len(detect_calls) == 1

    # Verify SQLite samples: ONLY cycle 0 was persisted!
    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT timestamp, label, temp_c FROM sensor_samples").fetchall()
    conn.close()
    assert len(rows) == 1
    assert rows[0][0] == cycle_times[0].astimezone().isoformat()
    assert rows[0][1] == "Upper Perch"
    assert rows[0][2] == 22.0

    # Verify latest cache reflects cycle 2 (the latest live read)
    cache_file = temp_env["latest_template"].format("primary")
    with open(cache_file) as f:
        cached = json.load(f)
    assert cached["mode"] == "live"
    assert cached["timestamp"] == cycle_times[2].astimezone().isoformat()
    assert cached["probes"]["Upper Perch"]["temp_c"] == 22.0


@patch("sensors.sensor_daemon.busio.I2C")
def test_daemon_full_15_cycle_loop_persists_on_fifteenth(mock_i2c_cls, temp_env, monkeypatch):
    """Main loop: cycle 0 persists, cycles 1-14 are cache-only, cycle 15 persists (total 2 persists across 16 cycles)."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0])
    probe = _sensor(22.5, 52.0)
    mock_sht31d.SHT31D.side_effect = lambda ch: probe

    daemon.init_db()

    real_detect = daemon.detect_all_probes
    detect_calls = []
    def track_detect(*args, **kwargs):
        detect_calls.append(len(detect_calls))
        return real_detect(*args, **kwargs)
    monkeypatch.setattr(daemon, "detect_all_probes", track_detect)

    base_time = datetime(2026, 6, 26, 8, 0, 0)
    # 16 ticks: cycle 0 at t=0s, cycle 1 at t=60s, ..., cycle 15 at t=900s
    from datetime import timedelta
    cycle_times = [base_time + timedelta(seconds=60 * i) for i in range(16)]
    current_cycle = [0]
    sleeps = []

    def fake_sleep(seconds):
        sleeps.append(seconds)
        current_cycle[0] += 1
        if current_cycle[0] >= 16:
            daemon.running = False

    def fake_now(*args, **kwargs):
        idx = min(current_cycle[0], 15)
        return cycle_times[idx]

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.side_effect = fake_now
            monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True
        mock_sht31d.SHT31D.side_effect = None

    assert len(sleeps) == 16
    assert all(s == 60 for s in sleeps)

    # detect_all_probes called on cycle 0 and cycle 15 inside loop (2 calls)
    assert len(detect_calls) == 2

    # Verify SQLite samples: ONLY cycle 0 and cycle 15 were persisted (exactly 2 rows)
    conn = sqlite3.connect(temp_env["db_path"])
    rows = conn.execute("SELECT timestamp, label, temp_c FROM sensor_samples ORDER BY id ASC").fetchall()
    conn.close()
    assert len(rows) == 2
    assert rows[0][0] == cycle_times[0].astimezone().isoformat()
    assert rows[1][0] == cycle_times[15].astimezone().isoformat()


@patch("sensors.sensor_daemon.busio.I2C")
def test_heater_window_preserves_last_read_timestamp_and_resumes_live(mock_i2c_cls, temp_env, monkeypatch):
    """During heater window: writes mode:'cycling' preserving last real read timestamp; resumes mode:'live' after settle."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0])
    probe = _sensor(23.0, 48.0)
    mock_sht31d.SHT31D.side_effect = lambda ch: probe

    daemon.init_db()

    # Pre-condition: a real read occurred at 12:29:00
    pre_read_iso = "2026-06-26T12:29:00+00:00"
    daemon.persist_terrarium_readings(pre_read_iso, "primary", {
        "Upper Perch": {"temp_c": 23.0, "humidity_pct": 48.0}
    }, 0)

    cache_file = temp_env["latest_template"].format("primary")
    with open(cache_file) as f:
        cached_before = json.load(f)
    assert cached_before["mode"] == "live"
    assert cached_before["timestamp"] == pre_read_iso

    # Cycle progression:
    # 1. 12:30:00: enters heater window -> records heater markers (720s sleep) -> deactivates (180s sleep) -> continue
    # 2. 12:45:00: resumes normal reading -> live read persisted
    times = [
        datetime(2026, 6, 26, 12, 30, 0),  # heater window
        datetime(2026, 6, 26, 12, 45, 0),  # settle complete, first post-settle cycle
    ]
    step = [0]
    sleeps = []
    heater_cache_snapshot = []

    def fake_sleep(seconds):
        sleeps.append(seconds)
        if seconds == 720:
            # Check cache state during heater cycle
            with open(cache_file) as f:
                heater_cache_snapshot.append(json.load(f))
        elif seconds == 180:
            # Advance to post-settle time for the next iteration
            step[0] = 1
        elif seconds == 60:
            daemon.running = False

    def fake_now(*args, **kwargs):
        return times[step[0]]

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.side_effect = fake_now
            monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True
        mock_sht31d.SHT31D.side_effect = None

    assert sleeps == [720, 180, 60]

    # Verify cache during heater window:
    assert len(heater_cache_snapshot) == 1
    heater_cache = heater_cache_snapshot[0]
    assert heater_cache["mode"] == "cycling"
    # Preserved last read's timestamp (12:29:00), NOT the heater activation time (12:30:00)
    assert heater_cache["timestamp"] == pre_read_iso
    assert heater_cache["heater_active"] is True
    # Preserved last known probe readings rather than empty {}
    assert heater_cache["probes"]["Upper Perch"]["temp_c"] == 23.0
    assert heater_cache["probes"]["Upper Perch"]["humidity_pct"] == 48.0

    # Verify history in DB: heater marker row WAS recorded with 12:30:00 timestamp and NULL probe values
    conn = sqlite3.connect(temp_env["db_path"])
    marker_rows = conn.execute(
        "SELECT timestamp, label, temp_c, humidity_pct, heater_active FROM sensor_samples WHERE heater_active=1"
    ).fetchall()
    assert len(marker_rows) == 1
    assert marker_rows[0][0] == times[0].astimezone().isoformat()
    assert marker_rows[0][1] == ""
    assert marker_rows[0][2] is None
    assert marker_rows[0][3] is None
    assert marker_rows[0][4] == 1

    # Post-settle check: resumed mode:'live' with 12:45:00 timestamp
    with open(cache_file) as f:
        final_cache = json.load(f)
    assert final_cache["mode"] == "live"
    assert final_cache["timestamp"] == times[1].astimezone().isoformat()
    assert final_cache["heater_active"] is False
    assert final_cache["probes"]["Upper Perch"]["temp_c"] == 23.0


def test_api_serves_live_and_cycling_modes(temp_env):
    """Verify /api/sensors/latest returns the mode field for both live and cycling states."""
    client = TestClient(api.app)

    # 1. Live state
    support.write_latest_live_atomic(
        "primary",
        {"Upper Perch": {"temp_c": 24.2, "humidity_pct": 52.1}},
        timestamp="2026-06-26T14:00:00Z",
        mode="live",
    )
    resp = client.get("/api/sensors/latest?terrarium=primary")
    assert resp.status_code == 200
    body = resp.json()
    assert body["mode"] == "live"
    assert body["timestamp"] == "2026-06-26T14:00:00Z"
    assert body["heater_active"] is False
    assert body["probes"]["Upper Perch"]["temp_c"] == 24.2

    # 2. Cycling state preserves last known readings
    daemon.record_heater_markers("2026-06-26T14:30:00Z", ["primary"])
    resp = client.get("/api/sensors/latest?terrarium=primary")
    assert resp.status_code == 200
    body = resp.json()
    assert body["mode"] == "cycling"
    # Preserved prior read timestamp and probe readings
    assert body["timestamp"] == "2026-06-26T14:00:00Z"
    assert body["heater_active"] is True
    assert body["probes"]["Upper Perch"]["temp_c"] == 24.2


def test_last_read_probes_resolution_priority(temp_env):
    """Test probes resolution order: explicit arg > in-memory cache > disk cache > empty fallback."""
    terrarium = "primary"
    daemon.LAST_READINGS.clear()

    # 1. No prior readings -> returns empty dict
    assert daemon._last_read_probes_for(terrarium) == {}

    # 2. Disk cache present
    support.write_latest_atomic(terrarium, {"timestamp": "2026-06-26T10:00:00Z", "probes": {"Top": {"temp_c": 20.0}}})
    assert daemon._last_read_probes_for(terrarium) == {"Top": {"temp_c": 20.0}}

    # 3. In-memory LAST_READINGS overrides disk
    daemon.LAST_READINGS[terrarium] = {"Top": {"temp_c": 21.0}}
    assert daemon._last_read_probes_for(terrarium) == {"Top": {"temp_c": 21.0}}

    # 4. Explicit parameter overrides in-memory
    assert daemon._last_read_probes_for(terrarium, {terrarium: {"Top": {"temp_c": 22.0}}}) == {"Top": {"temp_c": 22.0}}


def test_last_read_timestamp_resolution_priority(temp_env):
    """Test resolution order: explicit arg > in-memory cache > disk cache > fallback."""
    terrarium = "primary"
    daemon.LAST_READ_TIMESTAMPS.clear()

    # 1. No state -> returns None
    assert daemon._last_read_timestamp_for(terrarium) is None

    # 2. Disk cache present
    cache_file = temp_env["latest_template"].format(terrarium)
    support.write_latest_atomic(terrarium, {"timestamp": "2026-06-26T10:00:00Z"})
    assert daemon._last_read_timestamp_for(terrarium) == "2026-06-26T10:00:00Z"

    # 3. In-memory LAST_READ_TIMESTAMPS overrides disk
    daemon.LAST_READ_TIMESTAMPS[terrarium] = "2026-06-26T11:00:00Z"
    assert daemon._last_read_timestamp_for(terrarium) == "2026-06-26T11:00:00Z"

    # 4. Explicit parameter overrides in-memory
    assert daemon._last_read_timestamp_for(terrarium, {terrarium: "2026-06-26T12:00:00Z"}) == "2026-06-26T12:00:00Z"


def test_write_latest_live_atomic_defaults_timestamp(temp_env):
    """When timestamp is None, write_latest_live_atomic generates a current ISO timestamp."""
    payload = support.write_latest_live_atomic("primary", {"Upper": {"temp_c": 21.0}})
    assert payload["mode"] == "live"
    assert payload["timestamp"] is not None
    datetime.fromisoformat(payload["timestamp"])


def test_heater_markers_server_mode(temp_env, monkeypatch):
    """Server mode record_heater_markers records local samples and writes cycling cache."""
    monkeypatch.setattr(daemon, "CONFIG_SOURCE", "server")
    daemon.LAST_READ_TIMESTAMPS["primary"] = "2026-06-26T12:28:00Z"
    samples = []
    monkeypatch.setattr(daemon, "_local_sample", lambda *args: samples.append(args))

    daemon.record_heater_markers("2026-06-26T12:30:00Z", ["primary"])
    assert len(samples) == 1
    assert samples[0][0] == "2026-06-26T12:30:00Z"
    assert samples[0][1] == "primary"
    assert samples[0][5] == 1  # heater_active

    cache_file = temp_env["latest_template"].format("primary")
    with open(cache_file) as f:
        cached = json.load(f)
    assert cached["mode"] == "cycling"
    assert cached["timestamp"] == "2026-06-26T12:28:00Z"
    assert cached["heater_active"] is True


@patch("sensors.sensor_daemon.busio.I2C")
def test_live_read_probe_failure_records_none_in_cache(mock_i2c_cls, temp_env, monkeypatch):
    """A probe raising during a 60s live read sets None for temp/humidity without failing."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0])

    failing_probe = MagicMock()
    type(failing_probe).temperature = property(lambda self: (_ for _ in ()).throw(RuntimeError("I2C read error")))
    type(failing_probe).relative_humidity = property(lambda self: 50.0)

    monkeypatch.setattr(daemon, "detect_probes", lambda *_: {0: failing_probe})
    monkeypatch.setattr(support, "detect_probes", lambda *_: {0: failing_probe})
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: {0: failing_probe})
    monkeypatch.setattr(support, "detect_all_probes", lambda *_: {0: failing_probe})

    daemon.init_db()

    # We want cycle 1 (live-only read) to fail reading
    def fake_sleep(seconds):
        daemon.running = False

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 6, 26, 10, 1, 0)
            monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True
        mock_sht31d.SHT31D.side_effect = None

    cache_file = temp_env["latest_template"].format("primary")
    with open(cache_file) as f:
        cached = json.load(f)
    assert cached["mode"] == "live"
    assert cached["probes"]["Upper Perch"]["temp_c"] is None
    assert cached["probes"]["Upper Perch"]["humidity_pct"] is None


class _TrackedHeaterProbe:
    """Simulated SHT31 probe that records heater writes and can fault or trigger callbacks."""

    def __init__(self, channel, trace, *, fail_off=False, on_enable=None):
        self.channel = channel
        self.temperature = 23.0
        self.relative_humidity = 50.0
        self._heater = False
        self._trace = trace
        self._fail_off = fail_off
        self._on_enable = on_enable

    @property
    def heater(self):
        return self._heater

    @heater.setter
    def heater(self, enabled):
        self._trace.append((self.channel, bool(enabled)))
        if not enabled and self._fail_off:
            raise OSError(f"I2C fault deactivating channel {self.channel}")
        self._heater = bool(enabled)
        if enabled and self._on_enable is not None:
            self._on_enable()


@patch("sensors.sensor_daemon.busio.I2C")
def test_heater_deactivated_on_shutdown_during_drydown(mock_i2c_cls, temp_env, monkeypatch):
    """Shutting down during the 12-minute dry-down sleep must still deactivate every probe heater."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
            {"channel": 1, "terrarium": "primary", "label": "Forest Floor"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0, 1])

    trace = []
    probes = {
        0: _TrackedHeaterProbe(0, trace),
        1: _TrackedHeaterProbe(1, trace),
    }
    monkeypatch.setattr(daemon, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_all_probes", lambda *_: probes)

    daemon.init_db()
    sleeps = []

    def fake_sleep(seconds):
        sleeps.append(seconds)
        assert probes[0].heater is True
        assert probes[1].heater is True
        # Simulate SIGTERM arriving during the 12-minute energized window.
        daemon.signal_handler(daemon.signal.SIGTERM, None)

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 6, 26, 12, 30, 0)
            monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True

    assert sleeps == [720]
    assert probes[0].heater is False
    assert probes[1].heater is False
    assert trace == [(0, True), (1, True), (0, False), (1, False)]


@patch("sensors.sensor_daemon.busio.I2C")
def test_heater_deactivation_on_shutdown_continues_after_probe_error(mock_i2c_cls, temp_env, monkeypatch):
    """A failing probe during shutdown deactivation must not block turning off remaining probes."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
            {"channel": 1, "terrarium": "primary", "label": "Forest Floor"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0, 1])

    trace = []
    probes = {
        0: _TrackedHeaterProbe(0, trace, fail_off=True),
        1: _TrackedHeaterProbe(1, trace),
    }
    monkeypatch.setattr(daemon, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_all_probes", lambda *_: probes)

    daemon.init_db()

    def fake_sleep(_seconds):
        daemon.running = False

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 6, 26, 12, 30, 0)
            monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True

    assert probes[1].heater is False
    assert trace == [(0, True), (1, True), (0, False), (1, False)]


@patch("sensors.sensor_daemon.busio.I2C")
def test_heater_not_energized_when_marker_recording_raises_or_shuts_down(mock_i2c_cls, temp_env, monkeypatch):
    """Dry-down marker persistence runs before heaters are energized, keeping blocking I/O out of shutdown."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0])

    trace = []
    probes = {0: _TrackedHeaterProbe(0, trace)}
    monkeypatch.setattr(daemon, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_all_probes", lambda *_: probes)
    monkeypatch.setattr(daemon, "record_heater_markers", MagicMock(side_effect=RuntimeError("marker write failed")))

    daemon.init_db()

    def fake_sleep(_seconds):
        daemon.running = False

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 6, 26, 12, 30, 0)
            monkeypatch.setattr(daemon, "interruptible_sleep", fake_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True

    assert probes[0].heater is False
    assert trace == []

    # Shutdown arriving during marker recording exits without energizing any heater.
    def stop_during_markers(*_args, **_kwargs):
        daemon.signal_handler(daemon.signal.SIGTERM, None)

    monkeypatch.setattr(daemon, "record_heater_markers", stop_during_markers)
    sleeps = []
    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 6, 26, 12, 30, 0)
            monkeypatch.setattr(daemon, "interruptible_sleep", lambda s: sleeps.append(s))
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True

    assert sleeps == []
    assert probes[0].heater is False
    assert trace == []


@patch("sensors.sensor_daemon.busio.I2C")
def test_heater_stops_activating_remaining_probes_after_sigterm_mid_activation(mock_i2c_cls, temp_env, monkeypatch):
    """SIGTERM during probe activation stops energizing later probes and turns off already-activated ones."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
            {"channel": 1, "terrarium": "primary", "label": "Forest Floor"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0, 1])

    trace = []
    probes = {
        0: _TrackedHeaterProbe(0, trace, on_enable=lambda: daemon.signal_handler(daemon.signal.SIGTERM, None)),
        1: _TrackedHeaterProbe(1, trace),
    }
    monkeypatch.setattr(daemon, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_all_probes", lambda *_: probes)

    daemon.init_db()
    sleeps = []

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 6, 26, 12, 30, 0)
            monkeypatch.setattr(daemon, "interruptible_sleep", lambda s: sleeps.append(s))
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True

    assert sleeps == []
    assert probes[0].heater is False
    assert probes[1].heater is False
    assert trace == [(0, True), (0, False)]


@patch("sensors.sensor_daemon.busio.I2C")
def test_heater_deactivated_when_drydown_sleep_raises(mock_i2c_cls, temp_env, monkeypatch):
    """An exception raised while heaters are energized still deactivates every activated probe."""
    with open(temp_env["map_path"], "w") as f:
        json.dump({"probes": [
            {"channel": 0, "terrarium": "primary", "label": "Upper Perch"},
        ]}, f)

    mock_i2c = MagicMock()
    mock_i2c_cls.return_value = mock_i2c
    mock_i2c.scan.return_value = [0x70]
    mock_tca9548a.TCA9548A.return_value = _make_tca([0])

    trace = []
    probes = {0: _TrackedHeaterProbe(0, trace)}
    monkeypatch.setattr(daemon, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_probes", lambda *_: probes)
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: probes)
    monkeypatch.setattr(support, "detect_all_probes", lambda *_: probes)

    daemon.init_db()

    def failing_sleep(seconds):
        if seconds == 720:
            raise RuntimeError("sleep interrupted")
        daemon.running = False

    try:
        with patch("sensors.sensor_daemon.datetime") as mock_dt:
            mock_dt.now.return_value = datetime(2026, 6, 26, 12, 30, 0)
            monkeypatch.setattr(daemon, "interruptible_sleep", failing_sleep)
            daemon.running = True
            daemon.main()
    finally:
        daemon.running = True

    assert probes[0].heater is False
    assert trace == [(0, True), (0, False)]
