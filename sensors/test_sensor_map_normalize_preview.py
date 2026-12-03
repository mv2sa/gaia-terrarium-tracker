import os
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

import sensors.sensor_api as api


@pytest.fixture
def sensor_api_env(tmp_path, monkeypatch):
    """Isolate the API's filesystem paths without importing the hardware test module."""
    base_dir = tmp_path / "terrarium-sensors"
    map_path = base_dir / "config" / "sensor_map.json"
    monkeypatch.setenv("TERRARIUM_SENSORS_DIR", os.fspath(base_dir))
    monkeypatch.setattr(api, "BASE_DIR", os.fspath(base_dir))
    monkeypatch.setattr(api, "DB_PATH", os.fspath(base_dir / "data" / "sensor_log.db"))
    monkeypatch.setattr(api, "LATEST_PATH_TEMPLATE", os.fspath(base_dir / "data" / "latest_reading_{}.json"))
    monkeypatch.setattr(api, "SENSOR_MAP_PATH", os.fspath(map_path))
    monkeypatch.setattr(api, "DETECTED_CHANNELS_PATH", os.fspath(base_dir / "data" / "detected_channels.json"))
    return {"map_path": map_path}


@pytest.mark.parametrize("body", [
    {"probes": [
        {"channel": " 0 ", "terrarium": " PRIMARY ", "label": "  Warm Side  "},
        {"channel": 1, "terrarium": "primary", "label": ""},
    ]},
    {"probes": [
        {"channel": 0, "terrarium": "primary", "label": "Warm Side"},
        {"channel": 0, "terrarium": "secondary", "label": "Other"},
        {"channel": 1, "terrarium": "primary", "label": "Warm Side"},
        {"channel": 2, "terrarium": "primary", "label": "Warm Side"},
    ]},
    {"probes": [
        {"channel": -1, "terrarium": "primary", "label": "bad"},
        {"channel": 99, "terrarium": "primary", "label": "bad"},
        {"channel": "bad", "terrarium": "primary", "label": "bad"},
        {"channel": 3, "terrarium": "../outside", "label": "bad"},
        "not-a-row",
    ]},
])
def test_api_map_normalize_preview_matches_put_without_side_effects(sensor_api_env, monkeypatch, body):
    client = TestClient(api.app)
    original_map = b'{ "probes": [{"channel":7,"terrarium":"fern-room","label":"Canopy"}] }\n'
    sensor_api_env["map_path"].parent.mkdir(parents=True)
    with open(sensor_api_env["map_path"], "wb") as handle:
        handle.write(original_map)

    db_connection = MagicMock(side_effect=AssertionError("preview must not open the history DB"))
    monkeypatch.setattr(api, "get_db_connection", db_connection)
    preview = client.post("/api/sensors/map/normalize", json=body)

    assert preview.status_code == 200
    assert preview.json().keys() == {"probes"}
    assert db_connection.call_count == 0
    with open(sensor_api_env["map_path"], "rb") as handle:
        assert handle.read() == original_map

    put = client.put("/api/sensors/map", json=body)
    assert put.status_code == 200
    assert preview.json() == {"probes": put.json()["probes"]}
    assert client.get("/api/sensors/map").json() == preview.json()
