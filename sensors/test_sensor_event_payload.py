import json
import os
import subprocess
import sys
import builtins
import pytest
from sensors.sensor_event_payload import COMBINING_RANGES, SensorEventCanonicalError, canonicalize_sensor_payload, hash_sensor_payload, json_stringify_string


def test_sensor_event_payload_matches_shared_fixture():
    fixture_path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "tests", "fixtures", "sensor-event-payload-v1.json")
    with open(fixture_path, encoding="utf-8") as fixture_file:
        cases = json.load(fixture_file)
    for case in cases:
        if "error" in case:
            with pytest.raises(SensorEventCanonicalError):
                canonicalize_sensor_payload(case["payload"])
            with pytest.raises(SensorEventCanonicalError):
                hash_sensor_payload(case["payload"])
            continue
        assert canonicalize_sensor_payload(case["payload"]) == case["canonical"]
        assert hash_sensor_payload(case["payload"]) == case["sha256"]


def test_sensor_event_payload_rejects_invalid_values():
    for payload in (None, [], "bad"):
        with pytest.raises(SensorEventCanonicalError):
            canonicalize_sensor_payload(payload)
    for value in ([1], {"nested": 1}, float("nan"), float("inf"), float("-inf"), -0.0, object()):
        with pytest.raises(SensorEventCanonicalError):
            canonicalize_sensor_payload({"raw_value": value})
    with pytest.raises(SensorEventCanonicalError):
        canonicalize_sensor_payload({"raw_value": 10 ** 309})
    assert '"raw_value":0' in canonicalize_sensor_payload({"raw_value": 0.0})


def test_sensor_event_combining_ranges_match_frozen_artifact():
    fixture_path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "tests", "fixtures", "sensor-event-payload-v1-combining-ranges.json")
    with open(fixture_path, encoding="utf-8") as fixture_file:
        assert [list(pair) for pair in COMBINING_RANGES] == json.load(fixture_file)


def test_sensor_event_payload_combines_explicit_utf16_surrogate_pair():
    explicit_pair = "\ud83d\ude00"
    assert canonicalize_sensor_payload({"label": explicit_pair}) == canonicalize_sensor_payload(
        {"label": "😀"}
    )
    assert json_stringify_string(explicit_pair) == '"😀"'


def test_sensor_event_payload_rejects_mark_categories_and_unpaired_surrogates():
    for label in ("a\u0301", "a\u1ab1", "a\u20d1", "a\ufe00", "\ud800", "\udfff", "\ud800x"):
        with pytest.raises(SensorEventCanonicalError):
            canonicalize_sensor_payload({"label": label})
