"""Legacy Pi maps: save, re-read and acquire using only synthetic probes."""
import json
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from sensors.test_sensors import api, daemon, temp_env
from sensors.sensor_config import normalize_sensor_map
from sensors.sensor_buzz_status import buzz_scopes


def test_collision_holds_only_the_ambiguous_historical_key_within_one_terrarium():
    labels = ["X", "X (ch2)", "X", "X (ch2) (ch2)"]
    probes = [{"channel": i, "terrarium": "one", "label": label} for i, label in enumerate(labels)]
    probes.append({"channel": 4, "terrarium": "two", "label": "X (ch2) (ch2) (ch2)"})
    rows = normalize_sensor_map(list(reversed(probes)))
    assert rows[0] == probes[0] and rows[3:] == probes[3:]
    assert [row["channel"] for row in rows if row.get('requires_confirmation')] == [1, 2]
    assert rows[1]['label'] == rows[2]['label'] == 'X (ch2)'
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


def test_ambiguous_map_requires_explicit_review_before_two_calibrated_captures(temp_env, monkeypatch):
    labels = ["X", "X (ch3)", "X (ch3) (ch3)", "X"]
    rows = [{"channel": i, "terrarium": "canopy", "label": label} for i, label in enumerate(labels)]
    path = Path(temp_env["map_path"])
    original = json.dumps({"probes": rows})
    path.write_text(original)
    expected = labels[:3] + ["X (ch3) (ch3) (ch3)"]
    resolved = [dict(row, label=expected[i]) for i, row in enumerate(rows)]
    confirmation = [dict(resolved[i], previous_label='X (ch3)') for i in (1, 3)]
    latest = Path(temp_env['latest_template'].format('canopy'))
    latest.write_text(json.dumps({'mode': 'live', 'probes': {'X (ch3)': {'temp_c': 99}}}))
    assert [p['channel'] for p in daemon.load_sensor_map()] == [0, 2]
    assert [p['channel'] for p in buzz_scopes(None, [], [], path)] == [0, 2]
    assert [p['channel'] for p in api.get_map()['probes'] if p.get('requires_confirmation')] == [1, 3]
    assert [p['channel'] for p in api.scan()['channels'] if p.get('requires_confirmation')] == [1, 3]
    for payload in [{'probes': rows}, {'probes': resolved}, api.get_map(),
                    {'probes': resolved, 'confirmed_calibration': confirmation[:1]},
                    {'probes': resolved, 'confirmed_calibration': confirmation, 'purge': [rows[1]]},
                    {'probes': [dict(resolved[0], label='Other'), *resolved[1:]], 'confirmed_calibration': confirmation},
                    {'probes': [dict(resolved[0], terrarium='east'), *resolved[1:]], 'confirmed_calibration': confirmation},
                    {'probes': resolved[1:], 'confirmed_calibration': confirmation}]:
        with pytest.raises(HTTPException) as caught:
            api.put_map(payload)
        assert caught.value.status_code == 409
        assert path.read_text() == original
    assert api.put_map({'probes': resolved, 'confirmed_calibration': confirmation})['probes'] == resolved
    assert api.get_latest('canopy')['probes']['X (ch3)']['temp_c'] is None
    assert [p['channel'] for p in buzz_scopes(None, [], [], path)] == [0, 1, 2, 3]
    with pytest.raises(HTTPException) as stale:
        api.put_map({'probes': resolved, 'confirmed_calibration': confirmation})
    assert stale.value.status_code == 409
    capture = capture_fixture(temp_env, monkeypatch, expected)
    for cycle in range(2):
        rows = api.put_map({"probes": resolved})["probes"]
        assert [row["label"] for row in rows] == expected
        assert [row["label"] for row in daemon.load_sensor_map()] == expected
        capture(cycle)
        fresh = api.get_latest('canopy')
        assert fresh['probes']['X (ch3)']['temp_c'] == 21.25
        assert '_review' not in json.dumps(fresh)


def test_ambiguous_capture_preserves_history_and_masks_stale_live_and_heater_values(temp_env, monkeypatch):
    rows = [{'channel': i, 'terrarium': 'canopy', 'label': label}
            for i, label in enumerate(['X', 'X (ch2)', 'X'])]
    path = Path(temp_env['map_path'])
    raw = json.dumps({'probes': rows})
    path.write_text(raw)
    latest = Path(temp_env['latest_template'].format('canopy'))
    for mode in ('live', 'cycling'):
        latest.write_text(json.dumps({'probes': {'X': {'temp_c': 24}, 'X (ch2)': {'temp_c': 95}},
                                      'mode': mode, 'computed': {'mean': 59.5}}))
        visible = api.get_latest('canopy')
        assert visible['probes']['X']['temp_c'] == 24
        assert visible['probes']['X (ch2)']['temp_c'] is None
        assert visible['computed'] == {}
    capture = capture_fixture(temp_env, monkeypatch, ['X'])
    capture(0)
    capture(1)
    assert path.read_text() == raw
    assert 'X (ch2)' not in json.loads(latest.read_text())['probes']
    assert api.normalize_map_preview(api.get_map()) == api.get_map()
    preview = api.history_exists({'probes': rows})['probes']
    assert preview[0]['count'] == 2
    assert [p['channel'] for p in preview if p.get('requires_confirmation')] == [1, 2]
    stale = {'X': {'temp_c': 24, 'humidity_pct': 60}, 'X (ch2)': {'temp_c': 95, 'humidity_pct': 40}}
    daemon.record_heater_markers('2026-01-02T12:30:00Z', ['canopy'], last_readings={'canopy': stale})
    marker = json.loads(latest.read_text())
    assert marker['mode'] == 'cycling' and marker['probes']['X (ch2)']['temp_c'] is None
    assert marker['probes']['X']['temp_c'] == 24


def test_retiring_the_shared_label_does_not_revive_it_from_an_older_cache(temp_env):
    rows = [{'channel': i, 'terrarium': 'east', 'label': label} for i, label in enumerate(['A', 'A (ch2)', 'A'])]
    path = Path(temp_env['map_path'])
    path.write_text(json.dumps({'probes': rows}))
    Path(temp_env['latest_template'].format('east')).write_text(json.dumps({'probes': {'A (ch2)': {'temp_c': 55}}}))
    rows[1]['label'], rows[2]['label'] = 'Canopy', 'Floor'
    api.put_map({'probes': rows, 'confirmed_calibration': [dict(p, previous_label='A (ch2)') for p in rows[1:]]})
    latest = api.get_latest('east')['probes']
    assert set(latest) == {'Canopy', 'Floor'} and all(p['temp_c'] is None for p in latest.values())
    damaged = json.loads(path.read_text())
    damaged['calibration_reviews']['east']['Canopy'] = 'invalid'
    path.write_text(json.dumps(damaged))
    assert [p['channel'] for p in daemon.load_sensor_map()] == [0, 2]
    assert api.get_latest('east')['probes']['Canopy']['fault_code'] == 'CALIBRATION_REVIEW_REQUIRED'
    damaged['calibration_reviews']['east'] = None
    path.write_text(json.dumps(damaged))
    assert api.get_latest('east')['probes']['Floor']['fault_code'] == 'CALIBRATION_REVIEW_REQUIRED'
    with pytest.raises(HTTPException) as error:
        api.put_map({'probes': rows})
    assert error.value.status_code == 503


@pytest.mark.parametrize('mode', ['live', 'cycling'])
@pytest.mark.parametrize('edit', ['remove', 'rename', 'empty', 'reuse'])
def test_second_save_before_acquisition_cannot_unmask_a_shared_sample(temp_env, mode, edit):
    old = 'A (ch2)'
    rows = [{'channel': i, 'terrarium': 'east', 'label': label} for i, label in enumerate(['A', old, 'A'])]
    Path(temp_env['map_path']).write_text(json.dumps({'probes': rows}))
    latest = Path(temp_env['latest_template'].format('east'))
    latest.write_text(json.dumps({'probes': {'A': {'temp_c': 20}, old: {'temp_c': 55}},
                                  'mode': mode, 'computed': {'vertical_temp_gradient_c': 35}}))
    rows[1]['label'], rows[2]['label'] = 'Canopy', 'Floor'
    api.put_map({'probes': rows, 'confirmed_calibration': [dict(p, previous_label=old) for p in rows[1:]]})
    assert old not in api.get_latest('east')['probes']
    changed = {'remove': rows[:1], 'empty': [], 'rename': [rows[0], dict(rows[1], label='New')],
               'reuse': [rows[0], dict(rows[1], label=old)]}[edit]
    for _ in range(2):
        api.put_map({'probes': changed})
        data = api.get_latest('east')
        assert data['computed'] == {}
        assert data['probes'].get(old, {}).get('temp_c') is None
        if changed:
            assert data['probes']['A']['temp_c'] == 20
    if edit == 'reuse':
        entry = next(p for p in daemon.load_sensor_map() if p['label'] == old)
        latest.write_text(json.dumps({'probes': {old: {'temp_c': 22, '_review': entry['_review']}}, 'mode': 'live'}))
        assert api.get_latest('east')['probes'][old] == {'temp_c': 22}


def test_legacy_map_does_not_override_a_server_managed_feed(temp_env, monkeypatch):
    monkeypatch.setattr(api, 'CONFIG_SOURCE', 'server')
    payload = {'probes': {'A (ch2)': {'temp_c': 23}}}
    Path(temp_env['latest_template'].format('east')).write_text(json.dumps(payload))
    Path(temp_env['map_path']).write_text(json.dumps({'probes': [
        {'channel': i, 'terrarium': 'east', 'label': label} for i, label in enumerate(['A', 'A (ch2)', 'A'])]}))
    assert api.get_latest('east') == payload
