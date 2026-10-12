"""Artifact canonicalization, validation, per-version limits, and parsing tests for BW-07 recovery protocol."""

from __future__ import annotations

import json
import pytest

from sensors.sensor_recovery_protocol import (
    MAX_HISTORICAL_SEALS,
    MAX_REPLAY_REQUEST_BYTES,
    PAIR_EXPIRY_MS,
    CanonicalResult,
    RecoveryProtocolError,
    canonical_recovery_artifact,
    parse_recovery_artifact,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    make_b_fields,
    make_test_p,
    make_test_q,
    make_valid_pair_doc,
)


def test_artifact_field_b_forbidden():
    b_fields = make_b_fields("c" * 64)
    payload = {
        "contract_version": "bw07-recovery-pair-v1",
        "B": b_fields,
        "state": "prepared",
    }
    with pytest.raises(RecoveryProtocolError, match="B is an ordered macro, not a JSON field"):
        canonical_recovery_artifact(payload)


def test_artifact_unknown_version_and_keys():
    b_fields = make_b_fields("c" * 64)
    with pytest.raises(RecoveryProtocolError, match="unknown or unsupported artifact contract_version"):
        canonical_recovery_artifact({"contract_version": "unknown", **b_fields})
    with pytest.raises(RecoveryProtocolError, match="artifact payload must be dict, bytes, or str"):
        canonical_recovery_artifact(123)


def test_artifact_bw07_recovery_pair_v1():
    b_fields = make_b_fields("c" * 64)
    pair = make_valid_pair_doc("c" * 64)
    res = canonical_recovery_artifact(pair)
    assert res.value["contract_version"] == "bw07-recovery-pair-v1"
    assert isinstance(res, CanonicalResult)

    # From bytes and str
    assert canonical_recovery_artifact(res.raw).sha256 == res.sha256
    assert canonical_recovery_artifact(res.raw.decode("utf-8")).sha256 == res.sha256

    # Invalid keys or extra keys
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**pair, "extra": 1})

    # State mismatch
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**pair, "state": "attested"})

    # Expiry mismatch
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**pair, "expires_at_ms": 1000})

    # Empty scopes
    with pytest.raises(RecoveryProtocolError, match="scopes cannot be empty"):
        canonical_recovery_artifact({**pair, "scopes": []})


def test_artifact_bw07_recovery_attestation_v1():
    b_fields = make_b_fields("c" * 64)
    p = make_test_p()
    att = {
        "contract_version": "bw07-recovery-attestation-v1",
        **b_fields,
        "state": "attested",
        "nonce": "2" * 64,
        "pair_sha256": "3" * 64,
        "challenge_nonce": "1" * 64,
        "active_assignments": [{"pointer": p, "counter_at_attestation": 0}],
        "historical_seals": [{"pointer": p, "final_sequence": 5}],
        "max_known_fences": [{"terrarium_id": "terra", "label": "temp", "max_known_fence": 7}],
        "local_sample_high_water": 10,
    }
    res = canonical_recovery_artifact(att)
    assert res.value["state"] == "attested"

    # Active assignments errors
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**att, "active_assignments": "not list"})
    with pytest.raises(RecoveryProtocolError, match="active_assignments cannot be empty"):
        canonical_recovery_artifact({**att, "active_assignments": []})

    p1 = make_test_p("terra", "humidity", channel=1, producer_id="p-1", generation_id="g-1")
    p2 = make_test_p("terra", "temp", channel=0, producer_id="p-2", generation_id="g-2")
    act_unsorted = [{"pointer": p2, "counter_at_attestation": 0}, {"pointer": p1, "counter_at_attestation": 0}]
    with pytest.raises(RecoveryProtocolError, match="active_assignments must be sorted"):
        canonical_recovery_artifact({**att, "active_assignments": act_unsorted})

    act_dup_scope = [{"pointer": p, "counter_at_attestation": 0}, {"pointer": p, "counter_at_attestation": 1}]
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**att, "active_assignments": act_dup_scope})

    p_dup_pg = make_test_p("terra2", "temp", channel=2)
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(
            {
                **att,
                "active_assignments": [
                    {"pointer": p, "counter_at_attestation": 0},
                    {"pointer": p_dup_pg, "counter_at_attestation": 0},
                ],
            }
        )

    p_dup_ch = make_test_p("terra2", "temp", channel=0, producer_id="p-b", generation_id="g-b")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(
            {
                **att,
                "active_assignments": [
                    {"pointer": p, "counter_at_attestation": 0},
                    {"pointer": p_dup_ch, "counter_at_attestation": 0},
                ],
            }
        )

    # Historical seals errors
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**att, "historical_seals": "not list"})

    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(
            {
                **att,
                "historical_seals": [
                    {"pointer": p, "final_sequence": 1},
                    {"pointer": p, "final_sequence": 2},
                ],
            }
        )

    p_seal1 = make_test_p("terra", "temp", producer_id="p-a", generation_id="g-1")
    p_seal2 = make_test_p("terra", "temp", producer_id="p-b", generation_id="g-2")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(
            {
                **att,
                "historical_seals": [
                    {"pointer": p_seal2, "final_sequence": 2},
                    {"pointer": p_seal1, "final_sequence": 1},
                ],
            }
        )

    # Max known fences errors
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**att, "max_known_fences": "not list"})
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(
            {
                **att,
                "max_known_fences": [
                    {"terrarium_id": "terra", "label": "temp", "max_known_fence": 1},
                    {"terrarium_id": "terra", "label": "temp", "max_known_fence": 2},
                ],
            }
        )
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(
            {
                **att,
                "max_known_fences": [
                    {"terrarium_id": "terra", "label": "temp", "max_known_fence": 1},
                    {"terrarium_id": "terra", "label": "humidity", "max_known_fence": 2},
                ],
            }
        )


def test_artifact_bw07_recovery_authorization_v1():
    b_fields = make_b_fields("c" * 64)
    old_p = make_test_p(fence=7)
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    auth = {
        "contract_version": "bw07-recovery-authorization-v1",
        **b_fields,
        "state": "staged",
        "nonce": "4" * 64,
        "pair_sha256": "3" * 64,
        "attestation_sha256": "2" * 64,
        "issued_at_ms": 1000,
        "expires_at_ms": 1000 + PAIR_EXPIRY_MS,
        "old_assignments": [old_p],
        "new_assignments": [new_p],
        "historical_seals": [{"pointer": old_p, "final_sequence": 7}],
    }
    res = canonical_recovery_artifact(auth)
    assert res.value["state"] == "staged"

    bad_new_p = {**new_p, "generation_id": "not-a-uuid"}
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "new_assignments": [bad_new_p]})

    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "new_assignments": "not list"})
    with pytest.raises(RecoveryProtocolError, match="new_assignments cannot be empty"):
        canonical_recovery_artifact({**auth, "new_assignments": []})
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "old_assignments": "not list"})
    with pytest.raises(RecoveryProtocolError, match="old_assignments cannot be empty"):
        canonical_recovery_artifact({**auth, "old_assignments": []})

    p_a = make_test_p("terra", "temp", channel=0, producer_id="p-1", generation_id="g-1")
    p_b = make_test_p("terra", "humidity", channel=1, producer_id="p-2", generation_id="g-2")
    with pytest.raises(RecoveryProtocolError, match="old_assignments must be sorted"):
        canonical_recovery_artifact({**auth, "old_assignments": [p_a, p_b]})

    p_a_scope = make_test_p("terra", "temp", channel=2, producer_id="p-3", generation_id="g-3")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "old_assignments": [p_a, p_a_scope]})

    p_a2 = make_test_p("terra2", "temp", channel=2, producer_id="p-1", generation_id="g-1")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "old_assignments": [p_a, p_a2]})

    p_ch = make_test_p("terra2", "temp", channel=0, producer_id="p-b", generation_id="g-b")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "old_assignments": [p_a, p_ch]})

    new_a = make_test_p("terra", "temp", channel=0, producer_id="p-1", generation_id="44444444-4444-4444-8444-444444444444")
    new_b = make_test_p("terra", "humidity", channel=1, producer_id="p-2", generation_id="55555555-5555-4555-8555-555555555555")
    with pytest.raises(RecoveryProtocolError, match="new_assignments must be sorted"):
        canonical_recovery_artifact({**auth, "new_assignments": [new_a, new_b]})

    new_a_scope = make_test_p("terra", "temp", channel=2, producer_id="p-3", generation_id="66666666-6666-4666-8666-666666666666")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "new_assignments": [new_a, new_a_scope]})

    new_a2 = make_test_p("terra2", "temp", channel=2, producer_id="p-1", generation_id="44444444-4444-4444-8444-444444444444")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "new_assignments": [new_a, new_a2]})

    new_ch = make_test_p("terra2", "temp", channel=0, producer_id="p-b", generation_id="77777777-7777-4777-8777-777777777777")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "new_assignments": [new_a, new_ch]})

    # Historical seals errors in auth
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**auth, "historical_seals": "not list"})
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(
            {
                **auth,
                "historical_seals": [
                    {"pointer": old_p, "final_sequence": 1},
                    {"pointer": old_p, "final_sequence": 2},
                ],
            }
        )
    p_s1 = make_test_p("terra", "temp", producer_id="p-a", generation_id="g-1")
    p_s2 = make_test_p("terra", "temp", producer_id="p-b", generation_id="g-2")
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(
            {
                **auth,
                "historical_seals": [
                    {"pointer": p_s2, "final_sequence": 2},
                    {"pointer": p_s1, "final_sequence": 1},
                ],
            }
        )


def test_artifact_bw07_recovery_activation_receipt_v1():
    b_fields = make_b_fields("c" * 64)
    old_p = make_test_p(fence=7)
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    receipt = {
        "contract_version": "bw07-recovery-activation-receipt-v1",
        **b_fields,
        "state": "switched",
        "nonce": "5" * 64,
        "pair_sha256": "3" * 64,
        "attestation_sha256": "2" * 64,
        "authorization_sha256": "4" * 64,
        "old_seals": [{"pointer": old_p, "final_sequence": 7}],
        "new_assignments": [new_p],
        "active_map_sha256": "5" * 64,
        "transport_binding_sha256": "6" * 64,
        "local_sample_high_water": 100,
        "switch_record_sha256": "7" * 64,
    }
    res = canonical_recovery_artifact(receipt)
    assert res.value["state"] == "switched"

    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**receipt, "old_seals": "not list"})
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**receipt, "new_assignments": "not list"})
    with pytest.raises(RecoveryProtocolError, match="new_assignments cannot be empty"):
        canonical_recovery_artifact({**receipt, "new_assignments": []})


def test_artifact_bw07_recovery_activation_ack_v1():
    b_fields = make_b_fields("c" * 64)
    ack = {
        "contract_version": "bw07-recovery-activation-ack-v1",
        **b_fields,
        "state": "activated",
        "nonce": "6" * 64,
        "authorization_sha256": "4" * 64,
        "receipt_sha256": "5" * 64,
        "active_map_sha256": "5" * 64,
        "transport_binding_sha256": "6" * 64,
    }
    res = canonical_recovery_artifact(ack)
    assert res.value["state"] == "activated"


def test_artifact_bw07_recovery_replay_request_and_limits():
    b_fields = make_b_fields("c" * 64)
    req = {
        "contract_version": "bw07-recovery-replay-request-v1",
        **b_fields,
        "state": "replay",
        "nonce": "7" * 64,
        "sent_at_ms": 1700000000000,
        "receipt_sha256": "5" * 64,
        "cursor_before": 0,
        "cursor_after": 10,
        "batch_hex": "010203",
    }
    res = canonical_recovery_artifact(req)
    assert res.value["state"] == "replay"

    # cursor_after < cursor_before
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**req, "cursor_after": 0, "cursor_before": 5})

    # Near-limit 1MB real batch passes
    batch_1mb_bytes = bytes([0x22]) * (1024 * 1024 - 100)  # ~1MB decoded batch
    req_1mb = {
        **req,
        "batch_hex": batch_1mb_bytes.hex(),
    }
    res_1mb = canonical_recovery_artifact(req_1mb)
    assert len(res_1mb.value["batch_hex"]) // 2 == 1024 * 1024 - 100

    # Decoded batch exceeding 1MB limit fails
    batch_huge = bytes([0x33]) * (1024 * 1024 + 10)
    req_huge = {
        **req,
        "batch_hex": batch_huge.hex(),
    }
    with pytest.raises(RecoveryProtocolError, match="batch exceeds decoded limit"):
        canonical_recovery_artifact(req_huge)

    # Decoded batch with <= 256 events passes
    batch_valid_events = json.dumps({"events": [1, 2]}).encode("utf-8")
    req_valid_events = {
        **req,
        "batch_hex": batch_valid_events.hex(),
    }
    assert canonical_recovery_artifact(req_valid_events).value["batch_hex"] == batch_valid_events.hex()

    # Decoded batch with non-list events passes byte check
    batch_nonlist_events = json.dumps({"events": "not-list"}).encode("utf-8")
    req_nonlist_events = {
        **req,
        "batch_hex": batch_nonlist_events.hex(),
    }
    assert canonical_recovery_artifact(req_nonlist_events).value["batch_hex"] == batch_nonlist_events.hex()

    # Decoded batch exceeding 256 events fails
    batch_257_events = json.dumps({"events": list(range(257))}).encode("utf-8")
    req_too_many_events = {
        **req,
        "batch_hex": batch_257_events.hex(),
    }
    with pytest.raises(RecoveryProtocolError, match="replay request batch exceeds event limit"):
        canonical_recovery_artifact(req_too_many_events)


def test_artifact_bw07_recovery_replay_ack_and_limits():
    b_fields = make_b_fields("c" * 64)
    ack = {
        "contract_version": "bw07-recovery-replay-ack-v1",
        **b_fields,
        "state": "accepted",
        "nonce": "8" * 64,
        "request_sha256": "7" * 64,
        "receipt_sha256": "5" * 64,
        "cursor_before": 0,
        "cursor_after": 10,
        "batch_id": "88888888-8888-4888-8888-888888888888",
        "batch_body_sha256": "9" * 64,
        "ack_body_hex": "040506",
    }
    res = canonical_recovery_artifact(ack)
    assert res.value["state"] == "accepted"

    # cursor_after < cursor_before
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact({**ack, "cursor_after": 0, "cursor_before": 5})

    # Decoded ack body exceeding 4KB limit fails
    ack_body_huge = bytes([0x44]) * 4097
    with pytest.raises(RecoveryProtocolError, match="ack body exceeds decoded limit"):
        canonical_recovery_artifact({**ack, "ack_body_hex": ack_body_huge.hex()})


def test_artifact_per_version_limits_and_preparse():
    b_fields = make_b_fields("c" * 64)
    # Control artifact (e.g. attestation) exceeding 1MB limit fails
    p = make_test_p()
    # 4000 historical seals to make it > 1MB
    seals = [{"pointer": make_test_p(fence=i + 1, producer_id=f"p-{i}", generation_id=f"g-{i}"), "final_sequence": i} for i in range(MAX_HISTORICAL_SEALS)]
    att_big = {
        "contract_version": "bw07-recovery-attestation-v1",
        **b_fields,
        "state": "attested",
        "nonce": "2" * 64,
        "pair_sha256": "3" * 64,
        "challenge_nonce": "1" * 64,
        "active_assignments": [{"pointer": p, "counter_at_attestation": 0}],
        "historical_seals": seals,
        "max_known_fences": [{"terrarium_id": "terra", "label": "temp", "max_known_fence": 7}],
        "local_sample_high_water": 10,
    }
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(att_big)

    # Pre-parse size check: payload > 2MB + 16KB rejected immediately
    huge_bytes = b"x" * (MAX_REPLAY_REQUEST_BYTES + 1)
    with pytest.raises(RecoveryProtocolError, match="artifact exceeds maximum allowable size"):
        parse_recovery_artifact(huge_bytes)

    with pytest.raises(RecoveryProtocolError, match="raw artifact must be bytes"):
        parse_recovery_artifact("not bytes")


def test_artifact_opts_scope_and_fence_constraints():
    b_fields = make_b_fields("c" * 64)
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    auth = {
        "contract_version": "bw07-recovery-authorization-v1",
        **b_fields,
        "state": "staged",
        "nonce": "4" * 64,
        "pair_sha256": "3" * 64,
        "attestation_sha256": "2" * 64,
        "issued_at_ms": 1000,
        "expires_at_ms": 1000 + PAIR_EXPIRY_MS,
        "old_assignments": [make_test_p(fence=7)],
        "new_assignments": [new_p],
        "historical_seals": [{"pointer": make_test_p(fence=7), "final_sequence": 7}],
    }

    # Matching scopes passes
    opts_ok = {"expected_scopes": [("terra", "temp")], "max_fences": {("terra", "temp"): 7}}
    assert canonical_recovery_artifact(auth, opts=opts_ok).value["state"] == "staged"

    # Mismatched expected scopes
    opts_wrong_scopes = {"expected_scopes": [("terra", "other")]}
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(auth, opts=opts_wrong_scopes)

    # Fence does not exceed max fence (8 is not > 8)
    opts_fence_fail = {"max_fences": {("terra", "temp"): 8}}
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(auth, opts=opts_fence_fail)

    # Test scopes check on pair
    pair = make_valid_pair_doc("c" * 64)
    assert canonical_recovery_artifact(pair, opts={"expected_scopes": [("terra", "temp")]}).value["state"] == "prepared"
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(pair, opts={"expected_scopes": [("terra", "missing")]})

    # Test scopes check on attestation
    att = {
        "contract_version": "bw07-recovery-attestation-v1",
        **b_fields,
        "state": "attested",
        "nonce": "2" * 64,
        "pair_sha256": "3" * 64,
        "challenge_nonce": "1" * 64,
        "active_assignments": [{"pointer": make_test_p(), "counter_at_attestation": 0}],
        "historical_seals": [],
        "max_known_fences": [{"terrarium_id": "terra", "label": "temp", "max_known_fence": 7}],
        "local_sample_high_water": 10,
    }
    assert canonical_recovery_artifact(att, opts={"expected_scopes": [("terra", "temp")]}).value["state"] == "attested"
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(att, opts={"expected_scopes": [("terra", "missing")]})

    # Test scopes check on receipt
    receipt = {
        "contract_version": "bw07-recovery-activation-receipt-v1",
        **b_fields,
        "state": "switched",
        "nonce": "5" * 64,
        "pair_sha256": "3" * 64,
        "attestation_sha256": "2" * 64,
        "authorization_sha256": "4" * 64,
        "old_seals": [],
        "new_assignments": [new_p],
        "active_map_sha256": "5" * 64,
        "transport_binding_sha256": "6" * 64,
        "local_sample_high_water": 100,
        "switch_record_sha256": "7" * 64,
    }
    assert (
        canonical_recovery_artifact(receipt, opts={"expected_scopes": [("terra", "temp")]}).value["state"]
        == "switched"
    )
    with pytest.raises(RecoveryProtocolError):
        canonical_recovery_artifact(receipt, opts={"expected_scopes": [("terra", "missing")]})

    # Scope not in max_fences
    assert (
        canonical_recovery_artifact(auth, opts={"max_fences": {("other", "scope"): 5}}).value["state"]
        == "staged"
    )

    # Document without scopes array ignoring expected_scopes
    replay_req = {
        "contract_version": "bw07-recovery-replay-request-v1",
        **b_fields,
        "state": "replay",
        "nonce": "7" * 64,
        "sent_at_ms": 1700000000000,
        "receipt_sha256": "5" * 64,
        "cursor_before": 0,
        "cursor_after": 10,
        "batch_hex": "010203",
    }
    assert (
        canonical_recovery_artifact(
            replay_req, opts={"expected_scopes": [("terra", "temp")]}
        ).value["state"]
        == "replay"
    )
