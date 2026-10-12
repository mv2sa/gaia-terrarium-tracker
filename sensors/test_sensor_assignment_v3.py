import hashlib
import hmac
import json
import os
import subprocess
import sys

import pytest

from sensors import sensor_assignment_v3 as v3


UUID = "01234567-89ab-4cde-8123-456789abcdef"
HEX = "a" * 64
CONFIG = '{"channel":0,"terrarium":"terra","label":"temp"}'
CALIBRATION = '{"temp_offset_c":0,"humidity_offset_pct":0}'


def revision(identifier, payload):
    return {"id": identifier, "sha256": hashlib.sha256(payload.encode()).hexdigest(), "payload": payload}


def pointer(**overrides):
    value = {
        "terrarium_id": "terra", "label": "temp", "producer_id": "producer",
        "generation_id": "generation", "fence": 1,
        "config_revision": revision("config", CONFIG),
        "calibration_revision": revision("calibration", CALIBRATION),
    }
    value.update(overrides)
    return value


def test_flat_import_and_exact_fetch_cross_language():
    sensors_dir = os.path.dirname(__file__)
    result = subprocess.run(
        [sys.executable, "-c", "import sensor_assignment_v3; print(sensor_assignment_v3.fetch_request('node', True).decode())"],
        cwd=sensors_dir, capture_output=True, text=True, check=False,
    )
    assert result.returncode == 0, result.stderr
    expected = '{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":true}'
    assert result.stdout.strip() == expected
    node = subprocess.run(
        ["node", "-e", "const c=require('./lib/sensor-assignment-canonical');process.stdout.write(c.canonicalFetch('node',true))"],
        cwd=os.path.dirname(sensors_dir), capture_output=True, check=False,
    )
    assert node.returncode == 0
    assert node.stdout == expected.encode()


def test_canonical_json_escapes_safe_integers_and_rejects_values():
    value = {"quote": '"', "slash": "/", "backslash": "\\", "controls": "\b\t\n\f\r", "text": "é😀"}
    assert v3.bytes_for(value) == b'{"quote":"\\\"","slash":"/","backslash":"\\\\","controls":"\\b\\t\\n\\f\\r","text":"\xc3\xa9\xf0\x9f\x98\x80"}'
    for bad in [2**53, -(2**53), 1.5, float("nan"), float("inf"), object(), "\ud800"]:
        with pytest.raises(v3.V3Error):
            v3.bytes_for({"bad": bad})
    assert v3.bytes_for({"n": 1.0}) == b'{"n":1}'


def test_strict_parse_rejects_bom_utf8_duplicates_constants_and_noncanonical_bytes():
    for raw in [b"\xef\xbb\xbf{}", b"\xff", b'{"x":1,"x":2}', b'{"x":NaN}', b'{ "x":1}', b"[]"]:
        with pytest.raises(v3.V3Error):
            v3.parse(raw, ("x",))
    assert v3.parse(b'{"x":1}', ("x",)) == {"x": 1}


def test_pointer_entry_and_operation_semantics():
    old = pointer()
    new = pointer(generation_id="generation-2", fence=2)
    retained = {"terrarium_id": "terra", "label": "temp", "old": old, "new": old}
    replaced = {"terrarium_id": "terra", "label": "temp", "old": old, "new": new}
    assert json.loads(v3.operation_set("start_fresh", [], [replaced], [], []))["replaced"][0]["new"] == new
    for args in [
        ("bad", [], [], [], []),
        ("save", [{**retained, "new": new}], [], [], []),
        ("save", [], [{**replaced, "new": {**new, "producer_id": "other"}}], [], []),
        ("save", [], [], [{"terrarium_id": "terra", "label": "temp", "old": None, "new": {**new, "fence": 2}}], []),
        ("save", [], [], [], [{"terrarium_id": "terra", "label": "temp", "old": None, "new": None}]),
        ("start_fresh", [], [], [{"terrarium_id": "terra", "label": "temp", "old": None, "new": old}], []),
    ]:
        with pytest.raises(v3.V3Error):
            v3.operation_set(*args)


def test_ack_staged_is_complete_sorted_pointer_array_and_bounded():
    a = pointer(terrarium_id="a", label="A", producer_id="pa", generation_id="ga", config_revision=revision("ca", '{"channel":1,"terrarium":"a","label":"A"}'))
    z = pointer(terrarium_id="z", label="Z", producer_id="pz", generation_id="gz", config_revision=revision("cz", '{"channel":2,"terrarium":"z","label":"Z"}'))
    body = v3.ack_request("node", UUID, HEX, HEX, [a, z])
    assert json.loads(body)["staged"] == [a, z]
    with pytest.raises(v3.V3Error):
        v3.ack_request("node", UUID, HEX, HEX, [z, a])
    assert json.loads(v3.ack_request("node", UUID, HEX, HEX, []))["staged"] == []


def test_receipt_partitions_seals_timestamp_and_hmac_vector():
    p = pointer()
    receipt = v3.receipt_payload(UUID, HEX, HEX, HEX, HEX, [], [p], [
        {"terrarium_id": "terra", "label": "temp", "producer_id": "z", "generation_id": "g", "final_sequence": 4},
        {"terrarium_id": "terra", "label": "temp", "producer_id": "a", "generation_id": "g", "final_sequence": 0},
    ], 7)
    parsed = json.loads(receipt)
    assert parsed["retained"] == [] and parsed["new"] == [p]
    assert [seal["producer_id"] for seal in parsed["old_seals"]] == ["a", "z"]
    assert parsed["local_committed_at"] == 7
    secret = bytes([7]) * 32
    expected = subprocess.run([
        "node", "-e",
        "const c=require('./lib/sensor-assignment-v3-canonical');process.stdout.write(c.hmac(Buffer.alloc(32,7),'é','😀'))",
    ], cwd=os.path.dirname(os.path.dirname(__file__)), capture_output=True, text=True, check=True).stdout
    assert v3.inner_signature(secret, "é", "😀") == expected
    request = json.loads(v3.receipt_request("node", UUID, receipt, "credential", secret))
    assert request["receipt"] == receipt.decode()
    assert request["signature"] == v3.inner_signature(secret, "bw07-config-transition-receipt-v1", UUID, request["receipt_sha256"])


def test_approved_legacy_start_fresh_pointer_is_preserved():
    config = '{\n  "terrarium": "terra",\n  "label": "temp",\n  "channel": 0\n}\n'
    calibration = '{\n  "temp_offset_c": -0.25,\n  "humidity_offset_pct": 1e-3\n}\n'
    legacy = pointer(config_revision=revision("legacy-c", config), calibration_revision=revision("legacy-a", calibration))
    new = {**legacy, "generation_id": "generation-2", "fence": 2}
    operation = v3.operation_set("start_fresh", [], [{"terrarium_id": "terra", "label": "temp", "old": legacy, "new": new}], [], [])
    assert json.loads(operation)["replaced"][0]["new"]["calibration_revision"]["payload"] == calibration


def test_operation_and_artifact_contracts_validate_exact_sets_and_lifetime():
    set_hash = v3.sha256(v3.operation_set("save", [], [], [], []))
    op = {"operation_id": UUID, "node_id": "node", "intent": "save", "base_version": HEX, "desired_version": HEX, "request_sha256": HEX, "created_at": 1, "published_at": 2, "retained": [], "replaced": [], "added": [], "removed": [], "operation_set_sha256": set_hash}
    assert v3.operation(op) == op
    authorization = {"contract_version": "bw07-config-activation-v1", "operation_id": UUID, "node_id": "node", "intent": "save", "request_sha256": HEX, "operation_set_sha256": HEX, "old_set": [], "new_set": [], "expires_at": v3.MAX_SAFE}
    grant = {"contract_version": "bw07-config-fence-grant-v1", "operation_id": UUID, "node_id": "node", "authorization_sha256": HEX, "operation_set_sha256": HEX, "old_set": [], "new_set": [], "granted_at_ms": 1, "expires_at": v3.MAX_SAFE}
    assert v3.authorization_artifact(authorization) == authorization
    assert v3.grant_artifact(grant) == grant
    for bad in [{**op, "published_at": -1}, {**authorization, "expires_at": 1}, {**grant, "granted_at_ms": -1}]:
        with pytest.raises(v3.V3Error):
            (v3.operation if "published_at" in bad else v3.authorization_artifact if "intent" in bad else v3.grant_artifact)(bad)


@pytest.mark.parametrize("mutate", [
    lambda p: {**p, "fence": True},
    lambda p: {**p, "producer_id": "bad.id"},
    lambda p: {**p, "terrarium_id": "Bad--slug"},
    lambda p: {**p, "config_revision": {**p["config_revision"], "sha256": "0" * 64}},
    lambda p: {**p, "config_revision": revision("c", '{"channel":8,"terrarium":"terra","label":"temp"}')},
    lambda p: {**p, "calibration_revision": revision("a", '{"humidity_offset_pct":0,"temp_offset_c":0}')},
])
def test_pointer_rejects_invalid_contract(mutate):
    with pytest.raises(v3.V3Error):
        v3.pointer(mutate(pointer()))


def test_remaining_validation_error_paths():
    for call in [
        lambda: v3._string(None), lambda: v3.machine_id(None), lambda: v3.label(""), lambda: v3._hash("bad"),
        lambda: v3.bytes_for("x" * 3, limit=2),
        lambda: v3._revision(revision("c", "x" * 513), "config"),
        lambda: v3._strict_calibration("{"),
        lambda: v3._strict_calibration('{"temp_offset_c":true,"humidity_offset_pct":0}'),
        lambda: v3._strict_calibration('{"humidity_offset_pct":0,"temp_offset_c":0}'),
        lambda: v3._strict_calibration('{"temp_offset_c":0, "humidity_offset_pct":0}'),
        lambda: v3.pointer({**pointer(), "fence": 0}),
        lambda: v3.pointer({**pointer(), "terrarium_id": " Terra "}),
        lambda: v3.pointer({**pointer(), "config_revision": revision("c", "{")}),
        lambda: v3.pointer({**pointer(), "config_revision": revision("c", '{"channel":0,"terrarium":"other","label":"temp"}')}),
        lambda: v3._pointers({}), lambda: v3._pointers([pointer()] * 9),
        lambda: v3.entry({"terrarium_id": "other", "label": "temp", "old": pointer(), "new": None}),
        lambda: v3._pointers([pointer(), pointer()]),
        lambda: v3.operation_set("save", [], [], [], [
            {"terrarium_id": "z", "label": "Z", "old": {**pointer(), "terrarium_id": "z", "label": "Z", "config_revision": revision("z", '{"channel":1,"terrarium":"z","label":"Z"}')}, "new": None},
            {"terrarium_id": "a", "label": "A", "old": {**pointer(), "terrarium_id": "a", "label": "A", "config_revision": revision("a", '{"channel":2,"terrarium":"a","label":"A"}')}, "new": None},
        ]),
        lambda: v3.operation_set("save", [], [], [], [{"terrarium_id": "terra", "label": "temp", "old": pointer(), "new": pointer()}]),
        lambda: v3.fetch_request("node", 1), lambda: v3.ack_request("node", "bad", HEX, HEX, []),
        lambda: v3.receipt_payload(UUID, HEX, HEX, HEX, HEX, [], [], [{}] * 9, 1),
        lambda: v3.receipt_payload(UUID, HEX, HEX, HEX, HEX, [], [], [{"terrarium_id": "terra", "label": "temp", "producer_id": "p", "generation_id": "g", "final_sequence": 1}] * 2, 1),
        lambda: v3.operation({"bad": True}), lambda: v3.operation({**{"operation_id": UUID, "node_id": "node", "intent": "save", "base_version": HEX, "desired_version": HEX, "request_sha256": HEX, "created_at": 1, "published_at": 2, "retained": [], "replaced": [], "added": [], "removed": [], "operation_set_sha256": HEX}, "operation_id": "bad"}),
        lambda: v3.authorization_artifact({"bad": True}),
        lambda: v3.grant_artifact({"bad": True}),
        lambda: v3.receipt_request("node", UUID, b"\xff", "credential", b"s" * 32),
        lambda: v3.receipt_request("node", UUID, "{}", "credential", b"s" * 32),
        lambda: v3.receipt_request("node", "bad", "{}\n", "credential", b"s" * 32),
    ]:
        with pytest.raises(v3.V3Error):
            call()


def test_legacy_profile_and_pointer_collection_edge_paths():
    assert not v3._legacy_calibration("x")
    with pytest.raises(v3.V3Error):
        v3.pointer({**pointer(), "calibration_revision": revision("a", '{\n  "temp_offset_c": 1e9999,\n  "humidity_offset_pct": 0\n}\n')})
    a = pointer(terrarium_id="a", label="A", config_revision=revision("ca", '{"channel":1,"terrarium":"a","label":"A"}'))
    with pytest.raises(v3.V3Error):
        v3._pointers([pointer(), a])
    with pytest.raises(v3.V3Error):
        v3.operation_set("save", [{"terrarium_id": "terra", "label": "temp", "old": pointer(), "new": pointer()}], [], [], [{"terrarium_id": "terra", "label": "temp", "old": pointer(), "new": None}])
    with pytest.raises(v3.V3Error):
        v3.receipt_request("node", UUID, b"{}\n", "credential", b"s" * 32)


def test_fractional_calibration_matches_javascript_number_format():
    for payload in [
        '{"temp_offset_c":-0.25,"humidity_offset_pct":1e-7}',
        '{"temp_offset_c":0.000001,"humidity_offset_pct":100000000000000000000}',
        '{"temp_offset_c":1e+21,"humidity_offset_pct":0}',
    ]:
        value = pointer(calibration_revision=revision("fractional", payload))
        assert v3.pointer(value)["calibration_revision"]["payload"] == payload
    for value in [True, float("inf"), "1"]:
        with pytest.raises(v3.V3Error):
            v3._js_number(value)


def test_operation_profile_and_hash_rules_reject_legacy_save_and_revision_drift():
    legacy_config = '{\n  "terrarium": "terra",\n  "label": "temp",\n  "channel": 0\n}\n'
    legacy_cal = '{\n  "temp_offset_c": 0,\n  "humidity_offset_pct": 0\n}\n'
    legacy = pointer(config_revision=revision("legacy-c", legacy_config), calibration_revision=revision("legacy-a", legacy_cal))
    next_legacy = {**legacy, "generation_id": "g2", "fence": 2}
    replacement = {"terrarium_id": "terra", "label": "temp", "old": legacy, "new": next_legacy}
    with pytest.raises(v3.V3Error):
        v3.operation_set("save", [], [replacement], [], [])
    with pytest.raises(v3.V3Error):
        v3.operation_set("start_fresh", [], [{**replacement, "new": {**next_legacy, "config_revision": revision("other", CONFIG)}}], [], [])
    with pytest.raises(v3.V3Error):
        v3.operation_set("save", [], [], [{"terrarium_id": "terra", "label": "temp", "old": None, "new": legacy}], [])
    base = {"operation_id": UUID, "node_id": "node", "intent": "save", "base_version": HEX, "desired_version": HEX, "request_sha256": HEX, "created_at": 1, "published_at": 2, "retained": [], "replaced": [], "added": [], "removed": [], "operation_set_sha256": "0" * 64}
    with pytest.raises(v3.V3Error):
        v3.operation(base)
    strict_old = pointer()
    strict_new = {**strict_old, "generation_id": "g2", "fence": 2, "config_revision": revision("new-c", CONFIG)}
    assert v3.operation_set("save", [], [{"terrarium_id": "terra", "label": "temp", "old": strict_old, "new": strict_new}], [], [])
    with pytest.raises(v3.V3Error):
        v3.operation_set("start_fresh", [], [{"terrarium_id": "terra", "label": "temp", "old": strict_old, "new": strict_new}], [], [])
    mixed = {**strict_new, "config_revision": revision("mixed-c", legacy_config)}
    with pytest.raises(v3.V3Error):
        v3._profile(mixed)


def test_receipt_rejects_negative_and_noncanonical_values():
    seal = {"terrarium_id": "terra", "label": "temp", "producer_id": "p", "generation_id": "g", "final_sequence": -1}
    for args in [
        ("bad", HEX, HEX, HEX, HEX, [], [], [], 1),
        (UUID, HEX, HEX, HEX, HEX, [], [], [seal], 1),
        (UUID, HEX, HEX, HEX, HEX, [], [], [], -1),
    ]:
        with pytest.raises(v3.V3Error):
            v3.receipt_payload(*args)
    valid = v3.receipt_payload(UUID, HEX, HEX, HEX, HEX, [], [], [], 1).decode()
    with pytest.raises(v3.V3Error):
        v3.receipt_request("node", UUID, valid.replace('"local_committed_at":1', '"local_committed_at": 1'), "credential", b"s" * 32)
    other = valid.replace(UUID, "11111111-1111-4111-8111-111111111111")
    with pytest.raises(v3.V3Error):
        v3.receipt_request("node", UUID, other, "credential", b"s" * 32)
    noncanonical_scope = v3.receipt_payload(UUID, HEX, HEX, HEX, HEX, [], [], [{"terrarium_id": "terra", "label": "temp", "producer_id": "p", "generation_id": "g", "final_sequence": 0}], 1).decode().replace('"terrarium_id":"terra"', '"terrarium_id":" Terra "')
    with pytest.raises(v3.V3Error):
        v3.receipt_request("node", UUID, noncanonical_scope, "credential", b"s" * 32)
    with pytest.raises(v3.V3Error):
        v3.receipt_request("node", UUID, "[]\n", "credential", b"s" * 32)


def test_operation_rejects_nonarray_embedded_partitions_before_hashing():
    set_hash = v3.sha256(v3.operation_set("save", [], [], [], []))
    base = {"operation_id": UUID, "node_id": "node", "intent": "save", "base_version": HEX, "desired_version": HEX, "request_sha256": HEX, "created_at": 1, "published_at": 2, "retained": [], "replaced": [], "added": [], "removed": [], "operation_set_sha256": set_hash}
    for key in ("retained", "replaced", "added", "removed"):
        with pytest.raises(v3.V3Error):
            v3.operation({**base, key: {}})


def test_entry_requires_raw_scope_to_equal_canonical_scope():
    for bad in [
        {"terrarium_id": " Terra ", "label": "temp", "old": pointer(), "new": None},
        {"terrarium_id": "terra", "label": " temp ", "old": pointer(), "new": None},
    ]:
        with pytest.raises(v3.V3Error, match="entry scope is not canonical"):
            v3.entry(bad)
