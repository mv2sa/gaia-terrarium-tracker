"""Legacy Pi maps: save, re-read and acquire using only synthetic probes."""
import json
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import MagicMock

from sensors.test_sensors import api, daemon, temp_env
from sensors.sensor_config import normalize_sensor_map


def test_collision_repair_reserves_later_historical_keys_within_the_same_terrarium():
    labels = ["X", "X (ch2)", "X", "X (ch2) (ch2)"]
    probes = [{"channel": i, "terrarium": "one", "label": label} for i, label in enumerate(labels)]
    probes.append({"channel": 4, "terrarium": "two", "label": "X (ch2) (ch2) (ch2)"})
    rows = normalize_sensor_map(list(reversed(probes)))
    assert rows[:2] == probes[:2] and rows[3:] == probes[3:]
    assert rows[2]["label"] == probes[4]["label"]
    assert normalize_sensor_map(rows) == rows


def capture_fixture(temp_env, monkeypatch, expected):
    offsets = {label: {"temp_offset_c": i / 4, "humidity_offset_pct": i / 2}
               for i, label in enumerate(expected)}
    Path(temp_env["cal_path"]).write_text(json.dumps({"canopy": {"probes": offsets}}))
    probes = {i: MagicMock(temperature=20 + i, relative_humidity=50 + i) for i in range(len(expected))}
    clock = MagicMock()
    monkeypatch.setattr(daemon, "datetime", clock)
    monkeypatch.setattr(daemon, "busio", MagicMock(I2C=lambda *_: MagicMock(scan=lambda: [])))
    monkeypatch.setattr(daemon, "detect_all_probes", lambda *_: probes)
    monkeypatch.setattr(daemon, "start_config_sync", lambda: None)
    monkeypatch.setattr(daemon, "interruptible_sleep", lambda _: setattr(daemon, "running", False))
    monkeypatch.setattr(daemon, "running", True)

    def capture(cycle):
        clock.now.return_value = datetime(2026, 1, 2, 8, cycle)
        daemon.running = True
        daemon.main()
        with closing(sqlite3.connect(temp_env["db_path"])) as db:
            history = db.execute("SELECT terrarium,label,temp_c,humidity_pct FROM sensor_samples ORDER BY id").fetchall()
        assert history == [("canopy", label, 20 + i * 1.25, 50 + i * 1.5)
                           for i, label in enumerate(expected)] * (cycle + 1)

    return capture


def test_upgrade_keeps_historical_keys_before_any_map_save(temp_env, monkeypatch):
    # The previous reader assigned the channel-1 suffix first; channel 2's raw
    # label was then also disambiguated. Both have established distinct series.
    historical = ["X", "X (ch1)", "X (ch1) (ch2)"]
    capture = capture_fixture(temp_env, monkeypatch, historical)
    path = Path(temp_env["map_path"])
    for cycle, labels in enumerate([historical, ["X", "X", "X (ch1)"]]):
        rows = [{"channel": i, "terrarium": "canopy", "label": label} for i, label in enumerate(labels)]
        raw = json.dumps({"probes": rows})
        path.write_text(raw)
        capture(cycle)
        assert path.read_text() == raw


def test_collision_survives_two_map_saves_and_calibrated_captures(temp_env, monkeypatch):
    labels = ["X", "X (ch3)", "X (ch3) (ch3)", "X"]
    rows = [{"channel": i, "terrarium": "canopy", "label": label} for i, label in enumerate(labels)]
    Path(temp_env["map_path"]).write_text(json.dumps({"probes": rows}))
    expected = labels[:3] + ["X (ch3) (ch3) (ch3)"]
    capture = capture_fixture(temp_env, monkeypatch, expected)
    for cycle in range(2):
        rows = api.put_map({"probes": rows})["probes"]
        assert [row["label"] for row in rows] == expected
        assert [row["label"] for row in daemon.load_sensor_map()] == expected
        capture(cycle)
