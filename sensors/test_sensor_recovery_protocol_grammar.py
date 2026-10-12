"""Grammar, scalars, endpoints, nested types, and Owner input tests for BW-07 recovery protocol."""

from __future__ import annotations

import hashlib

import pytest

from sensors.sensor_assignment_v3 import bytes_for
from sensors.sensor_recovery_protocol import (
    MAX_ASSIGNMENTS,
    MAX_SAFE,
    CanonicalResult,
    RecoveryProtocolError,
    canonical_owner_input,
    safe_nonnegative_int,
    safe_positive_int,
    strict_load_json,
    validate_a,
    validate_b,
    validate_byte_hex,
    validate_canonical_scope,
    validate_endpoint,
    validate_f,
    validate_hex64,
    validate_machine_id,
    validate_p,
    validate_port,
    validate_q,
    validate_q_array,
    validate_r,
    validate_recovery_id,
    validate_s,
    validate_uuid4,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_ENDPOINT,
    TEST_OPERATION_ID,
    TEST_RECOVERY_ID,
    make_b_fields,
    make_test_owner_input,
    make_test_p,
    make_test_q,
    make_test_r,
)


def test_validate_endpoint_canonical_https():
    assert validate_endpoint("https://recovery.invalid") == "https://recovery.invalid"
    assert validate_endpoint("https://recovery.invalid:8443") == "https://recovery.invalid:8443"
    assert validate_endpoint("https://sub.domain.org") == "https://sub.domain.org"
    assert validate_endpoint("https://1.2.3.4:8443") == "https://1.2.3.4:8443"
    assert validate_endpoint("https://[2001:db8::1]:8443") == "https://[2001:db8::1]:8443"
    assert validate_endpoint("https://[2001:db8::1]") == "https://[2001:db8::1]"


def test_validate_endpoint_https_noncanonical_rejected():
    # Explicit default port 443 is noncanonical
    with pytest.raises(RecoveryProtocolError, match="explicit default port 443 is noncanonical"):
        validate_endpoint("https://recovery.invalid:443")
    with pytest.raises(RecoveryProtocolError, match="explicit default port 443 is noncanonical"):
        validate_endpoint("https://[2001:db8::1]:443")

    # Uncompressed or uppercase IPv6
    with pytest.raises(RecoveryProtocolError, match="canonical compressed form"):
        validate_endpoint("https://[2001:0db8::1]")
    with pytest.raises(RecoveryProtocolError, match="lowercase"):
        validate_endpoint("https://[2001:DB8::1]")


def test_validate_endpoint_http_isolation():
    # Default without isolated_loopback=True rejects HTTP completely
    with pytest.raises(RecoveryProtocolError, match="default contract is HTTPS only"):
        validate_endpoint("http://127.0.0.1:8080")
    with pytest.raises(RecoveryProtocolError, match="default contract is HTTPS only"):
        validate_endpoint("http://[::1]:8080")

    # With isolated_loopback=True, literal loopback with port passes
    assert (
        validate_endpoint("http://127.0.0.1:8080", isolated_loopback=True)
        == "http://127.0.0.1:8080"
    )
    assert validate_endpoint("http://[::1]:8080", isolated_loopback=True) == "http://[::1]:8080"

    # Literal loopback port 80 is allowed when isolated_loopback=True
    assert validate_endpoint("http://127.0.0.1:80", isolated_loopback=True) == "http://127.0.0.1:80"
    assert validate_endpoint("http://[::1]:80", isolated_loopback=True) == "http://[::1]:80"

    # String "false" does not satisfy actual True
    with pytest.raises(RecoveryProtocolError):
        validate_b({**make_b_fields("c" * 64), "endpoint": "http://127.0.0.1:8080"}, opts={"isolated_loopback": "false"})

    # Remote HTTP rejected even with isolated_loopback=True
    with pytest.raises(RecoveryProtocolError, match="permitted only for literal loopback"):
        validate_endpoint("http://example.com:8080", isolated_loopback=True)
    with pytest.raises(RecoveryProtocolError, match="permitted only for literal loopback"):
        validate_endpoint("http://192.168.1.1:8080", isolated_loopback=True)
    with pytest.raises(RecoveryProtocolError, match="permitted only for literal loopback"):
        validate_endpoint("http://localhost:8080", isolated_loopback=True)


def test_validate_endpoint_adversarial():
    bad_endpoints = [
        "",
        123,
        None,
        "ftp://recovery.invalid",
        "https://recovery.invalid/",
        "https://recovery.invalid/path",
        "https://recovery.invalid?q=1",
        "https://recovery.invalid#fragment",
        "https://user@recovery.invalid",
        "https://RECOVERY.INVALID",
        "https://recovery.invalid:0",
        "https://recovery.invalid:08080",
        "https://recovery.invalid:70000",
        "https://recovery.invalid:port",
        "https://[unclosed",
        "https://[invalid-ipv6]:8080",
        "https://[2001:db8::1]extra",
        "https://01.02.03.04:443",
        "https://01.02.03.04:8443",
        "https://256.0.0.1:8443",
        "https://sub.domain.123",
        "https://" + "a" * 260 + ".com",
        "https://bad..label.com",
    ]
    for bad in bad_endpoints:
        with pytest.raises(RecoveryProtocolError):
            validate_endpoint(bad)

    # http with path
    with pytest.raises(RecoveryProtocolError, match="path components"):
        validate_endpoint("http://127.0.0.1:8080/path", isolated_loopback=True)


def test_safe_integers():
    assert safe_nonnegative_int(0) == 0
    assert safe_nonnegative_int(MAX_SAFE) == MAX_SAFE
    assert safe_positive_int(1) == 1
    assert safe_positive_int(MAX_SAFE) == MAX_SAFE

    with pytest.raises(RecoveryProtocolError):
        safe_nonnegative_int(-1)
    with pytest.raises(RecoveryProtocolError):
        safe_nonnegative_int(MAX_SAFE + 1)
    with pytest.raises(RecoveryProtocolError):
        safe_nonnegative_int(True)
    with pytest.raises(RecoveryProtocolError):
        safe_nonnegative_int("1")

    with pytest.raises(RecoveryProtocolError):
        safe_positive_int(0)
    with pytest.raises(RecoveryProtocolError):
        safe_positive_int(-1)
    with pytest.raises(RecoveryProtocolError):
        safe_positive_int(False)


def test_validate_hex_and_ids():
    assert validate_hex64("a" * 64) == "a" * 64
    assert validate_recovery_id("b" * 32) == "b" * 32
    assert validate_uuid4(TEST_OPERATION_ID) == TEST_OPERATION_ID
    assert validate_machine_id("node-a") == "node-a"
    assert validate_byte_hex("00ff") == "00ff"
    assert validate_canonical_scope("terra", "temp") == ("terra", "temp")
    assert validate_port("8080") == 8080

    with pytest.raises(RecoveryProtocolError):
        validate_hex64("A" * 64)
    with pytest.raises(RecoveryProtocolError):
        validate_hex64("a" * 63)
    with pytest.raises(RecoveryProtocolError):
        validate_hex64(123)

    with pytest.raises(RecoveryProtocolError):
        validate_recovery_id("a" * 31)
    with pytest.raises(RecoveryProtocolError):
        validate_recovery_id(None)

    with pytest.raises(RecoveryProtocolError):
        validate_uuid4("11111111-1111-1111-1111-111111111111")
    with pytest.raises(RecoveryProtocolError):
        validate_uuid4(123)

    with pytest.raises(RecoveryProtocolError):
        validate_machine_id("bad id with space")
    with pytest.raises(RecoveryProtocolError):
        validate_machine_id(123)

    with pytest.raises(RecoveryProtocolError):
        validate_byte_hex("0")
    with pytest.raises(RecoveryProtocolError):
        validate_byte_hex("00FF")
    with pytest.raises(RecoveryProtocolError):
        validate_byte_hex(123)

    with pytest.raises(RecoveryProtocolError):
        validate_canonical_scope("Terra", "temp")
    with pytest.raises(RecoveryProtocolError):
        validate_canonical_scope("terra", " temp ")
    with pytest.raises(RecoveryProtocolError):
        validate_canonical_scope(123, "temp")
    with pytest.raises(RecoveryProtocolError):
        validate_canonical_scope("terra", 123)
    with pytest.raises(RecoveryProtocolError, match="invalid scope string"):
        validate_canonical_scope("terra\x00", "temp")

    with pytest.raises(RecoveryProtocolError):
        validate_port("0")
    with pytest.raises(RecoveryProtocolError):
        validate_port("080")
    with pytest.raises(RecoveryProtocolError):
        validate_port("70000")


def test_strict_load_json():
    data = {"a": 1, "b": "ok"}
    raw_lf = bytes_for(data, lf=True)
    assert strict_load_json(raw_lf, lf=True) == data

    raw_no_lf = bytes_for(data, lf=False)
    assert strict_load_json(raw_no_lf, lf=False) == data

    with pytest.raises(RecoveryProtocolError):
        strict_load_json("not bytes", lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b"\xef\xbb\xbf" + raw_no_lf, lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(raw_no_lf, lf=False, limit=5)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(raw_no_lf, lf=True)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(raw_lf, lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(raw_lf + b"\n", lf=True)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b'{"a":1,"a":2}', lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b'{"a":\xff}', lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b"[1,2,3]", lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b'{"a":NaN}', lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b'{"a": 1}', lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b'{"a":-0}', lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b'{"a":1.0}', lf=False)
    with pytest.raises(RecoveryProtocolError):
        strict_load_json(b'{"a":1.5}', lf=False)


def test_r_validation():
    r = make_test_r("config", "strict")
    assert validate_r(r, is_historical=False, kind="config") == r

    with pytest.raises(RecoveryProtocolError):
        validate_r({"id": "cfg-1"}, is_historical=False)
    with pytest.raises(RecoveryProtocolError):
        validate_r({**r, "sha256": "0" * 64}, is_historical=False)

    big_b = b"x" * 600
    big_r = {"id": "cfg-1", "sha256": hashlib.sha256(big_b).hexdigest(), "payload_hex": big_b.hex()}
    with pytest.raises(RecoveryProtocolError):
        validate_r(big_r, is_historical=False, kind="config")
    assert validate_r(big_r, is_historical=True, kind="config") == big_r

    bad_utf8 = b"\x80\x81"
    bad_r = {"id": "cfg-1", "sha256": hashlib.sha256(bad_utf8).hexdigest(), "payload_hex": bad_utf8.hex()}
    with pytest.raises(RecoveryProtocolError):
        validate_r(bad_r, is_historical=False)

    cal_big = b"x" * 150
    cal_r_big = {"id": "cal-1", "sha256": hashlib.sha256(cal_big).hexdigest(), "payload_hex": cal_big.hex()}
    with pytest.raises(RecoveryProtocolError):
        validate_r(cal_r_big, is_historical=False, kind="calibration")


def test_p_validation():
    p_strict = make_test_p(profile="strict")
    assert validate_p(p_strict, is_historical=False) == p_strict

    p_legacy = make_test_p(profile="legacy")
    assert validate_p(p_legacy, is_historical=False) == p_legacy

    p_mixed = {
        **p_strict,
        "calibration_revision": make_test_r("calibration", "legacy"),
    }
    with pytest.raises(RecoveryProtocolError):
        validate_p(p_mixed, is_historical=False)

    assert validate_p(p_mixed, is_historical=True) == p_mixed

    with pytest.raises(RecoveryProtocolError):
        validate_p({"fence": 1}, is_historical=False)
    with pytest.raises(RecoveryProtocolError):
        validate_p({**p_strict, "fence": 0}, is_historical=False)


def test_a_s_f_q_validation():
    p = make_test_p(profile="strict")
    a = {"pointer": p, "counter_at_attestation": 42}
    assert validate_a(a) == a
    with pytest.raises(RecoveryProtocolError):
        validate_a({"pointer": p})

    s = {"pointer": p, "final_sequence": 100}
    assert validate_s(s) == s
    with pytest.raises(RecoveryProtocolError):
        validate_s({"pointer": p})

    f = {"terrarium_id": "terra", "label": "temp", "max_known_fence": 10}
    assert validate_f(f) == f
    with pytest.raises(RecoveryProtocolError):
        validate_f({"terrarium_id": "terra"})

    q = make_test_q(profile="strict")
    assert validate_q(q) == q
    with pytest.raises(RecoveryProtocolError):
        validate_q({"terrarium_id": "terra"})

    q_bad = {**q, "config_revision": make_test_r("config", "legacy")}
    with pytest.raises(RecoveryProtocolError):
        validate_q(q_bad)


def test_q_array_validation():
    q1 = make_test_q("terra", "temp", channel=0)
    q2 = make_test_q("terra", "humidity", channel=1)
    scopes = [q2, q1]
    assert validate_q_array(scopes) == scopes

    with pytest.raises(RecoveryProtocolError):
        validate_q_array([q1, q2])
    with pytest.raises(RecoveryProtocolError):
        validate_q_array("not a list")

    many_q = [make_test_q("terra", f"lbl-{i}", channel=i) for i in range(MAX_ASSIGNMENTS + 1)]
    with pytest.raises(RecoveryProtocolError):
        validate_q_array(many_q)

    with pytest.raises(RecoveryProtocolError):
        validate_q_array([q1, q1])

    q3 = make_test_q("terra2", "temp", channel=0)
    with pytest.raises(RecoveryProtocolError):
        validate_q_array(sorted([q1, q3], key=lambda x: (x["terrarium_id"], x["label"])))


def test_validate_b():
    b_fields = make_b_fields("c" * 64)
    assert validate_b(b_fields) == b_fields

    bad_b = dict(b_fields)
    del bad_b["recovery_id"]
    with pytest.raises(RecoveryProtocolError):
        validate_b(bad_b)

    with pytest.raises(RecoveryProtocolError):
        validate_b({**b_fields, "endpoint": 123})

    # Pinned check pass
    assert validate_b(b_fields, opts={"pinned_recovery_id": TEST_RECOVERY_ID}) == b_fields
    assert validate_b(b_fields, opts={"pinned_b": {"endpoint": TEST_ENDPOINT}}) == b_fields
    assert validate_b(b_fields, opts={"pinned_endpoint": None}) == b_fields
    assert validate_b(b_fields, opts={"pinned_b": b_fields}, require_full_b=True) == b_fields

    # Unknown key in pinned_b rejected
    with pytest.raises(RecoveryProtocolError, match="unknown key in pinned_b"):
        validate_b(b_fields, opts={"pinned_b": {"unknown_key": "val"}})

    # Pinned_b not dict rejected
    with pytest.raises(RecoveryProtocolError, match="pinned_b must be a dict"):
        validate_b(b_fields, opts={"pinned_b": "not-dict"})

    # require_full_b with missing key
    with pytest.raises(RecoveryProtocolError, match="missing required B key in pinned_b"):
        validate_b(b_fields, opts={"pinned_b": {"recovery_id": TEST_RECOVERY_ID}}, require_full_b=True)

    # Unknown pinned_ option rejected
    with pytest.raises(RecoveryProtocolError, match="unknown pinned option"):
        validate_b(b_fields, opts={"pinned_unknown_field": "val"})

    # Pinned check fail
    with pytest.raises(RecoveryProtocolError):
        validate_b(b_fields, opts={"pinned_recovery_id": "b" * 32})
    with pytest.raises(RecoveryProtocolError):
        validate_b(b_fields, opts={"pinned_b": {"endpoint": "https://other.invalid"}})


def test_canonical_owner_input():
    doc = make_test_owner_input()
    res = canonical_owner_input(doc)
    assert res.value["contract_version"] == "bw07-recovery-owner-input-v1"
    assert isinstance(res, CanonicalResult)
    assert res.bytes == res.raw
    assert res.digest == res.sha256

    res_b = canonical_owner_input(res.raw)
    assert res_b.value == res.value
    assert res_b.sha256 == res.sha256

    res_s = canonical_owner_input(res.raw.decode("utf-8"))
    assert res_s.sha256 == res.sha256

    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input(123)
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input({**doc, "extra": 1})
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input({**doc, "contract_version": "v2"})
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input({**doc, "nodes": "not list"})
    with pytest.raises(RecoveryProtocolError, match="nodes cannot be empty"):
        canonical_owner_input({**doc, "nodes": []})
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input({**doc, "nodes": [{"node_id": "a"}]})

    # Empty scopes in node
    with pytest.raises(RecoveryProtocolError, match="scopes cannot be empty"):
        canonical_owner_input({**doc, "nodes": [{**doc["nodes"][0], "scopes": []}]})

    dup_nodes = [doc["nodes"][0], doc["nodes"][0]]
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input({**doc, "nodes": dup_nodes})

    # Duplicate credential ID across nodes
    node_dup_cred = {
        "node_id": "node-b",
        "fresh_credential_id": doc["nodes"][0]["fresh_credential_id"],
        "operation_id": "44444444-4444-4444-8444-444444444444",
        "scopes": [make_test_q("terra2", "temp")],
    }
    with pytest.raises(RecoveryProtocolError, match="duplicate fresh_credential_id"):
        canonical_owner_input({**doc, "nodes": [doc["nodes"][0], node_dup_cred]})

    # Duplicate operation ID across nodes
    node_dup_op = {
        "node_id": "node-b",
        "fresh_credential_id": "credential-new-b",
        "operation_id": doc["nodes"][0]["operation_id"],
        "scopes": [make_test_q("terra2", "temp")],
    }
    with pytest.raises(RecoveryProtocolError, match="duplicate operation_id"):
        canonical_owner_input({**doc, "nodes": [doc["nodes"][0], node_dup_op]})

    # Global scope collision across nodes
    node_dup_scope = {
        "node_id": "node-b",
        "fresh_credential_id": "credential-new-b",
        "operation_id": "44444444-4444-4444-8444-444444444444",
        "scopes": [make_test_q()],
    }
    with pytest.raises(RecoveryProtocolError, match="global scope collision"):
        canonical_owner_input({**doc, "nodes": [doc["nodes"][0], node_dup_scope]})

    node1 = doc["nodes"][0]
    node2 = {
        "node_id": "node-b",
        "fresh_credential_id": "credential-new-b",
        "operation_id": "44444444-4444-4444-8444-444444444444",
        "scopes": [make_test_q("terra2", "temp")],
    }
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input({**doc, "nodes": [node2, node1]})

    # String "false" in isolated_loopback rejected on owner input
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input({**doc, "endpoint": "http://127.0.0.1:8080"}, opts={"isolated_loopback": "false"})

    assert canonical_owner_input(doc, opts={"pinned_recovery_id": TEST_RECOVERY_ID}).sha256 == res.sha256
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input(doc, opts={"pinned_recovery_id": "0" * 32})
